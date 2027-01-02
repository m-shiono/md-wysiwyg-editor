import * as assert from 'assert';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { assertProperty, type Prng } from '../../helpers/pbt';
import {
  applyTableOperation,
  HTML_TABLE_OPERATIONS,
  type CellRef,
  type HtmlTableOperation,
} from '../../../utils/html-table-grid';

type Element = DefaultTreeAdapterTypes.Element;

/** The table as a grid of cell labels, read the way a browser lays it out. */
function grid(source: string): string[][] {
  const rows: Element[][] = [];
  const walk = (node: DefaultTreeAdapterTypes.ChildNode, group: Element[] | undefined): void => {
    if (!('tagName' in node)) {
      return;
    }
    if (node.tagName === 'tr') {
      group!.push(node);
      return;
    }
    const own = ['thead', 'tbody', 'tfoot'].includes(node.tagName) ? [] : undefined;
    if (own) {
      rows.push(own);
    }
    node.childNodes.forEach((child) => walk(child, own ?? group));
  };
  parseFragment(source).childNodes.forEach((node) => walk(node, undefined));

  const result: string[][] = [];
  for (const group of rows) {
    const first = result.length;
    group.forEach(() => result.push([]));
    group.forEach((tr, index) => {
      let col = 0;
      for (const cell of tr.childNodes.filter((c): c is Element => 'tagName' in c)) {
        while (result[first + index][col] !== undefined) {
          col += 1;
        }
        const value = (name: string): number =>
          Number(cell.attrs.find((a) => a.name === name)?.value ?? 1);
        const text = cell.childNodes[0] as DefaultTreeAdapterTypes.TextNode | undefined;
        for (let r = index; r < Math.min(index + value('rowspan'), group.length); r++) {
          for (let c = col; c < col + value('colspan'); c++) {
            assert.strictEqual(result[first + r][c], undefined, `overlap in ${source}`);
            result[first + r][c] = text?.value ?? '';
          }
        }
        col += value('colspan');
      }
    });
  }
  return result;
}

/** A well-formed table with random merged cells and uniquely labelled cells. */
function generate(rng: Prng): { source: string; ref: CellRef } {
  const width = rng.int(1, 4);
  const multiline = rng.bool();
  const join = multiline ? '\n    ' : '';
  const cells: CellRef[] = [];
  let label = 0;
  let rowOffset = 0;
  const group = (tag: string, height: number): string => {
    const taken = new Set<string>();
    const rows: string[] = [];
    for (let r = 0; r < height; r++) {
      const row: string[] = [];
      for (let c = 0; c < width; c++) {
        if (taken.has(`${r}:${c}`)) {
          continue;
        }
        let colSpan = 1;
        while (c + colSpan < width && !taken.has(`${r}:${c + colSpan}`) && rng.bool(0.25)) {
          colSpan += 1;
        }
        const rowSpan = rng.bool(0.25) ? rng.int(1, height - r) : 1;
        for (let y = r; y < r + rowSpan; y++) {
          for (let x = c; x < c + colSpan; x++) {
            taken.add(`${y}:${x}`);
          }
        }
        const attrs =
          (colSpan > 1 ? ` colspan="${colSpan}"` : '') +
          (rowSpan > 1 ? ` rowspan=${rowSpan}` : '') +
          (rng.bool(0.2) ? ' title="rowspan=9"' : '');
        cells.push({ table: 0, row: rowOffset + r, col: c });
        row.push(`<td${attrs}>c${label++}</td>`);
      }
      rows.push(`<tr>${join}${row.join(join)}${multiline ? '\n  ' : ''}</tr>`);
    }
    rowOffset += height;
    const body = rows.join(multiline ? '\n  ' : '\n');
    return tag ? `<${tag}>\n  ${body}\n</${tag}>` : body;
  };
  const head = rng.bool(0.3) ? group('thead', rng.int(1, 2)) : '';
  const body = group(head || rng.bool() ? 'tbody' : '', rng.int(1, 4));
  const colgroup = rng.bool(0.3) ? `<colgroup>${'<col>'.repeat(width)}</colgroup>\n` : '';
  const source = `<table>\n${colgroup}${head}${head ? '\n' : ''}  ${body}\n</table>`;
  return { source, ref: rng.pick(cells) };
}

const apply = (source: string, ref: CellRef, op: HtmlTableOperation): string => {
  const result = applyTableOperation(source, ref, op);
  assert.ok('source' in result, 'error' in result ? result.error : '');
  return result.source;
};

const transpose = <T>(rows: T[][]): T[][] => rows[0].map((_, c) => rows.map((row) => row[c]));
const sorted = (rows: string[][]): string[] => rows.map((row) => row.join('|')).sort();

suite('row and column operations on a kept HTML table', () => {
  test('every operation keeps the grid rectangular and keeps the other content', () => {
    const done = new Map<string, number>();
    assertProperty(
      'grid operations',
      (rng) => ({ ...generate(rng), op: rng.pick([...HTML_TABLE_OPERATIONS]) }),
      ({ source, ref, op }) => {
        const result = applyTableOperation(source, ref, op);
        if ('error' in result) {
          return;
        }
        done.set(op, (done.get(op) ?? 0) + 1);
        const before = grid(source);
        const after = grid(result.source);
        const where = `${op} ${JSON.stringify(ref)}\n${source}\n=>\n${result.source}`;
        assert.ok(!/\n[ \t]*\n/.test(result.source), where);
        // Surviving cells are byte for byte what they were, spans aside.
        const cells = (html: string): string[] =>
          html.replace(/ (?:col|row)span="?\d+"?(?=[ >])/g, '').match(/<td[^>]*>c\d+<\/td>/g) ?? [];
        const original = new Set(cells(source));
        assert.ok(
          cells(result.source).every((cell) => original.has(cell)),
          where,
        );
        const width = before[0].length;
        if (source.includes('<colgroup>')) {
          const cols = result.source.match(/<col>/g)?.length ?? 0;
          assert.strictEqual(cols, after[0].length, where);
        }
        for (const row of after) {
          assert.strictEqual(Object.keys(row).length, row.length, where);
        }
        const columns = op.includes('Column');
        const delta = op.startsWith('add') ? 1 : op.startsWith('delete') ? -1 : 0;
        assert.strictEqual(after.length, before.length + (columns ? 0 : delta), where);
        for (const row of after) {
          assert.strictEqual(row.length, width + (columns ? delta : 0), where);
        }
        const a = columns ? transpose(before) : before;
        const b = columns ? transpose(after) : after;
        if (op.startsWith('move')) {
          // Whole rows or columns change places.
          assert.deepStrictEqual(sorted(b), sorted(a), where);
          assert.notDeepStrictEqual(b, a, where);
        } else if (op.startsWith('add')) {
          const at = b.findIndex((_, i) =>
            b.filter((__, j) => j !== i).every((row, j) => row.join('|') === a[j].join('|')),
          );
          assert.ok(at >= 0, where);
        } else {
          const at = a.findIndex((_, i) =>
            a.filter((__, j) => j !== i).every((row, j) => row.join('|') === b[j].join('|')),
          );
          assert.ok(at >= 0, where);
        }
      },
      { runs: 5000 },
    );
    for (const op of HTML_TABLE_OPERATIONS) {
      assert.ok((done.get(op) ?? 0) > 50, `${op}: ${done.get(op)}`);
    }
  });

  const table =
    '<table class="x">\n' +
    '  <tr><td rowspan="2">a</td><td>b</td></tr>\n' +
    '  <tr><td style="color: red">c</td></tr>\n' +
    '  <tr><td colspan="2">d</td></tr>\n' +
    '</table>';
  const cell = (row: number, col: number): CellRef => ({ table: 0, row, col });

  test('a row added inside a merged cell widens it', () => {
    assert.strictEqual(
      apply(table, cell(0, 1), 'addRowAfter'),
      table
        .replace('rowspan="2"', 'rowspan="3"')
        .replace('</tr>\n  <tr><td style', '</tr>\n  <tr><td></td></tr>\n  <tr><td style'),
    );
  });

  test('a span is rewritten in place however the tag is written', () => {
    const cases: Array<[string, string]> = [
      ['<td ROWSPAN=2 title="a>b">', '<td ROWSPAN="3" title="a>b">'],
      ["<td title='rowspan=9' rowspan = '2'>", '<td title=\'rowspan=9\' rowspan="3">'],
      ['<td data-x=a/ rowspan=2>', '<td data-x=a/ rowspan="3">'],
    ];
    for (const [before, after] of cases) {
      const source = table.replace('<td rowspan="2">', before);
      assert.strictEqual(
        apply(source, cell(0, 1), 'addRowAfter'),
        source
          .replace(before, after)
          .replace('</tr>\n  <tr><td style', '</tr>\n  <tr><td></td></tr>\n  <tr><td style'),
      );
    }
    for (const tag of ['<td>', '<td >', '<td title=a/>']) {
      const source = `<table>\n<tr>${tag}a</td><td>b</td></tr>\n<tr><td>c</td><td>d</td></tr>\n</table>`;
      const result = apply(source, cell(0, 1), 'addColumnBefore');
      assert.ok(result.includes(`<tr>${tag}a</td><td></td><td>b</td>`), result);
      const widened = apply(
        source.replace('<td>c</td><td>d</td>', '<td colspan="2">c</td>'),
        cell(0, 1),
        'addColumnBefore',
      );
      assert.ok(widened.includes('<td colspan="3">c</td>'), widened);
    }
  });

  test('a column element keeps its self-closing slash', () => {
    const source =
      '<table>\n<colgroup><col span="2" /><col/></colgroup>\n' +
      '<tr><td>a</td><td>b</td><td>c</td></tr>\n</table>';
    assert.ok(apply(source, cell(0, 0), 'addColumnAfter').includes('<col span="3" /><col/>'));
    assert.ok(apply(source, cell(0, 0), 'deleteColumn').includes('<col /><col/>'));
  });

  test('deleting the first row of a merged cell keeps the cell', () => {
    assert.strictEqual(
      apply(table, cell(0, 1), 'deleteRow'),
      table
        .replace('  <tr><td rowspan="2">a</td><td>b</td></tr>\n', '')
        .replace('<td style', '<td>a</td><td style'),
    );
  });

  test('rows tied by a merged cell move together', () => {
    assert.strictEqual(
      apply(table, cell(2, 0), 'moveRowUp'),
      '<table class="x">\n' +
        '  <tr><td colspan="2">d</td></tr>\n' +
        '  <tr><td rowspan="2">a</td><td>b</td></tr>\n' +
        '  <tr><td style="color: red">c</td></tr>\n' +
        '</table>',
    );
  });

  test('a move with nowhere to go says why', () => {
    const blocked: Array<[CellRef, HtmlTableOperation, RegExp]> = [
      [cell(2, 0), 'moveColumnRight', /Merged cells/],
      [cell(0, 0), 'moveRowUp', /already at the top/],
    ];
    for (const [ref, op, reason] of blocked) {
      const result = applyTableOperation(table, ref, op);
      assert.ok('error' in result);
      assert.match(result.error, reason);
    }
    const grouped =
      '<table>\n<thead><tr><th>h</th></tr></thead>\n<tbody><tr><td>a</td></tr></tbody>\n</table>';
    const result = applyTableOperation(grouped, cell(1, 0), 'moveRowUp');
    assert.ok('error' in result);
    assert.match(result.error, /between header, body and footer/);
  });
});
