import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { sanitizeExportHtml, sanitizeHtml } from '../../../utils/sanitize';
import {
  calculateStringWidth,
  formatMarkdownTable,
  splitRowCells,
} from '../../../utils/table-formatter';
import { parseMarkdown, serializeMarkdown } from '../../../serializers/markdown-serializer';
import { hasAllowedDisplayImageExtension } from '../../../utils/image-numbering';
import { sanitizePreviewFontFamily } from '../../../utils/preview-typography';
import { extractAlignFromAttrString, setColumnAlignment } from '../../../utils/table-convert';
import { isSmartPasteTsv } from '../../../utils/csv-converter';
import { backlogToMarkdown, markdownToBacklog } from '../../../utils/backlog-converter';
import { countDocumentStats } from '../../../utils/document-stats';
import { toggleFormatting } from '../../../utils/editor-assist';
import { isMarpDocument } from '../../../utils/is-marp-document';
import { convertMarkdownToStandaloneHtml } from '../../../commands/export-document';
import { MarkdownDocument } from '../../../providers/markdown-document';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import { MarpPreviewManager } from '../../../commands/marp-preview';
import { setReadonly } from '../../../utils/readonly-state';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeTestShim = typeof vscode & typeof vscodeMockTypes;
const mockVscode = vscode as unknown as VscodeTestShim;

suite('phase-a-regressions', () => {
  setup(() => {
    mockVscode.resetVscodeMock();
  });

  test('sanitizeHtml and sanitizeExportHtml neutralize arbitrarily nested <script> tags in linear time', () => {
    const deep4 = '<scr<scr<scr<script>ipt>ipt>ipt>alert(1)</scr</scr</scr</script>ipt>ipt>ipt>';
    const deep20 = '<scr'.repeat(20) + '<script>alert(1)</script>' + 'ipt>'.repeat(20);
    const mxsFoo = '<scr<foo>ipt>alert(1)</scr<foo>ipt>';
    for (const payload of [deep4, deep20, mxsFoo]) {
      assert.ok(!/<script\b/i.test(sanitizeHtml(payload)), sanitizeHtml(payload));
      assert.ok(!/<script\b/i.test(sanitizeExportHtml(payload)), sanitizeExportHtml(payload));
    }
    assert.strictEqual(
      sanitizeHtml('<p>a</p><script>alert(1)</script><p>b</p>'),
      '<p>a</p><p>b</p>',
    );
  });

  test('splitRowCells handles thousands of unique backtick runs in linear time', () => {
    let row = '| ';
    for (let i = 1; i <= 1500; i++) {
      row += '`'.repeat(i) + ' ';
    }
    row += '|';
    const start = Date.now();
    const cells = splitRowCells(row);
    const elapsed = Date.now() - start;
    assert.strictEqual(cells.length, 1);
    assert.ok(elapsed < 250, `Expected linear splitRowCells (<250ms), got ${elapsed}ms`);
  });

  test('calculateStringWidth treats combining marks and ASCII control chars as zero-width', () => {
    assert.strictEqual(calculateStringWidth('e\u0301'), 1);
    assert.strictEqual(calculateStringWidth('か\u3099'), 2);
    assert.strictEqual(calculateStringWidth('\x00'), 0);
    assert.strictEqual(
      formatMarkdownTable('| h |\n| --- |\n| e\u0301 |\n| ab |'),
      '| h   |\n| --- |\n| e\u0301   |\n| ab  |',
    );
  });

  test('parseMarkdown/serializeMarkdown round-trip on nested HTML <del> is idempotent', () => {
    const input = 'a <del>b <b>c</b></del> d\n';
    const s1 = serializeMarkdown(parseMarkdown(input));
    const s2 = serializeMarkdown(parseMarkdown(s1));
    assert.strictEqual(s2, s1);
  });

  test('hasAllowedDisplayImageExtension rejects dotfiles like img/.png', () => {
    assert.strictEqual(hasAllowedDisplayImageExtension('img/.png'), false);
    assert.strictEqual(hasAllowedDisplayImageExtension('.png'), false);
    assert.strictEqual(hasAllowedDisplayImageExtension('img/a.png'), true);
  });

  test('sanitizePreviewFontFamily accepts apostrophe inside double-quoted font name', () => {
    assert.strictEqual(sanitizePreviewFontFamily('"Mom\'s Font"'), '"Mom\'s Font"');
    assert.ok(!sanitizePreviewFontFamily('"Mom\'s Font').includes('Mom'));
  });

  test('extractAlignFromAttrString ignores foo-text-align and setColumnAlignment toggles ragged tables', () => {
    assert.strictEqual(extractAlignFromAttrString('style="foo-text-align: center"'), null);
    assert.strictEqual(extractAlignFromAttrString('style="color:red; text-align: right"'), 'right');
    const ragged = {
      type: 'table',
      content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', attrs: { textAlign: 'center' } }] },
        { type: 'tableRow', content: [] },
      ],
    };
    const toggled = setColumnAlignment(ragged, 0, 'center');
    assert.strictEqual(toggled.content?.[0].content?.[0].attrs?.textAlign, null);
  });

  test('csv, backlog, stats, editor-assist, and isMarpDocument counterexample fixes', () => {
    assert.strictEqual(isSmartPasteTsv('\tlet x\t= "a";\n\tlet y\t= "b";'), false);
    assert.strictEqual(markdownToBacklog('- a\n\t- b'), '- a\n-- b');
    assert.strictEqual(markdownToBacklog('`**bold**` `[a](b)`'), '`**bold**` `[a](b)`');
    assert.strictEqual(backlogToMarkdown('hello\n<<\nworld'), 'hello\n<<\nworld');
    assert.strictEqual(backlogToMarkdown('{code:c++}\nint x;\n{/code}'), '```c++\nint x;\n```');
    assert.strictEqual(countDocumentStats('ＡＢＣ１２３').wordCount, 1);
    assert.strictEqual(toggleFormatting('**bold**', 2, 6, '*').updatedText, '***bold***');
    assert.strictEqual(isMarpDocument('---\n# marp: true\n---\n\nHello\n'), false);
    assert.strictEqual(isMarpDocument('---\nmarp: true # slide deck\n---\n\nHello\n'), true);
  });

  test('convertMarkdownToStandaloneHtml refuses symlink targeting non-image file inside baseDir', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-export-symlink-'));
    try {
      const secretPath = path.join(tmpDir, '.env');
      const linkPath = path.join(tmpDir, 'x.png');
      fs.writeFileSync(secretPath, 'SECRET_TOKEN=should_not_leak', 'utf8');
      fs.symlinkSync(secretPath, linkPath);
      const html = await convertMarkdownToStandaloneHtml('![x](x.png)', tmpDir);
      assert.ok(!html.includes('data:image/png;base64,'), 'symlink to .env must not be inlined');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('MarkdownDocument fallback refuses save so unreadable files are never overwritten', async () => {
    const uri = vscode.Uri.file('/tmp/unreadable.md');
    mockVscode.setMockFile(uri, 'ORIGINAL_CONTENT');
    const fallback = MarkdownDocument.createFallback(uri);
    await assert.rejects(() => fallback.save(new vscode.CancellationTokenSource().token));
  });

  test('MarkdownEditorProvider enforces readonly on setTablePipeAlignment, epoch on updateRaw, and blocks escaping relative links', async () => {
    const uri = vscode.Uri.file('/tmp/ws/docs/a.md');
    mockVscode.setMockFile(uri, '# Hello\n');
    const ctx = mockVscode.createMockExtensionContext(process.cwd());
    const marpManager = new MarpPreviewManager(ctx as unknown as vscode.ExtensionContext);
    const provider = new MarkdownEditorProvider(
      ctx as unknown as vscode.ExtensionContext,
      marpManager,
    );
    const doc = await provider.openCustomDocument(
      uri,
      { backupId: undefined, untitledDocumentData: undefined },
      new vscode.CancellationTokenSource().token,
    );
    const panel = mockVscode.createMockWebviewPanel(MarkdownEditorProvider.viewType, 'a.md');
    await provider.resolveCustomEditor(
      doc,
      panel as unknown as vscode.WebviewPanel,
      new vscode.CancellationTokenSource().token,
    );

    // Relative traversal escaping document parent dir (no workspace folder in mock) is blocked
    await provider.deliverWebviewMessageForTest(uri, {
      type: 'openLink',
      href: '../../../../etc/passwd',
    });
    assert.strictEqual(
      mockVscode.getExecutedCommands().filter((c) => c.command === 'vscode.open').length,
      0,
    );
    assert.ok(
      mockVscode
        .getRecordedMessages()
        .some((m) => m.level === 'warn' && m.message.includes('Blocked link outside workspace')),
    );

    // insertToc bumps epoch; stale updateRaw with old epoch is ignored
    await provider.deliverWebviewMessageForTest(uri, { type: 'insertToc' });
    const afterToc = doc.markdownText;
    await provider.deliverWebviewMessageForTest(uri, {
      type: 'updateRaw',
      markdown: '# STALE\n',
      epoch: 0,
    });
    assert.strictEqual(doc.markdownText, afterToc);

    // setTablePipeAlignment is blocked while readonly
    await setReadonly(ctx as unknown as vscode.ExtensionContext, uri, true);
    const beforeAlign = doc.getTablePipeAlignment();
    await provider.deliverWebviewMessageForTest(uri, {
      type: 'setTablePipeAlignment',
      alignment: beforeAlign === 'aligned' ? 'compact' : 'aligned',
      persist: false,
    });
    assert.strictEqual(doc.getTablePipeAlignment(), beforeAlign);
  });
});
