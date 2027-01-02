/**
 * Row and column operations on a table kept as source. Merged cells are laid out on
 * a grid first, and only the tags the operation needs are rewritten.
 */
import {
  readSourceTable,
  type ElementNode,
  type SourceTable,
  type ViewNode,
} from './html-table-source';

export const HTML_TABLE_OPERATIONS = [
  'addRowBefore',
  'addRowAfter',
  'deleteRow',
  'moveRowUp',
  'moveRowDown',
  'addColumnBefore',
  'addColumnAfter',
  'deleteColumn',
  'moveColumnLeft',
  'moveColumnRight',
] as const;
export type HtmlTableOperation = (typeof HTML_TABLE_OPERATIONS)[number];

export function isHtmlTableOperation(op: string): op is HtmlTableOperation {
  return HTML_TABLE_OPERATIONS.some((known) => known === op);
}

/** A cell by table (document order), row (display order) and column. */
export interface CellRef {
  table: number;
  row: number;
  col: number;
}

export type TableOperationResult = { source: string; focus: CellRef } | { error: string };

interface Cell {
  node: ElementNode;
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

interface Row {
  node: ElementNode;
  /** Index of the row group: a cell cannot span two of them. */
  group: number;
  header: boolean;
  /** Cells written in this row, in column order. */
  cells: Cell[];
}

interface Grid {
  rows: Row[];
  cells: Cell[];
  width: number;
  /** `<col>` elements in order. */
  cols: ElementNode[];
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

const isElement = (node: ViewNode): node is ElementNode => node.kind === 'element';
const childElements = (node: ElementNode, ...tags: string[]): ElementNode[] =>
  node.children.filter(isElement).filter((child) => tags.includes(child.tag));

function tables(nodes: readonly ViewNode[]): ElementNode[] {
  return nodes
    .filter(isElement)
    .flatMap((node) => [...(node.tag === 'table' ? [node] : []), ...tables(node.children)]);
}

const attribute = (node: ElementNode, name: string): string | undefined =>
  node.attrs.find((a) => a.name === name)?.value;

function span(node: ElementNode, name: 'colspan' | 'rowspan' | 'span'): number {
  const value = Number.parseInt(attribute(node, name) ?? '', 10);
  if (Number.isNaN(value) || value < 0) {
    return 1;
  }
  // `rowspan="0"` reaches the end of the row group.
  return name === 'rowspan' ? value || Infinity : Math.min(Math.max(value, 1), 1000);
}

/** The grid as a browser lays it out, or undefined when cells overlap. */
function layout(table: ElementNode): Grid | undefined {
  const sections = childElements(table, 'thead', 'tbody', 'tfoot', 'tr');
  const rank = (node: ElementNode): number =>
    node.tag === 'thead' ? 0 : node.tag === 'tfoot' ? 2 : 1;
  const groups: Array<{ tag: string; rows: ElementNode[] }> = [...sections]
    .sort((a, b) => rank(a) - rank(b))
    .map((section) => ({
      tag: section.tag,
      rows: section.tag === 'tr' ? [section] : childElements(section, 'tr'),
    }));

  const rows: Row[] = [];
  const cells: Cell[] = [];
  let width = 0;
  for (const [group, { tag, rows: trs }] of groups.entries()) {
    const first = rows.length;
    const taken = new Set<string>();
    for (const [index, tr] of trs.entries()) {
      const written = childElements(tr, 'td', 'th');
      const row: Row = {
        node: tr,
        group,
        header: tag === 'thead' || (written.length > 0 && written.every((c) => c.tag === 'th')),
        cells: [],
      };
      let col = 0;
      for (const node of written) {
        while (taken.has(`${index}:${col}`)) {
          col += 1;
        }
        const colSpan = span(node, 'colspan');
        const rowSpan = Math.min(span(node, 'rowspan'), trs.length - index);
        for (let r = index; r < index + rowSpan; r++) {
          for (let c = col; c < col + colSpan; c++) {
            if (taken.has(`${r}:${c}`)) {
              return undefined;
            }
            taken.add(`${r}:${c}`);
          }
        }
        const cell = { node, row: first + index, col, rowSpan, colSpan };
        row.cells.push(cell);
        cells.push(cell);
        col += colSpan;
        width = Math.max(width, col);
      }
      rows.push(row);
    }
  }
  const cols = [
    ...childElements(table, 'col'),
    ...childElements(table, 'colgroup').flatMap((g) => childElements(g, 'col')),
  ];
  return { rows, cells, width, cols };
}

const covers = (cell: Cell, row: number, col: number): boolean =>
  row >= cell.row &&
  row < cell.row + cell.rowSpan &&
  col >= cell.col &&
  col < cell.col + cell.colSpan;

/** The cell elements of all tables, in the order they are drawn. */
const cellElements = (nodes: readonly ViewNode[]): ElementNode[] =>
  nodes
    .filter(isElement)
    .flatMap((node) => [
      ...(node.tag === 'td' || node.tag === 'th' ? [node] : []),
      ...cellElements(node.children),
    ]);

/** Where the `index`th drawn cell sits, or undefined when its table has overlaps. */
export function cellRefAt(table: SourceTable, index: number): CellRef | undefined {
  const node = cellElements(table.nodes)[index];
  for (const [position, element] of tables(table.nodes).entries()) {
    const cell = layout(element)?.cells.find((c) => c.node === node);
    if (cell) {
      return { table: position, row: cell.row, col: cell.col };
    }
  }
  return undefined;
}

/** The drawn position of the cell covering `ref`. */
export function cellIndexOf(table: SourceTable, ref: CellRef): number {
  const target = tables(table.nodes)[ref.table];
  const cell = target && layout(target)?.cells.find((c) => covers(c, ref.row, ref.col));
  return cellElements(table.nodes).findIndex((node) => node === cell?.node);
}

class Rewrite {
  private readonly edits: Edit[] = [];

  constructor(private readonly source: string) {}

  insert(at: number, text: string): void {
    this.edits.push({ start: at, end: at, text });
  }

  replace(start: number, end: number, text: string): void {
    this.edits.push({ start, end, text });
  }

  /** Removes an element, with its line when it is alone on it. */
  remove(node: ElementNode): void {
    const indent = /\n[ \t]*$/.exec(this.source.slice(0, node.start))?.[0];
    const alone = indent !== undefined && /^[ \t]*(?:\n|$)/.test(this.source.slice(node.end));
    this.replace(alone ? node.start - indent.length : node.start, node.end, '');
  }

  /** What goes between siblings: a new line when `node` starts its own line. */
  separator(node: ElementNode): string {
    return /\n[ \t]*$/.exec(this.source.slice(0, node.start))?.[0] ?? '';
  }

  /** The change to the start tag of `node` that sets a span attribute; 1 removes it. */
  private spanEdit(node: ElementNode, name: string, value: number): Edit {
    const found = node.attrs.find((a) => a.name === name);
    if (found?.start !== undefined && found.end !== undefined) {
      if (value === 1) {
        const start = this.source[found.start - 1] === ' ' ? found.start - 1 : found.start;
        return { start, end: found.end, text: '' };
      }
      const written = this.source.slice(found.start, found.start + name.length);
      return { start: found.start, end: found.end, text: `${written}="${value}"` };
    }
    // A new attribute goes before `>` or `/>` and the spaces in front of it.
    let at = node.startTagEnd - 1;
    if (this.source[at - 1] === '/' && !node.attrs.some((a) => (a.end ?? 0) >= at)) {
      at -= 1;
    }
    while (/\s/.test(this.source[at - 1])) {
      at -= 1;
    }
    return { start: at, end: at, text: value === 1 ? '' : ` ${name}="${value}"` };
  }

  setSpan(node: ElementNode, name: 'colspan' | 'rowspan' | 'span', value: number): void {
    this.edits.push(this.spanEdit(node, name, value));
  }

  /** The source of `node` with a span attribute set. */
  withSpan(node: ElementNode, name: 'rowspan', value: number): string {
    const { start, end, text } = this.spanEdit(node, name, value);
    return this.source.slice(node.start, start) + text + this.source.slice(end, node.end);
  }

  text(start: number, end: number): string {
    return this.source.slice(start, end);
  }

  result(): string {
    // Later edits first; at one position, keep the order they were added in.
    const ordered = this.edits
      .map((edit, order) => ({ ...edit, order }))
      .sort((a, b) => b.start - a.start || b.end - a.end || b.order - a.order);
    let source = this.source;
    for (const { start, end, text } of ordered) {
      source = source.slice(0, start) + text + source.slice(end);
    }
    return source.replace(/\n(?:[ \t]*\n)+/g, '\n');
  }
}

const emptyCell = (header: boolean): string => (header ? '<th></th>' : '<td></td>');

/** Writes new cells into `row` so that they land before column `col`. */
function insertCells(edit: Rewrite, row: Row, col: number, count: number): void {
  const markup = emptyCell(row.header);
  const next = row.cells.find((c) => c.col >= col);
  const last = row.cells[row.cells.length - 1];
  for (let i = 0; i < count; i++) {
    if (next) {
      edit.insert(next.node.start, markup + edit.separator(next.node));
    } else if (last) {
      edit.insert(last.node.end, edit.separator(last.node) + markup);
    } else {
      const end = edit.text(row.node.start, row.node.end).lastIndexOf('</');
      edit.insert(row.node.start + end, markup);
    }
  }
}

function addRow(edit: Rewrite, grid: Grid, at: number, reference: Row): string | undefined {
  const within = (row: number): boolean => grid.rows[row]?.group === reference.group;
  const crossing = grid.cells.filter((c) => c.row < at && c.row + c.rowSpan > at && within(c.row));
  crossing.forEach((c) => edit.setSpan(c.node, 'rowspan', c.rowSpan + 1));
  const count = grid.width - crossing.reduce((sum, c) => sum + c.colSpan, 0);
  const next = within(at) ? grid.rows[at] : undefined;
  const model = next ?? grid.rows[at - 1];
  const separator = edit.separator(model.node);
  const inner = model.cells[0] ? edit.separator(model.cells[0].node) : '';
  const cells = Array.from({ length: count }, () => inner + emptyCell(reference.header)).join('');
  const markup = `<tr>${cells}${inner ? separator : ''}</tr>`;
  if (next) {
    edit.insert(next.node.start, markup + separator);
  } else {
    edit.insert(model.node.end, separator + markup);
  }
  return undefined;
}

function deleteRow(edit: Rewrite, grid: Grid, at: number): string | undefined {
  if (grid.rows.length === 1) {
    return 'The only row cannot be deleted.';
  }
  const below = grid.rows[at + 1];
  for (const cell of grid.cells) {
    if (cell.row < at && cell.row + cell.rowSpan > at) {
      edit.setSpan(cell.node, 'rowspan', cell.rowSpan - 1);
    } else if (cell.row === at && cell.rowSpan > 1) {
      // A merged cell keeps its content: it moves down to the next row.
      const markup = edit.withSpan(cell.node, 'rowspan', cell.rowSpan - 1);
      const next = below.cells.find((c) => c.col > cell.col);
      const last = below.cells[below.cells.length - 1];
      if (next) {
        edit.insert(next.node.start, markup + edit.separator(next.node));
      } else if (last) {
        edit.insert(last.node.end, edit.separator(last.node) + markup);
      } else {
        const end = edit.text(below.node.start, below.node.end).lastIndexOf('</');
        edit.insert(below.node.start + end, markup);
      }
    }
  }
  edit.remove(grid.rows[at].node);
  return undefined;
}

/** First index of each run of rows or columns that merged cells tie together. */
function blockStarts(size: number, crosses: (boundary: number) => boolean): number[] {
  return Array.from({ length: size }, (_, i) => i).filter((i) => i === 0 || !crosses(i));
}

interface Blocks {
  /** [start, end) of the block holding the selection, and of its neighbour. */
  own: [number, number];
  other: [number, number];
}

function neighbours(
  starts: number[],
  size: number,
  at: number,
  direction: -1 | 1,
): Blocks | undefined {
  const bounds = starts.map((start, i): [number, number] => [start, starts[i + 1] ?? size]);
  const index = bounds.findIndex(([start, end]) => at >= start && at < end);
  const other = bounds[index + direction];
  return other ? { own: bounds[index], other } : undefined;
}

const MERGED_EVERYWHERE = 'Merged cells tie these together, so there is nowhere to move.';

function moveRow(edit: Rewrite, grid: Grid, at: number, direction: -1 | 1): string | number {
  const { group } = grid.rows[at];
  const first = grid.rows.findIndex((r) => r.group === group);
  const size = grid.rows.filter((r) => r.group === group).length;
  const starts = blockStarts(size, (i) =>
    grid.cells.some((c) => c.row < first + i && c.row + c.rowSpan > first + i && c.row >= first),
  );
  const blocks = neighbours(starts, size, at - first, direction);
  if (!blocks) {
    if (starts.length === 1 && size > 1) {
      return MERGED_EVERYWHERE;
    }
    const beyond = grid.rows[direction < 0 ? first - 1 : first + size];
    return beyond
      ? 'Rows cannot move between header, body and footer.'
      : `This row is already at the ${direction < 0 ? 'top' : 'bottom'}.`;
  }
  const range = ([start, end]: [number, number]): [number, number] => [
    grid.rows[first + start].node.start,
    grid.rows[first + end - 1].node.end,
  ];
  const own = range(blocks.own);
  const other = range(blocks.other);
  edit.replace(own[0], own[1], edit.text(...other));
  edit.replace(other[0], other[1], edit.text(...own));
  const moved = direction * (blocks.other[1] - blocks.other[0]);
  return at + moved;
}

function addColumn(edit: Rewrite, grid: Grid, at: number): undefined {
  const crossing = grid.cells.filter((c) => c.col < at && c.col + c.colSpan > at);
  crossing.forEach((c) => edit.setSpan(c.node, 'colspan', c.colSpan + 1));
  for (const [index, row] of grid.rows.entries()) {
    if (!crossing.some((c) => index >= c.row && index < c.row + c.rowSpan)) {
      // A short row needs no cell when nothing of it follows the new column.
      const reaches = grid.cells.some((c) => covers(c, index, at - 1));
      if (at === 0 || reaches) {
        insertCells(edit, row, at, 1);
      }
    }
  }
  let start = 0;
  for (const col of grid.cols) {
    const width = span(col, 'span');
    if (at > start && at < start + width) {
      edit.setSpan(col, 'span', width + 1);
      return undefined;
    }
    if (at === start) {
      edit.insert(col.start, `<col>${edit.separator(col)}`);
      return undefined;
    }
    start += width;
  }
  const last = grid.cols[grid.cols.length - 1];
  if (last && at === start) {
    edit.insert(last.end, `${edit.separator(last)}<col>`);
  }
  return undefined;
}

function deleteColumn(edit: Rewrite, grid: Grid, at: number): string | undefined {
  if (grid.width === 1) {
    return 'The only column cannot be deleted.';
  }
  for (const cell of grid.cells) {
    if (at >= cell.col && at < cell.col + cell.colSpan) {
      if (cell.colSpan > 1) {
        edit.setSpan(cell.node, 'colspan', cell.colSpan - 1);
      } else {
        edit.remove(cell.node);
      }
    }
  }
  let start = 0;
  for (const col of grid.cols) {
    const width = span(col, 'span');
    if (at >= start && at < start + width) {
      if (width > 1) {
        edit.setSpan(col, 'span', width - 1);
      } else {
        edit.remove(col);
      }
      break;
    }
    start += width;
  }
  return undefined;
}

function moveColumn(edit: Rewrite, grid: Grid, at: number, direction: -1 | 1): string | number {
  const starts = blockStarts(grid.width, (i) =>
    grid.cells.some((c) => c.col < i && c.col + c.colSpan > i),
  );
  const blocks = neighbours(starts, grid.width, at, direction);
  if (!blocks) {
    return starts.length === 1 && grid.width > 1
      ? MERGED_EVERYWHERE
      : `This column is already at the ${direction < 0 ? 'left' : 'right'} edge.`;
  }
  const [left, right] = direction < 0 ? [blocks.other, blocks.own] : [blocks.own, blocks.other];
  const inside = (cells: Cell[], [start, end]: [number, number]): Cell[] =>
    cells.filter((c) => c.col >= start && c.col < end);
  for (const [index, row] of grid.rows.entries()) {
    const leftCells = inside(row.cells, left);
    const rightCells = inside(row.cells, right);
    const range = (cells: Cell[]): [number, number] => [
      cells[0].node.start,
      cells[cells.length - 1].node.end,
    ];
    if (leftCells.length > 0 && rightCells.length > 0) {
      const a = range(leftCells);
      const b = range(rightCells);
      edit.replace(a[0], a[1], edit.text(...b));
      edit.replace(b[0], b[1], edit.text(...a));
    } else if (leftCells.length > 0) {
      // A short row: fill the other side so that its cells move along.
      const filled = grid.cells.some((c) => covers(c, index, right[0]));
      if (!filled) {
        insertCells(edit, row, leftCells[0].col, right[1] - right[0]);
      }
    }
  }
  // `<col>` elements move with their columns when none of them straddles a block.
  let start = 0;
  const ranges = grid.cols.map((col) => {
    const range: [number, number] = [start, (start += span(col, 'span'))];
    return { col, range };
  });
  const colsIn = ([from, to]: [number, number]): ElementNode[] | undefined => {
    const found = ranges.filter((r) => r.range[0] < to && r.range[1] > from);
    const exact = found.every((r) => r.range[0] >= from && r.range[1] <= to);
    return exact && found.length > 0 && found[found.length - 1].range[1] === to
      ? found.map((r) => r.col)
      : undefined;
  };
  const a = colsIn(left);
  const b = colsIn(right);
  if (a && b) {
    const first: [number, number] = [a[0].start, a[a.length - 1].end];
    const second: [number, number] = [b[0].start, b[b.length - 1].end];
    edit.replace(first[0], first[1], edit.text(...second));
    edit.replace(second[0], second[1], edit.text(...first));
  }
  return at + direction * (blocks.other[1] - blocks.other[0]);
}

export function applyTableOperation(
  source: string,
  ref: CellRef,
  op: HtmlTableOperation,
): TableOperationResult {
  const table = readSourceTable(source);
  const target = tables(table.nodes)[ref.table];
  const grid = target && layout(target);
  const cell = grid?.cells.find((c) => covers(c, ref.row, ref.col));
  if (!table.editable) {
    return { error: 'This table has broken tags. Edit it in Source mode.' };
  }
  if (!grid || !cell) {
    return { error: 'Cells of this table overlap. Edit it in Source mode.' };
  }
  const edit = new Rewrite(table.source);
  const focus = { ...ref, row: cell.row, col: cell.col };
  let outcome: string | number | undefined;
  switch (op) {
    case 'addRowBefore':
      outcome = addRow(edit, grid, cell.row, grid.rows[cell.row]);
      break;
    case 'addRowAfter':
      focus.row = cell.row + cell.rowSpan;
      outcome = addRow(edit, grid, focus.row, grid.rows[cell.row]);
      break;
    case 'deleteRow':
      outcome = deleteRow(edit, grid, cell.row);
      focus.row = Math.min(cell.row, grid.rows.length - 2);
      break;
    case 'moveRowUp':
    case 'moveRowDown':
      outcome = moveRow(edit, grid, cell.row, op === 'moveRowUp' ? -1 : 1);
      focus.row = typeof outcome === 'number' ? outcome : focus.row;
      break;
    case 'addColumnBefore':
      outcome = addColumn(edit, grid, cell.col);
      break;
    case 'addColumnAfter':
      focus.col = cell.col + cell.colSpan;
      outcome = addColumn(edit, grid, focus.col);
      break;
    case 'deleteColumn':
      outcome = deleteColumn(edit, grid, cell.col);
      focus.col = Math.min(cell.col, grid.width - 2);
      break;
    case 'moveColumnLeft':
    case 'moveColumnRight':
      outcome = moveColumn(edit, grid, cell.col, op === 'moveColumnLeft' ? -1 : 1);
      focus.col = typeof outcome === 'number' ? outcome : focus.col;
      break;
  }
  if (typeof outcome === 'string') {
    return { error: outcome };
  }
  const result = edit.result();
  return readSourceTable(result).editable
    ? { source: result, focus }
    : { error: 'This table cannot be changed safely here. Edit it in Source mode.' };
}
