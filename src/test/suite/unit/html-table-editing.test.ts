import * as assert from 'assert';
import { arb, assertProperty, type Prng } from '../../helpers/pbt';
import { bootEditorWebviewInJsdom, type WebviewHarness } from '../../helpers/webview-jsdom-harness';
import {
  docToJson,
  jsonToDoc,
  parseMarkdown,
  serializeMarkdown,
} from '../../../serializers/markdown-serializer';
import { diffText, readSourceTable, replaceText } from '../../../utils/html-table-source';
import { sleep } from '../../helpers/test-utils';

const pieces = [
  ...['a', 'b c', ' ', '\n', '&amp;', '&nbsp;', '&copy;', '&#x1F600;', '😀', '& ', '>'],
  ...['<br>', '<strong>s</strong>', '<em></em>', '<img src="a.png">', '<!-- c -->'],
  ...['<a href="http://e.com">l</a>', '<ul><li>i</li></ul>', '\n    ', '<video></video>'],
  ...['<table><tr><td>n</td></tr></table>', '<span style="color:red">r</span>'],
];

function generate(rng: Prng): string {
  const cell = (): string => `<td>${arb.array(arb.oneOf(pieces), 0, 4)(rng).join('')}</td>`;
  const row = (): string => `  <tr>${arb.array(cell, 1, 3)(rng).join('')}</tr>`;
  return `<table class="x">\n${arb.array(row, 1, 3)(rng).join('\n')}\n</table>`.replace(
    /\n[ \t]*(?=\n)/g,
    '',
  );
}

suite('editing a kept HTML table', () => {
  test('an edit rewrites only the touched characters', () => {
    let edited = 0;
    assertProperty(
      'local edit',
      (rng) => ({ source: generate(rng), pick: rng.next(), at: rng.next(), cut: rng.next() }),
      ({ source, pick, at, cut }) => {
        const table = readSourceTable(source);
        if (!table.editable || table.texts.length === 0) {
          return;
        }
        edited += 1;
        const segment = table.texts[Math.floor(pick * table.texts.length)];
        // Caret positions are between characters, never inside a surrogate pair.
        const chars = Array.from(segment.value);
        const first = Math.floor(at * (chars.length + 1));
        const count = Math.floor(cut * (chars.length - first + 1));
        const from = chars.slice(0, first).join('').length;
        const to = chars.slice(0, first + count).join('').length;
        const result = replaceText(table.source, [{ segment, from, to, text: '<Z>' }]);
        const start = segment.offsets[from];
        const end = segment.offsets[to];
        const expected = `${table.source.slice(0, start)}&lt;Z&gt;${table.source.slice(end)}`;
        assert.strictEqual(result, expected.replace(/\n(?:[ \t]*\n)+/g, '\n'));
        const saved = serializeMarkdown(parseMarkdown(`${result}\n`));
        assert.ok(readSourceTable(result).editable, result);
        assert.ok(saved.includes('&lt;Z&gt;') || saved.includes('<Z>'), saved);
      },
      { runs: 20000, seed: 1 },
    );
    assert.ok(edited > 300, String(edited));
  });

  test('deleting all text never leaves a blank line that would split the block', () => {
    const table = readSourceTable('<table class="x">\n<tr><td>\n  a\n</td></tr>\n</table>');
    const [segment] = table.texts;
    const result = replaceText(table.source, [{ segment, from: 0, to: 1, text: '' }]);
    assert.ok(!/\n[ \t]*\n/.test(result), result);
    assert.strictEqual(readSourceTable(result).texts.length, 1);
  });

  test('broken tables are shown but not edited', () => {
    for (const source of [
      '<table><tr><td>a</table>',
      '<table><tr><td>a\n\nb</td></tr></table>',
      '<table><tr><td>a</span></td></tr></table>',
      '<table>stray<tr><td>a</td></tr></table>',
    ]) {
      assert.strictEqual(readSourceTable(source).editable, false, source);
    }
  });

  test('diffText finds the single changed range', () => {
    assertProperty(
      'diff',
      arb.tuple(arb.stringFrom('ab ', 0, 6), arb.stringFrom('ab ', 0, 6)),
      ([before, after]) => {
        const { from, to, text } = diffText(before, after);
        assert.strictEqual(before.slice(0, from) + text + before.slice(to), after);
      },
    );
    assert.deepStrictEqual(diffText('a😀', 'a😁'), { from: 1, to: 3, text: '😁' });
  });

  const markdown =
    'Intro\n\n<table class="x">\n<tr><td colspan="2">alpha <b>beta</b></td></tr>\n' +
    '<tr><td><img src="a.png"></td><td>alpha&nbsp;1</td></tr>\n</table>\n';

  function boot(): WebviewHarness {
    return bootEditorWebviewInJsdom({
      initMessage: {
        docJson: docToJson(parseMarkdown(markdown)),
        markdownText: markdown,
        readonly: false,
        uri: 'file:///w/doc.md',
        editorMode: 'markdown',
      },
    });
  }

  async function saved(harness: WebviewHarness): Promise<string> {
    await sleep(600);
    const update = [...harness.postedMessages].reverse().find((m) => m.docJson);
    return update ? serializeMarkdown(jsonToDoc(update.docJson as string)) : markdown;
  }

  test('typing in a cell saves only that text', async () => {
    const harness = boot();
    try {
      const text = harness.document.querySelector('#editor b .html-table-text');
      assert.ok(text);
      text.textContent = 'gamma';
      text.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
      assert.strictEqual(await saved(harness), markdown.replace('beta', 'gamma'));
    } finally {
      harness.dispose();
    }
  });

  test('an element can be deleted as a whole', async () => {
    const harness = boot();
    try {
      const buttons = harness.document.querySelectorAll('#editor .html-table-part button');
      assert.strictEqual(buttons[1]?.textContent, 'Delete');
      buttons[1].click();
      assert.strictEqual(await saved(harness), markdown.replace('<img src="a.png">', ''));
    } finally {
      harness.dispose();
    }
  });

  test('find and replace reach the text of a kept table', async () => {
    const harness = boot();
    try {
      harness.sendHostMessage({ type: 'openFind', showReplace: true });
      const input = harness.document.getElementById('find-input')!;
      input.value = 'alpha';
      input.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
      assert.strictEqual(harness.document.getElementById('find-count')?.textContent, '1 of 2');
      assert.strictEqual(harness.document.querySelectorAll('.html-table-block mark').length, 2);
      harness.document.getElementById('replace-input')!.value = 'omega';
      harness.document.querySelector('[data-action="replace-all"]')!.click();
      assert.strictEqual(await saved(harness), markdown.replaceAll('alpha', 'omega'));
    } finally {
      harness.dispose();
    }
  });

  test('toolbar commands do nothing while the caret is in a kept table', async () => {
    const harness = boot();
    try {
      const window = harness.window as unknown as {
        getSelection(): { collapse(node: unknown, offset: number): void };
      };
      const text = harness.document.querySelector('#editor b .html-table-text');
      window.getSelection().collapse(text, 0);
      harness.document.querySelector('#toolbar [data-cmd="horizontalRule"]')!.click();
      assert.strictEqual(await saved(harness), markdown);
    } finally {
      harness.dispose();
    }
  });

  test('table menu, right click and Alt+Arrow change rows and columns', async () => {
    const harness = boot();
    try {
      const window = harness.window as unknown as {
        getSelection(): { collapse(node: unknown, offset: number): void };
        MouseEvent: new (type: string, init: object) => object;
        KeyboardEvent: new (type: string, init: object) => object;
      };
      interface Node {
        textContent: string | null;
        disabled: boolean;
        title: string;
        click(): void;
        closest(selector: string): Node;
        dispatchEvent(event: object): boolean;
      }
      const document = harness.document as unknown as {
        querySelector(selector: string): Node;
        querySelectorAll(selector: string): ArrayLike<Node>;
        getElementById(id: string): Node;
      };
      const text = (value: string): Node =>
        Array.from(document.querySelectorAll('#editor .html-table-text')).find(
          (span) => span.textContent === value,
        )!;
      const item = (menu: string, op: string): Node =>
        document.querySelector(`#${menu} [data-table-op="${op}"]`);

      const rightClick = (value: string): void => {
        text(value)
          .closest('td')
          .dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      };
      window.getSelection().collapse(text('beta'), 0);
      document.getElementById('table-menu-btn').click();
      assert.strictEqual(item('table-menu-panel', 'convertToGfm').disabled, true);
      item('table-menu-panel', 'addRowAfter').click();
      const added = markdown.replace('</tr>', '</tr>\n<tr><td></td><td></td></tr>');
      assert.strictEqual(await saved(harness), added);

      rightClick('beta');
      assert.strictEqual(item('table-context-menu', 'deleteTable').disabled, true);
      assert.strictEqual(item('table-context-menu', 'deleteRow').disabled, false);
      assert.strictEqual(item('table-context-menu', 'moveRowUp').disabled, true);
      assert.match(item('table-context-menu', 'moveRowUp').title, /already at the top/);
      item('table-context-menu', 'deleteColumn').click();
      // The merged cell shrinks and keeps its content.
      const narrowed = added
        .replace(' colspan="2"', '')
        .replace('<td></td><td></td>', '<td></td>')
        .replace('<td><img src="a.png"></td>', '');
      assert.strictEqual(await saved(harness), narrowed);

      const cell = text('alpha\u00a01');
      window.getSelection().collapse(cell, 0);
      cell.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowUp',
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      assert.strictEqual(
        await saved(harness),
        narrowed.replace(
          '<tr><td></td></tr>\n<tr><td>alpha&nbsp;1</td></tr>',
          '<tr><td>alpha&nbsp;1</td></tr>\n<tr><td></td></tr>',
        ),
      );
    } finally {
      harness.dispose();
    }
  });

  test('read-only mode stops editing', () => {
    const harness = boot();
    try {
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      assert.strictEqual(
        harness.document.querySelectorAll('.html-table-text[contenteditable="true"]').length,
        0,
      );
    } finally {
      harness.dispose();
    }
  });
});
