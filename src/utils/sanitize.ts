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
const SAFE_DATA_IMAGE_URI_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico|x-icon);/;
const TAG_HEAD_RE = /<\s*(\/?)\s*([a-zA-Z][\w:-]*)(?=[\s/>]|$)/y;

/** Check whether a URI attribute value uses a disallowed dangerous scheme. */
function isDangerousUri(value: string): boolean {
  const decoded = value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/g, (_, dec: string) =>
      String.fromCharCode(parseInt(dec, 10)),
    )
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
  return decodeBasicHtmlEntities(html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' '));
}

function stripDangerousBlocks(html: string, stripStyleAndIframe?: boolean): string {
  let result = html;
  let prev: string;
  do {
    prev = result;
    result = result.replace(/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '');
    result = result.replace(/<\s*script\b[^>]*\/?\s*>/gi, '');
    if (stripStyleAndIframe) {
      result = result.replace(/<\s*style\b[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi, '');
      result = result.replace(/<\s*style\b[^>]*\/?\s*>/gi, '');
      result = result.replace(/<\s*iframe\b[^>]*>[\s\S]*?<\s*\/\s*iframe\s*>/gi, '');
      result = result.replace(/<\s*iframe\b[^>]*\/?\s*>/gi, '');
    }
  } while (result !== prev);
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
    const outName = attrName === 'viewbox' ? 'viewBox' : attrName;
    out.push(` ${outName}="${value.replace(/"/g, '&quot;')}"`);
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
  const out: string[] = [];
  let i = 0;
  const len = stripped.length;

  while (i < len) {
    const lt = stripped.indexOf('<', i);
    if (lt < 0) {
      out.push(stripped.slice(i));
      break;
    }
    if (lt > i) {
      out.push(stripped.slice(i, lt));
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
      const endStd = stripped.indexOf('-->', lt + 4);
      const endBang = stripped.indexOf('--!>', lt + 4);
      let commentEnd = -1;
      let endLen = 0;
      if (endStd >= 0 && (endBang < 0 || endStd <= endBang)) {
        commentEnd = endStd;
        endLen = 3;
      } else if (endBang >= 0) {
        commentEnd = endBang;
        endLen = 4;
      }
      if (commentEnd < 0) {
        out.push('&lt;!--');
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
      out.push('<');
      i = lt + 1;
      continue;
    }

    const isClose = headMatch[1] === '/';
    const name = headMatch[2].toLowerCase();
    const afterName = lt + headMatch[0].length;
    const gt = findTagEnd(stripped, afterName);

    if (gt < 0) {
      // Never abort sanitization of the remainder on unclosed quotes/tags
      out.push('&lt;');
      i = lt + 1;
      continue;
    }

    if (!policy.allowedTags.has(name)) {
      i = gt + 1;
      continue;
    }

    if (isClose) {
      out.push(`</${name}>`);
      i = gt + 1;
      continue;
    }

    const rawAttrs = stripped.slice(afterName, gt);
    const { attrs: cleanedAttrs, selfClosing } = sanitizeTagAttributes(name, rawAttrs, policy);
    out.push(`<${name}${cleanedAttrs}${selfClosing ? ' /' : ''}>`);
    i = gt + 1;
  }

  return out.join('');
}

/**
 * Sanitize untrusted HTML for Extension Host / Marp preview.
 * Lightweight whitelist (no jsdom) — scripts and disallowed tags/attrs removed.
 * `class` is kept only on tags used by KaTeX / highlight.js preview output.
 */
export function sanitizeHtml(html: string): string {
  return sanitizeWithPolicy(html, DEFAULT_POLICY);
}

/**
 * Sanitize HTML for standalone Markdown/GFM export.
 * Uses a GitHub-Markdown-equivalent allowlist (footnotes, details/summary, id, task-list classes)
 * while stripping scripts, styles, iframes, event handlers, and dangerous URIs.
 */
export function sanitizeExportHtml(html: string): string {
  return sanitizeWithPolicy(html, EXPORT_POLICY);
}
