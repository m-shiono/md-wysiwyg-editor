/**
 * Finds syntax the editor model cannot represent, so it can be kept as written
 * instead of being dropped or rewritten on the next save.
 */

interface MdastLike {
  type: string;
  value?: string;
  title?: string | null;
  meta?: string | null;
  ordered?: boolean | null;
  start?: number | null;
  children?: MdastLike[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const UNSUPPORTED_NODES = new Set([
  'definition',
  'linkReference',
  'imageReference',
  'footnoteDefinition',
  'footnoteReference',
]);
const MODELLED_INLINE_HTML_RE = /^(?:<br\s*\/?>|<\/?(?:del|s|strike)\s*>)$/i;
const IMG_TAG_RE = /^<img\b((?:"[^"]*"|'[^']*'|[^'">])*?)\/?>$/i;
const IMG_ATTRS = new Set([
  'src',
  'alt',
  'title',
  'width',
  'data-width',
  'align',
  'data-align',
  'style',
]);
/** `[^note]` and `> [!NOTE]` parse as plain text and would be saved escaped. */
const ESCAPABLE_MARKER_RE = /(?<!\\)\[(?:\^|![A-Za-z]+\])/;

function isModelledImgTag(html: string): boolean {
  const tag = IMG_TAG_RE.exec(html);
  if (!tag) {
    return false;
  }
  const names = tag[1].matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g);
  // Event handlers are removed on purpose (systemspec: sanitizing), so they do not count.
  return Array.from(names, (m) => m[1].toLowerCase()).every(
    (name) => IMG_ATTRS.has(name) || name.startsWith('on'),
  );
}

/** True when converting `node` to the editor model and back would lose something. */
export function needsRawPreservation(node: unknown, source: string, inline = false): boolean {
  const n = node as MdastLike;
  if (UNSUPPORTED_NODES.has(n.type)) {
    return true;
  }
  switch (n.type) {
    case 'link':
      if (n.title) {
        return true;
      }
      break;
    case 'code':
      return Boolean(n.meta);
    case 'list':
      // Mixed task/plain lists and numbered task lists are normalized by design (systemspec §2).
      if (n.ordered && (n.start ?? 1) !== 1) {
        return true;
      }
      break;
    case 'text': {
      const raw = source.slice(n.position?.start.offset, n.position?.end.offset);
      return ESCAPABLE_MARKER_RE.test(raw);
    }
    case 'html': {
      const html = (n.value ?? '').trim();
      // Block HTML keeps its own source on the htmlBlock node; only `<img>` is rebuilt.
      if (!inline) {
        return /^<img\b/i.test(html) && IMG_TAG_RE.test(html) && !isModelledImgTag(html);
      }
      return !MODELLED_INLINE_HTML_RE.test(html) && !isModelledImgTag(html);
    }
  }
  const childrenAreInline = inline || ['paragraph', 'heading', 'tableCell'].includes(n.type);
  return (n.children ?? []).some((child) => needsRawPreservation(child, source, childrenAreInline));
}
