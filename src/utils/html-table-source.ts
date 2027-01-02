/**
 * An HTML block with a table, as positions in its source. The Visual editor shows
 * this tree and every edit replaces only the range it touches.
 */
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';

type ParsedNode = DefaultTreeAdapterTypes.ChildNode;
type ParsedElement = DefaultTreeAdapterTypes.Element;

export interface TextSegment {
  kind: 'text';
  /** Position in `SourceTable.texts`. */
  index: number;
  start: number;
  end: number;
  /** Decoded text. */
  value: string;
  /** Source offset of each UTF-16 unit of `value`, and of its end. */
  offsets: number[];
}

/** An attribute, with its source range when the tag wrote it. */
export interface SourceAttribute {
  name: string;
  value: string;
  start?: number;
  end?: number;
}

export interface ElementNode {
  kind: 'element';
  tag: string;
  attrs: readonly SourceAttribute[];
  children: ViewNode[];
  /** Offset just after the start tag. */
  startTagEnd: number;
  start: number;
  end: number;
}

/** An element edited as a whole: an image, or anything the view does not draw. */
export interface PartNode {
  kind: 'part';
  tag: string;
  attrs: readonly SourceAttribute[];
  start: number;
  end: number;
}

export type ViewNode = TextSegment | ElementNode | PartNode;

export interface SourceTable {
  source: string;
  /** False when the tags are broken: the table is shown but not edited. */
  editable: boolean;
  nodes: ViewNode[];
  texts: TextSegment[];
}

const DRAWN_TAGS = new Set(
  (
    'table caption colgroup col thead tbody tfoot tr th td ul ol li p div span strong b em i u ' +
    'del s code a font center sup sub kbd mark ins small abbr ruby rt rp pre blockquote ' +
    'h1 h2 h3 h4 h5 h6 br wbr hr figure figcaption dl dt dd q cite var samp time bdi bdo big tt strike details summary'
  ).split(' '),
);
const VOID_TAGS = new Set(
  'area base br col embed hr img input link meta source track wbr'.split(' '),
);
/** Elements whose whitespace children are layout, not text. */
const STRUCTURE_TAGS = new Set('table colgroup thead tbody tfoot tr ul ol'.split(' '));
const CELL_TAGS = new Set(['td', 'th', 'caption']);
const BLANK_LINE_RE = /\n(?:[ \t]*\n)+/g;
const REFERENCE_RE = /^&(?:#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/i;

function decodeReference(reference: string): string {
  const [node] = parseFragment(reference).childNodes;
  return node && 'value' in node ? node.value : reference;
}

/** Source offsets of the decoded text, or undefined if they cannot be matched. */
function mapOffsets(raw: string, value: string, base: number): number[] | undefined {
  const offsets: number[] = [];
  let i = 0;
  let j = 0;
  while (j < value.length && i < raw.length) {
    const reference = raw[i] === '&' ? REFERENCE_RE.exec(raw.slice(i, i + 40))?.[0] : undefined;
    const decoded = reference ? decodeReference(reference) : undefined;
    if (reference && decoded !== reference && decoded && value.startsWith(decoded, j)) {
      for (let k = 0; k < decoded.length; k++) {
        offsets.push(base + i);
      }
      i += reference.length;
      j += decoded.length;
    } else if (raw[i] === value[j]) {
      offsets.push(base + i);
      i += 1;
      j += 1;
    } else {
      return undefined;
    }
  }
  if (i !== raw.length || j !== value.length) {
    return undefined;
  }
  offsets.push(base + i);
  return offsets;
}

class Reader {
  readonly texts: TextSegment[] = [];
  editable = true;
  /** Start and end tags found in the tree; a stray tag makes the source count differ. */
  tags = 0;

  constructor(private readonly source: string) {}

  read(nodes: ParsedNode[], parent: ParsedElement | undefined): ViewNode[] {
    const result: ViewNode[] = [];
    // A line break with no text after it still needs a place to type.
    let afterBreak: number | undefined;
    const addPlace = (): void => {
      if (afterBreak !== undefined) {
        result.push(this.segment(afterBreak, afterBreak, '', [afterBreak]));
        afterBreak = undefined;
      }
    };
    for (const node of nodes) {
      if (node.nodeName === '#text') {
        const text = this.text(node as DefaultTreeAdapterTypes.TextNode, parent);
        if (text) {
          result.push(text);
          afterBreak = undefined;
        }
      } else if ('tagName' in node) {
        addPlace();
        const element = this.element(node);
        result.push(element);
        afterBreak = node.tagName === 'br' ? node.sourceCodeLocation?.endOffset : undefined;
      }
    }
    addPlace();
    return result;
  }

  private segment(start: number, end: number, value: string, offsets: number[]): TextSegment {
    const segment: TextSegment = {
      kind: 'text',
      index: this.texts.length,
      start,
      end,
      value,
      offsets,
    };
    this.texts.push(segment);
    return segment;
  }

  private text(
    node: DefaultTreeAdapterTypes.TextNode,
    parent: ParsedElement | undefined,
  ): TextSegment | undefined {
    const location = node.sourceCodeLocation;
    const blank = /^[ \t\n]*$/.test(node.value);
    if (!parent || (blank && STRUCTURE_TAGS.has(parent.tagName))) {
      return undefined;
    }
    if (!location || STRUCTURE_TAGS.has(parent.tagName)) {
      this.editable = false;
      return undefined;
    }
    let { startOffset: start, endOffset: end } = location;
    // Indentation stays outside the editable range.
    const lead = /^[ \t]*\n[ \t\n]*/.exec(this.source.slice(start, end))?.[0] ?? '';
    const trail = /\n[ \t]*$/.exec(this.source.slice(start + lead.length, end))?.[0] ?? '';
    start += lead.length;
    end -= trail.length;
    const value = node.value.slice(lead.length, node.value.length - trail.length);
    if (start >= end) {
      return undefined;
    }
    const offsets = mapOffsets(this.source.slice(start, end), value, start);
    if (!offsets) {
      this.editable = false;
    }
    return this.segment(start, end, value, offsets ?? []);
  }

  private element(element: ParsedElement): ElementNode | PartNode {
    const location = element.sourceCodeLocation;
    const tag = element.tagName;
    const isVoid = VOID_TAGS.has(tag);
    if (location?.startTag) {
      this.tags += location.endTag ? 2 : 1;
      this.editable &&= isVoid || Boolean(location.endTag);
    } else {
      // The parser adds these by itself; anything else was implied by broken tags.
      this.editable &&= tag === 'tbody' || tag === 'colgroup';
    }
    const base = {
      tag,
      attrs: element.attrs.map(({ name, value }) => {
        const at = location?.attrs?.[name];
        return { name, value, start: at?.startOffset, end: at?.endOffset };
      }),
      startTagEnd: location?.startTag?.endOffset ?? 0,
      start: location?.startOffset ?? 0,
      end: location?.endOffset ?? 0,
    };
    if (!DRAWN_TAGS.has(tag)) {
      this.tags += this.countTags(element.childNodes);
      return { kind: 'part', ...base };
    }
    const children = this.read(element.childNodes, element);
    // A place to type in a cell or formatting that holds no text.
    const needsPlace = CELL_TAGS.has(tag)
      ? children.every((child) => child.kind === 'part')
      : children.length === 0 && !STRUCTURE_TAGS.has(tag) && !isVoid;
    if (needsPlace && location?.startTag) {
      const last = children[children.length - 1] as PartNode | undefined;
      const at = last?.end ?? location.startTag.endOffset;
      children.push(this.segment(at, at, '', [at]));
    }
    return { kind: 'element', children, ...base };
  }

  private countTags(nodes: ParsedNode[]): number {
    let count = 0;
    for (const node of nodes) {
      if ('tagName' in node) {
        const location = node.sourceCodeLocation;
        count += location?.startTag ? (location.endTag ? 2 : 1) : 0;
        count += this.countTags(node.childNodes);
      }
    }
    return count;
  }
}

export function readSourceTable(html: string): SourceTable {
  const source = html.replace(/\r\n?/g, '\n');
  let parseErrors = 0;
  const fragment = parseFragment(source, {
    sourceCodeLocationInfo: true,
    // Script contents stay text, as in a browser.
    scriptingEnabled: true,
    onParseError: () => {
      parseErrors += 1;
    },
  });
  const reader = new Reader(source);
  // Text outside every element cannot be placed, so the block must be elements only.
  const nodes = reader.read(fragment.childNodes, undefined);
  const outsideText = fragment.childNodes.some(
    (node) => node.nodeName === '#text' && /\S/.test((node as { value: string }).value),
  );
  const markup = source.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const written = markup.match(/<\/?[a-z]/gi)?.length ?? 0;
  const editable =
    reader.editable &&
    !outsideText &&
    parseErrors === 0 &&
    written === reader.tags &&
    !/\n[ \t]*\n/.test(source);
  return { source, editable, nodes, texts: reader.texts };
}

function escapeText(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\u0000/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\r\n?|\n/g, '<br>')
  );
}

/** Replaces a range of the source. A blank line would end the HTML block, so none is left. */
export function replaceSourceRange(
  source: string,
  start: number,
  end: number,
  insert: string,
): string {
  return (source.slice(0, start) + insert + source.slice(end)).replace(BLANK_LINE_RE, '\n');
}

export interface TextReplacement {
  segment: TextSegment;
  from: number;
  to: number;
  text: string;
}

/** Replaces ranges of decoded text. Ranges must not overlap. */
export function replaceText(source: string, replacements: readonly TextReplacement[]): string {
  const ranges = replacements
    .map(({ segment, from, to, text }) => ({
      start: segment.offsets[from],
      end: segment.offsets[to],
      insert: escapeText(text),
    }))
    .sort((a, b) => b.start - a.start);
  let result = source;
  for (const { start, end, insert } of ranges) {
    result = result.slice(0, start) + insert + result.slice(end);
  }
  return result.replace(BLANK_LINE_RE, '\n');
}

/** The single change that turns `before` into `after`. */
export function diffText(
  before: string,
  after: string,
): { from: number; to: number; text: string } {
  const limit = Math.min(before.length, after.length);
  let from = 0;
  while (from < limit && before[from] === after[from]) {
    from += 1;
  }
  let tail = 0;
  while (
    tail < limit - from &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  // Both halves of a surrogate pair share one source position, so keep them together.
  if (from > 0 && /[\ud800-\udbff]/.test(before[from - 1])) {
    from -= 1;
  }
  if (tail > 0 && /[\udc00-\udfff]/.test(before[before.length - tail])) {
    tail -= 1;
  }
  return { from, to: before.length - tail, text: after.slice(from, after.length - tail) };
}
