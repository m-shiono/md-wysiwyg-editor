import * as assert from 'assert';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { arb, assertProperty, type Arbitrary, type Prng } from '../../helpers/pbt';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';
import {
  docToJson,
  parseMarkdown,
  serializeMarkdown,
} from '../../../serializers/markdown-serializer';
import { rewriteImageUrisInDocJson } from '../../../utils/image-uri-rewrite';
import { parseTableStyle } from '../../../utils/table-style';

const roundTrip = (markdown: string): string => serializeMarkdown(parseMarkdown(markdown));

/** What a table says: cells, their alignment, and each character with its formatting. */
function meaning(html: string): unknown[] {
  const names: Record<string, string> = { b: 'strong', i: 'em', s: 'del' };
  const out: unknown[] = [];
  const walk = (node: DefaultTreeAdapterTypes.ChildNode, marks: string[]): void => {
    if (node.nodeName === '#text') {
      for (const char of (node as DefaultTreeAdapterTypes.TextNode).value) {
        if (!/\s/.test(char)) {
          out.push([char, [...marks].sort()]);
        }
      }
      return;
    }
    const element = node as DefaultTreeAdapterTypes.Element;
    const tag = names[element.tagName] ?? element.tagName;
    const isMark = ['strong', 'em', 'del', 'code', 'a'].includes(tag);
    // `style="text-align: …"` is saved as `align` (systemspec §3).
    const attrs = element.attrs
      .map((a) => `${a.name}=${a.value}`.replace(/^style=text-align: /, 'align='))
      .sort();
    if (!isMark) {
      out.push([tag, attrs]);
    }
    const next = isMark ? [...marks, [tag, ...attrs].join(' ')] : marks;
    element.childNodes.forEach((child) => walk(child, next));
    if (!isMark) {
      out.push(`/${tag}`);
    }
  };
  parseFragment(html).childNodes.forEach((child) => walk(child, []));
  return out;
}

const inline: Arbitrary<string> = arb.oneOf([
  ...['a', 'b c', ' & ', '&amp;', '&lt;x&gt;', '&nbsp;', '&copy;', 'x < y', '|', '*', '\n'],
  ...['<br>', '<br/>', '<strong>s</strong>', '<em><b>n</b></em>', '<code>c</code>'],
  ...['<strong>1<br>2</strong>', '<code><em>c</em></code>', '<a href="http://e.com">l</a>'],
  ...['<a href="http://e.com" title="t">l</a>', '<a href="javascript:x">l</a>', '<u>u</u>'],
  ...['<img src="a.png">', '<span style="color:red">r</span>', '<!-- note -->', '</span>'],
  ...['<ul><li>i</li></ul>', '<br><ol><li>1</li><li>2</li></ol>', '<div>d</div>'],
  ...['<ul><li><input type="checkbox" checked disabled /> t</li></ul>', '<p>p</p>'],
  ...['<table><tr><td>n</td></tr></table>', '<i></i>'],
]);

function generateTable(rng: Prng): string {
  const pick = <T>(values: T[]): T => rng.pick(values);
  const plain = rng.bool(0.5);
  const cellAttr = (): string =>
    plain
      ? ''
      : pick(['', '', ' align="left"', ' style="text-align: right"', ' colspan="2"', ' width="9"']);
  const cell = (): string => {
    const tag = pick(['td', 'th']);
    const body = arb.array(inline, 0, 3)(rng).join('');
    return `<${tag}${cellAttr()}>${body}${rng.bool(0.95) ? `</${tag}>` : ''}`;
  };
  const row = (): string => `<tr>${arb.array(cell, 1, 3)(rng).join('')}</tr>`;
  const rows = arb.array(row, 1, 3)(rng).join('\n');
  const open = pick(['<table>', '<table>', '<table>', '<table class="x">']);
  const head = plain ? '' : pick(['', '', '<caption>c</caption>', '<thead></thead>']);
  return `${open}\n${head}${rows}\n</table>\n`;
}

suite('HTML tables the Visual model cannot hold', () => {
  const kept = [
    '<table>\n<tr><td rowspan="2">a</td><td>b</td></tr>\n<tr><td>c</td></tr>\n</table>\n',
    '<table class="x"><tr><td>a</td></tr></table>\n',
    '<table><caption>c</caption><tr><td>a</td></tr></table>\n',
    '<table><tbody><tr><td>a</td></tr></tbody></table>\n',
    '<table><tr><td><img src="a.png"></td></tr></table>\n',
    '<table><tr><td align="left">a</td></tr><tr><td>b</td></tr></table>\n',
    '<table><tr><td>a&nbsp;b</td></tr></table>\n',
    '<table><tr><td onclick="x()">a<script>y()</script></td></tr></table>\n',
    '<div align="center">\n<table><tr><td>a</td></tr></table>\n</div>\n',
    '<table>\n  <tr>\n    <td>a\n\n    </td>\n  </tr>\n</table>\n',
    '<table>\n<tr><td>\n\n**bold**\n\n</td></tr>\n</table>\n',
    '<table class="x"><tr><td><pre>\n|-|\n</pre></td></tr></table>\n',
    '<table>\n<tr><td>two blank lines\n\n\n</td></tr>\n</table>\n',
  ];

  kept.forEach((source, index) => {
    test(`kept as written after an edit elsewhere: case ${index + 1}`, () => {
      const markdown = `Intro\n\n${source}\nOutro\n`;
      const doc = parseMarkdown(markdown);
      assert.strictEqual(doc.content[1]?.type, 'htmlBlock');
      doc.content[0] = { type: 'paragraph', content: [{ type: 'text', text: 'Edited' }] };
      assert.strictEqual(serializeMarkdown(doc), markdown.replace('Intro', 'Edited'));
    });
  });

  test('rows, cells and text formatting stay editable', () => {
    const doc = parseMarkdown(
      '<table>\n<tr><th align="center">a<br><b>b</b></th></tr>\n' +
        '<tr><td align="center"><ul><li>i</li></ul></td></tr>\n</table>\n',
    );
    assert.strictEqual(doc.content[0]?.type, 'table');
  });

  test('a table is either kept byte for byte or saved without changing its meaning', () => {
    const seen = { kept: 0, editable: 0 };
    assertProperty(
      'no loss',
      generateTable,
      (source) => {
        if (!source.startsWith('<table') || !source.endsWith('\n')) {
          return; // shrunk candidates that are no longer a table
        }
        const markdown = source.replace(/\n{2,}/g, '\n');
        const doc = parseMarkdown(markdown);
        const saved = serializeMarkdown(doc);
        if (doc.content[0]?.type === 'table') {
          seen.editable += 1;
          assert.deepStrictEqual(meaning(saved), meaning(markdown));
        } else {
          seen.kept += 1;
          assert.strictEqual(saved, markdown);
        }
        assert.strictEqual(roundTrip(saved), saved);
      },
      { runs: 3000 },
    );
    assert.ok(seen.editable > 100 && seen.kept > 100, JSON.stringify(seen));
  });

  test('display styles cannot load resources or overlap other content', () => {
    const allowed = parseTableStyle(
      'color: red; BACKGROUND-COLOR: #eee !important; width: 40%; margin-left: auto',
    );
    assert.deepStrictEqual(
      allowed.map((d) => d.property),
      ['color', 'background-color', 'width', 'margin-left'],
    );
    const blocked = [
      'position: fixed',
      'z-index: 9',
      'transform: scale(9)',
      'top: 0',
      'background: url(http://e.com/x.png)',
      'background-image: url(x)',
      'background: image-set("a" 1x)',
      'background: u\\72l(x)',
      'margin-top: -100px',
      'margin: 0 calc(-1 * 100px)',
    ];
    assert.deepStrictEqual(parseTableStyle(blocked.join(';')), []);
  });

  test('images in a kept table are shown through Webview URIs and saved relative', () => {
    const markdown = '<table><tr><td colspan="2"><img src="img/a.png"></td></tr></table>\n';
    const json = rewriteImageUrisInDocJson(
      docToJson(parseMarkdown(markdown)),
      { fsPath: '/w/doc.md', scheme: 'file', path: '/w/doc.md' },
      { asWebviewUri: () => ({ toString: () => 'https://webview/a.png' }) },
    );
    const block = JSON.parse(json).content[0];
    assert.ok(block.attrs.html.includes('https://webview/a.png'));
    assert.strictEqual(serializeMarkdown(JSON.parse(json)), markdown);
  });

  test('the Webview shows merged cells with the allowed styles', () => {
    const markdown =
      '<table class="x" width="300"><caption>Cap</caption>' +
      '<tr bgcolor="#eeeeee"><td colspan="2" style="color: red; position: fixed">a</td></tr>' +
      '</table>\n';
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: docToJson(parseMarkdown(markdown)),
        markdownText: markdown,
        readonly: false,
        uri: 'file:///w/doc.md',
        editorMode: 'markdown',
      },
    });
    try {
      const find = (selector: string) => {
        const element = harness.document.querySelector(`#editor .html-table-block ${selector}`);
        assert.ok(element, selector);
        return element;
      };
      assert.strictEqual(find('caption').textContent, 'Cap');
      assert.strictEqual(find('td').getAttribute('colspan'), '2');
      assert.strictEqual(find('td').style.color, 'red');
      assert.strictEqual(find('td').style.position, '');
      assert.strictEqual(find('table').style.width, '300px');
      assert.ok(find('tr').style.backgroundColor);
      assert.strictEqual(find('table').hasAttribute('class'), false);
    } finally {
      harness.dispose();
    }
  });
});
