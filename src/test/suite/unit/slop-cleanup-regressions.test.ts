import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  decodeBasicHtmlEntities,
  sanitizeExportHtml,
  sanitizeHtml,
  stripHtmlTagsToText,
} from '../../../utils/sanitize';
import { parseMarkdown, serializeMarkdown, setParseFailureMock, setSerializeFailureMock } from '../../../serializers/markdown-serializer';
import { isSmartPasteTsv, csvToMarkdownTable, markdownTableToCsv } from '../../../utils/csv-converter';
import { updateOrInsertTableOfContents } from '../../../utils/editor-assist';
import { isSafeImagePath } from '../../../utils/image-numbering';
import { classifyLinkHref } from '../../../utils/link-navigation';
import { renderMarpPreviewFragment } from '../../../utils/marp-render';
import { PlantUmlRenderer } from '../../../utils/plantuml-renderer';
import { flattenTipTapNodesToText } from '../../../utils/table-convert';
import { convertMarkdownToStandaloneHtml } from '../../../commands/export-document';
import {
  calculateStringWidth,
  isDelimiterRow,
  navigateTable,
  splitRowCells,
} from '../../../utils/table-formatter';
import { MarkdownDocument } from '../../../providers/markdown-document';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import {
  bootEditorWebviewInJsdom,
  mountJsdomGlobals,
} from '../../helpers/webview-jsdom-harness';

type VscodeTestShim = typeof vscode & {
  setMockFile: (uri: vscode.Uri, content: string) => void;
  clearMockFiles: () => void;
};

const mockVscode = vscode as VscodeTestShim;

suite('slop-cleanup-regressions', () => {
  test('Visual table rich editing ops (moveRowDown, alignCenter) work without ReferenceError', () => {
    const tableMd = '| H1 | H2 |\n| --- | --- |\n| R1C1 | R1C2 |\n| R2C1 | R2C2 |\n';
    const doc = parseMarkdown(tableMd);
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(doc),
        markdownText: tableMd,
        editorMode: 'markdown',
      },
    });
    try {
      const tiptap = (
        harness.window as unknown as {
          __mdWysiwygEditor?: {
            state: { doc: { descendants: (fn: (n: { type: { name: string } }, pos: number) => void) => void } };
            commands: { setTextSelection: (pos: number) => boolean };
          };
        }
      ).__mdWysiwygEditor;
      assert.ok(tiptap, 'TipTap editor should be initialized');

      // Place cursor inside the first data cell
      let dataCellPos = -1;
      tiptap!.state.doc.descendants((node, pos) => {
        if (dataCellPos < 0 && node.type.name === 'tableCell') {
          dataCellPos = pos + 2;
        }
      });
      assert.ok(dataCellPos > 0, 'Should locate first tableCell position');
      tiptap!.commands.setTextSelection(dataCellPos);

      const moveRowDownBtn = harness.document.querySelector(
        '#table-context-menu [data-table-op="moveRowDown"]',
      );
      const alignCenterBtn = harness.document.querySelector(
        '#table-context-menu [data-table-op="alignCenter"]',
      );
      assert.ok(moveRowDownBtn && alignCenterBtn, 'Table context menu buttons should exist');

      assert.doesNotThrow(() => {
        moveRowDownBtn!.click();
      }, 'moveRowDown must not throw ReferenceError');

      assert.doesNotThrow(() => {
        alignCenterBtn!.click();
      }, 'alignCenter must not throw ReferenceError');

      const editorHtml = harness.document.getElementById('editor')?.innerHTML ?? '';
      const tbodyHtml =
        harness.document.querySelector('#editor tbody')?.innerHTML ?? '';
      assert.ok(tbodyHtml.includes('R1C1') && tbodyHtml.includes('R2C1'));
      assert.ok(
        tbodyHtml.indexOf('R2C1') < tbodyHtml.indexOf('R1C1'),
        `moveRowDown should place R2C1 before R1C1 in tbody, got: ${tbodyHtml}`,
      );
      assert.ok(
        editorHtml.includes('data-align="center"') || editorHtml.includes('align="center"'),
        'alignCenter should set alignment attribute on table cells',
      );
    } finally {
      harness.dispose();
    }
  });

  test('Source mode smart table paste converts TSV and skips fenced code blocks without ReferenceError', () => {
    const initial = '```md\n\n```\n';
    const doc = parseMarkdown(initial);
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(doc),
        markdownText: initial,
        editorMode: 'raw',
      },
    });
    try {
      const raw = harness.document.getElementById('raw-editor')! as unknown as {
        value: string;
        selectionStart: number;
        selectionEnd: number;
        setSelectionRange: (s: number, e: number) => void;
        dispatchEvent: (ev: unknown) => boolean;
      };

      const dispatchPaste = (plain: string): void => {
        const ev = new harness.window.Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', {
          value: {
            getData: (type: string) => (type === 'text/plain' ? plain : ''),
          },
        });
        assert.doesNotThrow(() => {
          raw.dispatchEvent(ev);
        });
      };

      // Inside fenced code block: must NOT convert
      raw.value = '```md\n\n```\n';
      raw.setSelectionRange(6, 6);
      dispatchPaste('A\tB\n1\t2');
      assert.strictEqual(raw.value, '```md\n\n```\n', 'TSV inside code fence must not convert');

      // Outside fenced code block: must convert to Markdown pipe table
      raw.value = '';
      raw.setSelectionRange(0, 0);
      dispatchPaste('A\tB\n1\t2');
      assert.match(raw.value, /\|\s*A\s*\|\s*B\s*\|/, `Expected pipe table header, got: ${raw.value}`);
      assert.match(raw.value, /\|\s*1\s*\|\s*2\s*\|/, `Expected data row, got: ${raw.value}`);
    } finally {
      harness.dispose();
    }
  });

  test('sanitizeHtml preserves boolean attrs, fixes malformed close tag, and blocks encoded JS URI', () => {
    const checkbox = sanitizeHtml('<input type="checkbox" checked disabled /> Done');
    assert.ok(checkbox.includes('checked'), `checked should be preserved: ${checkbox}`);
    assert.ok(checkbox.includes('disabled'), `disabled should be preserved: ${checkbox}`);

    const closeTag = sanitizeHtml('< /p>');
    assert.strictEqual(closeTag, '</p>', 'Whitespace before / must still close tag');

    const encodedJs = sanitizeHtml('<a href="&#106;avascript:alert(1)">x</a>');
    assert.ok(!encodedJs.toLowerCase().includes('javascript:'), `Should strip encoded JS URI: ${encodedJs}`);
    assert.ok(!encodedJs.includes('href='), `Should strip dangerous href attr: ${encodedJs}`);
  });

  test('HTML table round-trip preserves checked checkbox, escapes <foo>, and avoids double-unescape', () => {
    const checkedMd =
      '<table><tr><td><ul><li><input type="checkbox" checked disabled /> Done</li></ul></td></tr></table>';
    const checkedOut = serializeMarkdown(parseMarkdown(checkedMd));
    assert.ok(checkedOut.includes('checked'), `Expected checked preserved, got: ${checkedOut}`);

    const angleMd = '<table><tr><td>a &lt;foo&gt; b</td></tr></table>';
    const angleOut = serializeMarkdown(parseMarkdown(angleMd));
    assert.ok(angleOut.includes('a &lt;foo&gt; b'), `Expected escaped angle text preserved, got: ${angleOut}`);

    const doubleEscMd = '<table><tr><td>&amp;lt;script&amp;gt;</td></tr></table>';
    const parsedDoubleEsc = parseMarkdown(doubleEscMd);
    const cellText = JSON.stringify(parsedDoubleEsc);
    assert.ok(
      cellText.includes('&lt;script&gt;'),
      `Expected single decode to &lt;script&gt;, got: ${cellText}`,
    );
    assert.ok(
      !cellText.includes('<script>'),
      `Must not double-unescape to literal <script>: ${cellText}`,
    );
  });

  test('normalizeGfmTableDelimiters leaves | - | inside fenced code blocks untouched', () => {
    const md = '```md\n| a |\n| - |\n```\n';
    const out = serializeMarkdown(parseMarkdown(md));
    assert.ok(out.includes('| - |'), `Expected | - | unchanged inside code fence, got: ${out}`);
  });

  test('MarpSearchAdapter ignores <style> elements inside #preview-marp-root', () => {
    const dom = mountJsdomGlobals(
      '<!DOCTYPE html><html><body><div id="preview-marp-root"><style>section { color: red; }</style><section><p>Hello section</p></section></div></body></html>',
    );
    try {
      const { MarpSearchAdapter } = require('../../../../media/find-widget') as {
        MarpSearchAdapter: new (el: Element) => {
          find: (q: {
            term: string;
            matchCase: boolean;
            matchWholeWord: boolean;
            useRegex: boolean;
          }) => { total: number; current: number };
        };
      };
      const container = dom.document.getElementById('preview-marp-root') as unknown as Element;
      const adapter = new MarpSearchAdapter(container);
      const res = adapter.find({
        term: 'section',
        matchCase: false,
        matchWholeWord: false,
        useRegex: false,
      });
      assert.strictEqual(res.total, 1, 'Should match only rendered body text, not CSS in <style>');
      const styleEl = dom.document.querySelector('#preview-marp-root style');
      assert.strictEqual(styleEl?.querySelectorAll('mark').length, 0, '<style> must not contain <mark>');
    } finally {
      dom.dispose();
    }
  });

  test('convertMarkdownToStandaloneHtml blocks path traversal, strips scripts/handlers, and emits CSP', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-export-sec-'));
    const subDir = path.join(tmpRoot, 'docs');
    fs.mkdirSync(subDir, { recursive: true });
    const secretSvg = path.join(tmpRoot, 'secret.svg');
    fs.writeFileSync(secretSvg, '<svg><text>TOP_SECRET</text></svg>', 'utf8');

    try {
      const html = await convertMarkdownToStandaloneHtml(
        '![](../secret.svg)\n\n<script>alert(1)</script><img src="x" onerror="alert(1)">',
        subDir,
      );
      assert.ok(
        html.includes('http-equiv="Content-Security-Policy"'),
        'Standalone HTML must include CSP meta tag',
      );
      assert.ok(!html.includes('data:image/svg+xml;base64,'), 'Must not inline parent-dir secret.svg');
      assert.ok(!html.toLowerCase().includes('<script'), 'Must strip <script> tags');
      assert.ok(!html.toLowerCase().includes('onerror='), 'Must strip inline event handlers');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('isSmartPasteTsv rejects tab-indented quoted code and csvToMarkdownTable escapes literal pipe', () => {
    assert.strictEqual(
      isSmartPasteTsv('\tconst a = "x";\n\tconst b = "y";'),
      false,
      'Tab-indented quoted code must not be classified as TSV',
    );
    const mdTable = csvToMarkdownTable('A,B\nx | y,z');
    assert.ok(
      mdTable.includes('x \\| y'),
      `Expected literal pipe to be escaped as \\|, got:\n${mdTable}`,
    );
  });

  test('updateOrInsertTableOfContents inserts TOC after valid YAML frontmatter and preserves CRLF', () => {
    const md = '---\r\ntitle: Doc\r\n---\r\n\r\n# Heading\r\n';
    const out = updateOrInsertTableOfContents(md);
    assert.ok(
      out.includes('[Heading](#heading)'),
      `Expected TOC link for #heading, got:\n${out}`,
    );
    assert.strictEqual(out.includes('---\r\n\r\n\r\n<!-- TOC -->'), false, 'Must not emit triple CRLF after frontmatter');
    assert.ok(
      out.startsWith('---\r\ntitle: Doc\r\n---\r\n\r\n<!-- TOC -->'),
      `Expected CRLF preserved and exactly one blank line between frontmatter and TOC, got:\n${JSON.stringify(out)}`,
    );
    assert.ok(out.includes('<!-- /TOC -->\r\n\r\n# Heading\r\n'), `Expected CRLF preserved after TOC, got:\n${JSON.stringify(out)}`);
  });

  test('sanitizeHtml blocks named-entity dangerous URIs and sanitizeExportHtml keeps GFM markup safely', () => {
    const namedEntityJs = sanitizeHtml('<a href="javascript&colon;alert(1)">click</a>');
    assert.ok(!namedEntityJs.includes('href='), `Named entity javascript&colon; must be stripped: ${namedEntityJs}`);
    const tabEntityJs = sanitizeHtml('<a href="java&tab;script&colon;alert(1)">click</a>');
    assert.ok(!tabEntityJs.includes('href='), `Named entity tab/colon must be stripped: ${tabEntityJs}`);
    const svgDataUri = sanitizeHtml('<a href="data:image/svg+xml,<svg onload=alert(1)/>">svg</a>');
    assert.ok(!svgDataUri.includes('href='), `data:image/svg+xml URI must be stripped: ${svgDataUri}`);
    const xhtmlDataUri = sanitizeHtml('<a href="data:application/xhtml+xml,<html/>">xhtml</a>');
    assert.ok(!xhtmlDataUri.includes('href='), `data:application/xhtml+xml URI must be stripped: ${xhtmlDataUri}`);
    const codeBlock = sanitizeExportHtml('<pre><code class="language-html">&lt;img src="x" onerror="alert(1)"&gt;</code></pre>');
    assert.ok(
      codeBlock.includes('onerror="alert(1)"'),
      `Escaped event-handler text inside code blocks must not be corrupted: ${codeBlock}`,
    );

    const exported = sanitizeExportHtml(
      [
        '<h1 id="intro">Intro</h1>',
        '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" checked disabled /> Done</li></ul>',
        '<details open><summary>More</summary><p><kbd>Ctrl</kbd>+<mark>F</mark> H<sub>2</sub>O</p></details>',
        '<p>Ref<sup><a href="#fn-1" id="fnref-1" data-footnote-ref>1</a></sup></p>',
        '<section data-footnotes class="footnotes"><ol><li id="fn-1">Note <a href="#fnref-1" data-footnote-backref>↩</a></li></ol></section>',
        '<style>body{display:none}</style><iframe src="https://evil.example"></iframe>',
        '<a href="javascript&colon;alert(1)" onclick="alert(2)">bad</a>',
        '<blockquote cite="javascript:alert(3)">q</blockquote>',
      ].join('\n'),
    );
    assert.ok(exported.includes('id="intro"'), 'Export must preserve heading id');
    assert.ok(exported.includes('class="contains-task-list"'), 'Export must preserve task list class');
    assert.ok(exported.includes('class="task-list-item"'), 'Export must preserve task item class');
    assert.ok(exported.includes('<details open>') && exported.includes('<summary>More</summary>'));
    assert.ok(exported.includes('<kbd>Ctrl</kbd>') && exported.includes('<mark>F</mark>') && exported.includes('<sub>2</sub>'));
    assert.ok(exported.includes('<section data-footnotes class="footnotes">'), 'Export must preserve footnote section');
    assert.ok(exported.includes('data-footnote-ref') && exported.includes('data-footnote-backref'));
    assert.ok(!exported.includes('<style') && !exported.includes('display:none'), 'Export must strip <style> and its content');
    assert.ok(!exported.includes('<iframe'), 'Export must strip <iframe>');
    assert.ok(!exported.includes('href="javascript') && !exported.includes('onclick='), 'Export must strip dangerous href/onclick');
    assert.ok(!exported.includes('cite="javascript'), 'Export must strip dangerous cite URI');
  });

  test('convertMarkdownToStandaloneHtml supports ..foo.png, blocks symlink escape, ignores data-src, keeps GFM HTML', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-export-edge-'));
    const docsDir = path.join(tmpRoot, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    const dotDotPng = path.join(docsDir, '..foo.png');
    fs.writeFileSync(dotDotPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const outsidePng = path.join(tmpRoot, 'outside.png');
    fs.writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const symlinkPath = path.join(docsDir, 'escape.png');
    fs.symlinkSync(outsidePng, symlinkPath);

    try {
      const html = await convertMarkdownToStandaloneHtml(
        [
          '![](..foo.png)',
          '',
          '![](escape.png)',
          '',
          '<img data-src="..foo.png" src="https://example.com/a.png" alt="keep">',
          '',
          '<details><summary>Toggle</summary>Body</details>',
        ].join('\n'),
        docsDir,
      );
      assert.ok(html.includes('src="data:image/png;base64,'), 'Valid ..foo.png inside baseDir must be inlined');
      assert.ok(html.includes('src="escape.png"'), 'Symlink escaping baseDir must not be inlined');
      assert.ok(html.includes('src="https://example.com/a.png"'), 'Remote src must remain untouched (data-src not hijacked)');
      assert.ok(html.includes('<details><summary>Toggle</summary>Body</details>'), 'Details/summary must survive export');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('isDelimiterRow rejects single-sided pipes and navigateTable keeps CRLF cursor valid', () => {
    assert.strictEqual(isDelimiterRow('| ---'), false, 'Leading-only pipe must be rejected');
    assert.strictEqual(isDelimiterRow('--- |'), false, 'Trailing-only pipe must be rejected');
    assert.strictEqual(isDelimiterRow('| --- |'), true);
    assert.strictEqual(isDelimiterRow('--- | ---'), true);

    const crlfDoc = '| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n';
    for (const dir of ['stay', 'next', 'prev'] as const) {
      const res = navigateTable(crlfDoc, crlfDoc.indexOf('1'), dir, 'aligned');
      assert.ok(res, `navigateTable(${dir}) should return result`);
      const chBefore = res!.updatedText[res!.newCursorOffset - 1];
      const chAfter = res!.updatedText[res!.newCursorOffset];
      assert.ok(
        !(chBefore === '\r' && chAfter === '\n'),
        `navigateTable(${dir}) cursor must not land between \\r and \\n`,
      );
    }
  });

  test('isSmartPasteTsv rejects multi-tab indented quoted code and csvToMarkdownTable escapes literal \\\\|', () => {
    assert.strictEqual(
      isSmartPasteTsv('\t\tconst a = "x";\n\t\tconst b = "y";'),
      false,
      'Multi-tab indented quoted code must not be classified as TSV',
    );
    const mdTable = csvToMarkdownTable('A,B\nx \\| y,z');
    assert.ok(
      mdTable.includes('x \\\\\\| y'),
      `Expected literal \\| in CSV cell to be encoded as \\\\\\| in GFM, got:\n${mdTable}`,
    );
  });

  test('Visual formatTable clears GFM cache and commits alignment update on Host', async () => {
    const unformatted = '|long_header|b|\n|-|-|\n|1|2|\n';
    const doc = parseMarkdown(unformatted);
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(doc),
        markdownText: unformatted,
        editorMode: 'markdown',
      },
    });
    try {
      const tiptap = (
        harness.window as unknown as {
          __mdWysiwygEditor?: {
            state: { doc: { descendants: (fn: (n: { type: { name: string } }, pos: number) => void) => void } };
            commands: { setTextSelection: (pos: number) => boolean };
          };
        }
      ).__mdWysiwygEditor;
      assert.ok(tiptap);
      let cellPos = -1;
      tiptap!.state.doc.descendants((node, pos) => {
        if (cellPos < 0 && node.type.name === 'tableCell') {
          cellPos = pos + 2;
        }
      });
      tiptap!.commands.setTextSelection(cellPos);

      harness.postedMessages.length = 0;
      const formatBtn = harness.document.querySelector('#table-menu-panel [data-table-op="formatTable"]');
      assert.ok(formatBtn, 'formatTable button should exist');
      formatBtn!.click();

      const updateMsgs = harness.postedMessages.filter((m) => m.type === 'update') as Array<{
        docJson?: string;
      }>;
      const updateMsg = updateMsgs[updateMsgs.length - 1];
      assert.ok(updateMsg?.docJson, 'formatTable must emit update message to Host');
      const updatedDoc = JSON.parse(updateMsg!.docJson!);
      const tableNode = updatedDoc.content?.[0];
      assert.strictEqual(tableNode?.attrs?.gfmSourceMarkdown, null, 'formatTable must clear gfmSourceMarkdown');
      assert.strictEqual(tableNode?.attrs?.gfmContentFingerprint, null, 'formatTable must clear gfmContentFingerprint');

      // Host updateDoc must commit formatted output even when serialized === prevSerialized after alignment change
      const uri = vscode.Uri.file('/tmp/slop-format-table.md');
      mockVscode.setMockFile(uri, unformatted);
      const hostDoc = (await MarkdownDocument.create(uri, undefined))!;
      try {
        hostDoc.updateFromJson(updateMsg!.docJson!, 'Format table');
        const alignedText = hostDoc.markdownText;
        assert.ok(alignedText.includes('| ----------- | --- |'), `Expected aligned formatted table, got:\n${alignedText}`);

        hostDoc.setTablePipeAlignment('compact');
        hostDoc.updateFromJson(updateMsg!.docJson!, 'Format table compact');
        assert.ok(
          hostDoc.markdownText.includes('| --- | --- |'),
          `Expected compact formatted table, got:\n${hostDoc.markdownText}`,
        );
        assert.notStrictEqual(hostDoc.markdownText, alignedText, 'Switching alignment and running formatTable must update markdownText');
      } finally {
        mockVscode.clearMockFiles();
      }
    } finally {
      harness.dispose();
    }
  });

  test('revertCustomDocument preserves edit tracking state when document.revert fails', async () => {
    const provider = new MarkdownEditorProvider(
      {
        extensionUri: vscode.Uri.file('/tmp/ext'),
        subscriptions: [],
      } as unknown as vscode.ExtensionContext,
      { updatePreview: async () => undefined } as unknown as ConstructorParameters<typeof MarkdownEditorProvider>[1],
    );
    const uri = vscode.Uri.file('/tmp/revert-fail.md');
    const key = uri.toString();
    const editStates = (
      provider as unknown as {
        _vscodeEditStates: Map<string, { undoDepth: number; saveDepth: number }>;
        _pendingCleanSync: Set<string>;
      }
    )._vscodeEditStates;
    const pendingCleanSync = (
      provider as unknown as { _pendingCleanSync: Set<string> }
    )._pendingCleanSync;
    editStates.set(key, { undoDepth: 3, saveDepth: 1 });
    pendingCleanSync.add(key);

    const fakeDoc = {
      uri,
      revert: async () => {
        throw new Error('disk read error');
      },
    } as unknown as MarkdownDocument;

    await assert.rejects(() => provider.revertCustomDocument(fakeDoc), /disk read error/);
    assert.deepStrictEqual(
      editStates.get(key),
      { undoDepth: 3, saveDepth: 1 },
      'Edit tracking state must remain intact when revert fails',
    );
    assert.strictEqual(
      pendingCleanSync.has(key),
      true,
      'pendingCleanSync must remain intact when revert fails',
    );
  });

  test('Raw mode accepts image drop and inserts ![](relativePath) at cursor position', async () => {
    const initial = 'Hello world';
    const doc = parseMarkdown(initial);
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(doc),
        markdownText: initial,
        editorMode: 'raw',
      },
    });
    try {
      const raw = harness.document.getElementById('raw-editor')! as unknown as {
        value: string;
        selectionStart: number;
        selectionEnd: number;
        setSelectionRange: (s: number, e: number) => void;
      };
      raw.value = 'Hello world';
      raw.setSelectionRange(6, 6);

      harness.postedMessages.length = 0;
      harness.window.dispatchEvent(
        new harness.window.MessageEvent('message', {
          data: { type: 'imageInserted', relativePath: 'img/image-0001.png' },
        }),
      );

      assert.strictEqual(
        raw.value,
        'Hello ![](img/image-0001.png)world',
        'imageInserted in Raw mode must insert markdown image at cursor',
      );
      assert.strictEqual(
        raw.selectionStart,
        6 + '![](img/image-0001.png)'.length,
        'Cursor should advance past inserted image markdown',
      );
      const rawUpdate = harness.postedMessages.find((m) => m.type === 'updateRaw');
      assert.ok(rawUpdate, 'Inserting image in Raw mode must post updateRaw to Host');

      // Dropping an image file in Raw mode must post pasteImage
      harness.postedMessages.length = 0;
      const dropEv = new harness.window.Event('drop', { bubbles: true, cancelable: true });
      const BlobCtor = (harness.window as unknown as { Blob: typeof Blob }).Blob;
      const fakeFile = new BlobCtor([new Uint8Array([1, 2, 3])], { type: 'image/png' });
      Object.defineProperty(fakeFile, 'name', { value: 'shot.png' });
      Object.defineProperty(dropEv, 'dataTransfer', {
        value: { types: ['Files'], files: [fakeFile] },
      });
      harness.window.dispatchEvent(dropEv);
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(
        harness.postedMessages.some((m) => m.type === 'pasteImage'),
        'Image drop in Raw mode must emit pasteImage',
      );
    } finally {
      harness.dispose();
    }
  });

  test('FindWidget.replace calls adapter.find only once per replacement', () => {
    const dom = mountJsdomGlobals();
    try {
      const { FindWidget } = require('../../../../media/find-widget') as {
        FindWidget: new () => {
          setContext: (mode: string, readonly: boolean) => void;
          setAdapter: (adapter: unknown) => void;
          open: (opts: { showReplace: boolean; initialQuery: string }) => void;
          replace: () => void;
        };
      };
      let findCalls = 0;
      const mockAdapter = {
        find: () => {
          findCalls++;
          return { total: 1, current: 1 };
        },
        next: () => ({ total: 1, current: 1 }),
        previous: () => ({ total: 1, current: 1 }),
        replace: () => true,
        replaceAll: () => 1,
        clear: () => {},
      };
      const widget = new FindWidget();
      widget.setContext('raw', false);
      widget.setAdapter(mockAdapter);
      widget.open({ showReplace: true, initialQuery: 'a' });
      findCalls = 0;
      widget.replace();
      assert.strictEqual(findCalls, 1, 'FindWidget.replace must invoke adapter.find exactly once');
    } finally {
      dom.dispose();
    }
  });

  test('isSafeImagePath uses image allowlist and PlantUmlRenderer rejects signal-killed process', async () => {
    assert.strictEqual(isSafeImagePath('file:///a/b.md', 'img/evil.html'), false);
    assert.strictEqual(isSafeImagePath('file:///a/b.md', 'img/evil.js'), false);
    assert.strictEqual(isSafeImagePath('file:///a/b.md', 'img/image-0001.png\0'), false);
    assert.strictEqual(isSafeImagePath('file:///a/b.md', 'img/image-0001.webp'), true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puml-sig-'));
    const sigScript = path.join(tmpDir, 'kill-self.js');
    fs.writeFileSync(
      sigScript,
      '#!/usr/bin/env node\nprocess.kill(process.pid, "SIGTERM");\n',
      { mode: 0o755 },
    );
    try {
      const renderer = new PlantUmlRenderer(() => ({ command: sigScript }));
      const available = await renderer.isAvailable();
      assert.strictEqual(available, false, 'Signal-killed process (code === null) must not report available');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('sanitizeHtml and sanitizeExportHtml block unquoted-attribute quote bypass, nested scripts, and disallowed URI schemes', () => {
    const imgBypass = sanitizeHtml('<img src=x title=a"b onerror=alert(1)>');
    assert.ok(!imgBypass.toLowerCase().includes('onerror'), `onerror must be stripped: ${imgBypass}`);

    const linkBypass = sanitizeHtml('<a title=a"b href="javascript:alert(1)">click</a>');
    assert.ok(!linkBypass.toLowerCase().includes('javascript:'), `javascript: must be stripped: ${linkBypass}`);

    const iframeBypass = sanitizeExportHtml('<iframe title=a"b src="https://evil.com"></iframe>');
    assert.ok(!iframeBypass.toLowerCase().includes('<iframe'), `iframe must be stripped: ${iframeBypass}`);

    const nestedScript = sanitizeHtml('<scr<script></script>ipt>alert(1)</scr</script>ipt><p>safe</p>');
    assert.ok(!nestedScript.toLowerCase().includes('<script'), `nested script must be stripped: ${nestedScript}`);
    assert.ok(nestedScript.includes('<p>safe</p>'));

    const dataJs = sanitizeHtml('<a href="data:text/javascript,alert(1)">js</a>');
    assert.ok(!dataJs.includes('href='), `data:text/javascript must be stripped: ${dataJs}`);

    const fileUri = sanitizeHtml('<a href="file:///etc/passwd">f</a>');
    assert.ok(!fileUri.includes('href='), `file: URI must be stripped: ${fileUri}`);
  });

  test('renderMarpPreviewFragment strips nested CSS breakout and @import via fixed-point sanitizeCss', () => {
    const md = [
      '---',
      'marp: true',
      '---',
      '',
      '<style>',
      '</st</styleyle><img src=x onerror=alert(1)>',
      '@im@importport url("https://evil.example/a.css");',
      '</style>',
      '',
      '# Slide 1',
    ].join('\n');
    const frag = renderMarpPreviewFragment(md) ?? '';
    assert.ok(!frag.toLowerCase().includes('@import'), `nested @import must be stripped: ${frag}`);
    const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(frag);
    assert.ok(styleMatch, 'style wrapper must exist');
    assert.ok(!styleMatch![1].toLowerCase().includes('</style'), `nested </style must not survive inside style block: ${styleMatch![1]}`);
  });

  test('classifyLinkHref rejects percent-encoded control characters', () => {
    const relNull = classifyLinkHref('foo%00bar.md');
    assert.strictEqual(relNull.kind, 'unsafe', 'Encoded NUL in relative path must be unsafe');
    const anchorNl = classifyLinkHref('#sec%0Ation');
    assert.strictEqual(anchorNl.kind, 'unsafe', 'Encoded newline in anchor must be unsafe');
  });

  test('RawSearchAdapter and MarpSearchAdapter terminate on zero-length /u regex over surrogate-pair emoji', () => {
    const dom = mountJsdomGlobals(
      '<!DOCTYPE html><html><body><div id="raw-search-backdrop"></div><textarea id="raw-editor">🎯a</textarea><div id="preview-marp-root"><section><p>🎯a</p></section></div></body></html>',
    );
    try {
      const { RawSearchAdapter, MarpSearchAdapter } = require('../../../../media/find-widget') as {
        RawSearchAdapter: new (el: unknown) => {
          find: (q: { term: string; matchCase: boolean; matchWholeWord: boolean; useRegex: boolean }) => { total: number; current: number };
          destroy: () => void;
        };
        MarpSearchAdapter: new (el: unknown) => {
          find: (q: { term: string; matchCase: boolean; matchWholeWord: boolean; useRegex: boolean }) => { total: number; current: number };
        };
      };
      const rawAdapter = new RawSearchAdapter(dom.document.getElementById('raw-editor'));
      const rawRes = rawAdapter.find({ term: 'a*', matchCase: false, matchWholeWord: false, useRegex: true });
      assert.ok(rawRes.total >= 1);
      rawAdapter.destroy();

      const marpAdapter = new MarpSearchAdapter(dom.document.getElementById('preview-marp-root'));
      const marpRes = marpAdapter.find({ term: '^', matchCase: false, matchWholeWord: false, useRegex: true });
      assert.strictEqual(marpRes.total, 0);
    } finally {
      dom.dispose();
    }
  });

  test('updateOrInsertTableOfContents preserves $& in heading without corrupting TOC', () => {
    const md = '<!-- TOC -->\nold\n<!-- /TOC -->\n\n# Price $& Tax\n';
    const out = updateOrInsertTableOfContents(md);
    assert.ok(out.includes('[Price $& Tax]'), `Expected literal $& preserved in TOC, got:\n${out}`);
    assert.ok(!out.includes('old'), `Old TOC text must not be spliced in via $&: ${out}`);
  });

  test('flattenTipTapNodesToText joins adjacent inline text without spurious spaces', () => {
    const text = flattenTipTapNodesToText([
      { type: 'text', text: 'hel' },
      { type: 'text', text: 'lo', marks: [{ type: 'bold' }] } as unknown as { type: string; text: string },
    ]);
    assert.strictEqual(text, 'hello');
  });

  test('splitRowCells handles backslash and double-backtick code spans accurately', () => {
    assert.deepStrictEqual(splitRowCells('| `\\` | b | c |'), ['`\\`', 'b', 'c']);
    assert.deepStrictEqual(splitRowCells('| ``a|b`` | c |'), ['``a|b``', 'c']);
  });

  test('csvToMarkdownTable and markdownTableToCsv round-trip literal escaped pipe', () => {
    const md = csvToMarkdownTable('A,B\n1,\\|x');
    const csv = markdownTableToCsv(md);
    assert.ok(csv.includes('1,\\|x'), `Expected \\| preserved on round-trip, got:\n${csv}`);
  });

  test('parseMarkdown/serializeMarkdown preserve hard breaks, linked images, and surrounding HTML', () => {
    const hardBreakDoc = parseMarkdown('line1  \nline2\n');
    assert.ok(JSON.stringify(hardBreakDoc).includes('"hardBreak"'), 'CommonMark hard break must parse as hardBreak');

    const linkedImgDoc = parseMarkdown('[![alt](img/a.png)](https://example.com)\n');
    const linkedImgJson = JSON.stringify(linkedImgDoc);
    assert.ok(linkedImgJson.includes('"type":"image"') && linkedImgJson.includes('"type":"link"'), `Linked image must preserve link mark: ${linkedImgJson}`);
    const linkedImgSerialized = serializeMarkdown(linkedImgDoc);
    assert.ok(
      linkedImgSerialized.includes('[![alt](img/a.png)](https://example.com)'),
      `Linked image must survive serializeMarkdown round-trip, got: ${linkedImgSerialized}`,
    );

    const divWithImg = parseMarkdown('<div><img src="img/a.png">caption</div>\n');
    assert.ok(JSON.stringify(divWithImg).includes('caption'), 'Wrapper HTML block containing img must not drop caption');

    const spanWithBr = parseMarkdown('<span>a<br>b</span>\n');
    assert.ok(JSON.stringify(spanWithBr).includes('<span>'), 'Inline HTML containing <br> must not collapse into bare hardBreak');
  });

  test('MarkdownDocument undo after Raw parse recovery keeps isRawParseFailed false and updateDoc marks dirty on serialize failure', async () => {
    const uri = vscode.Uri.file('/tmp/slop-doc-recovery.md');
    mockVscode.setMockFile(uri, '# Valid\n');
    const doc = (await MarkdownDocument.create(uri, undefined))!;
    try {
      setParseFailureMock(true);
      assert.strictEqual(doc.applyRawSource('broken'), false);
      setParseFailureMock(false);
      assert.strictEqual(doc.isRawParseFailed, true);

      assert.strictEqual(doc.applyRawSource('# Recovered\n'), true);
      assert.strictEqual(doc.isRawParseFailed, false);
      assert.strictEqual(doc.undo(), true);
      assert.strictEqual(doc.isRawParseFailed, false, 'Undo after recovery must not restore isRawParseFailed=true');

      setSerializeFailureMock(true);
      doc.updateDoc(parseMarkdown('# Dirty Edit\n'), 'edit');
      assert.strictEqual(doc.isDirty, true, 'updateDoc must still mark dirty when serializeMarkdown throws');
    } finally {
      setParseFailureMock(false);
      setSerializeFailureMock(false);
      mockVscode.clearMockFiles();
    }
  });

  test('PlantUmlRenderer cache key separates distinct configs and evicts oldest entries past limit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puml-cache-'));
    const mkScript = (name: string, label: string): string => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(
        p,
        `#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on('end', () => console.log('<svg>${label}</svg>'));\n`,
        { mode: 0o755 },
      );
      return p;
    };
    const s1 = mkScript('s1.js', 'ONE');
    const s2 = mkScript('s2.js', 'TWO');
    try {
      const renderer = new PlantUmlRenderer();
      const svg1 = await renderer.renderSvg('a -> b', { config: { command: s1 } });
      const svg2 = await renderer.renderSvg('a -> b', { config: { command: s2 } });
      assert.ok(svg1.includes('ONE') && svg2.includes('TWO'), 'Distinct configs must not collide in cache');

      for (let i = 0; i < 105; i++) {
        await renderer.renderSvg(`a -> b${i}`, { config: { command: s1 } });
      }
      const cacheMap = (renderer as unknown as { cache: Map<string, string> }).cache;
      assert.ok(cacheMap.size <= 100, `Cache must be bounded at 100 entries, got ${cacheMap.size}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('gfmConvertPending resets on readonlyChanged so Visual edits resume', async () => {
    const htmlTable = '<table><tr><td>A</td></tr></table>\n';
    const doc = parseMarkdown(htmlTable);
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(doc),
        markdownText: htmlTable,
        editorMode: 'markdown',
      },
    });
    try {
      const tiptap = (
        harness.window as unknown as {
          __mdWysiwygEditor?: {
            state: { doc: { descendants: (fn: (n: { type: { name: string } }, pos: number) => void) => void } };
            commands: { setTextSelection: (pos: number) => boolean; insertContent: (t: string) => boolean };
          };
        }
      ).__mdWysiwygEditor;
      assert.ok(tiptap);
      let cellPos = -1;
      tiptap!.state.doc.descendants((node, pos) => {
        if (cellPos < 0 && node.type.name === 'tableCell') {
          cellPos = pos + 2;
        }
      });
      assert.ok(cellPos > 0);
      tiptap!.commands.setTextSelection(cellPos);

      harness.postedMessages.length = 0;
      const convertBtn = harness.document.querySelector('#table-menu-panel [data-table-op="convertToGfm"]');
      assert.ok(convertBtn);
      convertBtn!.click();
      assert.ok(
        harness.postedMessages.some((m) => m.type === 'requestConvertToGfm'),
        'convertBtn click must emit requestConvertToGfm to enter gfmConvertPending',
      );

      // Simulate edit while gfmConvertPending is true (must be suppressed)
      harness.postedMessages.length = 0;
      tiptap!.commands.insertContent('B');
      await new Promise((r) => setTimeout(r, 320));
      assert.strictEqual(
        harness.postedMessages.some((m) => m.type === 'update'),
        false,
        'Visual edit must remain blocked while gfmConvertPending is true',
      );

      // Simulate concurrent readonly toggle without convertToGfmCancelled
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: false });

      harness.postedMessages.length = 0;
      tiptap!.commands.insertContent('X');
      await new Promise((r) => setTimeout(r, 320));
      assert.ok(
        harness.postedMessages.some((m) => m.type === 'update'),
        'Visual edit must post update after readonlyChanged resets gfmConvertPending',
      );
    } finally {
      harness.dispose();
    }
  });

  test('sanitizeHtml handles unclosed quotes, HTML5 comments, trailing slash URLs, and valid tel/x-icon URIs', () => {
    const unclosedDisallowed = sanitizeHtml('<foo a="><img src=x onerror=alert(1)>');
    assert.ok(!unclosedDisallowed.toLowerCase().includes('onerror'), `unclosed disallowed tag must not bypass remainder: ${unclosedDisallowed}`);

    const unclosedAllowed = sanitizeHtml('<img src=x onerror=alert(1) title="unclosed');
    assert.ok(!unclosedAllowed.toLowerCase().includes('<img '), `unclosed allowed tag must be escaped: ${unclosedAllowed}`);

    const bangComment = sanitizeHtml('<!-- --!><img src=x onerror=alert(1)>');
    assert.ok(!bangComment.toLowerCase().includes('onerror'), `--!> comment must not bypass remainder: ${bangComment}`);

    const shortComment = sanitizeHtml('<!--><img src=x onerror=alert(1)>');
    assert.ok(!shortComment.toLowerCase().includes('onerror'), `short <!--> comment must not bypass remainder: ${shortComment}`);

    const trailingSlashUrl = sanitizeHtml('<a href=https://example.com/>link</a>');
    assert.strictEqual(trailingSlashUrl, '<a href="https://example.com/">link</a>');

    const telLink = sanitizeHtml('<a href="tel:+1-555-1234">call</a>');
    assert.ok(telLink.includes('href="tel:+1-555-1234"'), `tel: link must be preserved: ${telLink}`);

    const icoImg = sanitizeHtml('<img src="data:image/x-icon;base64,AAAB" alt="ico">');
    assert.ok(icoImg.includes('data:image/x-icon;base64,AAAB'), `data:image/x-icon must be preserved: ${icoImg}`);
  });

  test('csvToMarkdownTable and markdownTableToCsv preserve UNC/regex backslashes', () => {
    const md = csvToMarkdownTable('Path,Regex\n\\\\server\\share,\\\\d+');
    const csv = markdownTableToCsv(md);
    assert.strictEqual(csv, 'Path,Regex\n\\\\server\\share,\\\\d+');
  });

  test('splitRowCells splits unclosed double backticks without swallowing following cells', () => {
    assert.deepStrictEqual(splitRowCells('| `` | double backtick |'), ['``', 'double backtick']);
  });

  test('MarpSearchAdapter does not wrap inter-element whitespace inside table or list containers', () => {
    const dom = mountJsdomGlobals(
      '<!DOCTYPE html><html><body><div id="preview-marp-root"><table>\n  <tr><td>a b</td></tr>\n</table></div></body></html>',
    );
    try {
      const { MarpSearchAdapter } = require('../../../../media/find-widget') as {
        MarpSearchAdapter: new (el: unknown) => {
          find: (q: { term: string; matchCase: boolean; matchWholeWord: boolean; useRegex: boolean }) => { total: number; current: number };
        };
      };
      const container = dom.document.getElementById('preview-marp-root')!;
      const adapter = new MarpSearchAdapter(container);
      const res = adapter.find({ term: ' ', matchCase: false, matchWholeWord: false, useRegex: false });
      assert.strictEqual(res.total, 1, 'Only the space inside <td>a b</td> should match');
      assert.strictEqual(container.querySelectorAll('table > mark, tr > mark').length, 0);
    } finally {
      dom.dispose();
    }
  });

  test('MarkdownEditorProvider omits hidden class on table-pipe-alignment button and handles requestConvertToGfm via deliverWebviewMessageForTest without deadlock', async () => {
    const provider = new MarkdownEditorProvider(
      {
        extensionUri: vscode.Uri.file('/tmp/ext'),
        subscriptions: [],
        workspaceState: { get: () => false, update: async () => undefined },
      } as unknown as vscode.ExtensionContext,
      { updatePreview: async () => undefined } as unknown as ConstructorParameters<typeof MarkdownEditorProvider>[1],
    );
    const uri = vscode.Uri.file('/tmp/provider-review-check.md');
    mockVscode.setMockFile(uri, '<table><tr><td>A</td></tr></table>\n');
    const panel = (
      vscode as unknown as {
        createMockWebviewPanel: (vt: string, title: string) => vscode.WebviewPanel;
      }
    ).createMockWebviewPanel(MarkdownEditorProvider.viewType, 'check.md');
    const origWarn = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = (async () => '変換') as typeof vscode.window.showWarningMessage;
    try {
      const doc = await provider.openCustomDocument(
        uri,
        { backupId: undefined } as unknown as vscode.CustomDocumentOpenContext,
        {} as vscode.CancellationToken,
      );
      await provider.resolveCustomEditor(doc, panel, {} as vscode.CancellationToken);
      const html = provider.getWebviewHtmlForTest(uri) ?? '';
      const btnMatch = /<button[^>]*data-action="toggle-table-pipe-alignment"[^>]*>/.exec(html);
      assert.ok(btnMatch, 'toggle-table-pipe-alignment button must exist');
      assert.ok(!btnMatch![0].includes('class="hidden"'), 'toggle-table-pipe-alignment button must not have class="hidden"');

      // Must resolve without self-deadlock
      await provider.deliverWebviewMessageForTest(uri, {
        type: 'requestConvertToGfm',
        tableIndex: 0,
      });
      assert.ok(doc.markdownText.includes('| A |'), `Expected converted GFM table, got: ${doc.markdownText}`);
    } finally {
      vscode.window.showWarningMessage = origWarn;
      panel.dispose();
      mockVscode.clearMockFiles();
    }
  });

  test('calculateStringWidth binary search matches ASCII, CJK, 0x303f exclusion, emoji, and boundaries', () => {
    assert.strictEqual(calculateStringWidth('abc'), 3);
    assert.strictEqual(calculateStringWidth('あいう漢字'), 10);
    assert.strictEqual(calculateStringWidth('\u303f'), 1); // excluded ideographic half fill space
    assert.strictEqual(calculateStringWidth('\u1100\u115f'), 4);
    assert.strictEqual(calculateStringWidth('\uac00'), 2); // Hangul
    assert.strictEqual(calculateStringWidth('\uff01'), 2); // Fullwidth
    assert.strictEqual(calculateStringWidth('\u{1f600}'), 2); // Emoji
    assert.strictEqual(calculateStringWidth('\u{20000}\u{3ffff}'), 4); // SIP/TIP boundaries
    assert.strictEqual(calculateStringWidth('a\u200d\ufe0fb'), 2); // Zero-width joiner & VS16
  });

  test('decodeBasicHtmlEntities preserves &nbsp; while stripHtmlTagsToText converts &nbsp; to space', () => {
    assert.strictEqual(
      decodeBasicHtmlEntities('a&nbsp;b&lt;c&gt;&quot;d&quot;&#39;e&#39;&amp;lt;'),
      'a&nbsp;b<c>"d"\'e\'&lt;',
    );
    assert.strictEqual(
      stripHtmlTagsToText('<span>a&nbsp;b&amp;lt;</span>'),
      'a b&lt;',
    );
  });

  test('split-panel getEditorMode keeps last-active panel when focus leaves split group', async () => {
    const context = (
      vscode as unknown as {
        createMockExtensionContext: (p: string) => vscode.ExtensionContext;
      }
    ).createMockExtensionContext('/tmp/ext-split');
    const provider = new MarkdownEditorProvider(
      context,
      {
        updatePreview: async () => undefined,
        dispose: () => undefined,
      } as unknown as ConstructorParameters<typeof MarkdownEditorProvider>[1],
    );
    const uri = vscode.Uri.file('/tmp/split-last-active.md');
    mockVscode.setMockFile(uri, '# Split\n');

    const createMockPanel = (
      vscode as unknown as {
        createMockWebviewPanel: (vt: string, title: string) => vscode.WebviewPanel;
      }
    ).createMockWebviewPanel;
    const captureViewState = (panel: vscode.WebviewPanel) => {
      const listeners: Array<(e: { webviewPanel: vscode.WebviewPanel }) => void> = [];
      const origOn = panel.onDidChangeViewState;
      (panel as unknown as {
        onDidChangeViewState: (listener: (e: { webviewPanel: vscode.WebviewPanel }) => void) => vscode.Disposable;
      }).onDidChangeViewState = (listener) => {
        listeners.push(listener);
        return origOn(listener);
      };
      return (active: boolean) => {
        (panel as unknown as { active: boolean }).active = active;
        for (const fn of listeners) {
          fn({ webviewPanel: panel });
        }
      };
    };
    const panelA = createMockPanel(MarkdownEditorProvider.viewType, 'split.md');
    const panelB = createMockPanel(MarkdownEditorProvider.viewType, 'split.md');
    const fireA = captureViewState(panelA);
    const fireB = captureViewState(panelB);
    try {
      const doc = await provider.openCustomDocument(
        uri,
        { backupId: undefined } as unknown as vscode.CustomDocumentOpenContext,
        {} as vscode.CancellationToken,
      );
      await provider.resolveCustomEditor(doc, panelA, {} as vscode.CancellationToken);
      await provider.resolveCustomEditor(doc, panelB, {} as vscode.CancellationToken);

      // panelA starts in markdown, panelB is switched to preview
      fireA(true);
      await provider.deliverWebviewMessageForTest(uri, { type: 'setMode', editorMode: 'markdown' });
      fireA(false);
      fireB(true);
      await provider.deliverWebviewMessageForTest(uri, { type: 'setMode', editorMode: 'preview' });
      assert.strictEqual(provider.getEditorMode(uri), 'preview');

      // Re-activate panelA, then lose focus on both panels
      fireB(false);
      fireA(true);
      fireA(false);
      assert.strictEqual(provider.getEditorMode(uri), 'markdown');
    } finally {
      panelA.dispose();
      panelB.dispose();
      mockVscode.clearMockFiles();
    }
  });
});
