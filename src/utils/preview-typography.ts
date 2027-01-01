const DEFAULT_PREVIEW_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif';
const DEFAULT_PREVIEW_FONT_SIZE = 14;
const MIN_PREVIEW_FONT_SIZE = 8;
const MAX_PREVIEW_FONT_SIZE = 64;
const DEFAULT_PREVIEW_LINE_HEIGHT = 1.6;
const MIN_PREVIEW_LINE_HEIGHT = 1.0;
const MAX_PREVIEW_LINE_HEIGHT = 4.0;
const MAX_PREVIEW_FONT_FAMILY_LENGTH = 512;
export const PREVIEW_TYPOGRAPHY_STYLE_ID = 'md-preview-typography';

export interface PreviewTypographyConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

interface RawPreviewTypographyInput {
  fontFamily?: unknown;
  fontSize?: unknown;
  lineHeight?: unknown;
}

interface PreviewTypographyUpdatedMessage {
  type: 'previewTypographyUpdated';
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

const UNSAFE_FONT_FAMILY_CHARS_RE = /[{};<>\\@()[\]]/;
const UNSAFE_FONT_FAMILY_COMMENT_RE = /\/\*|\*\//;
const UNSAFE_FONT_FAMILY_FUNC_RE = /(?:url|expression)\s*\(/i;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasBalancedFontQuotes(value: string): boolean {
  let activeQuote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (activeQuote !== null) {
      if (ch === activeQuote) {
        activeQuote = null;
      }
    } else if (ch === "'" || ch === '"') {
      activeQuote = ch;
    }
  }
  return activeQuote === null;
}

/**
 * Sanitize untrusted workspace `markdown.preview.fontFamily` input.
 * Rejects CSS syntax-breaking, tag-breakout, comment, control, and external-load
 * tokens, falling back to Default Preview system sans-serif stack.
 */
export function sanitizePreviewFontFamily(raw: unknown): string {
  if (typeof raw !== 'string') {
    return DEFAULT_PREVIEW_FONT_FAMILY;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PREVIEW_FONT_FAMILY_LENGTH) {
    return DEFAULT_PREVIEW_FONT_FAMILY;
  }
  if (
    !hasBalancedFontQuotes(trimmed) ||
    hasControlCharacter(trimmed) ||
    UNSAFE_FONT_FAMILY_CHARS_RE.test(trimmed) ||
    UNSAFE_FONT_FAMILY_COMMENT_RE.test(trimmed) ||
    UNSAFE_FONT_FAMILY_FUNC_RE.test(trimmed)
  ) {
    return DEFAULT_PREVIEW_FONT_FAMILY;
  }
  return trimmed;
}

/** Clamp `markdown.preview.fontSize` to [8, 64] px; non-finite/non-number -> 14. */
export function clampPreviewFontSize(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_PREVIEW_FONT_SIZE;
  }
  if (raw < MIN_PREVIEW_FONT_SIZE) {
    return MIN_PREVIEW_FONT_SIZE;
  }
  if (raw > MAX_PREVIEW_FONT_SIZE) {
    return MAX_PREVIEW_FONT_SIZE;
  }
  return raw;
}

/** Clamp `markdown.preview.lineHeight` to [1.0, 4.0]; non-finite/non-number -> 1.6. */
export function clampPreviewLineHeight(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_PREVIEW_LINE_HEIGHT;
  }
  if (raw < MIN_PREVIEW_LINE_HEIGHT) {
    return MIN_PREVIEW_LINE_HEIGHT;
  }
  if (raw > MAX_PREVIEW_LINE_HEIGHT) {
    return MAX_PREVIEW_LINE_HEIGHT;
  }
  return raw;
}

/** Normalize raw `markdown.preview.*` configuration into safe typography values. */
export function resolvePreviewTypography(
  raw?: RawPreviewTypographyInput,
): PreviewTypographyConfig {
  return {
    fontFamily: sanitizePreviewFontFamily(raw?.fontFamily),
    fontSize: clampPreviewFontSize(raw?.fontSize),
    lineHeight: clampPreviewLineHeight(raw?.lineHeight),
  };
}

/** Build `:root` CSS custom properties for `#md-preview-typography`. */
export function buildPreviewTypographyCssText(config: PreviewTypographyConfig): string {
  const safe = resolvePreviewTypography(config);
  return [
    ':root {',
    `  --md-wysiwyg-font-family: ${safe.fontFamily};`,
    `  --md-wysiwyg-font-size: ${safe.fontSize}px;`,
    `  --md-wysiwyg-line-height: ${safe.lineHeight};`,
    '}',
  ].join('\n');
}

/** Build CSP-nonce `<style id="md-preview-typography">` tag for initial Webview HTML. */
export function buildPreviewTypographyStyleTag(
  config: PreviewTypographyConfig,
  nonce: string,
): string {
  const safeNonce = String(nonce ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  const cssText = buildPreviewTypographyCssText(config);
  return `<style id="${PREVIEW_TYPOGRAPHY_STYLE_ID}" nonce="${safeNonce}">${cssText}</style>`;
}

/** Build minimal typed `previewTypographyUpdated` Host -> Webview payload. */
export function buildPreviewTypographyUpdatedMessage(
  config: PreviewTypographyConfig,
): PreviewTypographyUpdatedMessage {
  const safe = resolvePreviewTypography(config);
  return {
    type: 'previewTypographyUpdated',
    fontFamily: safe.fontFamily,
    fontSize: safe.fontSize,
    lineHeight: safe.lineHeight,
  };
}
