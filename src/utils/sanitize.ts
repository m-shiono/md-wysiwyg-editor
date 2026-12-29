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
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0020]+/g, '')
    .toLowerCase();
  return (
    decoded.startsWith('javascript:') ||
    decoded.startsWith('vbscript:') ||
    decoded.startsWith('data:text/html') ||
    decoded.startsWith('data:application/xhtml+xml') ||
    decoded.startsWith('data:text/xml') ||
    decoded.startsWith('data:image/svg+xml')
  );
}

/**
 * Strip HTML tags and decode common HTML entities into plain text.
 * Decodes `&amp;` last to prevent double-unescaping (e.g. `&amp;lt;` -> `&lt;`).
 */
export function stripHtmlTagsToText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function sanitizeWithPolicy(html: string, policy: SanitizePolicy): string {
  let result = html.replace(/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '');
  result = result.replace(/<\s*script\b[^>]*\/?\s*>/gi, '');
  if (policy.stripStyleAndIframe) {
    result = result.replace(/<\s*style\b[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi, '');
    result = result.replace(/<\s*iframe\b[^>]*>[\s\S]*?<\s*\/\s*iframe\s*>/gi, '');
  }
  result = result.replace(/<\s*\/?\s*([a-zA-Z][\w:-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g, (match, tag: string, attrs: string) => {
    const name = tag.toLowerCase();
    const isClose = /^<\s*\//.test(match);
    if (!policy.allowedTags.has(name)) {
      return '';
    }
    if (isClose) {
      return `</${name}>`;
    }
    const selfClosing = /\/\s*$/.test(attrs);
    const cleanedAttrs = [
      ...attrs.matchAll(
        /(?:^|\s)([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
      ),
    ]
      .map((m) => {
        const rawName = m[1];
        const attrName = rawName.toLowerCase();
        const hasValue = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
        if (!hasValue) {
          return policy.booleanAttr.has(attrName) ? ` ${attrName}` : '';
        }
        if (attrName === 'class') {
          if (!policy.classAllowedTags.has(name)) {
            return '';
          }
        } else if (!policy.allowedAttr.has(attrName)) {
          return '';
        }
        const value = m[2] ?? m[3] ?? m[4] ?? '';
        if (policy.uriAttr.has(attrName) && isDangerousUri(value)) {
          return '';
        }
        const outName = attrName === 'viewbox' ? 'viewBox' : attrName;
        return ` ${outName}="${value.replace(/"/g, '&quot;')}"`;
      })
      .join('');
    return `<${name}${cleanedAttrs}${selfClosing ? ' /' : ''}>`;
  });
  return result;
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
