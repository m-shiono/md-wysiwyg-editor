const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'em',
  'b',
  'i',
  'u',
  'del',
  's',
  'a',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'code',
  'pre',
  'blockquote',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'img',
  'input',
  'span',
  'div',
  'hr',
  'svg',
  'g',
  'path',
  'text',
  'rect',
  'circle',
  'line',
  'polygon',
  'polyline',
  'defs',
  'marker',
]);

const ALLOWED_ATTR = new Set([
  'href',
  'target',
  'rel',
  'src',
  'alt',
  'title',
  'type',
  'checked',
  'disabled',
  'colspan',
  'rowspan',
  'width',
  'height',
  'viewbox',
  'xmlns',
  'fill',
  'stroke',
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'points',
  'transform',
  'align',
  'data-align',
  'aria-hidden',
]);

const BOOLEAN_ATTR = new Set(['checked', 'disabled']);
const URI_ATTR = new Set(['href', 'src']);

/** CSP-safe rich markup (KaTeX, highlight.js) — not allowed on img/a where class can widen attack surface. */
const CLASS_ALLOWED_TAGS = new Set(['span', 'code', 'pre', 'div', 'p']);

interface SanitizePolicy {
  allowedTags: Set<string>;
  allowedAttr: Set<string>;
  booleanAttr: Set<string>;
  uriAttr: Set<string>;
  classAllowedTags: Set<string>;
  stripStyleAndIframe?: boolean;
}

const DEFAULT_POLICY: SanitizePolicy = {
  allowedTags: ALLOWED_TAGS,
  allowedAttr: ALLOWED_ATTR,
  booleanAttr: BOOLEAN_ATTR,
  uriAttr: URI_ATTR,
  classAllowedTags: CLASS_ALLOWED_TAGS,
};

const EXPORT_POLICY: SanitizePolicy = {
  allowedTags: new Set([
    ...ALLOWED_TAGS,
    'section',
    'details',
    'summary',
    'sup',
    'sub',
    'kbd',
    'mark',
    'ins',
    'dl',
    'dt',
    'dd',
    'abbr',
    'cite',
    'q',
    'samp',
    'var',
    'small',
    'time',
    'figure',
    'figcaption',
    'caption',
    'colgroup',
    'col',
    'tfoot',
    'wbr',
    'rp',
    'rt',
    'ruby',
    'bdi',
    'bdo',
  ]),
  allowedAttr: new Set([
    ...ALLOWED_ATTR,
    'id',
    'name',
    'open',
    'start',
    'reversed',
    'datetime',
    'cite',
    'lang',
    'dir',
    'role',
    'scope',
    'headers',
    'aria-label',
    'aria-labelledby',
    'aria-describedby',
    'data-footnote-ref',
    'data-footnote-backref',
    'data-footnotes',
  ]),
  booleanAttr: new Set([
    ...BOOLEAN_ATTR,
    'open',
    'reversed',
    'data-footnote-ref',
    'data-footnote-backref',
    'data-footnotes',
  ]),
  uriAttr: new Set(['href', 'src', 'cite']),
  classAllowedTags: new Set([
    ...CLASS_ALLOWED_TAGS,
    'ul',
    'ol',
    'li',
    'section',
    'a',
    'sup',
    'table',
    'th',
    'td',
    'blockquote',
    'details',
    'summary',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'figure',
    'figcaption',
    'svg',
  ]),
  stripStyleAndIframe: true,
};

/** Escape plain text or attribute values for safe HTML interpolation. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ALLOWED_URI_SCHEMES = new Set([
  'http',
  'https',
  'mailto',
  'tel',
  'vscode-webview',
  'vscode-webview-resource',
  'vscode-resource',
]);
const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico|x-icon);/;
const TAG_HEAD_RE = /<\s*(\/?)\s*([a-zA-Z][\w:-]*)(?=[\s/>]|$)/y;

/** Check whether a URI attribute value uses a disallowed dangerous scheme. */
export function isDangerousUri(value: string): boolean {
  const decoded = value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&sol;/gi, '/')
    .replace(/&bsol;/gi, '\\')
    .replace(/&amp;/gi, '&')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0020]+/g, '')
    .toLowerCase();

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/.exec(decoded);
  if (!schemeMatch) {
    return false;
  }
  const scheme = schemeMatch[1];
  if (ALLOWED_URI_SCHEMES.has(scheme)) {
    return false;
  }
  if (scheme === 'data' && SAFE_DATA_IMAGE_URI_RE.test(decoded)) {
    return false;
  }
  return true;
}

/**
 * Decode common HTML entities into plain text.
 * Decodes `&amp;` last to prevent double-unescaping (e.g. `&amp;lt;` -> `&lt;`).
 */
export function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Strip HTML tags and decode common HTML entities into plain text.
 */
export function stripHtmlTagsToText(html: string): string {
  // No tag can end after the last `>`; leaving the tail out keeps `<<<<…` linear.
  const end = html.lastIndexOf('>') + 1;
  const text = html.slice(0, end).replace(/<[^>]+>/g, '') + html.slice(end);
  return decodeBasicHtmlEntities(text.replace(/&nbsp;/g, ' '));
}

const SAFE_FONT_SUFFIX_RE = /^\/?[A-Za-z0-9._-]+\.(?:woff2?|ttf|otf)$/i;
const SAFE_CSS_URL_TOKEN_RE = /^\s*(?:"([^"\\()\r\n]*)"|'([^'\\()\r\n]*)'|([^\s"'\\()\r\n]*))\s*$/;
const SAFE_FRAGMENT_URL_RE = /^#[^\s"'()\\;{}/*]+$/;
const SAFE_DATA_CSS_URL_RE =
  /^data:(?:image\/(?:png|jpe?g|gif|webp)|font\/[a-z0-9.+-]+|application\/(?:x-)?font[a-z0-9.+-]*);(?:charset=[a-z0-9._-]+;)?base64,[A-Za-z0-9+/=%_-]+$/i;
const CSS_LETTER_ESCAPE_RE = /\\\\|\\([0-9a-fA-F]{1,6})\s?|\\([g-zG-Z])/g;
const CSS_IMAGE_SET_HEAD_RE =
  /(?:(?:\\0*2d\s?|\\-|-)webkit(?:\\0*2d\s?|\\-|-))?image(?:\\0*2d\s?|\\-|-)set\s*\(/gi;
const CSS_MOZ_BINDING_RE = /(?:\\0*2d\s?|\\-|-)moz(?:\\0*2d\s?|\\-|-)binding\s*:/gi;
const CSS_SRC_HEAD_RE = /(?<![a-z0-9_-])src\s*\(/gi;
const CSS_URL_HEAD_RE = /url\s*\(/gi;

export interface SanitizeCssOptions {
  allowDataImagesAndFonts?: boolean;
  allowedUrlPrefix?: string;
}

function isAllowedCssUrl(rawUrl: string, options?: SanitizeCssOptions): boolean {
  const m = SAFE_CSS_URL_TOKEN_RE.exec(rawUrl);
  if (!m) {
    return false;
  }
  const trimmed = (m[1] ?? m[2] ?? m[3] ?? '').trim();
  if (!trimmed || SAFE_FRAGMENT_URL_RE.test(trimmed)) {
    return true;
  }
  if (options?.allowDataImagesAndFonts && SAFE_DATA_CSS_URL_RE.test(trimmed)) {
    return true;
  }
  const allowedUrlPrefix = options?.allowedUrlPrefix;
  if (allowedUrlPrefix && trimmed.startsWith(allowedUrlPrefix)) {
    const suffix = trimmed.slice(allowedUrlPrefix.length);
    if (
      !suffix.includes('..') &&
      !suffix.includes('?') &&
      !suffix.includes('#') &&
      !suffix.includes('\\') &&
      SAFE_FONT_SUFFIX_RE.test(suffix)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeCssLetterEscapes(css: string): string {
  return css
    .replace(/\r\n?|\f/g, '\n')
    .replace(CSS_LETTER_ESCAPE_RE, (full, hex?: string, letter?: string) => {
      if (hex !== undefined) {
        const code = parseInt(hex, 16);
        if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
          return String.fromCharCode(code);
        }
        return full;
      }
      if (letter !== undefined) {
        return letter;
      }
      return full;
    });
}

function replaceCssFunctionCalls(
  css: string,
  fnHeadRe: RegExp,
  transform: (full: string, inner: string, closed: boolean) => string,
): string {
  fnHeadRe.lastIndex = 0;
  const out: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = fnHeadRe.exec(css)) !== null) {
    const start = match.index;
    const openEnd = start + match[0].length;
    out.push(css.slice(cursor, start));

    let i = openEnd;
    let depth = 1;
    let quote: string | null = null;
    while (i < css.length && depth > 0) {
      const ch = css[i];
      if (quote !== null) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) {
          break;
        }
      }
      i++;
    }

    const closed = depth === 0;
    const endIdx = closed ? i + 1 : css.length;
    const inner = closed ? css.slice(openEnd, i) : css.slice(openEnd);
    out.push(transform(css.slice(start, endIdx), inner, closed));
    cursor = endIdx;
    fnHeadRe.lastIndex = endIdx;
  }
  out.push(css.slice(cursor));
  return out.join('');
}

/**
 * Strip CSS constructs that can break out of a style tag, execute expressions,
 * or fetch external resources. Runs in strict linear time without unbounded loops.
 */
export function sanitizeCss(css: string, options?: SanitizeCssOptions): string {
  let out = normalizeCssLetterEscapes(css)
    .replace(/<\/style/gi, ' ')
    .replace(/<script/gi, ' ')
    .replace(/@import\b[^;]*;?/gi, ' ')
    .replace(/expression\s*\(/gi, ' ')
    .replace(/javascript\s*:/gi, ' ')
    .replace(/behavior\s*:/gi, ' ')
    .replace(CSS_MOZ_BINDING_RE, ' ');
  out = replaceCssFunctionCalls(out, CSS_IMAGE_SET_HEAD_RE, () => 'none');
  out = replaceCssFunctionCalls(out, CSS_SRC_HEAD_RE, () => 'none');
  out = replaceCssFunctionCalls(out, CSS_URL_HEAD_RE, (full, inner, closed) =>
    closed && isAllowedCssUrl(inner, options) ? full : 'none',
  );
  return out;
}

function stripTagBlockLinear(html: string, tagName: string, replacement = ''): string {
  const openHeadRe = new RegExp(`<\\s*${tagName}(?=[\\s/>])`, 'gi');
  const closeHeadRe = new RegExp(`<\\s*\\/\\s*${tagName}(?=[\\s/>])`, 'gi');
  const out: string[] = [];
  let cursor = 0;
  let searchCloseFrom = 0;
  let noMoreClose = false;
  let inUnclosedTag = false;

  const pushSegment = (segment: string): void => {
    if (!segment) {
      return;
    }
    const lastLt = segment.lastIndexOf('<');
    const lastGt = segment.lastIndexOf('>');
    if (lastLt > lastGt) {
      inUnclosedTag = true;
    } else if (lastGt > lastLt) {
      inUnclosedTag = false;
    }
    out.push(segment);
  };

  while (cursor < html.length) {
    openHeadRe.lastIndex = cursor;
    const openMatch = openHeadRe.exec(html);
    if (!openMatch) {
      pushSegment(html.slice(cursor));
      break;
    }
    const openStart = openMatch.index;
    const openGt = html.indexOf('>', openStart + openMatch[0].length);
    pushSegment(html.slice(cursor, openStart));
    // Insert a space when stripping inside an unclosed `<...` prefix so fragments
    // like `<scr<script></script>ipt>` can never fuse into `<script>` at any depth.
    const sep = replacement || (inUnclosedTag ? ' ' : '');
    if (openGt < 0) {
      if (sep) {
        out.push(sep);
      }
      break;
    }
    const openEnd = openGt + 1;

    if (!noMoreClose) {
      closeHeadRe.lastIndex = Math.max(openEnd, searchCloseFrom);
      const closeMatch = closeHeadRe.exec(html);
      if (closeMatch) {
        const closeGt = html.indexOf('>', closeMatch.index + closeMatch[0].length);
        if (closeGt >= 0) {
          if (sep) {
            out.push(sep);
          }
          cursor = closeGt + 1;
          searchCloseFrom = cursor;
          continue;
        }
      }
      noMoreClose = true;
    }
    if (sep) {
      out.push(sep);
    }
    cursor = openEnd;
  }

  return out.join('');
}

function stripDangerousBlocks(html: string, stripStyleAndIframe?: boolean): string {
  let result = html;
  for (let pass = 0; pass < 3; pass++) {
    const sep = pass === 0 ? '' : ' ';
    const prev = result;
    result = stripTagBlockLinear(result, 'script', sep);
    if (stripStyleAndIframe) {
      result = stripTagBlockLinear(result, 'style', sep);
      result = stripTagBlockLinear(result, 'iframe', sep);
    }
    if (result === prev) {
      break;
    }
  }
  return result;
}

/**
 * Parse the raw attribute string of an opening tag character-by-character so
 * quotes inside unquoted attribute values (e.g. `title=a"b onerror=alert(1)`)
 * are handled safely per HTML5 tokenization rules.
 */
function sanitizeTagAttributes(
  tagName: string,
  rawAttrs: string,
  policy: SanitizePolicy,
): { attrs: string; selfClosing: boolean } {
  const out: string[] = [];
  let selfClosing = false;
  let i = 0;
  const len = rawAttrs.length;

  while (i < len) {
    // Skip whitespace before attribute name or trailing self-closing slash
    while (i < len && /\s/.test(rawAttrs[i])) {
      i++;
    }
    if (i >= len) {
      break;
    }
    if (rawAttrs[i] === '/') {
      let j = i + 1;
      while (j < len && /\s/.test(rawAttrs[j])) {
        j++;
      }
      if (j >= len) {
        selfClosing = true;
        break;
      }
      i++;
      continue;
    }

    // Read attribute name
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(rawAttrs[i])) {
      i++;
    }
    const rawName = rawAttrs.slice(nameStart, i);
    if (!rawName) {
      i++;
      continue;
    }

    // Skip whitespace after attribute name
    while (i < len && /\s/.test(rawAttrs[i])) {
      i++;
    }

    let hasValue = false;
    let value = '';
    if (i < len && rawAttrs[i] === '=') {
      hasValue = true;
      i++;
      while (i < len && /\s/.test(rawAttrs[i])) {
        i++;
      }
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i++];
        const valStart = i;
        while (i < len && rawAttrs[i] !== quote) {
          i++;
        }
        value = rawAttrs.slice(valStart, i);
        if (i < len) {
          i++; // consume closing quote
        }
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(rawAttrs[i])) {
          i++;
        }
        value = rawAttrs.slice(valStart, i);
      }
    }

    const attrName = rawName.toLowerCase();
    if (!hasValue) {
      if (policy.booleanAttr.has(attrName)) {
        out.push(` ${attrName}`);
      }
      continue;
    }
    if (attrName === 'class') {
      if (!policy.classAllowedTags.has(tagName)) {
        continue;
      }
    } else if (!policy.allowedAttr.has(attrName)) {
      continue;
    }
    if (policy.uriAttr.has(attrName) && isDangerousUri(value)) {
      continue;
    }
    const outName =
      attrName === 'viewbox'
        ? 'viewBox'
        : attrName === 'preserveaspectratio'
          ? 'preserveAspectRatio'
          : attrName;
    const escapedValue = value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    out.push(` ${outName}="${escapedValue}"`);
  }

  return { attrs: out.join(''), selfClosing };
}

function findTagEnd(html: string, startIndex: number): number {
  let i = startIndex;
  const len = html.length;
  let state: 'attr' | 'afterEq' | 'quote' | 'unquoted' = 'attr';
  let quoteChar = '';

  while (i < len) {
    const ch = html[i];
    if (state === 'quote') {
      if (ch === quoteChar) {
        state = 'attr';
      }
    } else if (state === 'unquoted') {
      if (ch === '>') {
        return i;
      }
      if (/\s/.test(ch)) {
        state = 'attr';
      }
    } else if (state === 'afterEq') {
      if (ch === '>') {
        return i;
      }
      if (ch === '"' || ch === "'") {
        quoteChar = ch;
        state = 'quote';
      } else if (!/\s/.test(ch)) {
        state = 'unquoted';
      }
    } else {
      if (ch === '>') {
        return i;
      }
      if (ch === '=') {
        state = 'afterEq';
      }
    }
    i++;
  }
  return -1;
}

function sanitizeWithPolicy(html: string, policy: SanitizePolicy): string {
  const stripped = stripDangerousBlocks(html, policy.stripStyleAndIframe);
  const lastGt = stripped.lastIndexOf('>');
  const out: string[] = [];
  let inUnclosedTag = false;
  let i = 0;
  const len = stripped.length;
  // Next comment closer at or after the scan position (len = none). Cached so that
  // many `<!--` openers cannot rescan the rest of the document each time.
  let nextStd = -1;
  let nextBang = -1;
  const findFrom = (needle: string, from: number): number => {
    const at = stripped.indexOf(needle, from);
    return at < 0 ? len : at;
  };

  const pushText = (segment: string): void => {
    if (!segment) {
      return;
    }
    const lastLtPos = segment.lastIndexOf('<');
    const lastGtPos = segment.lastIndexOf('>');
    if (lastLtPos > lastGtPos) {
      inUnclosedTag = true;
    } else if (lastGtPos > lastLtPos) {
      inUnclosedTag = false;
    }
    out.push(segment);
  };

  while (i < len) {
    const lt = stripped.indexOf('<', i);
    if (lt < 0) {
      pushText(stripped.slice(i));
      break;
    }
    if (lt > i) {
      pushText(stripped.slice(i, lt));
    }

    // Handle HTML5 comments safely (including short <!--> / <!---> and --!> closers)
    if (stripped.startsWith('<!--', lt)) {
      if (stripped[lt + 4] === '>') {
        out.push(stripped.slice(lt, lt + 5));
        i = lt + 5;
        continue;
      }
      if (stripped.startsWith('->', lt + 4)) {
        out.push(stripped.slice(lt, lt + 6));
        i = lt + 6;
        continue;
      }
      if (nextStd < lt + 4) {
        nextStd = findFrom('-->', lt + 4);
      }
      if (nextBang < lt + 4) {
        nextBang = findFrom('--!>', lt + 4);
      }
      const commentEnd = Math.min(nextStd, nextBang);
      const endLen = commentEnd === nextStd ? 3 : 4;
      if (commentEnd === len) {
        pushText('&lt;!--');
        i = lt + 4;
        continue;
      }
      out.push(stripped.slice(lt, commentEnd + endLen));
      i = commentEnd + endLen;
      continue;
    }

    TAG_HEAD_RE.lastIndex = lt;
    const headMatch = TAG_HEAD_RE.exec(stripped);
    if (!headMatch) {
      const nextCh = stripped[lt + 1];
      // A browser opens a tag on `<` + ASCII letter even when the name has characters
      // TAG_HEAD_RE rejects (`<a.x onclick=…>`), so such a `<` must not stay literal.
      pushText(nextCh !== undefined && /[A-Za-z!?/]/.test(nextCh) ? '&lt;' : '<');
      i = lt + 1;
      continue;
    }

    const isClose = headMatch[1] === '/';
    const name = headMatch[2].toLowerCase();
    const afterName = lt + headMatch[0].length;
    const gt = afterName <= lastGt ? findTagEnd(stripped, afterName) : -1;

    if (gt < 0) {
      // Never abort sanitization of the remainder on unclosed quotes/tags
      pushText('&lt;');
      i = lt + 1;
      continue;
    }

    if (!policy.allowedTags.has(name)) {
      // Break fusion like `<scr<foo>ipt>` -> `&lt;scr ipt>` and keep sanitizer idempotent.
      if (inUnclosedTag) {
        for (let idx = out.length - 1; idx >= 0; idx--) {
          const ltIdx = out[idx].lastIndexOf('<');
          if (ltIdx >= 0) {
            out[idx] = `${out[idx].slice(0, ltIdx)}&lt;${out[idx].slice(ltIdx + 1)}`;
            break;
          }
        }
        inUnclosedTag = false;
        out.push(' ');
      }
      i = gt + 1;
      continue;
    }

    const outTagName = name === 'foreignobject' ? 'foreignObject' : name;
    if (isClose) {
      out.push(`</${outTagName}>`);
      inUnclosedTag = false;
      i = gt + 1;
      continue;
    }

    const rawAttrs = stripped.slice(afterName, gt);
    const { attrs: cleanedAttrs, selfClosing } = sanitizeTagAttributes(name, rawAttrs, policy);
    out.push(`<${outTagName}${cleanedAttrs}${selfClosing ? ' /' : ''}>`);
    inUnclosedTag = false;
    i = gt + 1;
  }

  return out.join('');
}

const TABLE_STRUCTURE_TAGS = ['caption', 'colgroup', 'col', 'tfoot'];
const TABLE_POLICY: SanitizePolicy = {
  allowedTags: new Set([
    ...ALLOWED_TAGS,
    ...TABLE_STRUCTURE_TAGS,
    'font',
    'center',
    'sup',
    'sub',
    'kbd',
    'mark',
    'ins',
    'small',
    'abbr',
    'ruby',
    'rt',
    'rp',
    'wbr',
  ]),
  // `class` and `id` are left out: they would pick up the editor's own styles.
  allowedAttr: new Set([
    ...ALLOWED_ATTR,
    'style',
    'span',
    'valign',
    'bgcolor',
    'color',
    'face',
    'size',
    'border',
    'cellpadding',
    'cellspacing',
    'nowrap',
    'scope',
    'start',
    'reversed',
    'lang',
    'dir',
  ]),
  booleanAttr: new Set([...BOOLEAN_ATTR, 'nowrap', 'reversed']),
  uriAttr: URI_ATTR,
  classAllowedTags: new Set(),
  stripStyleAndIframe: true,
};

/**
 * Sanitize a table that is only displayed. `style` attributes survive here; the
 * Webview applies the allowed declarations through CSSOM (`table-style.ts`).
 */
export function sanitizeTableHtml(html: string): string {
  return sanitizeWithPolicy(html, TABLE_POLICY);
}

/**
 * Sanitize untrusted HTML for Extension Host / Marp preview.
 * Lightweight whitelist (no jsdom) — scripts and disallowed tags/attrs removed.
 * `class` is kept only on tags used by KaTeX / highlight.js preview output.
 */
export function sanitizeHtml(html: string): string {
  return sanitizeWithPolicy(html, DEFAULT_POLICY);
}

const MARP_POLICY: SanitizePolicy = {
  allowedTags: new Set([
    ...ALLOWED_TAGS,
    'foreignobject',
    'section',
    'header',
    'footer',
    'figure',
    'figcaption',
    'sup',
    'sub',
    'mark',
    'kbd',
    'dl',
    'dt',
    'dd',
  ]),
  allowedAttr: new Set([
    ...ALLOWED_ATTR,
    'id',
    'data-marpit-svg',
    'data-marpit-pagination',
    'data-marpit-pagination-total',
    'data-theme',
    'preserveaspectratio',
  ]),
  booleanAttr: BOOLEAN_ATTR,
  uriAttr: URI_ATTR,
  classAllowedTags: new Set([
    ...CLASS_ALLOWED_TAGS,
    'section',
    'header',
    'footer',
    'svg',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'ul',
    'ol',
    'li',
    'table',
    'blockquote',
    'figure',
  ]),
  stripStyleAndIframe: true,
};

/**
 * Sanitize Marp-rendered slide HTML while preserving `<foreignObject>`, `<section>`,
 * and Marpit SVG layout attributes needed for Chromium rendering.
 */
export function sanitizeMarpHtml(html: string): string {
  return sanitizeWithPolicy(html, MARP_POLICY);
}

/**
 * Sanitize HTML for standalone Markdown/GFM export.
 * Uses a GitHub-Markdown-equivalent allowlist (footnotes, details/summary, id, task-list classes)
 * while stripping scripts, styles, iframes, event handlers, and dangerous URIs.
 */
export function sanitizeExportHtml(html: string): string {
  return sanitizeWithPolicy(html, EXPORT_POLICY);
}
