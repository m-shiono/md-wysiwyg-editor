const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.avif',
  '.bmp',
  '.ico',
]);

export const DEFAULT_IMAGE_SAVE_DIRECTORY = 'img';
export const DEFAULT_IMAGE_FILENAME_TEMPLATE = 'image-${seq:4}';
export const MAX_IMAGE_BASENAME_LENGTH = 120;

const ALLOWED_SAVE_DIR_TOKENS = new Set([
  'filename',
  'workspaceFolder',
  'year',
  'month',
  'day',
]);

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"|?*\\]/;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
const KNOWN_IMAGE_EXT_SUFFIX_RE = /\.(?:png|jpe?g|gif|svg|webp|avif|bmp|ico)$/i;
const TOKEN_RE = /\$\{([^}]*)\}/g;
const SEQ_TOKEN_RE = /\$\{seq(?::([^}]*))?\}/;

export interface ImageSaveDirectoryContext {
  docUri: string;
  workspaceRootUri?: string;
  date?: Date;
}

export interface ImageSaveDirectoryResult {
  relativeDir: string;
  resolvedDir: string;
  fellBack: boolean;
  reason?: string;
}

export interface ImageTemplateResolution {
  template: string;
  fellBack: boolean;
  reason?: string;
}

export interface ImageFilenameContext {
  docname?: string;
  name?: string;
  date?: Date;
}

export interface IsSafeImagePathOptions {
  allowedRootPath?: string;
  docDirPath?: string;
}

function posixNormalize(rawPath: string): string {
  const input = rawPath.replace(/\\/g, '/');
  const isAbsolute = input.startsWith('/');
  const trailingSlash = input.length > 1 && input.endsWith('/');
  const parts = input.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else if (!isAbsolute) {
        resolved.push('..');
      }
      continue;
    }
    resolved.push(part);
  }
  let out = resolved.join('/');
  if (trailingSlash && out) {
    out += '/';
  }
  if (isAbsolute) {
    return `/${out}`;
  }
  return out || '.';
}

function posixJoin(...segments: string[]): string {
  const filtered = segments.filter((s) => s.length > 0);
  if (filtered.length === 0) {
    return '.';
  }
  return posixNormalize(filtered.join('/'));
}

function posixDirname(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  if (!normalized) {
    return '.';
  }
  let end = normalized.length;
  while (end > 1 && normalized[end - 1] === '/') {
    end -= 1;
  }
  const idx = normalized.lastIndexOf('/', end - 1);
  if (idx === -1) {
    return '.';
  }
  if (idx === 0) {
    return '/';
  }
  return normalized.slice(0, idx);
}

function posixBasename(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  let end = normalized.length;
  while (end > 1 && normalized[end - 1] === '/') {
    end -= 1;
  }
  const idx = normalized.lastIndexOf('/', end - 1);
  return normalized.slice(idx + 1, end);
}

function posixRelative(from: string, to: string): string {
  const normFrom = normalizePosix(from);
  const normTo = normalizePosix(to);
  if (normFrom === normTo) {
    return '';
  }
  const fromParts = normFrom === '/' ? [] : normFrom.replace(/^\/+/, '').split('/');
  const toParts = normTo === '/' ? [] : normTo.replace(/^\/+/, '').split('/');
  let common = 0;
  const maxCommon = Math.min(fromParts.length, toParts.length);
  while (common < maxCommon && fromParts[common] === toParts[common]) {
    common += 1;
  }
  const ups = fromParts.slice(common).map(() => '..');
  const downs = toParts.slice(common);
  return [...ups, ...downs].join('/');
}

export function normalizePosix(p: string): string {
  const normalized = posixNormalize(p);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function isPosixPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizePosix(targetPath);
  const normRoot = normalizePosix(rootPath);
  if (normRoot === '/') {
    return normTarget.startsWith('/');
  }
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function extractUriPath(uriOrPath: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uriOrPath)) {
    const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(uriOrPath);
    if (match) {
      let raw = match[1] || '/';
      try {
        raw = decodeURIComponent(raw);
      } catch {
        // Keep raw URI path when percent-encoding is malformed.
      }
      return normalizePosix(raw);
    }
  }
  return normalizePosix(uriOrPath);
}

function isStrictDescendant(targetPath: string, rootPath: string): boolean {
  const normRoot = normalizePosix(rootPath);
  const normTarget = normalizePosix(targetPath);
  if (normRoot === '/') {
    return normTarget.startsWith('/') && normTarget.length > 1;
  }
  return normTarget.startsWith(`${normRoot}/`);
}

function isInvalidPathSegment(seg: string, allowDotDot = false, allowDot = false): boolean {
  if (!seg) {
    return true;
  }
  if (seg === '..') {
    return !allowDotDot;
  }
  if (seg === '.') {
    return !allowDot;
  }
  if (CONTROL_CHAR_RE.test(seg) || WINDOWS_FORBIDDEN_CHAR_RE.test(seg)) {
    return true;
  }
  if (seg.startsWith('.')) {
    // Rejects dotfiles (`.png`, `.env.png`) and `.git` (case-insensitive).
    return true;
  }
  if (seg.endsWith('.') || seg.endsWith(' ')) {
    return true;
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
    return true;
  }
  return false;
}

function formatDateParts(date: Date): {
  year: string;
  month: string;
  day: string;
  date: string;
  time: string;
  timestamp: string;
} {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const dateStr = `${year}${month}${day}`;
  const timeStr = `${hours}${minutes}${seconds}`;
  return {
    year,
    month,
    day,
    date: dateStr,
    time: timeStr,
    timestamp: `${dateStr}-${timeStr}`,
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampSequenceWidth(rawSpec: string | undefined): number {
  if (rawSpec === undefined || rawSpec.trim() === '') {
    return 4;
  }
  if (!/^-?\d+$/.test(rawSpec.trim())) {
    return 4;
  }
  const parsed = parseInt(rawSpec.trim(), 10);
  if (!Number.isFinite(parsed)) {
    return 4;
  }
  return Math.min(8, Math.max(1, parsed));
}

function hasUnbalancedTemplateBraces(template: string): boolean {
  const stripped = template.replace(TOKEN_RE, '');
  return stripped.includes('${') || stripped.includes('}');
}

/** Check whether a decoded image path has an allowed image extension (reject dotfiles like `.png`). */
export function hasAllowedDisplayImageExtension(decodedPath: string): boolean {
  const base = decodedPath.split(/[\\/]/).pop() ?? decodedPath;
  const extMatch = /[^.]\.[a-z0-9]+$/i.exec(base);
  if (!extMatch) {
    return false;
  }
  const dotIdx = base.lastIndexOf('.');
  return dotIdx > 0 && ALLOWED_IMAGE_EXTENSIONS.has(base.slice(dotIdx).toLowerCase());
}

/** Sanitize a single path segment (docname, image name, or template base name). */
export function sanitizeImageSegment(
  raw: unknown,
  fallback = 'image',
  maxLength = MAX_IMAGE_BASENAME_LENGTH,
): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const limit = Math.max(1, Math.trunc(Number.isFinite(maxLength) ? maxLength : MAX_IMAGE_BASENAME_LENGTH));
  let cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:"*?<>|]/g, '')
    .replace(/\s+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s-]+/, '')
    .replace(/[.\s]+$/, '');
  if (cleaned.length > limit) {
    cleaned = cleaned.slice(0, limit).replace(/[.\s]+$/, '');
  }
  if (
    !cleaned ||
    cleaned.startsWith('.') ||
    WINDOWS_RESERVED_DEVICE_RE.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

/** Build a document-relative POSIX path from a document directory to a target file path. */
export function buildDocumentRelativeImagePath(
  docDirPath: string,
  targetFilePath: string,
): string {
  return posixRelative(normalizePosix(docDirPath), normalizePosix(targetFilePath));
}

/** Validate and resolve `md-wysiwyg-editor.image.saveDirectory` safely within allowed root. */
export function resolveImageSaveDirectory(
  rawTemplate: unknown,
  ctx: ImageSaveDirectoryContext,
): ImageSaveDirectoryResult {
  const docPath = extractUriPath(ctx.docUri);
  const docDir = normalizePosix(posixDirname(docPath));
  const fallbackResult = (reason: string): ImageSaveDirectoryResult => ({
    relativeDir: DEFAULT_IMAGE_SAVE_DIRECTORY,
    resolvedDir: posixJoin(docDir, DEFAULT_IMAGE_SAVE_DIRECTORY),
    fellBack: true,
    reason,
  });

  if (typeof rawTemplate !== 'string') {
    return fallbackResult('non_string');
  }
  const trimmed = rawTemplate.trim();
  if (!trimmed) {
    return fallbackResult('empty');
  }
  if (rawTemplate !== trimmed) {
    return fallbackResult('leading_or_trailing_whitespace');
  }
  if (
    CONTROL_CHAR_RE.test(trimmed) ||
    WINDOWS_FORBIDDEN_CHAR_RE.test(trimmed) ||
    SCHEME_PREFIX_RE.test(trimmed) ||
    trimmed.startsWith('/')
  ) {
    return fallbackResult('unsafe_syntax');
  }
  if (hasUnbalancedTemplateBraces(trimmed)) {
    return fallbackResult('invalid_token');
  }

  let usesWorkspacePrefix = false;
  for (const match of trimmed.matchAll(TOKEN_RE)) {
    const token = match[1];
    if (!ALLOWED_SAVE_DIR_TOKENS.has(token)) {
      return fallbackResult('unknown_token');
    }
    if (token === 'workspaceFolder') {
      if (match.index !== 0) {
        return fallbackResult('workspace_token_position');
      }
      usesWorkspacePrefix = true;
    }
  }

  const dateParts = formatDateParts(ctx.date ?? new Date());
  const rawDocName = posixBasename(docPath).replace(/\.md$/i, '');
  const docname = sanitizeImageSegment(rawDocName, 'document', MAX_IMAGE_BASENAME_LENGTH);
  const wsRootPath = ctx.workspaceRootUri ? extractUriPath(ctx.workspaceRootUri) : undefined;
  const allowedRoot = wsRootPath ?? docDir;

  let baseDir = docDir;
  let relativeTemplate = trimmed;
  if (usesWorkspacePrefix) {
    if (trimmed === '${workspaceFolder}') {
      return fallbackResult('root_itself');
    }
    if (!trimmed.startsWith('${workspaceFolder}/')) {
      return fallbackResult('workspace_token_syntax');
    }
    baseDir = wsRootPath ?? docDir;
    relativeTemplate = trimmed.slice('${workspaceFolder}/'.length);
  }

  const expanded = relativeTemplate.replace(TOKEN_RE, (_m, token: string) => {
    switch (token) {
      case 'filename':
        return docname;
      case 'year':
        return dateParts.year;
      case 'month':
        return dateParts.month;
      case 'day':
        return dateParts.day;
      default:
        return '';
    }
  });

  if (!expanded || expanded.startsWith('/') || expanded.endsWith('/')) {
    return fallbackResult('empty_segment');
  }
  const segments = expanded.split('/');
  if (segments.some((seg) => isInvalidPathSegment(seg))) {
    return fallbackResult('invalid_segment');
  }

  const resolvedDir = normalizePosix(posixJoin(baseDir, expanded));
  if (!isStrictDescendant(resolvedDir, allowedRoot)) {
    return fallbackResult('outside_root');
  }
  const relativeDir = buildDocumentRelativeImagePath(docDir, resolvedDir);
  if (!relativeDir || relativeDir === '.') {
    return fallbackResult('root_itself');
  }
  return {
    relativeDir,
    resolvedDir,
    fellBack: false,
  };
}

/** Validate `md-wysiwyg-editor.image.fileNameTemplate` and fall back to default if unsafe. */
export function resolveImageFileNameTemplate(rawTemplate: unknown): ImageTemplateResolution {
  const fallback = (reason: string): ImageTemplateResolution => ({
    template: DEFAULT_IMAGE_FILENAME_TEMPLATE,
    fellBack: true,
    reason,
  });

  if (typeof rawTemplate !== 'string') {
    return fallback('non_string');
  }
  const trimmed = rawTemplate.trim();
  if (!trimmed) {
    return fallback('empty');
  }
  if (
    CONTROL_CHAR_RE.test(trimmed) ||
    WINDOWS_FORBIDDEN_CHAR_RE.test(trimmed) ||
    /[\\/]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith(' ') ||
    WINDOWS_RESERVED_DEVICE_RE.test(trimmed)
  ) {
    return fallback('unsafe_syntax');
  }
  if (hasUnbalancedTemplateBraces(trimmed)) {
    return fallback('invalid_token');
  }

  for (const match of trimmed.matchAll(TOKEN_RE)) {
    const token = match[1];
    if (
      token === 'seq' ||
      token.startsWith('seq:') ||
      token === 'date' ||
      token === 'time' ||
      token === 'timestamp' ||
      token === 'docname' ||
      token === 'name'
    ) {
      continue;
    }
    return fallback('unknown_token');
  }

  return { template: trimmed, fellBack: false };
}

/** Check whether a template contains a `${seq}` / `${seq:N}` token. */
export function templateHasSequenceToken(template: string): boolean {
  return SEQ_TOKEN_RE.test(template);
}

/** Validate user input for `image.promptForFilename` rename dialog. */
export function validateImageRenameInput(input: string): string | undefined {
  if (typeof input !== 'string' || input.trim().length === 0) {
    return 'Filename cannot be empty.';
  }
  if (input.length > MAX_IMAGE_BASENAME_LENGTH) {
    return `Filename must be ${MAX_IMAGE_BASENAME_LENGTH} characters or fewer.`;
  }
  if (CONTROL_CHAR_RE.test(input) || /[<>:"/\\|?*]/.test(input)) {
    return 'Filename contains invalid characters.';
  }
  if (input !== input.trim() || input.endsWith('.')) {
    return 'Filename cannot start or end with whitespace, or end with a dot.';
  }
  if (input.startsWith('.')) {
    return 'Filename cannot start with a dot.';
  }
  if (input.includes('..')) {
    return 'Filename cannot contain "..".';
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(input)) {
    return 'Filename is a reserved Windows device name.';
  }
  return undefined;
}

/** Ensure uniqueness by appending `-2`, `-3`, ... before the locked extension. */
export function resolveUniqueImageFilename(
  baseName: string,
  extension: string,
  existingNames: readonly string[],
): string {
  const ext = extension.replace(/^\./, '').toLowerCase();
  const safeBase = sanitizeImageSegment(baseName, 'image', MAX_IMAGE_BASENAME_LENGTH);
  const existing = new Set(existingNames.map((n) => n.toLowerCase()));
  const first = `${safeBase}.${ext}`;
  if (!existing.has(first.toLowerCase())) {
    return first;
  }
  for (let suffix = 2; ; suffix += 1) {
    const suffixText = `-${suffix}`;
    const trimmedBase = safeBase.slice(0, Math.max(1, MAX_IMAGE_BASENAME_LENGTH - suffixText.length));
    const candidate = `${trimmedBase}${suffixText}.${ext}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
}

const IMAGE_FILENAME_PATTERN = /^image-(\d{4,})\.[a-z0-9]+$/i;

function normalizeTemplateLiteral(literal: string, isStart: boolean, isEnd: boolean): string {
  // Align whitespace and repeated-dot collapsing with sanitizeImageSegment while
  // keeping regex metacharacters intact so callers can escape them literally.
  let out = literal.replace(/\s+/g, '-').replace(/\.{2,}/g, '.');
  if (isStart) {
    out = out.replace(/^[.-]+/, '');
  }
  if (isEnd) {
    out = out.replace(/\.+$/, '');
  }
  return out;
}

function buildTemplateSegmentPattern(segment: string, isStart: boolean, isEnd: boolean): string {
  let out = '';
  let lastIndex = 0;
  let lastKind: 'none' | 'wildcard' | 'digits' | 'other' = 'none';
  const matches = [...segment.matchAll(TOKEN_RE)];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const idx = match.index ?? 0;
    const rawLiteral = segment.slice(lastIndex, idx);
    if (rawLiteral) {
      const lit = normalizeTemplateLiteral(rawLiteral, isStart && lastIndex === 0, false);
      if (lit) {
        out += escapeRegExp(lit);
        lastKind = 'other';
      }
    }
    const token = match[1];
    if (token === 'date') {
      out += '\\d{8}';
      lastKind = 'other';
    } else if (token === 'time') {
      out += '\\d{6}';
      lastKind = 'other';
    } else if (token === 'timestamp') {
      out += '\\d{8}-\\d{6}';
      lastKind = 'other';
    } else if (token === 'seq' || token.startsWith('seq:')) {
      if (lastKind !== 'digits') {
        out += '\\d+';
        lastKind = 'digits';
      }
    } else if (token === 'docname' || token === 'name') {
      // Collapse adjacent wildcard tokens to avoid quadratic backtracking in V8.
      if (lastKind !== 'wildcard') {
        out += '[^/\\\\]+?';
        lastKind = 'wildcard';
      }
    } else {
      out += escapeRegExp(match[0]);
      lastKind = 'other';
    }
    lastIndex = idx + match[0].length;
  }
  const trailing = segment.slice(lastIndex);
  if (trailing) {
    const lit = normalizeTemplateLiteral(trailing, isStart && lastIndex === 0, isEnd);
    if (lit) {
      out += escapeRegExp(lit);
    }
  }
  return out;
}

function buildSequenceRegex(template?: string): RegExp | null {
  if (!template || template === DEFAULT_IMAGE_FILENAME_TEMPLATE) {
    return IMAGE_FILENAME_PATTERN;
  }
  const seqMatch = SEQ_TOKEN_RE.exec(template);
  if (!seqMatch || seqMatch.index === undefined) {
    return null;
  }
  const prefix = template.slice(0, seqMatch.index);
  const suffix = template.slice(seqMatch.index + seqMatch[0].length);
  const pattern = `^${buildTemplateSegmentPattern(prefix, true, false)}(\\d+)${buildTemplateSegmentPattern(suffix, false, true)}\\.[a-z0-9]+$`;
  return new RegExp(pattern, 'i');
}

/** Compute next image sequence from existing filenames in the target image directory. */
export function getNextImageSequence(filenames: string[], template?: string): number {
  const regex = buildSequenceRegex(template);
  if (!regex) {
    return 1;
  }
  let max = 0;
  for (const name of filenames) {
    const base = name.split(/[\\/]/).pop() ?? name;
    const match = regex.exec(base);
    if (match) {
      const value = parseInt(match[1], 10);
      if (Number.isFinite(value) && value > max) {
        max = value;
      }
    }
  }
  return max + 1;
}

/** Format image filename using default template (`image-NNNN.ext`). */
export function formatImageFilename(sequence: number, extension: string): string {
  const seq = Math.max(1, sequence);
  const ext = extension.replace(/^\./, '').toLowerCase();
  return `image-${String(seq).padStart(4, '0')}.${ext}`;
}

/** Format image filename from a template with fixed tokens and locked MIME extension. */
export function formatImageFilenameFromTemplate(
  template: string,
  sequence: number,
  extension: string,
  ctx?: ImageFilenameContext,
): string {
  const seq = Math.max(1, Math.trunc(Number.isFinite(sequence) ? sequence : 1));
  const ext = extension.replace(/^\./, '').toLowerCase() || 'png';
  const dateParts = formatDateParts(ctx?.date ?? new Date());
  const docname = sanitizeImageSegment(ctx?.docname, 'document', MAX_IMAGE_BASENAME_LENGTH);
  const rawName = typeof ctx?.name === 'string'
    ? ctx.name.replace(KNOWN_IMAGE_EXT_SUFFIX_RE, '')
    : undefined;
  const name = sanitizeImageSegment(rawName, 'image', MAX_IMAGE_BASENAME_LENGTH);

  const expanded = template.replace(TOKEN_RE, (_m, token: string) => {
    if (token === 'seq') {
      return String(seq).padStart(4, '0');
    }
    if (token.startsWith('seq:')) {
      const width = clampSequenceWidth(token.slice(4));
      return String(seq).padStart(width, '0');
    }
    switch (token) {
      case 'date':
        return dateParts.date;
      case 'time':
        return dateParts.time;
      case 'timestamp':
        return dateParts.timestamp;
      case 'docname':
        return docname;
      case 'name':
        return name;
      default:
        return '';
    }
  });

  const base = sanitizeImageSegment(expanded, 'image', MAX_IMAGE_BASENAME_LENGTH);
  return `${base}.${ext}`;
}

/** Map MIME type to file extension. */
export function mimeToExtension(mime: string): string | undefined {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/webp': 'webp',
  };
  return map[mime.toLowerCase()];
}

const MAX_PERCENT_DECODE_PASSES = 10;

function decodeAndCheckPercentEncoding(raw: string): string | null {
  if (!raw.includes('%')) {
    return raw;
  }
  let prev = raw;
  let firstDecoded = '';
  let settled = false;
  for (let pass = 0; pass < MAX_PERCENT_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(prev);
    } catch {
      return null;
    }
    if (pass === 0) {
      firstDecoded = next;
    }
    if (CONTROL_CHAR_RE.test(next) || next.includes('\\')) {
      return null;
    }
    // Reject percent-encoded slashes changing segment boundaries.
    const prevSegs = prev.split('/');
    const nextSegs = next.split('/');
    if (nextSegs.length !== prevSegs.length) {
      return null;
    }
    for (let i = 0; i < nextSegs.length; i += 1) {
      // Only inspect segments altered by decoding so a literal leading `..`
      // (validated later against allowedRoot) is not falsely rejected.
      if (nextSegs[i] !== prevSegs[i] && isInvalidPathSegment(nextSegs[i], false, false)) {
        return null;
      }
    }
    if (next === prev || !/%[0-9a-f]{2}/i.test(next)) {
      settled = true;
      break;
    }
    prev = next;
  }
  // Never return firstDecoded while undecoded percent-encoding layers remain.
  return settled ? firstDecoded : null;
}

/**
 * Validate an image path.
 * - Without `options`: backward-compatible `img/`-only mode.
 * - With `options`: allows relative paths (including `../` that stay strictly inside `allowedRootPath`).
 */
export function isSafeImagePath(
  mdUri: string,
  imageRelativePath: string,
  options?: IsSafeImagePathOptions,
): boolean {
  if (!imageRelativePath || mdUri.startsWith('untitled:')) {
    return false;
  }
  if (
    CONTROL_CHAR_RE.test(imageRelativePath) ||
    imageRelativePath.includes('\\') ||
    imageRelativePath.startsWith('/') ||
    SCHEME_PREFIX_RE.test(imageRelativePath)
  ) {
    return false;
  }

  const decoded = decodeAndCheckPercentEncoding(imageRelativePath);
  if (decoded === null) {
    return false;
  }
  if (decoded.startsWith('/') || SCHEME_PREFIX_RE.test(decoded)) {
    return false;
  }

  if (!options) {
    if (imageRelativePath.includes('..') || decoded.includes('..')) {
      return false;
    }
    if (!imageRelativePath.startsWith('img/') || !decoded.startsWith('img/')) {
      return false;
    }
    const segments = decoded.split('/');
    if (segments.some((seg) => isInvalidPathSegment(seg))) {
      return false;
    }
    return hasAllowedDisplayImageExtension(decoded);
  }

  if (!options.allowedRootPath || !options.docDirPath) {
    return false;
  }
  const segments = decoded.split('/');
  if (segments.some((seg) => isInvalidPathSegment(seg, true, true))) {
    return false;
  }
  if (!hasAllowedDisplayImageExtension(decoded)) {
    return false;
  }
  const normRoot = normalizePosix(options.allowedRootPath);
  const normDocDir = normalizePosix(options.docDirPath);
  const normTarget = normalizePosix(posixJoin(normDocDir, decoded));
  if (!isStrictDescendant(normTarget, normRoot)) {
    return false;
  }
  const targetSegments = normTarget.split('/').slice(1);
  if (targetSegments.some((seg) => isInvalidPathSegment(seg))) {
    return false;
  }
  return true;
}

