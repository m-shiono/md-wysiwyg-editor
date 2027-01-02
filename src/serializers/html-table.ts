/**
 * Decides whether the Visual table model can hold an HTML `<table>` without losing
 * anything. Tables it cannot hold are kept as written.
 */
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { isDangerousUri } from '../utils/sanitize';

type Element = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

const MARK_TAGS = new Map([
  ['strong', 'bold'],
  ['b', 'bold'],
  ['em', 'italic'],
  ['i', 'italic'],
  ['del', 'strike'],
  ['s', 'strike'],
  ['code', 'code'],
  ['a', 'link'],
]);
const ALIGN_VALUE_RE = /^(?:left|center|right)$/;
const ALIGN_STYLE_RE = /^\s*text-align\s*:\s*(left|center|right)\s*;?\s*$/i;
/** The converter decodes these only, so any other reference would change on save. */
const UNMODELLED_ENTITY_RE = /&(?!(?:lt|gt|quot|#39|amp);)(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i;

class Unsupported extends Error {}

function require_(condition: boolean): asserts condition {
  if (!condition) {
    throw new Unsupported();
  }
}

function isElement(node: ChildNode): node is Element {
  return 'tagName' in node;
}

function isBlank(node: ChildNode): boolean {
  return node.nodeName === '#text' && /^[ \t\r\n]*$/.test((node as { value: string }).value);
}

/** Element children of a structural node, which may only be separated by whitespace. */
function structuralChildren(parent: Element): Element[] {
  return parent.childNodes.filter((child) => !isBlank(child)).map(asElement);
}

function asElement(node: ChildNode): Element {
  require_(isElement(node));
  return node;
}

function attrNames(element: Element): string[] {
  return element.attrs.map((attr) => attr.name);
}

function hasText(node: ChildNode): boolean {
  if (node.nodeName === '#text') {
    return !isBlank(node);
  }
  return isElement(node) && node.childNodes.some(hasText);
}

/** `nodes` start at the list and go outwards. */
function isOneBreakAway(nodes: ChildNode[]): boolean {
  const [first, second] = nodes;
  return (
    nodes.length === 0 ||
    (first.nodeName === 'br' && second?.nodeName !== 'br' && nodes.some(hasText))
  );
}

class TableCheck {
  /** Tags found in the tree; a stray tag in the source makes the counts differ. */
  private tags = 0;

  constructor(private readonly source: string) {}

  /** A written element with its end tag. */
  private written(element: Element, isVoid = false): void {
    const location = element.sourceCodeLocation;
    require_(Boolean(location?.startTag));
    this.tags += 1;
    if (!isVoid) {
      const end = location?.endTag;
      require_(Boolean(end));
      require_(/^<\/[a-z0-9]+>$/i.test(this.source.slice(end!.startOffset, end!.endOffset)));
      this.tags += 1;
    }
  }

  private bare(element: Element): void {
    this.written(element);
    require_(element.attrs.length === 0);
  }

  check(table: Element): void {
    this.bare(table);
    const groups = structuralChildren(table);
    // The parser adds `tbody` by itself; a written one would be dropped.
    require_(groups.every((g) => g.tagName === 'tbody' && !g.sourceCodeLocation));
    const rows = groups.flatMap(structuralChildren);
    require_(rows.length > 0);
    const columns: Array<string | null>[] = [];
    for (const row of rows) {
      require_(row.tagName === 'tr');
      this.bare(row);
      const cells = structuralChildren(row);
      require_(cells.length > 0);
      cells.forEach((cell, index) => {
        (columns[index] ??= []).push(this.cell(cell));
      });
    }
    // Alignment belongs to the column, so a partial one would spread on save.
    require_(columns.every((aligns) => aligns.every((align) => align === aligns[0])));
    require_(this.tags === (this.source.match(/<\/?[a-z]/gi)?.length ?? 0));
  }

  /** Returns the cell alignment. */
  private cell(cell: Element): string | null {
    require_(cell.tagName === 'td' || cell.tagName === 'th');
    this.written(cell);
    let align: string | null = null;
    require_(cell.attrs.length <= 1);
    const attr = cell.attrs[0];
    if (attr) {
      if (attr.name === 'align') {
        require_(ALIGN_VALUE_RE.test(attr.value));
        align = attr.value;
      } else {
        const style = attr.name === 'style' ? ALIGN_STYLE_RE.exec(attr.value) : null;
        require_(style !== null);
        align = style[1].toLowerCase();
      }
    }
    this.cellContent(cell);
    return align;
  }

  private cellContent(cell: Element): void {
    const children = cell.childNodes;
    const listIndexes = children.flatMap((child, index) =>
      isElement(child) && (child.tagName === 'ul' || child.tagName === 'ol') ? [index] : [],
    );
    require_(listIndexes.length <= 1);
    if (listIndexes.length === 0) {
      this.inline(children, new Set());
      return;
    }
    const [at] = listIndexes;
    const before = children.slice(0, at);
    const after = children.slice(at + 1);
    // The list is saved on its own line: text beside it must already be one break away.
    require_(isOneBreakAway(before.filter((n) => !isBlank(n)).reverse()));
    require_(isOneBreakAway(after.filter((n) => !isBlank(n))));
    this.inline(before, new Set());
    this.list(asElement(children[at]));
    this.inline(after, new Set());
  }

  private list(list: Element): void {
    this.bare(list);
    const items = structuralChildren(list);
    let checkboxes = 0;
    for (const item of items) {
      require_(item.tagName === 'li');
      this.bare(item);
      const first = item.childNodes.find((child) => !isBlank(child));
      const box = first && isElement(first) && first.tagName === 'input' ? first : undefined;
      if (box) {
        require_(list.tagName === 'ul');
        this.written(box, true);
        const names = attrNames(box);
        require_(names.every((n) => n === 'type' || n === 'checked' || n === 'disabled'));
        require_(names.includes('disabled'));
        require_(box.attrs.some((a) => a.name === 'type' && a.value === 'checkbox'));
        checkboxes += 1;
      }
      this.inline(
        item.childNodes.filter((child) => child !== box),
        new Set(),
      );
    }
    require_(items.length > 0 && (checkboxes === 0 || checkboxes === items.length));
  }

  private inline(nodes: ChildNode[], marks: ReadonlySet<string>): void {
    for (const node of nodes) {
      if (node.nodeName === '#text') {
        continue;
      }
      const element = asElement(node);
      if (element.tagName === 'br') {
        // A break inside formatting would end that formatting on save.
        require_(marks.size === 0 && element.attrs.length === 0);
        this.written(element, true);
        continue;
      }
      const mark = MARK_TAGS.get(element.tagName);
      require_(mark !== undefined && !marks.has(mark) && !marks.has('code'));
      // The editor's code mark excludes every other mark.
      require_(mark !== 'code' || marks.size === 0);
      require_(element.childNodes.length > 0);
      if (mark === 'link') {
        this.written(element);
        const [href, ...others] = element.attrs;
        require_(others.length === 0 && href?.name === 'href');
        require_(href.value !== '' && !isDangerousUri(href.value));
      } else {
        this.bare(element);
      }
      this.inline(element.childNodes, new Set([...marks, mark]));
    }
  }
}

/** True when saving the editor model of `html` keeps everything it says. */
export function isEditableHtmlTable(html: string): boolean {
  const source = html.replace(/\r\n?/g, '\n');
  // Comments, declarations and CDATA are not part of the model.
  if (/<[!?]/.test(source) || UNMODELLED_ENTITY_RE.test(source)) {
    return false;
  }
  let parseErrors = 0;
  const fragment = parseFragment(source, {
    sourceCodeLocationInfo: true,
    onParseError: () => {
      parseErrors += 1;
    },
  });
  const roots = fragment.childNodes.filter((child) => !isBlank(child));
  const [table] = roots;
  if (parseErrors > 0 || roots.length !== 1 || !isElement(table) || table.tagName !== 'table') {
    return false;
  }
  try {
    new TableCheck(source).check(table);
    return true;
  } catch (error) {
    if (error instanceof Unsupported) {
      return false;
    }
    throw error;
  }
}

/** Number of `<table>` start tags left open (negative: extra end tags). */
export function openTableCount(source: string): number {
  const markup = source.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  return (
    (markup.match(/<table(?=[\s/>])/gi)?.length ?? 0) -
    (markup.match(/<\/table\s*>/gi)?.length ?? 0)
  );
}
