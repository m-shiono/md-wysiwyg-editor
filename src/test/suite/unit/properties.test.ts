import * as assert from 'assert';
import * as vscode from 'vscode';
import { arb, assertProperty } from '../../helpers/pbt';
import {
  decodeBasicHtmlEntities,
  isDangerousUri,
  sanitizeCss,
  sanitizeExportHtml,
  sanitizeHtml,
  sanitizeMarpHtml,
} from '../../../utils/sanitize';
import {
  calculateStringWidth,
  formatMarkdownTable,
  padMatrixColumns,
  splitRowCells,
} from '../../../utils/table-formatter';
import {
  parseMarkdown,
  serializeMarkdown,
  setParseFailureMock,
} from '../../../serializers/markdown-serializer';
import {
  csvToMarkdownTable,
  isSmartPasteTsv,
  markdownTableToCsv,
} from '../../../utils/csv-converter';
import { backlogToMarkdown, markdownToBacklog } from '../../../utils/backlog-converter';
import { joinYamlFrontmatter, splitYamlFrontmatter } from '../../../utils/yaml-frontmatter';
import { isMarpDocument } from '../../../utils/is-marp-document';
import { classifyLinkHref } from '../../../utils/link-navigation';
import {
  formatImageFilename,
  getNextImageSequence,
  hasAllowedDisplayImageExtension,
} from '../../../utils/image-numbering';
import {
  clampPreviewFontSize,
  clampPreviewLineHeight,
  sanitizePreviewFontFamily,
} from '../../../utils/preview-typography';
import { extractAlignFromAttrString } from '../../../utils/table-convert';
import { countDocumentStats } from '../../../utils/document-stats';
import { MAX_UNDO_HISTORY, UndoGroupTracker } from '../../../utils/undo-grouping';
import { MarkdownDocument } from '../../../providers/markdown-document';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeTestShim = typeof vscode & typeof vscodeMockTypes;
const mockVscode = vscode as unknown as VscodeTestShim;

const HTML_FUZZ_TOKENS = [
  '<script>',
  '</script>',
  '<scr',
  'ipt>',
  '</scr',
  '<style>',
  '</style>',
  '<iframe>',
  '</iframe>',
  '<foo>',
  '</foo>',
  '<b>',
  '</b>',
  '<p>',
  '</p>',
  '<img src=x onerror=alert(1)>',
  '<a href="javascript:alert(1)">x</a>',
  '<a href="&#x6a;avascript:alert(1)">x</a>',
  '<!--comment-->',
  'text',
  ' ',
  '\n',
];

const MD_BLOCKS = [
  '# Heading',
  '## Sub Heading',
  'plain paragraph text',
  '**bold** and *italic* and ~~strike~~',
  '`inline code` and ~~`code`~~',
  '[link](https://example.com)',
  '![alt](img/image-0001.png)',
  '<del>deleted <b>inner</b></del>',
  '- item 1\n- item 2',
  '- [ ] todo\n- [x] done',
  '1. first\n2. second',
  '> quoted line',
  '```ts\nconst x = 1;\n```',
  '| a | b |\n| --- | --- |\n| 1 | 2 |',
  '---',
];

suite('property-based tests (Phase C)', () => {
  setup(() => {
    mockVscode.resetVscodeMock();
    setParseFailureMock(false);
  });

  teardown(() => {
    setParseFailureMock(false);
  });

  test('sanitizeHtml / sanitizeExportHtml / sanitizeMarpHtml block script/iframe/onerror/javascript and stay idempotent', () => {
    const gen = arb.array(arb.oneOf(HTML_FUZZ_TOKENS), 1, 24);
    assertProperty(
      'sanitizer safety + idempotency',
      gen,
      (tokens) => {
        const html = tokens.join('');
        for (const fn of [sanitizeHtml, sanitizeExportHtml, sanitizeMarpHtml]) {
          const out = fn(html);
          assert.ok(!/<script\b/i.test(out), `script leaked: ${out}`);
          assert.ok(!/<iframe\b/i.test(out), `iframe leaked: ${out}`);
          assert.ok(!/\bonerror\s*=/i.test(out), `onerror leaked: ${out}`);
          assert.ok(!/javascript\s*:/i.test(out), `javascript: leaked: ${out}`);
          assert.strictEqual(fn(out), out, `not idempotent: ${out}`);
        }
      },
      { runs: 300 },
    );
  });

  test('sanitizeCss strips external url(), @import, expression(), and </style across random fragments', () => {
    const cssTokens = [
      'a { color: red; }',
      'background: url(https://evil.example/x.png);',
      'background: ur\\l(https://evil.example/x.png);',
      'background: image-set("https://evil.example/x.png" 1x);',
      '@import url("https://evil.example/a.css");',
      'width: expr\\ession(alert(1));',
      'content: "</style><script>alert(1)</script>";',
      'src: src(https://evil.example/f.woff2);',
      'color: blue;',
    ];
    assertProperty(
      'sanitizeCss blocks dangerous constructs',
      arb.array(arb.oneOf(cssTokens), 1, 10),
      (tokens) => {
        const out = sanitizeCss(tokens.join('\n'));
        assert.ok(!/https:\/\/evil\.example/i.test(out), `external URL leaked: ${out}`);
        assert.ok(!/<\/style/i.test(out), `</style leaked: ${out}`);
        assert.ok(!/<script/i.test(out), `<script leaked: ${out}`);
        assert.ok(!/@import\b/i.test(out), `@import leaked: ${out}`);
      },
      { runs: 120 },
    );
  });

  test('decodeBasicHtmlEntities never double-unescapes and isDangerousUri rejects unsafe schemes', () => {
    assertProperty(
      'decodeBasicHtmlEntities no double-unescape',
      arb.oneOf(['&lt;', '&gt;', '&quot;', '&#39;']),
      (entity) => {
        assert.strictEqual(decodeBasicHtmlEntities(`&amp;${entity.slice(1)}`), entity);
      },
      { runs: 20 },
    );
    assertProperty(
      'isDangerousUri rejects dangerous schemes with whitespace/case',
      (rng) => {
        const scheme = rng.pick(['javascript', 'vbscript', 'data:text/html,', 'file']);
        const sep = scheme.startsWith('data:') ? '' : ':';
        const cased = scheme
          .split('')
          .map((c) => (rng.bool() ? c.toUpperCase() : c))
          .join('');
        const padded = `${rng.bool() ? ' \t' : ''}${cased}${sep}alert(1)`;
        return padded;
      },
      (uri) => {
        assert.strictEqual(isDangerousUri(uri), true, `expected dangerous: ${uri}`);
      },
      { runs: 100 },
    );
    assertProperty(
      'isDangerousUri accepts safe http/https/mailto/data:image URIs',
      arb.oneOf([
        'https://example.com/a',
        'http://example.com/b',
        'mailto:user@example.com',
        'data:image/png;base64,AAAA',
        './img/a.png',
      ]),
      (uri) => {
        assert.strictEqual(isDangerousUri(uri), false, `expected safe: ${uri}`);
      },
      { runs: 25 },
    );
  });

  test('table-formatter invariants: calculateStringWidth, padMatrixColumns, splitRowCells, formatMarkdownTable idempotency', () => {
    const chars = 'abc日本語😀e\u0301か\u3099\x00\u200b';
    assertProperty(
      'calculateStringWidth non-negative and zero-width marks',
      arb.stringFrom(chars, 0, 20),
      (s) => {
        const w = calculateStringWidth(s);
        assert.ok(w >= 0);
        assert.strictEqual(calculateStringWidth(`${s}\u0301\u3099\x00\u200b`), w);
      },
      { runs: 300 },
    );

    assertProperty(
      'padMatrixColumns yields uniform column width >= minCols',
      arb.tuple(
        arb.array(arb.array(arb.stringFrom('ab|', 0, 4), 0, 6), 1, 8),
        arb.int(1, 5),
      ),
      ([rows, minCols]) => {
        const padded = padMatrixColumns(rows, minCols);
        const expected = padded[0].length;
        assert.ok(expected >= minCols);
        for (let r = 0; r < rows.length; r++) {
          assert.strictEqual(padded[r].length, expected);
          for (let c = 0; c < rows[r].length; c++) {
            assert.strictEqual(padded[r][c], rows[r][c]);
          }
        }
      },
      { runs: 100 },
    );

    assertProperty(
      'splitRowCells terminates safely on arbitrary pipes/backslashes/backticks',
      arb.stringFrom('a|`\\ ', 0, 40),
      (row) => {
        const cells = splitRowCells(`| ${row} |`);
        assert.ok(Array.isArray(cells) && cells.length >= 1);
      },
      { runs: 300 },
    );

    const cellGen = arb.stringFrom('ab日本語01 ', 0, 8);
    assertProperty(
      'formatMarkdownTable is idempotent for aligned and compact',
      (rng) => ({
        rows: rng.int(1, 4),
        cols: rng.int(1, 4),
        mode: rng.pick(['aligned', 'compact'] as const),
        data: Array.from({ length: 4 }, () =>
          Array.from({ length: 4 }, () => cellGen(rng).trim() || 'x'),
        ),
        delim: rng.pick(['---', ':---', ':---:', '---:'] as const),
      }),
      ({ rows, cols, mode, data, delim }) => {
        const header = `| ${data[0].slice(0, cols).join(' | ')} |`;
        const sep = `| ${Array(cols).fill(delim).join(' | ')} |`;
        const body = Array.from(
          { length: rows },
          (_, r) => `| ${data[r % data.length].slice(0, cols).join(' | ')} |`,
        );
        const table = [header, sep, ...body].join('\n');
        const f1 = formatMarkdownTable(table, mode);
        const f2 = formatMarkdownTable(f1, mode);
        assert.strictEqual(f2, f1);
      },
      { runs: 100 },
    );
  });

  test('parseMarkdown/serializeMarkdown never crash, reject NUL, and converge to idempotency on rich GFM blocks', () => {
    assertProperty(
      'arbitrary non-NUL string parse/serialize safety',
      arb.stringFrom('abc#*~`[]()|<>-_\n \t123', 0, 48),
      (raw) => {
        const doc = parseMarkdown(raw);
        assert.strictEqual(doc.type, 'doc');
        const md = serializeMarkdown(doc);
        assert.strictEqual(typeof md, 'string');
      },
      { runs: 120 },
    );

    assert.throws(() => parseMarkdown('abc\0def'));

    assertProperty(
      'rich GFM blocks converge to fixed point within 2 round-trips',
      arb.array(arb.oneOf(MD_BLOCKS), 1, 6),
      (blocks) => {
        const input = blocks.join('\n\n') + '\n';
        const s1 = serializeMarkdown(parseMarkdown(input));
        const s2 = serializeMarkdown(parseMarkdown(s1));
        assert.strictEqual(s2, s1, `s1=${JSON.stringify(s1)} s2=${JSON.stringify(s2)}`);
        assert.ok(!s1.includes('vscode-webview://'));
      },
      { runs: 100 },
    );

    assertProperty(
      'HTML img dangerous src is always stripped',
      arb.oneOf(['javascript:alert(1)', 'vbscript:x', 'data:text/html,<script>1</script>']),
      (src) => {
        const doc = parseMarkdown(`<img src="${src}" alt="x" />`);
        const json = JSON.stringify(doc);
        assert.ok(!json.includes(src), `dangerous src survived: ${json}`);
      },
      { runs: 10 },
    );
  });

  test('csv-converter round-trip and TSV smart-paste rejection properties', () => {
    const cellText = arb.stringFrom('ab01|,\\" ', 0, 8);
    assertProperty(
      'csvToMarkdownTable -> markdownTableToCsv preserves non-empty cell grid',
      (rng) => {
        const cols = rng.int(1, 4);
        const rows = rng.int(2, 4);
        return Array.from({ length: rows }, () =>
          Array.from({ length: cols }, () => {
            const v = cellText(rng).trim();
            return v || 'x';
          }),
        );
      },
      (grid) => {
        const csv = grid
          .map((row) =>
            row.map((c) => `"${c.replace(/"/g, '""')}"`).join(','),
          )
          .join('\n');
        const md = csvToMarkdownTable(csv);
        const back = markdownTableToCsv(md);
        assert.strictEqual(back, grid.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n'));
      },
      { runs: 100 },
    );

    assertProperty(
      'leading-tab code lines are never classified as TSV',
      arb.array(arb.stringFrom('abc ', 1, 10), 2, 4),
      (lines) => {
        const code = lines.map((l) => `\t${l}`).join('\n');
        assert.strictEqual(isSmartPasteTsv(code), false);
      },
      { runs: 60 },
    );
  });

  test('backlog-converter preserves inline code, code langs, tab nesting, and standalone <<', () => {
    assertProperty(
      'inline code stays untouched in markdownToBacklog and backlogToMarkdown',
      arb.oneOf(['**bold**', '~~strike~~', '[a](https://example.com)', "''b''", '%%s%%']),
      (inner) => {
        assert.strictEqual(markdownToBacklog(`\`${inner}\``), `\`${inner}\``);
        assert.strictEqual(backlogToMarkdown(`\`${inner}\``), `\`${inner}\``);
      },
      { runs: 25 },
    );

    assertProperty(
      'code block languages with +, ., -, _ round-trip',
      arb.oneOf(['ts', 'c++', 'obj-c', 'c_sharp', 'vb.net']),
      (lang) => {
        const md = `\`\`\`${lang}\nx\n\`\`\``;
        assert.strictEqual(backlogToMarkdown(markdownToBacklog(md)), md);
      },
      { runs: 25 },
    );

    assertProperty(
      'standalone << outside quote is preserved',
      arb.stringFrom('abc ', 1, 8),
      (line) => {
        assert.strictEqual(backlogToMarkdown(`${line}\n<<\n${line}`), `${line}\n<<\n${line}`);
      },
      { runs: 40 },
    );
  });

  test('yaml-frontmatter, isMarpDocument, link-navigation, image-numbering, preview-typography, table-convert, document-stats, and undo-grouping', () => {
    assertProperty(
      'splitYamlFrontmatter/joinYamlFrontmatter preserves non-empty frontmatter and body',
      arb.tuple(
        arb.stringFrom('abc: 123\n', 1, 20),
        arb.stringFrom('hello world\n', 0, 20),
      ),
      ([fmRaw, body]) => {
        const fm = fmRaw.replace(/\n+$/, '') || 'a: 1';
        const doc = `---\n${fm}\n---\n\n${body}`;
        const split = splitYamlFrontmatter(doc);
        assert.strictEqual(split.frontmatterBody, fm);
        const joined = joinYamlFrontmatter(split.frontmatterBody!, split.body);
        assert.strictEqual(splitYamlFrontmatter(joined).frontmatterBody, fm);
      },
      { runs: 80 },
    );

    assertProperty(
      'isMarpDocument ignores commented marp: true without body separator',
      arb.stringFrom('abc ', 0, 12),
      (comment) => {
        assert.strictEqual(
          isMarpDocument(`---\ntitle: ${comment}\n# marp: true\n---\n\nPlain body\n`),
          false,
        );
      },
      { runs: 40 },
    );

    assertProperty(
      'classifyLinkHref marks dangerous schemes, backslashes, protocol-relative, and control chars unsafe',
      arb.oneOf([
        'javascript:alert(1)',
        'data:text/html,x',
        'file:///etc/passwd',
        '//evil.com/x',
        'a\\b.md',
        'foo\x00bar',
        'a%00b.md',
      ]),
      (href) => {
        assert.strictEqual(classifyLinkHref(href).kind, 'unsafe');
      },
      { runs: 35 },
    );

    assertProperty(
      'image-numbering rejects dotfiles and yields strictly increasing sequence',
      arb.array(arb.int(1, 9999), 0, 10),
      (seqs) => {
        assert.strictEqual(hasAllowedDisplayImageExtension('img/.png'), false);
        const names = seqs.map((n) => formatImageFilename(n, 'png'));
        const next = getNextImageSequence(names);
        for (const n of seqs) {
          assert.ok(next > n);
        }
      },
      { runs: 80 },
    );

    assertProperty(
      'preview-typography clamps numeric bounds and blocks CSS injection tokens',
      arb.tuple(
        arb.int(-100, 200),
        arb.stringFrom('aA"\';{}<>\\@()/* ', 0, 30),
      ),
      ([num, font]) => {
        const size = clampPreviewFontSize(num);
        const lh = clampPreviewLineHeight(num / 10);
        assert.ok(size >= 8 && size <= 64);
        assert.ok(lh >= 1.0 && lh <= 4.0);
        const safeFont = sanitizePreviewFontFamily(font);
        assert.ok(!/[{};<>\\@()[\]]/.test(safeFont));
        assert.ok(!/\/\*|\*\//.test(safeFont));
      },
      { runs: 120 },
    );

    assertProperty(
      'extractAlignFromAttrString ignores hyphen-prefixed CSS properties',
      arb.stringFrom('abc', 1, 6),
      (prefix) => {
        assert.strictEqual(
          extractAlignFromAttrString(`style="${prefix}-text-align: center"`),
          null,
        );
      },
      { runs: 40 },
    );

    assertProperty(
      'countDocumentStats stays non-negative and lineCount >= 1',
      arb.stringFrom('abc日本ＡＢＣ12\n ', 0, 40),
      (text) => {
        const stats = countDocumentStats(text);
        assert.ok(stats.charCount >= 0);
        assert.ok(stats.wordCount >= 0);
        assert.ok(stats.lineCount >= 1);
      },
      { runs: 100 },
    );

    assertProperty(
      'UndoGroupTracker splits group on command and idle gap > 800ms',
      arb.array(arb.oneOf(['insertText', 'deleteBackward', 'command', 'idle'] as const), 1, 20),
      (ops) => {
        const tracker = new UndoGroupTracker({ prefix: 'pbt', idleMs: 800 });
        let ts = 1000;
        let prevGroup = '';
        let prevOp: string | null = null;
        for (const op of ops) {
          if (op === 'idle') {
            ts += 900;
            const g = tracker.nextGroupId({ kind: 'insertText', insertedText: 'a', timestamp: ts });
            assert.ok(g.length > 0);
            if (prevGroup) {
              assert.notStrictEqual(g, prevGroup);
            }
            prevGroup = g;
            prevOp = 'insertText';
          } else {
            ts += 100;
            const g = tracker.nextGroupId(
              op === 'command'
                ? { kind: 'command', timestamp: ts }
                : op === 'deleteBackward'
                  ? { kind: 'deleteBackward', timestamp: ts }
                  : { kind: 'insertText', insertedText: 'a', timestamp: ts },
            );
            assert.ok(g.length > 0);
            if (prevGroup && (op === 'command' || prevOp === 'command' || op !== prevOp)) {
              assert.notStrictEqual(g, prevGroup);
            }
            prevGroup = g;
            prevOp = op;
          }
        }
      },
      { runs: 100 },
    );
  });

  test('MarkdownDocument stateful model-based property test', async () => {
    type Op =
      | { kind: 'rawValid'; text: string }
      | { kind: 'rawInvalid' }
      | { kind: 'updateDoc'; text: string }
      | { kind: 'undo' }
      | { kind: 'redo' }
      | { kind: 'save' };

    const opGen = arb.choose<Op>([
      (rng) => ({ kind: 'rawValid', text: `# Title ${rng.int(0, 5)}\n\nBody ${rng.int(0, 5)}\n` }),
      () => ({ kind: 'rawInvalid' }),
      (rng) => ({ kind: 'updateDoc', text: `Paragraph ${rng.int(0, 5)}\n` }),
      () => ({ kind: 'undo' }),
      () => ({ kind: 'redo' }),
      () => ({ kind: 'save' }),
    ]);

    const token = new vscode.CancellationTokenSource().token;
    const uri = vscode.Uri.file('/tmp/pbt-doc.md');
    mockVscode.setMockFile(uri, '# Initial\n');
    const doc = (await MarkdownDocument.create(uri, undefined))!;

    const modelHistory: string[] = [doc.markdownText];
    let modelIdx = 0;
    let modelSavedText = doc.markdownText;
    let modelRawFailed = false;

    const assertInvariants = (): void => {
      assert.ok(doc.undoDepth >= 0 && doc.undoDepth <= MAX_UNDO_HISTORY);
      assert.strictEqual(doc.canUndo, doc.undoDepth > 0);
      assert.strictEqual(doc.isRawParseFailed, modelRawFailed);
      assert.strictEqual(doc.markdownText, modelHistory[modelIdx]);
    };

    const ops = arb.array(opGen, 1, 35);
    assertProperty(
      'MarkdownDocument history/dirty/parse-fail state machine',
      ops,
      (seq) => {
        // Reset per run by discarding dirty state via mock reload/save
        setParseFailureMock(false);
        for (const op of seq) {
          if (op.kind === 'rawValid') {
            setParseFailureMock(false);
            const ok = doc.applyRawSource(op.text, 'Raw edit', { syncWebview: false });
            assert.strictEqual(ok, true);
            modelRawFailed = false;
            if (op.text !== modelHistory[modelIdx]) {
              modelHistory.splice(modelIdx + 1);
              modelHistory.push(op.text);
              if (modelHistory.length > MAX_UNDO_HISTORY + 1) {
                modelHistory.shift();
              } else {
                modelIdx += 1;
              }
            }
          } else if (op.kind === 'rawInvalid') {
            setParseFailureMock(true);
            const before = doc.markdownText;
            const ok = doc.applyRawSource('# Broken\n', 'Raw edit', { syncWebview: false });
            setParseFailureMock(false);
            assert.strictEqual(ok, false);
            assert.strictEqual(doc.markdownText, before);
            modelRawFailed = true;
          } else if (op.kind === 'updateDoc') {
            const parsed = parseMarkdown(op.text);
            const expectedText =
              op.text === modelSavedText ? modelSavedText : serializeMarkdown(parsed);
            const prevSerialized = serializeMarkdown(doc.doc);
            doc.updateDoc(parsed, 'Edit', { syncWebview: false });
            modelRawFailed = false;
            if (expectedText !== prevSerialized) {
              modelHistory.splice(modelIdx + 1);
              modelHistory.push(expectedText);
              if (modelHistory.length > MAX_UNDO_HISTORY + 1) {
                modelHistory.shift();
              } else {
                modelIdx += 1;
              }
            }
          } else if (op.kind === 'undo') {
            const moved = doc.undo();
            if (modelIdx > 0 && doc.undoDepth >= 0) {
              if (moved) {
                modelIdx -= 1;
                modelRawFailed = false;
              }
            }
          } else if (op.kind === 'redo') {
            const moved = doc.redo();
            if (moved) {
              modelIdx += 1;
              modelRawFailed = false;
            }
          } else if (op.kind === 'save') {
            if (!modelRawFailed) {
              void doc.save(token);
              modelSavedText = modelHistory[modelIdx];
            }
          }
          assertInvariants();
        }
      },
      { runs: 10 },
    );
  });
});
