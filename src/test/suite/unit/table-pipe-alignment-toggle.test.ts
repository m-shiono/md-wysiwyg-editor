import assert from 'assert';
import * as vscode from 'vscode';
import { MarkdownDocument } from '../../../providers/markdown-document';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import { parseMarkdown } from '../../../serializers/markdown-serializer';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';

interface MockWebview {
  html: string;
  cspSource: string;
  postedMessages: Array<Record<string, unknown>>;
  asWebviewUri: (uri: vscode.Uri) => vscode.Uri;
  postMessage: (msg: unknown) => Promise<boolean>;
  onDidReceiveMessage: (cb: (msg: unknown) => void) => vscode.Disposable;
  simulateReceiveMessage: (msg: unknown) => void;
}

interface MockPanel {
  webview: MockWebview;
  title: string;
  visible: boolean;
  active: boolean;
  viewColumn: number;
  onDidDispose: (cb: () => void) => vscode.Disposable;
  onDidChangeViewState: (cb: (e: { webviewPanel: unknown }) => void) => vscode.Disposable;
  reveal: () => void;
  dispose: () => void;
}

const mockVscode = vscode as unknown as {
  setMockFile: (uri: vscode.Uri, content: string) => void;
  clearMockFiles: () => void;
  setMockConfiguration: (
    section: string,
    values: Record<string, unknown>,
    scopeUri?: vscode.Uri,
  ) => void;
  fireMockConfigurationChange: (affectedSections: string[], scopeUri?: vscode.Uri) => void;
  createMockWebviewPanel: () => MockPanel;
};

async function openProviderEditor(
  uri: vscode.Uri,
  markdownText: string,
  options?: { readonly?: boolean },
): Promise<{ doc: MarkdownDocument; panel: MockPanel; provider: MarkdownEditorProvider }> {
  mockVscode.setMockFile(uri, markdownText);
  const doc = (await MarkdownDocument.create(uri, undefined))!;
  assert.ok(doc, 'MarkdownDocument.create must return document');
  const panel = mockVscode.createMockWebviewPanel();
  const context = {
    extensionUri: vscode.Uri.file('/ext'),
    subscriptions: [] as vscode.Disposable[],
    workspaceState: {
      get: (_key: string, defaultValue?: unknown) =>
        _key === 'readonly' ? Boolean(options?.readonly) : defaultValue,
      update: async () => undefined,
    },
    globalState: {
      get: (_key: string, defaultValue?: unknown) => defaultValue,
      update: async () => undefined,
    },
  } as unknown as vscode.ExtensionContext;
  const marpManager = {
    updatePreview: () => undefined,
  } as unknown as ConstructorParameters<typeof MarkdownEditorProvider>[1];
  const provider = new MarkdownEditorProvider(context, marpManager);
  await provider.resolveCustomEditor(
    doc,
    panel as unknown as vscode.WebviewPanel,
    { isCancellationRequested: false } as vscode.CancellationToken,
  );
  return { doc, panel, provider };
}

function makeRawTableText(): string {
  return ['| A | Long Header |', '| --- | --- |', '| x | y |'].join('\n');
}

function makeAlignedTableText(): string {
  return ['| A   | Long Header |', '| --- | ----------- |', '| x   | y           |'].join('\n');
}

suite('table-pipe-alignment-toggle (TC-TAB-013–018)', () => {
  teardown(() => {
    mockVscode.clearMockFiles();
    mockVscode.setMockConfiguration('md-wysiwyg-editor', {
      'table.pipeAlignment': 'aligned',
    });
  });

  test('TC-TAB-013: Host onDidChangeConfiguration syncs md-wysiwyg-editor.table.pipeAlignment live and stops after dispose', async () => {
    const uri = vscode.Uri.file('/w/table-align-live.md');
    const { doc, panel } = await openProviderEditor(uri, makeRawTableText());
    try {
      panel.webview.postedMessages.length = 0;

      // 1. Change pipeAlignment -> sends tablePipeAlignmentUpdated
      mockVscode.setMockConfiguration('md-wysiwyg-editor', {
        'table.pipeAlignment': 'compact',
      });
      mockVscode.fireMockConfigurationChange(['md-wysiwyg-editor.table.pipeAlignment'], uri);

      const msgs = panel.webview.postedMessages.filter(
        (m) => m.type === 'tablePipeAlignmentUpdated',
      );
      assert.strictEqual(msgs.length, 1);
      assert.deepStrictEqual(msgs[0], {
        type: 'tablePipeAlignmentUpdated',
        alignment: 'compact',
      });

      // 2. Unrelated setting change -> no message
      panel.webview.postedMessages.length = 0;
      mockVscode.fireMockConfigurationChange(['editor.tabSize'], uri);
      assert.strictEqual(
        panel.webview.postedMessages.filter((m) => m.type === 'tablePipeAlignmentUpdated').length,
        0,
      );

      // 3. After dispose -> no message
      panel.dispose();
      panel.webview.postedMessages.length = 0;
      mockVscode.setMockConfiguration('md-wysiwyg-editor', {
        'table.pipeAlignment': 'aligned',
      });
      mockVscode.fireMockConfigurationChange(['md-wysiwyg-editor.table.pipeAlignment'], uri);
      assert.strictEqual(
        panel.webview.postedMessages.filter((m) => m.type === 'tablePipeAlignmentUpdated').length,
        0,
      );
    } finally {
      doc.dispose();
    }
  });

  test('TC-TAB-014: Webview tablePipeAlignmentUpdated updates dataset, button label, and next Tab formatting', () => {
    const markdownText = makeAlignedTableText();
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(parseMarkdown(markdownText)),
        markdownText,
        readonly: false,
        uri: 'file:///w/tab-live.md',
        editorMode: 'raw',
        tablePipeAlignment: 'aligned',
      },
    });
    try {
      const btn = harness.document.querySelector(
        '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
      )!;
      const raw = harness.document.getElementById('raw-editor') as unknown as HTMLTextAreaElement;

      assert.strictEqual(
        harness.document.body.getAttribute('data-table-pipe-alignment'),
        'aligned',
      );
      assert.strictEqual(btn.textContent, 'Table: Aligned');

      harness.sendHostMessage({
        type: 'tablePipeAlignmentUpdated',
        alignment: 'compact',
      });
      assert.strictEqual(
        harness.document.body.getAttribute('data-table-pipe-alignment'),
        'compact',
      );
      assert.strictEqual(btn.textContent, 'Table: Compact');
      // Switching alone must not mutate existing aligned table
      assert.strictEqual(raw.value, makeAlignedTableText());

      // Pressing Tab strips padding into compact format
      raw.selectionStart = 2;
      raw.selectionEnd = 2;
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'Tab',
      });
      assert.strictEqual(raw.value, makeRawTableText());

      // Switch back to aligned and press Tab
      harness.sendHostMessage({
        type: 'tablePipeAlignmentUpdated',
        alignment: 'aligned',
      });
      assert.strictEqual(btn.textContent, 'Table: Aligned');
      raw.selectionStart = 2;
      raw.selectionEnd = 2;
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'Tab',
      });
      assert.strictEqual(raw.value, makeAlignedTableText());
    } finally {
      harness.dispose();
    }
  });

  test('TC-TAB-015: Source mode toolbar toggle button visibility, readonly guard, and click toggle', () => {
    const markdownText = makeRawTableText();
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(parseMarkdown(markdownText)),
        markdownText,
        readonly: false,
        uri: 'file:///w/tab-btn.md',
        editorMode: 'markdown',
        tablePipeAlignment: 'aligned',
      },
    });
    try {
      const btn = harness.document.querySelector(
        '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
      ) as unknown as HTMLButtonElement;
      assert.ok(btn, 'toggle button must exist in #mode-toolbar');

      // Hidden in Visual mode
      assert.strictEqual(btn.classList.contains('hidden'), true);

      // Hidden in Preview mode
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'preview' });
      assert.strictEqual(btn.classList.contains('hidden'), true);

      // Visible in Source mode
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });
      assert.strictEqual(btn.classList.contains('hidden'), false);
      assert.strictEqual(btn.disabled, false);
      assert.strictEqual(btn.textContent, 'Table: Aligned');

      harness.postedMessages.length = 0;
      btn.click();
      assert.strictEqual(btn.textContent, 'Table: Compact');
      assert.strictEqual(
        harness.document.body.getAttribute('data-table-pipe-alignment'),
        'compact',
      );
      assert.deepStrictEqual(
        JSON.parse(
          JSON.stringify(harness.postedMessages.filter((m) => m.type === 'setTablePipeAlignment')),
        ),
        [{ type: 'setTablePipeAlignment', alignment: 'compact', persist: false }],
      );

      // Readonly disables toggle
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      assert.strictEqual(btn.disabled, true);
      btn.click();
      assert.strictEqual(btn.textContent, 'Table: Compact');
    } finally {
      harness.dispose();
    }
  });

  test('TC-TAB-016: Alt+Shift+T toggles mode only without mutating text until next Tab and respects guards', () => {
    const markdownText = makeAlignedTableText();
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify(parseMarkdown(markdownText)),
        markdownText,
        readonly: false,
        uri: 'file:///w/tab-shortcut.md',
        editorMode: 'raw',
        tablePipeAlignment: 'aligned',
      },
    });
    try {
      const raw = harness.document.getElementById('raw-editor') as unknown as HTMLTextAreaElement;
      const findInput = harness.document.getElementById('find-input')!;
      const btn = harness.document.querySelector(
        '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
      )!;
      const original = raw.value;

      harness.postedMessages.length = 0;

      // macOS Option+Shift+T can emit a composed symbol key while code is KeyT
      const res = harness.dispatchKeydown(
        raw as unknown as Parameters<typeof harness.dispatchKeydown>[0],
        {
          key: 'ˇ',
          code: 'KeyT',
          altKey: true,
          shiftKey: true,
        },
      );
      assert.strictEqual(res.defaultPrevented, true);
      assert.strictEqual(btn.textContent, 'Table: Compact');
      assert.strictEqual(raw.value, original, 'toggle alone must not reformat text');
      assert.strictEqual(
        harness.postedMessages.filter((m) => m.type === 'updateRaw').length,
        0,
        'toggle alone must not emit updateRaw',
      );

      // Guard: key repeat must not rapidly flip back
      const repeatEv = new harness.window.KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'T',
        code: 'KeyT',
        altKey: true,
        shiftKey: true,
        repeat: true,
      });
      raw.dispatchEvent(repeatEv as unknown as Parameters<typeof raw.dispatchEvent>[0]);
      assert.strictEqual(btn.textContent, 'Table: Compact');

      // Guard: Find input ignores Alt+Shift+T
      harness.dispatchKeydown(findInput, {
        key: 'T',
        code: 'KeyT',
        altKey: true,
        shiftKey: true,
      });
      assert.strictEqual(btn.textContent, 'Table: Compact');

      // Guard: Visual mode ignores Alt+Shift+T
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'markdown' });
      harness.dispatchKeydown(harness.document.body, {
        key: 'T',
        code: 'KeyT',
        altKey: true,
        shiftKey: true,
      });
      assert.strictEqual(btn.textContent, 'Table: Compact');

      // Back to raw -> Tab converts aligned table -> compact
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });
      raw.selectionStart = 2;
      raw.selectionEnd = 2;
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'Tab',
      });
      assert.strictEqual(raw.value, makeRawTableText());
      assert.strictEqual(
        harness.postedMessages.filter((m) => m.type === 'updateRaw').length,
        1,
        'formatting change emits exactly one updateRaw',
      );

      // Pressing Tab again on already-formatted compact table does not emit redundant updateRaw
      harness.postedMessages.length = 0;
      raw.selectionStart = 2;
      raw.selectionEnd = 2;
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'Tab',
      });
      assert.strictEqual(raw.value, makeRawTableText());
      assert.strictEqual(
        harness.postedMessages.filter((m) => m.type === 'updateRaw').length,
        0,
        'no-op Tab must not emit redundant updateRaw',
      );

      // Toggle back to aligned -> text stays compact until next Tab -> Tab aligns table
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'T',
        code: 'KeyT',
        altKey: true,
        shiftKey: true,
      });
      assert.strictEqual(btn.textContent, 'Table: Aligned');
      assert.strictEqual(
        raw.value,
        makeRawTableText(),
        'toggle alone must still not reformat text',
      );

      raw.selectionStart = 2;
      raw.selectionEnd = 2;
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'Tab',
      });
      assert.strictEqual(raw.value, makeAlignedTableText());

      // Guard: Readonly ignores Alt+Shift+T
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
        key: 'T',
        code: 'KeyT',
        altKey: true,
        shiftKey: true,
      });
      assert.strictEqual(btn.textContent, 'Table: Aligned');
    } finally {
      harness.dispose();
    }
  });

  test('TC-TAB-017: Host setTablePipeAlignment respects persist: false (session only), workspace scope, and multi-panel sync', async () => {
    const uri = vscode.Uri.file('/w/table-align-persist.md');
    mockVscode.setMockConfiguration('md-wysiwyg-editor', {
      'table.pipeAlignment': 'aligned',
    });
    const { doc, panel, provider } = await openProviderEditor(uri, makeRawTableText());
    const panel2 = mockVscode.createMockWebviewPanel();
    try {
      // Session-only toggle (persist: false) must not update VS Code configuration
      panel.webview.simulateReceiveMessage({
        type: 'setTablePipeAlignment',
        alignment: 'compact',
        persist: false,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(doc.getTablePipeAlignment(), 'compact');
      assert.strictEqual(
        vscode.workspace.getConfiguration('md-wysiwyg-editor', uri).get('table.pipeAlignment'),
        'aligned',
        'persist: false must not mutate VS Code configuration',
      );

      // Second panel opened for same URI renders session override in initial HTML and receives live sync
      await provider.resolveCustomEditor(
        doc,
        panel2 as unknown as vscode.WebviewPanel,
        { isCancellationRequested: false } as vscode.CancellationToken,
      );
      assert.ok(
        panel2.webview.html.includes('data-table-pipe-alignment="compact"'),
        'second panel initial HTML must reflect session override',
      );
      assert.ok(
        panel2.webview.html.includes('>Table: Compact<'),
        'second panel toggle button must reflect session override',
      );

      panel2.webview.postedMessages.length = 0;
      panel.webview.simulateReceiveMessage({
        type: 'setTablePipeAlignment',
        alignment: 'aligned',
        persist: false,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(
        panel2.webview.postedMessages.filter((m) => m.type === 'tablePipeAlignmentUpdated'),
        [{ type: 'tablePipeAlignmentUpdated', alignment: 'aligned' }],
      );

      // Explicit persist: true updates VS Code configuration
      panel.webview.simulateReceiveMessage({
        type: 'setTablePipeAlignment',
        alignment: 'compact',
        persist: true,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(
        vscode.workspace.getConfiguration('md-wysiwyg-editor', uri).get('table.pipeAlignment'),
        'compact',
        'persist: true must update VS Code configuration',
      );

      // When resource/workspace-scoped value is set, persist: true updates that scope instead of reverting
      mockVscode.setMockConfiguration(
        'md-wysiwyg-editor',
        { 'table.pipeAlignment': 'compact' },
        uri,
      );
      panel.webview.simulateReceiveMessage({
        type: 'setTablePipeAlignment',
        alignment: 'aligned',
        persist: true,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(
        vscode.workspace.getConfiguration('md-wysiwyg-editor', uri).get('table.pipeAlignment'),
        'aligned',
        'persist: true must update resource-scoped config without reverting',
      );
      assert.strictEqual(doc.getTablePipeAlignment(), 'aligned');
    } finally {
      panel2.dispose();
      panel.dispose();
      doc.dispose();
    }
  });

  test('TC-TAB-018: VS Code configuration change clears session override and live-updates Webview', async () => {
    const uri = vscode.Uri.file('/w/table-align-override.md');
    mockVscode.setMockConfiguration('md-wysiwyg-editor', {
      'table.pipeAlignment': 'aligned',
    });
    const { doc, panel } = await openProviderEditor(uri, makeRawTableText());
    try {
      panel.webview.simulateReceiveMessage({
        type: 'setTablePipeAlignment',
        alignment: 'compact',
        persist: false,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(doc.getTablePipeAlignment(), 'compact');

      panel.webview.postedMessages.length = 0;
      mockVscode.setMockConfiguration('md-wysiwyg-editor', {
        'table.pipeAlignment': 'aligned',
      });
      mockVscode.fireMockConfigurationChange(['md-wysiwyg-editor.table.pipeAlignment'], uri);

      assert.strictEqual(doc.getTablePipeAlignment(), 'aligned');
      assert.deepStrictEqual(
        panel.webview.postedMessages.filter((m) => m.type === 'tablePipeAlignmentUpdated'),
        [{ type: 'tablePipeAlignmentUpdated', alignment: 'aligned' }],
      );
    } finally {
      panel.dispose();
      doc.dispose();
    }
  });
});
