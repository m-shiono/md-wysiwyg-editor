/**
 * Visual view of an HTML table that is kept as source. Every edit rewrites only
 * the touched range of that source.
 */
import {
  diffText,
  readSourceTable,
  replaceSourceRange,
  replaceText,
  type ElementNode,
  type PartNode,
  type SourceTable,
  type TextSegment,
  type ViewNode,
} from '../src/utils/html-table-source';
import {
  applyTableOperation,
  cellIndexOf,
  cellRefAt,
  type HtmlTableOperation,
  type TableOperationResult,
} from '../src/utils/html-table-grid';
import { isDangerousUri } from '../src/utils/sanitize';
import { parseTableStyle, styleFromAttributes } from '../src/utils/table-style';

/** Attributes copied to the drawn element. `class` and `id` would reach editor styles. */
const DRAWN_ATTRS = new Set(
  'colspan rowspan span width height align valign bgcolor color face size border cellpadding cellspacing nowrap scope start reversed lang dir title'.split(
    ' ',
  ),
);

export interface FindHighlight {
  segment: number;
  from: number;
  to: number;
  current: boolean;
}

export interface HtmlTableViewHost {
  isEditable(): boolean;
  /** Stores the new source of the block. */
  commit(source: string): void;
}

/**
 * True while the selection is inside a table kept as source. Editor commands would
 * act on the hidden editor selection instead, so they must not run then.
 */
export function isSelectionInHtmlTable(): boolean {
  const node = window.getSelection()?.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  return !!element?.closest('.html-table-block');
}

export interface HtmlTableView {
  update(source: string, highlights: readonly FindHighlight[]): void;
}

export interface HtmlTableCommands {
  /** Why the operation cannot run on the selected cell, or undefined when it can. */
  reasonAgainst(op: HtmlTableOperation): string | undefined;
  /** Runs a row or column operation on the selected cell, or shows why it cannot. */
  run(op: HtmlTableOperation): void;
}

const commands = new WeakMap<Element, HtmlTableCommands>();

/** Commands of the table that holds the selection. */
export function selectedHtmlTable(): HtmlTableCommands | undefined {
  const node = window.getSelection()?.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  const block = element?.closest('.html-table-block');
  return block ? commands.get(block) : undefined;
}

/** Moves the caret into `cell`, unless the selection is already inside it. */
export function selectHtmlTableCell(cell: Element): void {
  const anchor = window.getSelection()?.anchorNode;
  if (!anchor || !cell.contains(anchor)) {
    const text = cell.querySelector<HTMLElement>('.html-table-text');
    if (text) {
      placeCaret(text, 0);
    } else {
      window.getSelection()?.collapse(cell, 0);
    }
  }
}

const ARROW_OPERATIONS: Readonly<Record<string, HtmlTableOperation>> = {
  ArrowUp: 'moveRowUp',
  ArrowDown: 'moveRowDown',
  ArrowLeft: 'moveColumnLeft',
  ArrowRight: 'moveColumnRight',
};

/** Newlines of the source are only spacing, so they are shown as spaces. */
const shown = (value: string): string => value.replace(/\n/g, ' ');

/** Everything that decides the drawn elements, leaving text out. */
function shape(nodes: readonly ViewNode[]): string {
  return JSON.stringify(nodes, (key, value: unknown) =>
    ['start', 'end', 'startTagEnd', 'value', 'offsets'].includes(key) ? undefined : value,
  );
}

function caretOffset(element: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return 0;
  }
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer)) {
    return 0;
  }
  const before = document.createRange();
  before.selectNodeContents(element);
  before.setEnd(range.startContainer, range.startOffset);
  return before.toString().length;
}

function placeCaret(element: HTMLElement, offset: number): void {
  element.focus();
  let rest = offset;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  while (node && rest > node.length) {
    rest -= node.length;
    node = walker.nextNode() as Text | null;
  }
  const text = node ?? element.appendChild(document.createTextNode(''));
  window.getSelection()?.collapse(text, Math.min(rest, text.length));
}

export function createHtmlTableView(
  target: HTMLElement,
  initialSource: string,
  imageUris: Readonly<Record<string, string>>,
  host: HtmlTableViewHost,
): HtmlTableView {
  let table: SourceTable = readSourceTable(initialSource);
  let spans: HTMLSpanElement[] = [];
  let highlights: readonly FindHighlight[] = [];
  let composing = false;
  target.classList.add('html-table-block');

  const editable = (): boolean => table.editable && host.isEditable();

  function fill(span: HTMLSpanElement, segment: TextSegment): void {
    const text = shown(segment.value);
    const marks = highlights.filter((h) => h.segment === segment.index);
    span.textContent = '';
    let at = 0;
    for (const { from, to, current } of marks) {
      span.append(text.slice(at, from));
      const mark = document.createElement('mark');
      mark.className = current ? 'find-highlight find-highlight-current' : 'find-highlight';
      mark.textContent = text.slice(from, to);
      span.append(mark);
      at = to;
    }
    if (at < text.length) {
      span.append(text.slice(at));
    }
  }

  /** Saves `source`, then restores the caret at a source offset if elements changed. */
  function apply(source: string, caret?: number): void {
    const previous = shape(table.nodes);
    table = readSourceTable(source);
    if (shape(table.nodes) !== previous) {
      draw();
      if (caret !== undefined) {
        const segment =
          table.texts.find((t) => t.offsets.includes(caret)) ??
          table.texts.find((t) => t.start >= caret);
        if (segment) {
          placeCaret(spans[segment.index], Math.max(0, segment.offsets.indexOf(caret)));
        }
      }
    }
    host.commit(table.source);
  }

  function editText(index: number, from: number, to: number, text: string): void {
    const segment = table.texts[index];
    const source = replaceText(table.source, [{ segment, from, to, text }]);
    const inserted = source.length - table.source.length + segment.offsets[to];
    apply(source, inserted);
  }

  function syncSpan(span: HTMLSpanElement, index: number): void {
    const segment = table.texts[index];
    if (!segment || !editable()) {
      return;
    }
    // Typing next to a space can leave a no-break space behind.
    const before = shown(segment.value);
    let after = span.textContent ?? '';
    if (!before.includes('\u00a0')) {
      after = after.replace(/\u00a0/g, ' ');
    }
    if (after === before) {
      return;
    }
    target.querySelector(':scope > .html-table-message')?.remove();
    const { from, to, text } = diffText(before, after);
    editText(index, from, to, text);
  }

  function textSpan(segment: TextSegment): HTMLSpanElement {
    const span = document.createElement('span');
    span.className = 'html-table-text';
    span.dataset.sourceText = String(segment.index);
    span.contentEditable = editable() ? 'true' : 'false';
    span.spellcheck = false;
    fill(span, segment);
    const index = segment.index;
    span.addEventListener('compositionstart', () => {
      composing = true;
    });
    span.addEventListener('compositionend', () => {
      composing = false;
      syncSpan(span, index);
    });
    span.addEventListener('input', () => {
      if (!composing) {
        syncSpan(span, index);
      }
    });
    span.addEventListener('paste', (event) => {
      event.preventDefault();
      event.stopPropagation();
      insert(span, index, event.clipboardData?.getData('text/plain') ?? '');
    });
    span.addEventListener('drop', (event) => event.preventDefault());
    span.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229 || !editable()) {
        return;
      }
      const move = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
      const op = move ? ARROW_OPERATIONS[event.key] : undefined;
      if (op) {
        event.preventDefault();
        event.stopPropagation();
        run(op);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        insert(span, index, '\n');
      } else if (event.key === 'Backspace' && caretOffset(span) === 0) {
        removeBreakBefore(event, table.texts[index]);
      }
    });
    spans[index] = span;
    return span;
  }

  /** Replaces the selection inside one text with plain text. */
  function insert(span: HTMLSpanElement, index: number, text: string): void {
    if (!editable() || text === '') {
      return;
    }
    const from = caretOffset(span);
    const selected = window.getSelection()?.toString().length ?? 0;
    editText(index, from, Math.min(from + selected, span.textContent?.length ?? 0), text);
  }

  function removeBreakBefore(event: Event, segment: TextSegment): void {
    const match = /<br\s*\/?>[ \t\n]*$/i.exec(table.source.slice(0, segment.start));
    if (match) {
      event.preventDefault();
      apply(replaceSourceRange(table.source, match.index, segment.start, ''), match.index);
    }
  }

  function partControls(wrapper: HTMLElement, part: PartNode): void {
    const toolbar = document.createElement('span');
    toolbar.className = 'html-table-part-toolbar';
    const button = (label: string, action: () => void): HTMLButtonElement => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.addEventListener('click', (event) => {
        event.preventDefault();
        if (editable()) {
          action();
        }
      });
      toolbar.appendChild(element);
      return element;
    };
    // Offsets move with text edits, so read the part's current range by position.
    const position = partIndex++;
    const current = (): PartNode => parts(table.nodes)[position] ?? part;
    button('Edit HTML', () => openEditor(wrapper, current));
    button('Delete', () => {
      const { start, end } = current();
      apply(replaceSourceRange(table.source, start, end, ''));
    });
    wrapper.appendChild(toolbar);
    wrapper.addEventListener('keydown', (event) => {
      if (
        event.target === wrapper &&
        editable() &&
        (event.key === 'Delete' || event.key === 'Backspace')
      ) {
        event.preventDefault();
        const { start, end } = current();
        apply(replaceSourceRange(table.source, start, end, ''));
      }
    });
  }

  function openEditor(wrapper: HTMLElement, current: () => PartNode): void {
    wrapper.querySelector('.html-table-part-editor')?.remove();
    const panel = document.createElement('span');
    panel.className = 'html-table-part-editor';
    const input = document.createElement('textarea');
    input.value = table.source.slice(current().start, current().end);
    input.rows = 3;
    input.setAttribute('aria-label', 'HTML of this element');
    const message = document.createElement('span');
    message.className = 'html-table-part-error';
    message.setAttribute('role', 'alert');
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = 'Apply';
    confirm.addEventListener('click', () => {
      const { start, end } = current();
      const source = replaceSourceRange(table.source, start, end, input.value.trim());
      if (readSourceTable(source).editable) {
        panel.remove();
        apply(source);
      } else {
        message.textContent = 'Close every tag and remove blank lines.';
      }
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => panel.remove());
    panel.append(input, confirm, cancel, message);
    wrapper.appendChild(panel);
    input.focus();
  }

  function drawPart(part: PartNode): HTMLElement {
    const wrapper = document.createElement('span');
    wrapper.className = 'html-table-part';
    wrapper.contentEditable = 'false';
    wrapper.tabIndex = 0;
    const attr = (name: string): string | undefined =>
      part.attrs.find((a) => a.name === name)?.value;
    if (part.tag === 'img') {
      const image = document.createElement('img');
      const src = attr('src') ?? '';
      const resolved = imageUris[src] ?? src;
      if (!isDangerousUri(resolved)) {
        image.src = resolved;
      }
      image.alt = attr('alt') ?? '';
      decorate(image, part);
      wrapper.appendChild(image);
    } else if (part.tag === 'input' && attr('type') === 'checkbox') {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = true;
      box.checked = attr('checked') !== undefined;
      wrapper.appendChild(box);
    } else {
      const label = document.createElement('code');
      label.textContent = `<${part.tag}>`;
      wrapper.appendChild(label);
    }
    partControls(wrapper, part);
    return wrapper;
  }

  /** Presentation attributes and the allowed part of `style`, through CSSOM. */
  function decorate(element: HTMLElement, node: ElementNode | PartNode): void {
    const attr = (name: string): string | null =>
      node.attrs.find((a) => a.name === name)?.value ?? null;
    for (const { name, value } of node.attrs) {
      if (DRAWN_ATTRS.has(name)) {
        element.setAttribute(name, value);
      }
    }
    const css = `${styleFromAttributes(node.tag, attr)};${attr('style') ?? ''}`;
    for (const { property, value, priority } of parseTableStyle(css)) {
      element.style?.setProperty(property, value, priority);
    }
  }

  function drawNode(node: ViewNode): Node {
    if (node.kind === 'text') {
      return textSpan(node);
    }
    if (node.kind === 'part') {
      return drawPart(node);
    }
    const element = document.createElement(node.tag);
    decorate(element, node);
    if (node.tag === 'a') {
      const href = node.attrs.find((a) => a.name === 'href')?.value;
      if (href && !isDangerousUri(href)) {
        element.setAttribute('href', href);
      }
      // A click places the caret instead of following the link while editing.
      element.addEventListener('click', (event) => {
        if (editable()) {
          event.preventDefault();
        }
      });
    }
    for (const child of node.children) {
      element.appendChild(drawNode(child));
    }
    return element;
  }

  function selectedCell(): number {
    const node = window.getSelection()?.anchorNode;
    const element = node instanceof Element ? node : node?.parentElement;
    const cell = element?.closest('td, th');
    return cell ? Array.from(target.querySelectorAll('td, th')).indexOf(cell) : -1;
  }

  function attempt(op: HtmlTableOperation): TableOperationResult {
    const ref = editable() ? cellRefAt(table, selectedCell()) : undefined;
    return ref
      ? applyTableOperation(table.source, ref, op)
      : { error: 'This table can only be changed in Source mode.' };
  }

  function showMessage(text: string): void {
    target.querySelector(':scope > .html-table-message')?.remove();
    const message = document.createElement('div');
    message.className = 'html-table-message';
    message.contentEditable = 'false';
    message.setAttribute('role', 'status');
    message.textContent = text;
    target.appendChild(message);
  }

  function run(op: HtmlTableOperation): void {
    const result = attempt(op);
    if ('error' in result) {
      showMessage(result.error);
      return;
    }
    table = readSourceTable(result.source);
    draw();
    const cell = target.querySelectorAll('td, th')[cellIndexOf(table, result.focus)];
    if (cell) {
      selectHtmlTableCell(cell);
    }
    host.commit(table.source);
  }

  let partIndex = 0;

  function draw(): void {
    spans = [];
    partIndex = 0;
    target.textContent = '';
    target.classList.toggle('html-table-readonly', !table.editable);
    for (const node of table.nodes) {
      target.appendChild(drawNode(node));
    }
  }

  draw();
  commands.set(target, {
    reasonAgainst(op) {
      const result = attempt(op);
      return 'error' in result ? result.error : undefined;
    },
    run,
  });

  return {
    update(source, next) {
      const changed = source.replace(/\r\n?/g, '\n') !== table.source;
      highlights = next;
      if (changed) {
        const previous = shape(table.nodes);
        table = readSourceTable(source);
        if (shape(table.nodes) !== previous) {
          draw();
          return;
        }
      }
      for (const segment of table.texts) {
        const span = spans[segment.index];
        span.contentEditable = editable() ? 'true' : 'false';
        const marked = span.querySelector('mark') !== null;
        const wanted = highlights.some((h) => h.segment === segment.index);
        // Leave a span alone while it already shows this text, to keep the caret.
        if (
          marked ||
          wanted ||
          span.textContent?.replace(/\u00a0/g, ' ') !== shown(segment.value)
        ) {
          const focused = span === document.activeElement;
          const caret = focused ? caretOffset(span) : 0;
          fill(span, segment);
          if (focused) {
            placeCaret(span, caret);
          }
        }
      }
    },
  };
}

function parts(nodes: readonly ViewNode[]): PartNode[] {
  return nodes.flatMap((node) =>
    node.kind === 'part' ? [node] : node.kind === 'element' ? parts(node.children) : [],
  );
}
