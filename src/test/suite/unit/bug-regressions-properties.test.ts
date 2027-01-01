/**
 * Properties for fixed bugs that properties.test.ts does not already cover,
 * plus invariants found while auditing. Catalogue: doc/invariants.md
 */
import * as assert from 'assert';
import * as vscode from 'vscode';
import { arb, assertProperty, type Prng } from '../../helpers/pbt';
import {
  sanitizeExportHtml,
  sanitizeHtml,
  sanitizeMarpHtml,
  stripHtmlTagsToText,
  decodeBasicHtmlEntities,
} from '../../../utils/sanitize';
import { calculateStringWidth } from '../../../utils/table-formatter';
import { csvToMarkdownTable, markdownTableToCsv } from '../../../utils/csv-converter';
import { backlogToMarkdown } from '../../../utils/backlog-converter';
import { updateOrInsertTableOfContents } from '../../../utils/editor-assist';
import { parseMarkdown, serializeMarkdown } from '../../../serializers/markdown-serializer';
import { MarkdownDocument } from '../../../providers/markdown-document';

// jsdom ships no types here.
const { JSDOM } = require('jsdom');

const joined = (tokens: readonly string[], max: number) => (rng: Prng) =>
  arb.array(arb.oneOf(tokens), 0, max)(rng).join('');

const HTML_TOKENS = [
  '<',
  '>',
  '/',
  'a',
  'p',
  '.',
  '`',
  '=',
  '"',
  "'",
  ' ',
  'x',
  'onclick',
  'onerror',
  '!',
  '-',
  '--',
  '&',
  '<!--',
  '-->',
  '--!>',
  '<a',
  '</',
  'script',
  'svg',
  '\n',
];
const SANITIZERS = [sanitizeHtml, sanitizeExportHtml, sanitizeMarpHtml];

/** Names of event-handler attributes a browser would create from `html`. */
type HostElement = {
  innerHTML: string;
  querySelectorAll(selector: string): Iterable<{ getAttributeNames(): string[] }>;
};
type Dom = { window: { document: { createElement(tag: string): HostElement } } };

function handlerAttributes(dom: Dom, html: string): string[] {
  const host = dom.window.document.createElement('div');
  host.innerHTML = html;
  return Array.from(host.querySelectorAll('*'))
    .flatMap((el) => el.getAttributeNames())
    .filter((name) => name.startsWith('on'));
}

suite('bug regression properties', () => {
  test('sanitizers create no event handler in a real HTML parser and are idempotent', () => {
    const dom: Dom = new JSDOM('');
    assert.deepStrictEqual(
      handlerAttributes(dom, sanitizeHtml('<a.x onmouseover=alert(1)>t</a.x>')),
      [],
    );
    assertProperty(
      'sanitizer DOM safety',
      joined(HTML_TOKENS, 12),
      (html) => {
        for (const sanitize of SANITIZERS) {
          const out = sanitize(html);
          assert.deepStrictEqual(handlerAttributes(dom, out), [], out);
          assert.strictEqual(sanitize(out), out);
        }
      },
      { runs: 1500 },
    );
  });

  test('stripHtmlTagsToText matches the plain regex definition', () => {
    assertProperty(
      'linear tag stripping is equivalent',
      joined(['<', '>', 'a', ' ', '&amp;', '&nbsp;', '&lt;', '"'], 16),
      (html) => {
        const expected = decodeBasicHtmlEntities(
          html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' '),
        );
        assert.strictEqual(stripHtmlTagsToText(html), expected);
      },
      { runs: 500 },
    );
  });

  test('backlog link conversion matches the plain regex definition', () => {
    assertProperty(
      'linear link conversion is equivalent',
      joined(['[', '[[', ']', ']]', '>', 'a', 'b'], 14),
      (line) => {
        const expected = line
          .replace(/\[\[([^>\]]+)>([^\]]+)\]\]/g, '[$1]($2)')
          .replace(/\[\[([^\]]+)\]\]/g, '[$1]($1)');
        assert.strictEqual(backlogToMarkdown(line), expected);
      },
      { runs: 500 },
    );
  });

  test('pipes and backslashes in CSV cells survive the Markdown table round-trip', () => {
    const cell = (rng: Prng) => `x${joined(['\\', '|', 'a', ' ', '日'], 6)(rng)}x`;
    assertProperty(
      'csv -> table -> csv',
      arb.array(arb.tuple(cell, cell), 2, 4),
      (rows) => {
        // Shrinking may produce rows outside the generator; only 2x2+ applies.
        if (
          rows.length < 2 ||
          rows.some((r) => r?.length !== 2 || r.some((c) => !/^x.*x$/s.test(c)))
        ) {
          return;
        }
        const csv = rows.map((r) => r.join(',')).join('\n');
        assert.strictEqual(markdownTableToCsv(csvToMarkdownTable(csv)), csv);
      },
      { runs: 300 },
    );
  });

  test('inputs that used to take quadratic time finish quickly', () => {
    const n = 40_000;
    const cases: Array<[string, () => unknown]> = [
      ['unclosed comments', () => sanitizeHtml('<!--'.repeat(n))],
      ['closed comments', () => sanitizeHtml('<!---x-->'.repeat(n))],
      ['unclosed tags to text', () => stripHtmlTagsToText('<'.repeat(n * 2))],
      ['backslash run', () => csvToMarkdownTable('\\'.repeat(n))],
      ['unclosed backlog links', () => backlogToMarkdown('['.repeat(n))],
    ];
    for (const [name, run] of cases) {
      const start = Date.now();
      run();
      // The quadratic versions needed seconds; the bound is loose for slow CI.
      assert.ok(Date.now() - start < 1000, name);
    }
  });

  test('combining marks never change the display width', () => {
    assertProperty(
      'zero width marks',
      arb.tuple(
        joined(['a', '日', 'か', ' '], 8),
        joined(['\u0301', '\u3099', '\u200d', '\ufe0f'], 4),
      ),
      ([base, marks]) => {
        assert.strictEqual(calculateStringWidth(base + marks), calculateStringWidth(base));
      },
    );
  });

  test('Marp sanitizing keeps class on the tags KaTeX and highlight.js use', () => {
    assertProperty(
      'class preserved',
      arb.tuple(
        arb.oneOf(['span', 'code', 'pre', 'div', 'p', 'section']),
        arb.stringFrom('abc-', 1, 8),
      ),
      ([tag, cls]) => {
        const html = `<${tag} class="${cls}">t</${tag}>`;
        assert.strictEqual(sanitizeMarpHtml(html), html);
      },
    );
  });

  test('table of contents update is idempotent, including headings between the markers', () => {
    assertProperty(
      'toc fixed point',
      joined(['# ', '## ', 'a', ' ', '\n', '\n', '<!-- TOC -->', '<!-- /TOC -->', '```'], 14),
      (markdown) => {
        const once = updateOrInsertTableOfContents(markdown);
        assert.strictEqual(updateOrInsertTableOfContents(once), once);
      },
      { runs: 600 },
    );
  });

  test('front matter is emitted as fences only when it leads the document', () => {
    assertProperty(
      'front matter placement',
      arb.tuple(arb.stringFrom('abc', 1, 6), arb.stringFrom('xyz', 1, 6)),
      ([value, body]) => {
        const source = `---\nk: ${value}\n---\n\n${body}\n`;
        const doc = parseMarkdown(source);
        assert.strictEqual(doc.content[0].type, 'frontmatter');
        assert.strictEqual(serializeMarkdown(doc), source);
        const moved = { type: 'doc' as const, content: [...doc.content].reverse() };
        assert.ok(!serializeMarkdown(moved).startsWith('---'));
      },
    );
  });

  test('a visual update that changes nothing never dirties the document', () => {
    assertProperty(
      'no-op update stays clean',
      arb.array(
        arb.oneOf(['# T', 'a  \nb', '* item', '__b__', 'Title\n===', '| a |\n|-|\n| 1 |']),
        1,
        5,
      ),
      (blocks) => {
        const source = blocks.join('\n\n');
        // The constructor is private; build the document from bytes without file I/O.
        const Ctor = MarkdownDocument as unknown as new (
          u: vscode.Uri,
          d: Uint8Array,
        ) => MarkdownDocument;
        const doc = new Ctor(vscode.Uri.file('/tmp/noop.md'), Buffer.from(source));
        doc.updateFromJson(doc.docJson);
        assert.strictEqual(doc.isDirty, false);
        assert.strictEqual(doc.markdownText, source);
        doc.dispose();
      },
      { runs: 60 },
    );
  });

  const PRESERVED = [
    '[l][r]\n\n[r]: http://e.com "t"',
    'a[^1]\n\n[^1]: note',
    '[^long]: a longer footnote',
    '![i][r]\n\n[r]: i.png\n[unused]: u.png',
    '<u>u</u> x',
    'press <kbd>K</kbd>',
    '<details>\n<summary>s</summary>\n\nbody\n\n</details>',
    '<p align="center">x</p>',
    '[l](u "t")',
    '3. a\n4. b',
    '```js {1}\nx\n```',
    '> [!NOTE]\n> x',
    '> quote with <span>html</span>',
    '<img src="a.png" class="c" />',
    '```\n\n\n\n```',
  ];

  test('syntax the editor cannot model survives a save unchanged, in any combination', () => {
    assertProperty(
      'lossless preservation',
      arb.array(arb.oneOf([...PRESERVED, 'plain', '# T', '- a\n- b']), 1, 6),
      (blocks) => {
        // Two adjacent lists would merge into one Markdown list.
        const source = blocks.join('\n\ntext\n\n') + '\n';
        const doc = parseMarkdown(source);
        assert.strictEqual(serializeMarkdown(doc), source);
        // The same holds after the JSON trip between the host and the webview.
        assert.strictEqual(serializeMarkdown(JSON.parse(JSON.stringify(doc))), source);
      },
      { runs: 300 },
    );
  });

  test('editing elsewhere in the document leaves preserved syntax untouched', () => {
    assertProperty(
      'preserved blocks are independent of edits',
      arb.oneOf(PRESERVED),
      (block) => {
        const doc = parseMarkdown(`intro\n\n${block}\n`);
        doc.content[0] = { type: 'paragraph', content: [{ type: 'text', text: 'edited' }] };
        assert.strictEqual(serializeMarkdown(doc), `edited\n\n${block}\n`);
      },
      { runs: 100 },
    );
  });

  test('an unclosed fence inside a preserved block does not grow on each save', () => {
    for (const input of ['```js {1}\na\n', '3. ```', '```- ^\n\n']) {
      const once = serializeMarkdown(parseMarkdown(input));
      assert.strictEqual(serializeMarkdown(parseMarkdown(once)), once, JSON.stringify(input));
    }
  });
});
