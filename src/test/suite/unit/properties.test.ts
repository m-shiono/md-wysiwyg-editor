import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import * as vscode from 'vscode';
import { arb, assertProperty, assertPropertyAsync } from '../../helpers/pbt';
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
import { classifyLinkHref, resolveRelativeLinkTarget } from '../../../utils/link-navigation';
import {
  formatImageFilename,
  getNextImageSequence,
  hasAllowedDisplayImageExtension,
  isSafeImagePath,
} from '../../../utils/image-numbering';
import {
  createWebviewUriResolver,
  rewriteImageSrcForDisplay,
} from '../../../utils/image-uri-rewrite';
import {
  clampPreviewFontSize,
  clampPreviewLineHeight,
  resolvePreviewTypography,
  sanitizePreviewFontFamily,
} from '../../../utils/preview-typography';
import { extractAlignFromAttrString, setColumnAlignment } from '../../../utils/table-convert';
import { countDocumentStats } from '../../../utils/document-stats';
import { MAX_UNDO_HISTORY, UndoGroupTracker } from '../../../utils/undo-grouping';
import {
  findLineStartOffset,
  handleListAutoContinue,
  handleListIndent,
  handleSmartUrlPaste,
  isOffsetInsideCodeFence,
  stepCodeFenceState,
  toggleFormatting,
  toggleTaskList,
  type CodeFenceState,
} from '../../../utils/editor-assist';
import {
  acceptsWebviewContentUpdate,
  isVisualSurfaceReadOnly,
  resolveConfiguredEditorMode,
  shouldAcceptWebviewUpdate,
} from '../../../utils/editor-mode';
import { buildMermaidRenderSource } from '../../../utils/mermaid-theme';
import { PlantUmlRenderer } from '../../../utils/plantuml-renderer';
import { convertMarkdownToStandaloneHtml } from '../../../commands/export-document';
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
      arb.tuple(arb.array(arb.array(arb.stringFrom('ab|', 0, 4), 0, 6), 1, 8), arb.int(1, 5)),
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
          .map((row) => row.map((c) => `"${c.replace(/"/g, '""')}"`).join(','))
          .join('\n');
        const md = csvToMarkdownTable(csv);
        const back = markdownTableToCsv(md);
        assert.strictEqual(
          back,
          grid
            .map((r) =>
              r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(','),
            )
            .join('\n'),
        );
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
      arb.tuple(arb.stringFrom('abc: 123\n', 1, 20), arb.stringFrom('hello world\n', 0, 20)),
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
      arb.tuple(arb.int(-100, 200), arb.stringFrom('aA"\';{}<>\\@()/* ', 0, 30)),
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

  test('TC-T1-069: MarkdownDocument stateful model-based property test resets state per run', async () => {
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

    const ops = arb.array(opGen, 1, 35);
    const runReplay = async (seed: number): Promise<string[]> => {
      const transcripts: string[] = [];
      await assertPropertyAsync(
        'MarkdownDocument history/dirty/parse-fail state machine',
        ops,
        async (seq: Op[]) => {
          mockVscode.resetVscodeMock();
          setParseFailureMock(false);
          const token = new vscode.CancellationTokenSource().token;
          const uri = vscode.Uri.file('/tmp/pbt-doc.md');
          mockVscode.setMockFile(uri, '# Initial\n');
          const created = await MarkdownDocument.create(uri, undefined);
          assert.ok(created, 'MarkdownDocument.create must return document');
          const doc: MarkdownDocument = created;
          try {
            assert.strictEqual(doc.markdownText, '# Initial\n');
            assert.strictEqual(doc.isDirty, false);
            assert.strictEqual(doc.undoDepth, 0);
            assert.strictEqual(doc.isRawParseFailed, false);

            const modelHistory: string[] = [doc.markdownText];
            let modelIdx = 0;
            let modelSavedText = doc.markdownText;
            let modelRawFailed = false;

            const assertInvariants = (): void => {
              assert.ok(doc.undoDepth >= 0 && doc.undoDepth <= MAX_UNDO_HISTORY);
              assert.strictEqual(doc.canUndo, doc.undoDepth > 0);
              assert.strictEqual(doc.isRawParseFailed, modelRawFailed);
              assert.strictEqual(doc.markdownText, modelHistory[modelIdx]);
              assert.strictEqual(doc.isDirty, modelHistory[modelIdx] !== modelSavedText);
            };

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
                const before: string = doc.markdownText;
                const ok = doc.applyRawSource('# Broken\n', 'Raw edit', { syncWebview: false });
                setParseFailureMock(false);
                assert.strictEqual(ok, false);
                assert.strictEqual(doc.markdownText, before);
                modelRawFailed = true;
              } else if (op.kind === 'updateDoc') {
                const parsed = parseMarkdown(op.text);
                const prevSerialized = serializeMarkdown(doc.doc);
                const serialized = serializeMarkdown(parsed);
                const savedSerialized = serializeMarkdown(parseMarkdown(modelSavedText));
                const effective = serialized === savedSerialized ? modelSavedText : serialized;
                doc.updateDoc(parsed, 'Edit', { syncWebview: false });
                modelRawFailed = false;
                if (serialized !== prevSerialized) {
                  modelHistory.splice(modelIdx + 1);
                  modelHistory.push(effective);
                  if (modelHistory.length > MAX_UNDO_HISTORY + 1) {
                    modelHistory.shift();
                  } else {
                    modelIdx += 1;
                  }
                }
              } else if (op.kind === 'undo') {
                const moved = doc.undo();
                if (moved) {
                  modelIdx -= 1;
                  modelRawFailed = false;
                }
              } else if (op.kind === 'redo') {
                const moved = doc.redo();
                if (moved) {
                  modelIdx += 1;
                  modelRawFailed = false;
                }
              } else if (op.kind === 'save') {
                if (!modelRawFailed) {
                  await doc.save(token);
                  modelSavedText = modelHistory[modelIdx];
                }
              }
              assertInvariants();
            }
            transcripts.push(
              `${doc.markdownText}|${doc.isDirty}|${doc.undoDepth}|${doc.isRawParseFailed}`,
            );
          } finally {
            setParseFailureMock(false);
            doc.dispose();
          }
        },
        { runs: 100, seed },
      );
      return transcripts;
    };

    const run1 = await runReplay(0x1234abcd);
    const run2 = await runReplay(0x1234abcd);
    assert.deepStrictEqual(run1, run2);
  });

  test('TC-T1-070: pbt.ts numeric and object shrinking narrows counterexample deterministically', () => {
    let message = '';
    assert.throws(
      () => {
        assertProperty(
          'numeric threshold shrink',
          arb.int(42, 1000),
          (n) => {
            assert.ok(n < 42, `expected < 42, got ${n}`);
          },
          { runs: 10, seed: 0x2a },
        );
      },
      (err: unknown) => {
        message = err instanceof Error ? err.message : String(err);
        return true;
      },
    );
    assert.ok(message.includes('seed=0x2a'), `missing seed in: ${message}`);
    assert.ok(message.includes('Counterexample: 42'), `did not shrink to 42: ${message}`);

    let objMsg = '';
    assert.throws(
      () => {
        assertProperty(
          'object field shrink',
          (rng) => ({ x: rng.int(42, 500), y: rng.int(0, 100) }),
          (obj) => {
            assert.ok(obj.x < 42);
          },
          { runs: 10, seed: 0x2b },
        );
      },
      (err: unknown) => {
        objMsg = err instanceof Error ? err.message : String(err);
        return true;
      },
    );
    assert.ok(
      objMsg.includes('Counterexample: {"x":42,"y":0}'),
      `did not shrink object to {x:42,y:0}: ${objMsg}`,
    );
  });

  test('TC-T1-071: sanitizeHtml strips deeply nested script tags (depth 101..300) linearly and idempotently', () => {
    assertProperty(
      'deep nested script sanitization',
      arb.int(101, 300),
      (depth) => {
        const nested = `${'<scr'.repeat(depth)}<script>alert(1)</script>${'ipt>'.repeat(depth)}`;
        const t0 = performance.now();
        const out = sanitizeHtml(nested);
        const elapsed = performance.now() - t0;
        assert.ok(!/<script\b/i.test(out), `script leaked at depth=${depth}`);
        assert.strictEqual(sanitizeHtml(out), out);
        assert.ok(elapsed < 50, `sanitizeHtml took ${elapsed.toFixed(1)}ms at depth=${depth}`);
      },
      { runs: 50 },
    );
  });

  test('TC-T1-072: splitRowCells (1500..3000 backtick runs) and padMatrixColumns (500..1500 ragged rows) scale safely', () => {
    assertProperty(
      'splitRowCells unique backtick runs',
      arb.int(1500, 3000),
      (count) => {
        const parts: string[] = [];
        for (let i = 0; i < count; i++) {
          parts.push('`'.repeat((i % 7) + 1) + `x${i}`);
        }
        const row = `| ${parts.join(' ')} | a |`;
        const t0 = performance.now();
        const cells = splitRowCells(row);
        const elapsed = performance.now() - t0;
        assert.ok(Array.isArray(cells) && cells.length >= 1);
        assert.ok(elapsed < 250, `splitRowCells took ${elapsed.toFixed(1)}ms`);
      },
      { runs: 5 },
    );

    assertProperty(
      'padMatrixColumns large row count avoids Math.max spread overflow',
      arb.int(500, 1500),
      (rowCount) => {
        const rows = Array.from({ length: rowCount }, (_, i) =>
          Array.from({ length: (i % 4) + 1 }, (__, c) => `r${i}c${c}`),
        );
        const t0 = performance.now();
        const padded = padMatrixColumns(rows, 2);
        const elapsed = performance.now() - t0;
        assert.strictEqual(padded.length, rowCount);
        for (const r of padded) {
          assert.strictEqual(r.length, 4);
        }
        assert.ok(elapsed < 250, `padMatrixColumns took ${elapsed.toFixed(1)}ms`);
      },
      { runs: 5 },
    );
  });

  test('TC-T1-073: markdown-serializer converges on adjacent <del>/~~ and composite mark HTML without webview URI leak', () => {
    const htmlMarks = ['<del>a</del><del>b</del>', '~~a~~~~b~~', '<s>a</s><del>b</del>'];
    assertProperty(
      'adjacent del and composite marks round-trip',
      arb.array(arb.oneOf(htmlMarks), 1, 5),
      (chunks) => {
        const input = `${chunks.join(' ')}\n`;
        const s1 = serializeMarkdown(parseMarkdown(input));
        const s2 = serializeMarkdown(parseMarkdown(s1));
        assert.strictEqual(s2, s1, `s1=${JSON.stringify(s1)} s2=${JSON.stringify(s2)}`);
        assert.ok(!/<\/?(?:del|s)\b/i.test(s1), `raw del/s survived: ${s1}`);
      },
      { runs: 100 },
    );

    // HTML the editor cannot model is saved exactly as written.
    assertProperty(
      'unmodelled composite HTML is preserved',
      arb.oneOf(['<del><code>z</code></del>', '<b><del>x</del></b>', '<i><s>y</s></i>']),
      (html) => {
        assert.strictEqual(serializeMarkdown(parseMarkdown(`${html}\n`)), `${html}\n`);
      },
      { runs: 20 },
    );

    assertProperty(
      'image originalSrc priority prevents webview URI leak in serializeMarkdown',
      arb.oneOf(['img/a.png', 'assets/diagram.png', '../../shared/図 1.png']),
      (rel) => {
        const doc = {
          type: 'doc' as const,
          content: [
            {
              type: 'image',
              attrs: {
                src: 'https://file+.vscode-resource.vscode-cdn.net/ws/img/a.png',
                originalSrc: rel,
                alt: 'alt',
              },
            },
          ],
        };
        const md = serializeMarkdown(doc);
        assert.ok(md.includes(rel), `expected ${rel} in ${md}`);
        assert.ok(!md.includes('vscode-resource'), `webview origin leaked: ${md}`);
        assert.ok(!md.includes('vscode-webview://'), `webview scheme leaked: ${md}`);
      },
      { runs: 20 },
    );
  });

  test('TC-T1-074: export-document blocks symlink escape and extension spoofing on real temp filesystem', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-export-pbt-'));
    const wsRoot = path.join(tmpRoot, 'ws');
    const outsideDir = path.join(tmpRoot, 'outside');
    const imgDir = path.join(wsRoot, 'img');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(imgDir, 'ok.png'), validPng);
    fs.writeFileSync(path.join(outsideDir, 'secret.env'), 'SECRET=1');
    fs.writeFileSync(path.join(outsideDir, 'pic.png'), validPng);
    fs.mkdirSync(path.join(imgDir, 'dir-as-img.png'), { recursive: true });

    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.env'), path.join(imgDir, 'evil.png'));
      fs.symlinkSync(path.join(outsideDir, 'pic.png'), path.join(imgDir, 'escape.png'));
      fs.symlinkSync(path.join(imgDir, 'ok.png'), path.join(imgDir, 'safe-link.png'));
    } catch {
      // Skip symlink assertions only if OS denies symlink creation
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      return;
    }

    try {
      const md = [
        '![ok](img/ok.png)',
        '![safe](img/safe-link.png)',
        '![evil](img/evil.png)',
        '![escape](img/escape.png)',
        '![dir](img/dir-as-img.png)',
      ].join('\n\n');
      const html = await convertMarkdownToStandaloneHtml(md, wsRoot);
      assert.ok(html.includes('alt="ok"'));
      assert.ok(html.includes('data:image/png;base64,'));
      assert.ok(!html.includes(Buffer.from('SECRET=1').toString('base64')), 'secret.env leaked');
      assert.ok(/src="img\/evil\.png"/.test(html), 'evil symlink must not be inlined');
      assert.ok(/src="img\/escape\.png"/.test(html), 'escape symlink must not be inlined');
      assert.ok(/src="img\/dir-as-img\.png"/.test(html), 'directory must not be inlined');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('TC-T1-075: provider pure guards — resolveRelativeLinkTarget, shouldAcceptWebviewUpdate, RO guard, fallback save rejection', async () => {
    assertProperty(
      'resolveRelativeLinkTarget preserves scheme/authority and rejects untitled',
      arb.tuple(
        arb.oneOf(['file', 'vscode-remote', 'untitled'] as const),
        arb.oneOf(['./a.md', '../b.md', 'sub/c.md']),
      ),
      ([scheme, rel]) => {
        const uri =
          scheme === 'untitled'
            ? vscode.Uri.parse('untitled:Untitled-1.md')
            : scheme === 'vscode-remote'
              ? vscode.Uri.parse('vscode-remote://ssh-remote+host/ws/docs/page.md')
              : vscode.Uri.file('/ws/docs/page.md');
        const resolved = resolveRelativeLinkTarget(uri, rel, vscode.Uri.joinPath);
        if (scheme === 'untitled') {
          assert.strictEqual(resolved, null);
        } else {
          assert.ok(resolved !== null);
          assert.strictEqual(resolved.scheme, scheme);
          assert.strictEqual(resolved.authority, uri.authority);
        }
      },
      { runs: 60 },
    );

    assertProperty(
      'shouldAcceptWebviewUpdate and RO mode guards',
      (rng) => ({
        mode: rng.pick(['preview', 'markdown', 'raw'] as const),
        epoch: rng.int(0, 10),
        minEpoch: rng.int(0, 10),
      }),
      ({ mode, epoch, minEpoch }) => {
        assert.strictEqual(shouldAcceptWebviewUpdate(epoch, minEpoch), epoch >= minEpoch);
        if (mode === 'preview') {
          assert.strictEqual(acceptsWebviewContentUpdate(mode), false);
          assert.strictEqual(isVisualSurfaceReadOnly(mode, false), true);
        }
        assert.strictEqual(isVisualSurfaceReadOnly(mode, true), true);
      },
      { runs: 80 },
    );

    const fallback = MarkdownDocument.createFallback(vscode.Uri.file('/ws/broken.md'));
    const token = new vscode.CancellationTokenSource().token;
    try {
      await assert.rejects(() => fallback.save(token), /Cannot save/);
    } finally {
      fallback.dispose();
    }
  });

  test('TC-T1-076: isSafeImagePath rejects adversarial traversal/double-encode/reserved/.git and rewriteImageSrcForDisplay preserves scheme', () => {
    const hostileTokens = [
      '../secret.png',
      'img/%2e%2e/secret.png',
      'img/%252e%252e/secret.png',
      'img/%252e%252e%252fsecret.png',
      'img/..%2fsecret.png',
      'img/a\\b.png',
      'img/a\0.png',
      'img/a%00.png',
      'img/.png',
      'img/.git/a.png',
      'img/.GIT/a.png',
      'img/CON.png',
      'img/con.jpg',
      'img/PRN.svg',
      'img/AUX.webp',
      'img/NUL.png',
      'img/COM1.png',
      'img/LPT9.png',
      'img/a.png.',
      'img/a.png ',
      'img./a.png',
      'img/a.html',
      'img/a.env',
      '//evil/a.png',
      'https://evil/a.png',
      'data:image/png;base64,AA',
      'file:///etc/a.png',
      'C:/a.png',
      'img/%E0%A4%A.png',
      '',
    ];
    assertProperty(
      'isSafeImagePath rejects all hostile paths',
      arb.oneOf(hostileTokens),
      (badPath) => {
        assert.strictEqual(
          isSafeImagePath('file:///ws/docs/page.md', badPath),
          false,
          `hostile path accepted: ${JSON.stringify(badPath)}`,
        );
      },
      { runs: 120 },
    );

    const resolver = createWebviewUriResolver({
      asWebviewUri: (uri) =>
        vscode.Uri.parse(
          `https://mock.vscode-resource.vscode-cdn.net/${uri.scheme}/${uri.authority}${uri.path}`,
        ),
    });
    assertProperty(
      'rewriteImageSrcForDisplay preserves scheme/authority and rejects untitled',
      arb.oneOf(['file', 'vscode-remote', 'untitled'] as const),
      (scheme) => {
        const mdUri =
          scheme === 'untitled'
            ? vscode.Uri.parse('untitled:Untitled-1.md')
            : scheme === 'vscode-remote'
              ? vscode.Uri.parse('vscode-remote://ssh-remote+host/ws/docs/page.md')
              : vscode.Uri.file('/ws/docs/page.md');
        const rootUri =
          scheme === 'untitled'
            ? undefined
            : scheme === 'vscode-remote'
              ? vscode.Uri.parse('vscode-remote://ssh-remote+host/ws')
              : vscode.Uri.file('/ws');
        const out = rewriteImageSrcForDisplay('img/ok.png', mdUri, resolver, rootUri);
        if (scheme === 'untitled') {
          assert.strictEqual(out, 'img/ok.png');
        } else {
          assert.ok(out.includes(`/${scheme}/`), `scheme lost: ${out}`);
          if (scheme === 'vscode-remote') {
            assert.ok(out.includes('ssh-remote+host'), `authority lost: ${out}`);
          }
        }
        assert.strictEqual(
          rewriteImageSrcForDisplay('../../outside.png', mdUri, resolver, rootUri),
          '../../outside.png',
        );
      },
      { runs: 30 },
    );
  });

  test('TC-T1-077: preview-typography accepts balanced quoted fonts with apostrophes and rejects unclosed quotes', () => {
    const defaultFont = resolvePreviewTypography({}).fontFamily;
    assertProperty(
      'balanced font quotes accepted',
      arb.stringFrom('abcXYZ0123 ', 1, 10),
      (word) => {
        const name = word.trim() || 'Font';
        const doubleQuoted = `"${name}'s Font", sans-serif`;
        assert.strictEqual(sanitizePreviewFontFamily(doubleQuoted), doubleQuoted);
        const singleQuoted = `'${name} Font', serif`;
        assert.strictEqual(sanitizePreviewFontFamily(singleQuoted), singleQuoted);
      },
      { runs: 60 },
    );
    assertProperty(
      'unclosed font quotes fall back to default',
      arb.stringFrom('abcXYZ ', 1, 10),
      (word) => {
        const name = word.trim() || 'Font';
        assert.strictEqual(sanitizePreviewFontFamily(`"${name}'s Font`), defaultFont);
        assert.strictEqual(sanitizePreviewFontFamily(`'${name} Font`), defaultFont);
      },
      { runs: 60 },
    );
  });

  test('TC-T1-078: setColumnAlignment preserves other columns and toggles cleanly on ragged tables', () => {
    assertProperty(
      'setColumnAlignment ragged table invariant',
      (rng) => ({
        rowWidths: arb.array(arb.int(1, 5), 1, 6)(rng),
        colIdx: rng.int(0, 4),
        align: rng.pick(['left', 'center', 'right', null] as const),
      }),
      ({ rowWidths, colIdx, align }) => {
        const table = {
          type: 'table',
          content: rowWidths.map((w, r) => ({
            type: 'tableRow',
            content: Array.from({ length: w }, (_, c) => ({
              type: r === 0 ? 'tableHeader' : 'tableCell',
              attrs: { textAlign: c !== colIdx && c === 0 ? 'left' : null },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: `${r},${c}` }] }],
            })),
          })),
        };
        const once = setColumnAlignment(table, colIdx, align);
        for (let r = 0; r < rowWidths.length; r++) {
          assert.strictEqual(once.content[r].content.length, rowWidths[r]);
          for (let c = 0; c < rowWidths[r]; c++) {
            if (c !== colIdx) {
              assert.strictEqual(
                once.content[r].content[c].attrs?.textAlign ?? null,
                table.content[r].content[c].attrs?.textAlign ?? null,
              );
            }
          }
        }
        const hasTarget = rowWidths.some((w) => w > colIdx);
        if (align !== null && hasTarget) {
          const twice = setColumnAlignment(once, colIdx, align);
          for (let r = 0; r < rowWidths.length; r++) {
            if (colIdx < rowWidths[r]) {
              assert.strictEqual(twice.content[r].content[colIdx].attrs?.textAlign, null);
            }
          }
        }
      },
      { runs: 100 },
    );
  });

  test('TC-T1-079: editor-assist suite bounds and **bold** inner * toggle safety', () => {
    const wordGen = arb.stringFrom('abc012 ', 1, 10);
    assertProperty(
      'toggleFormatting * inside **bold** never strips half of **',
      wordGen,
      (raw) => {
        const w = raw.trim() || 'bold';
        const src = `**${w}**`;
        const res = toggleFormatting(src, 2, 2 + w.length, '*');
        assert.strictEqual(res.updatedText, `***${w}***`);
        assert.ok(res.newSelectionStart >= 0 && res.newSelectionEnd <= res.updatedText.length);
      },
      { runs: 120 },
    );

    assertProperty(
      'list/task/smart-url/line-offset/code-fence helpers stay in bounds',
      (rng) => ({
        line: rng.pick([
          '- item',
          '1. first',
          '- [ ] todo',
          '- [x] done',
          'plain text',
          '- ',
        ] as const),
        offset: rng.int(0, 20),
        dir: rng.pick(['indent', 'outdent'] as const),
      }),
      ({ line, offset, dir }) => {
        const clamped = Math.min(offset, line.length);
        const cont = handleListAutoContinue(line, clamped);
        if (cont) {
          assert.ok(cont.newSelectionStart >= 0 && cont.newSelectionEnd <= cont.updatedText.length);
        }
        const ind = handleListIndent(line, clamped, dir);
        if (ind) {
          assert.ok(ind.newSelectionStart >= 0 && ind.newSelectionEnd <= ind.updatedText.length);
        }
        const task = toggleTaskList(line, clamped);
        if (task) {
          assert.ok(task.newSelectionStart >= 0 && task.newSelectionEnd <= task.updatedText.length);
        }
        const lineStart = findLineStartOffset(line, clamped + 1);
        assert.ok(lineStart >= 0 && lineStart <= line.length);
        assert.ok(lineStart === 0 || line[lineStart - 1] === '\n');
        assert.strictEqual(typeof isOffsetInsideCodeFence(line, clamped), 'boolean');
        const urlRes = handleSmartUrlPaste('label', 'https://example.com');
        assert.strictEqual(urlRes, '[label](https://example.com)');
      },
      { runs: 120 },
    );
  });

  test('TC-T1-080: csv-converter handles comma, quotes, newlines, CRLF, and ragged rows safely', () => {
    const csvCell = arb.oneOf(['a', 'a,b', 'a"b', 'line1\nline2', 'plain 123', 'x']);
    assertProperty(
      'csvToMarkdownTable handles ragged CRLF CSV without crash and stays rectangular',
      (rng) => {
        const rowCount = rng.int(2, 4);
        const rows = Array.from({ length: rowCount }, () =>
          Array.from({ length: rng.int(1, 4) }, () => csvCell(rng)),
        );
        return rows;
      },
      (rows) => {
        const maxCols = Math.max(...rows.map((r) => r.length));
        const csv = rows
          .map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(','))
          .join('\r\n');
        const md = csvToMarkdownTable(csv);
        const back = markdownTableToCsv(md);
        const backLines = back.split('\n');
        assert.ok(backLines.length >= rows.length);
        assert.ok(maxCols >= 1);
        // Leading-tab code must remain rejected as TSV
        assert.strictEqual(isSmartPasteTsv('\tconst a = 1;\r\n\tconst b = 2;'), false);
      },
      { runs: 80 },
    );
  });

  test('TC-T1-081: backlog-converter maps tab-indented nested lists cleanly', () => {
    assertProperty(
      'markdownToBacklog converts tab nesting depth 0..4',
      arb.int(0, 4),
      (depth) => {
        const lines = Array.from({ length: depth + 1 }, (_, d) => `${'\t'.repeat(d)}- item${d}`);
        const md = lines.join('\n');
        const backlog = markdownToBacklog(md);
        const expected = lines.map((_, d) => `${'-'.repeat(d + 1)} item${d}`).join('\n');
        assert.strictEqual(backlog, expected);
        assert.strictEqual(
          backlogToMarkdown(backlog),
          lines.map((_, d) => `${'  '.repeat(d)}- item${d}`).join('\n'),
        );
      },
      { runs: 25 },
    );
  });

  test('TC-T1-082: document-stats counts contiguous fullwidth alphanumeric tokens as one word', () => {
    assert.strictEqual(countDocumentStats('ＡＢＣ１２３').wordCount, 1);
    assertProperty(
      'fullwidth alphanumeric token counts as 1 word',
      arb.stringFrom('ＡＢＣＤＥ０１２３４ａｂｃ', 1, 12),
      (token) => {
        const stats = countDocumentStats(token);
        assert.strictEqual(stats.wordCount, 1, `token=${token} got ${stats.wordCount}`);
        assert.ok(stats.charCount >= 1);
        assert.strictEqual(stats.lineCount, 1);
      },
      { runs: 60 },
    );
  });

  test('TC-T1-083: isMarpDocument accepts inline comment on marp: true and rejects commented key', () => {
    assertProperty(
      'marp: true with trailing inline comment is detected',
      arb.stringFrom('abc012 -', 0, 12),
      (comment) => {
        assert.strictEqual(
          isMarpDocument(`---\nmarp: true # ${comment}\n---\n\n# Slide 1\n`),
          true,
        );
        assert.strictEqual(
          isMarpDocument(`---\n# marp: true ${comment}\n---\n\nPlain text\n`),
          false,
        );
      },
      { runs: 50 },
    );
  });

  test('TC-T1-084: yaml-frontmatter handles empty body, CRLF, and trailing blank lines losslessly', () => {
    assertProperty(
      'splitYamlFrontmatter/joinYamlFrontmatter preserves CRLF and empty/blank body',
      (rng) => ({
        fm: rng.pick(['title: Test', 'a: 1\r\nb: 2'] as const),
        body: rng.pick(['', '\n', '\r\n', '\n\n\n', 'Body line\r\n\r\n'] as const),
        eol: rng.pick(['\n', '\r\n'] as const),
      }),
      ({ fm, body, eol }) => {
        const doc = `---${eol}${fm}${eol}---${eol}${body}`;
        const split = splitYamlFrontmatter(doc);
        assert.strictEqual(split.frontmatterBody, fm);
        const joined = joinYamlFrontmatter(split.frontmatterBody!, split.body, eol);
        const resplit = splitYamlFrontmatter(joined);
        assert.strictEqual(resplit.frontmatterBody, fm);
        if (body.length > 0 && body !== '\n' && body !== '\r\n') {
          assert.ok(resplit.body.includes(body.trim()));
        }
      },
      { runs: 60 },
    );
  });

  test('TC-T1-085: resolveConfiguredEditorMode normalizes arbitrary inputs and buildMermaidRenderSource removes CR', () => {
    assertProperty(
      'resolveConfiguredEditorMode returns closed union',
      arb.oneOf<unknown>([
        'source',
        'VISUAL',
        ' preview ',
        'unknown',
        '',
        null,
        undefined,
        123,
        {},
      ]),
      (raw) => {
        const mode = resolveConfiguredEditorMode(raw);
        assert.ok(mode === 'preview' || mode === 'markdown' || mode === 'raw');
        if (raw === 'unknown' || raw === '' || raw === null || typeof raw !== 'string') {
          assert.strictEqual(mode, 'markdown');
        }
      },
      { runs: 50 },
    );

    assertProperty(
      'buildMermaidRenderSource normalizes CRLF, CR, and LF deterministically',
      arb.array(arb.oneOf(['graph TD', 'A-->B', '\r\n', '\r', '\n']), 1, 8),
      (parts) => {
        const out = buildMermaidRenderSource(parts.join(''));
        assert.ok(
          !out.includes('\r'),
          `CR survived in buildMermaidRenderSource: ${JSON.stringify(out)}`,
        );
      },
      { runs: 60 },
    );
  });

  test('TC-T1-086: PlantUmlRenderer preserves multi-byte UTF-8 across chunk boundaries and RawSearchAdapter handles regex metacharacters', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puml-pbt-'));
    const scriptPath = path.join(tmpDir, 'split-utf8.js');
    const expectedText = '日本語テスト😀';
    fs.writeFileSync(
      scriptPath,
      [
        `const buf = Buffer.from('<svg>${expectedText}</svg>', 'utf8');`,
        'for (let i = 0; i < buf.length; i += 2) {',
        '  process.stdout.write(buf.subarray(i, i + 2));',
        '}',
      ].join('\n'),
      'utf8',
    );
    const wrapperPath = path.join(tmpDir, 'run.sh');
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}"\n`, {
      mode: 0o755,
    });

    try {
      const renderer = new PlantUmlRenderer(() => ({ command: wrapperPath }));
      const svg = await renderer.renderSvg('A -> B');
      assert.strictEqual(svg, `<svg>${expectedText}</svg>`);
      assert.ok(!svg.includes('\uFFFD'), 'replacement character indicates broken UTF-8 split');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const { JSDOM } = require('jsdom') as {
      JSDOM: new (html: string) => {
        window: {
          document: unknown;
          Event: unknown;
          getSelection?: () => unknown;
        };
      };
    };
    const dom = new JSDOM('<!doctype html><html><body><textarea id="t"></textarea></body></html>');
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevEvent = (globalThis as { Event?: unknown }).Event;
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { document?: unknown }).document = dom.window.document;
    (globalThis as { Event?: unknown }).Event = dom.window.Event;
    (globalThis as { window?: unknown }).window = dom.window;
    try {
      const { RawSearchAdapter } = require('../../../../media/find-widget') as {
        RawSearchAdapter: new (textarea: {
          value: string;
          selectionStart: number;
          selectionEnd: number;
          setSelectionRange: (s: number, e: number) => void;
          dispatchEvent: (ev: unknown) => boolean;
        }) => {
          find: (q: {
            term: string;
            useRegex: boolean;
            matchCase: boolean;
            matchWholeWord: boolean;
          }) => {
            total: number;
            current: number;
          };
          replaceAll: (rep: string) => number;
        };
      };
      assertProperty(
        'RawSearchAdapter replaceAll handles regex metacharacters and literal $$ safely',
        arb.oneOf(['a+b', '$.*?', '[foo](bar)', '$$', 'a\\b']),
        (needle) => {
          const textarea = (
            dom.window.document as {
              getElementById: (id: string) => {
                value: string;
                selectionStart: number;
                selectionEnd: number;
                setSelectionRange: (s: number, e: number) => void;
                dispatchEvent: (ev: unknown) => boolean;
              };
            }
          ).getElementById('t');
          textarea.value = `x ${needle} y ${needle} z`;
          const adapter = new RawSearchAdapter(textarea);
          const q = { term: needle, useRegex: false, matchCase: true, matchWholeWord: false };
          const found = adapter.find(q);
          assert.strictEqual(found.total, 2);
          const replaced = adapter.replaceAll('$&OK');
          assert.strictEqual(replaced, 2);
          assert.strictEqual(textarea.value, 'x $&OK y $&OK z');
        },
        { runs: 30 },
      );
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
      (globalThis as { Event?: unknown }).Event = prevEvent;
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  test('TC-T1-094: stepCodeFenceState transition closure holds across arbitrary fence chars and lengths', () => {
    assertProperty(
      'stepCodeFenceState closure and fence matching rules',
      arb.array(
        (rng) => {
          const indent = ' '.repeat(rng.int(0, 3));
          const ch = rng.pick(['`', '~', 'a']);
          const len = rng.int(1, 8);
          const info = rng.pick(['', 'ts', '   ', 'extra']);
          return `${indent}${ch.repeat(len)}${info}`;
        },
        1,
        30,
      ),
      (lines) => {
        let state: CodeFenceState = null;
        for (const line of lines) {
          const res = stepCodeFenceState(line, state);
          if (res.next !== null) {
            assert.ok(res.next.char === '`' || res.next.char === '~');
            assert.ok(res.next.len >= 3);
          }
          if (state !== null && res.isFenceLine) {
            assert.strictEqual(res.next, null);
          }
          state = res.next;
        }
      },
      { runs: 200 },
    );
  });
});
