import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { MarkdownDocument } from '../../../providers/markdown-document';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import { MarpPreviewManager } from '../../../commands/marp-preview';
import { setSerializeFailureMock } from '../../../serializers/markdown-serializer';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';
import type { WebviewInboundMessage } from '../../../webviews/messages';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeTestShim = typeof vscode & typeof vscodeMockTypes;
const mockVscode = vscode as unknown as VscodeTestShim;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeCancellationToken(): vscode.CancellationToken {
  return new vscode.CancellationTokenSource().token;
}

async function openProviderWithJsdom(
  uri: vscode.Uri,
  initialMarkdown: string,
  editorMode: 'markdown' | 'raw' = 'markdown',
) {
  mockVscode.setMockFile(uri, initialMarkdown);
  const ctx = mockVscode.createMockExtensionContext(process.cwd());
  mockVscode.setMockConfiguration('md-wysiwyg-editor', {
    defaultMode: editorMode === 'raw' ? 'source' : 'visual',
  });
  const marpManager = new MarpPreviewManager(ctx as unknown as vscode.ExtensionContext);
  const provider = new MarkdownEditorProvider(
    ctx as unknown as vscode.ExtensionContext,
    marpManager,
  );
  const doc = await provider.openCustomDocument(
    uri,
    { backupId: undefined, untitledDocumentData: undefined },
    makeCancellationToken(),
  );
  const panel = mockVscode.createMockWebviewPanel(
    MarkdownEditorProvider.viewType,
    path.posix.basename(uri.path) || 'doc.md',
  );
  await provider.resolveCustomEditor(
    doc,
    panel as unknown as vscode.WebviewPanel,
    makeCancellationToken(),
  );

  const html = provider.getWebviewHtmlForTest(uri);
  const harness = bootEditorWebviewInJsdom({ html });

  let cursorFromHost = 0;
  let cursorFromWebview = 0;

  const flushBridge = async (): Promise<void> => {
    for (let pass = 0; pass < 10; pass++) {
      let progressed = false;
      while (cursorFromWebview < harness.postedMessages.length) {
        const msg = harness.postedMessages[cursorFromWebview++]!;
        progressed = true;
        if (msg.type === 'ready') {
          panel.webview.simulateReceiveMessage({ type: 'ready' });
        } else {
          await provider.deliverWebviewMessageForTest(uri, msg as unknown as WebviewInboundMessage);
        }
      }
      await sleep(0);
      while (cursorFromHost < panel.webview.postedMessages.length) {
        const out = panel.webview.postedMessages[cursorFromHost++] as Record<string, unknown>;
        progressed = true;
        harness.sendHostMessage(out);
      }
      if (!progressed) {
        break;
      }
    }
  };

  /** Continuously bridge messages while an async operation (e.g. saveCustomDocument) waits on flushBeforeSave. */
  const runWithLiveBridge = async <T>(fn: () => Promise<T>): Promise<T> => {
    let active = true;
    const pump = (async () => {
      while (active) {
        await flushBridge();
        await sleep(5);
      }
    })();
    try {
      return await fn();
    } finally {
      active = false;
      await pump;
      await flushBridge();
    }
  };

  await flushBridge();
  return { provider, doc, panel, harness, flushBridge, runWithLiveBridge };
}

function dispatchInputLike(
  win: object,
  target: { dispatchEvent: (ev: unknown) => boolean },
  type: 'beforeinput' | 'input',
  init?: { inputType?: string; data?: string | null; isComposing?: boolean },
): void {
  const w = win as Record<string, unknown>;
  const EventCtor = (w.InputEvent ?? w.Event) as new (
    t: string,
    opts?: Record<string, unknown>,
  ) => Record<string, unknown>;
  const ev = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    inputType: init?.inputType ?? 'insertText',
    data: init?.data ?? null,
    isComposing: init?.isComposing ?? false,
  });
  if (init?.inputType !== undefined && ev.inputType === undefined) {
    Object.defineProperty(ev, 'inputType', { value: init.inputType });
  }
  if (init?.data !== undefined && ev.data === undefined) {
    Object.defineProperty(ev, 'data', { value: init.data });
  }
  if (init?.isComposing !== undefined && ev.isComposing === undefined) {
    Object.defineProperty(ev, 'isComposing', { value: init.isComposing });
  }
  target.dispatchEvent(ev);
}

function dispatchComposition(
  win: object,
  target: { dispatchEvent: (ev: unknown) => boolean },
  type: 'compositionstart' | 'compositionend',
  data = '',
): void {
  const w = win as Record<string, unknown>;
  const Ctor = (w.CompositionEvent ?? w.Event) as new (
    t: string,
    opts?: Record<string, unknown>,
  ) => Record<string, unknown>;
  const ev = new Ctor(type, { bubbles: true, cancelable: true, data });
  target.dispatchEvent(ev);
}

suite('save-and-mode-sync-regression (prevent backdating & history desync)', () => {
  teardown(() => {
    setSerializeFailureMock(false);
    mockVscode.resetVscodeMock();
  });

  test('TC-SMSR-001: immediate saveCustomDocument within 250ms debounce persists latest Source edit', async () => {
    const uri = vscode.Uri.file('/w/immediate-save-raw.md');
    const { provider, doc, panel, harness, runWithLiveBridge } = await openProviderWithJsdom(
      uri,
      '# Original\n',
      'raw',
    );
    try {
      const raw = harness.document.getElementById('raw-editor')! as unknown as {
        value: string;
        selectionStart: number;
        selectionEnd: number;
        focus: () => void;
        setSelectionRange: (s: number, e: number) => void;
        dispatchEvent: (ev: unknown) => boolean;
      };
      raw.focus();
      raw.value = '# Updated Immediately\n';
      raw.setSelectionRange(raw.value.length, raw.value.length);
      dispatchInputLike(harness.window, raw, 'input', {
        inputType: 'insertText',
        data: '!',
      });

      // Save immediately before 250ms debounce timer fires
      await runWithLiveBridge(() => provider.saveCustomDocument(doc, makeCancellationToken()));

      const saved = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      assert.strictEqual(saved, '# Updated Immediately\n');
      assert.strictEqual(doc.isDirty, false);
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });

  test('TC-SMSR-002: IME composition interrupted by blur/save does not stick isRawComposing', async () => {
    const uri = vscode.Uri.file('/w/raw-ime-stuck.md');
    const { provider, doc, panel, harness, flushBridge, runWithLiveBridge } =
      await openProviderWithJsdom(uri, 'Before\n', 'raw');
    try {
      const raw = harness.document.getElementById('raw-editor')! as unknown as {
        value: string;
        selectionStart: number;
        selectionEnd: number;
        focus: () => void;
        blur: () => void;
        setSelectionRange: (s: number, e: number) => void;
        dispatchEvent: (ev: unknown) => boolean;
      };
      raw.focus();
      dispatchComposition(harness.window, raw, 'compositionstart', '');
      raw.value = 'Before 日本語\n';
      // Simulate lost compositionend followed by save handshake
      await runWithLiveBridge(() => provider.saveCustomDocument(doc, makeCancellationToken()));
      const savedFirst = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      assert.strictEqual(savedFirst, 'Before 日本語\n');

      // Subsequent normal input must NOT be blocked by stuck isRawComposing
      raw.value = 'Before 日本語 追加\n';
      dispatchInputLike(harness.window, raw, 'input', {
        inputType: 'insertText',
        data: '追',
      });
      await sleep(320);
      await flushBridge();
      assert.strictEqual(doc.markdownText, 'Before 日本語 追加\n');
      assert.strictEqual(doc.isDirty, true);
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });

  test('TC-SMSR-003: Visual edit -> switch to Source -> focus raw immediately before docUpdated keeps Visual edit', async () => {
    const uri = vscode.Uri.file('/w/visual-to-raw-race.md');
    const { provider, doc, panel, harness, flushBridge, runWithLiveBridge } =
      await openProviderWithJsdom(uri, '# Start\n', 'markdown');
    try {
      // Simulate Visual edit committed to Host (docJson) without updating Webview latestMarkdownText yet
      const visualJson = JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { level: 1 },
            content: [{ type: 'text', text: 'From Visual' }],
          },
        ],
      });
      await provider.deliverWebviewMessageForTest(uri, {
        type: 'update',
        docJson: visualJson,
        undoGroupId: 'v-1',
      });
      assert.ok(doc.markdownText.includes('From Visual'));

      // User clicks Source mode button BEFORE processing the Host docUpdated echo
      const rawBtn = harness.document.querySelector('#mode-toolbar button[data-mode="raw"]')!;
      rawBtn.click();

      // User immediately focuses #raw-editor before Host modeChanged / docUpdated arrives
      const raw = harness.document.getElementById('raw-editor')! as unknown as {
        value: string;
        selectionStart: number;
        selectionEnd: number;
        focus: () => void;
        setSelectionRange: (s: number, e: number) => void;
        dispatchEvent: (ev: unknown) => boolean;
      };
      raw.focus();

      // Now deliver queued Host messages (including setMode -> docUpdated with markdownText only)
      await flushBridge();
      assert.ok(
        raw.value.includes('From Visual'),
        `expected focused raw editor to receive Visual edit instead of stale text; got: ${raw.value}`,
      );

      // Edit further in Source mode and save immediately
      raw.value = '# From Visual\n\nAnd Source\n';
      dispatchInputLike(harness.window, raw, 'input', {
        inputType: 'insertText',
        data: 'e',
      });
      await runWithLiveBridge(() => provider.saveCustomDocument(doc, makeCancellationToken()));
      const saved = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      assert.strictEqual(saved, '# From Visual\n\nAnd Source\n');
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });

  test('TC-SMSR-004: Source edit preserves raw CRLF/syntax on save and still respects serialize failure mock', async () => {
    const uri = vscode.Uri.file('/w/raw-preserve-syntax.md');
    const initial = '* item1\r\n* item2\r\n';
    mockVscode.setMockFile(uri, initial);
    const doc = (await MarkdownDocument.create(uri, undefined))!;

    const updatedRaw = '* item1\r\n* item2\r\n* item3\r\n';
    assert.strictEqual(doc.applyRawSource(updatedRaw, 'Raw edit'), true);

    setSerializeFailureMock(true);
    await assert.rejects(() => doc.save(makeCancellationToken()), /serialize failure/i);
    setSerializeFailureMock(false);

    await doc.save(makeCancellationToken());
    const written = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    assert.strictEqual(
      written,
      updatedRaw,
      'raw source formatting and CRLF must be preserved on save',
    );
    assert.strictEqual(doc.isDirty, false);
    doc.dispose();
  });

  test('TC-SMSR-005: Hot Exit backup restore marks dirty and blocks reloadFromDisk overwrite; delete() removes backup', async () => {
    const uri = vscode.Uri.file('/w/hot-exit-dirty.md');
    const backupUri = vscode.Uri.file('/w/hot-exit-dirty.bak');
    mockVscode.setMockFile(uri, '# Disk Version\n');
    mockVscode.setMockFile(backupUri, '# Unsaved Backup Version\n');

    const restored = await MarkdownDocument.create(uri, backupUri.toString());
    assert.ok(restored);
    assert.strictEqual(restored!.markdownText, '# Unsaved Backup Version\n');
    assert.strictEqual(
      restored!.isDirty,
      true,
      'restored backup differing from disk must be dirty',
    );

    const reloaded = await restored!.reloadFromDisk();
    assert.strictEqual(
      reloaded,
      false,
      'dirty restored backup must not be overwritten by reloadFromDisk',
    );
    assert.strictEqual(restored!.markdownText, '# Unsaved Backup Version\n');

    // backupCustomDocument delete() removes backup file
    const ctx = mockVscode.createMockExtensionContext(process.cwd());
    const provider = new MarkdownEditorProvider(
      ctx as unknown as vscode.ExtensionContext,
      new MarpPreviewManager(ctx as unknown as vscode.ExtensionContext),
    );
    const backupHandle = await provider.backupCustomDocument(
      restored!,
      { destination: backupUri },
      makeCancellationToken(),
    );
    await backupHandle.delete();
    await assert.rejects(async () => vscode.workspace.fs.readFile(backupUri));
    restored!.dispose();
  });

  test('TC-SMSR-006: branched undo/save history invalidates saveDepth and prevents false-clean VS Code state', async () => {
    const uri = vscode.Uri.file('/w/branch-history.md');
    const initial = '# v0\n';
    mockVscode.setMockFile(uri, initial);
    const ctx = mockVscode.createMockExtensionContext(process.cwd());
    const provider = new MarkdownEditorProvider(
      ctx as unknown as vscode.ExtensionContext,
      new MarpPreviewManager(ctx as unknown as vscode.ExtensionContext),
    );
    const doc = await provider.openCustomDocument(
      uri,
      { backupId: undefined, untitledDocumentData: undefined },
      makeCancellationToken(),
    );
    const panel = mockVscode.createMockWebviewPanel(
      MarkdownEditorProvider.viewType,
      'branch-history.md',
    );
    await provider.resolveCustomEditor(
      doc,
      panel as unknown as vscode.WebviewPanel,
      makeCancellationToken(),
    );

    const emitted: Array<{ undo: () => PromiseLike<void> | void }> = [];
    provider.onDidChangeCustomDocument((e) => emitted.push(e));

    const executed: string[] = [];
    const origExecute = vscode.commands.executeCommand;
    vscode.commands.executeCommand = (async (cmd: string) => {
      executed.push(cmd);
    }) as typeof vscode.commands.executeCommand;

    try {
      panel.active = true;
      // Edit -> Save (undoDepth=1, saveDepth=1)
      doc.applyRawSource('# v1\n', 'Raw edit', { syncWebview: false, undoGroupId: 'g1' });
      await provider.saveCustomDocument(doc, makeCancellationToken());
      assert.strictEqual(doc.isDirty, false);

      // Undo (undoDepth=0, saveDepth=1) -> Branch edit (saveDepth must become null, undoDepth=1)
      await emitted[0]!.undo();
      assert.strictEqual(doc.isDirty, true);
      doc.applyRawSource('# v2\n', 'Raw edit', { syncWebview: false, undoGroupId: 'g2' });
      assert.strictEqual(doc.isDirty, true);

      // Manually revert to v1 (disk) — saveDepth is null so no spurious executeCommand('undo') should run
      executed.length = 0;
      doc.applyRawSource('# v1\n', 'Raw edit', { syncWebview: false, undoGroupId: 'g3' });
      await sleep(20);
      assert.strictEqual(doc.isDirty, false);
      assert.deepStrictEqual(
        executed,
        [],
        'must not execute blind undo/redo after save point was invalidated on a branched stack',
      );
    } finally {
      vscode.commands.executeCommand = origExecute;
      panel.dispose();
    }
  });

  test('TC-SMSR-007: browser native historyUndo in #raw-editor is intercepted and routed to requestUndo', async () => {
    const uri = vscode.Uri.file('/w/raw-native-undo.md');
    const { panel, harness } = await openProviderWithJsdom(uri, 'alpha\n', 'raw');
    try {
      const raw = harness.document.getElementById('raw-editor')!;
      const before = harness.postedMessages.filter((m) => m.type === 'requestUndo').length;

      const EventCtor = ((harness.window as unknown as Record<string, unknown>).InputEvent ??
        harness.window.Event) as new (
        t: string,
        opts?: Record<string, unknown>,
      ) => { defaultPrevented: boolean };
      const ev = new EventCtor('beforeinput', {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev, 'inputType', { value: 'historyUndo' });
      raw.dispatchEvent(ev);

      assert.strictEqual(ev.defaultPrevented, true, 'native historyUndo must be prevented');
      const after = harness.postedMessages.filter((m) => m.type === 'requestUndo').length;
      assert.strictEqual(after, before + 1, 'native historyUndo must route to requestUndo');
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });

  test('TC-SMSR-008: multi-panel for same URI keeps surviving panel synced after one panel closes', async () => {
    const uri = vscode.Uri.file('/w/multi-panel.md');
    mockVscode.setMockFile(uri, '# Shared\n');
    const ctx = mockVscode.createMockExtensionContext(process.cwd());
    const provider = new MarkdownEditorProvider(
      ctx as unknown as vscode.ExtensionContext,
      new MarpPreviewManager(ctx as unknown as vscode.ExtensionContext),
    );
    const doc = await provider.openCustomDocument(
      uri,
      { backupId: undefined, untitledDocumentData: undefined },
      makeCancellationToken(),
    );

    const panelA = mockVscode.createMockWebviewPanel(
      MarkdownEditorProvider.viewType,
      'multi-panel.md',
    );
    const panelB = mockVscode.createMockWebviewPanel(
      MarkdownEditorProvider.viewType,
      'multi-panel.md',
    );

    await provider.resolveCustomEditor(
      doc,
      panelA as unknown as vscode.WebviewPanel,
      makeCancellationToken(),
    );
    await provider.resolveCustomEditor(
      doc,
      panelB as unknown as vscode.WebviewPanel,
      makeCancellationToken(),
    );

    const changeEvents: unknown[] = [];
    provider.onDidChangeCustomDocument((e) => changeEvents.push(e));

    // Only one document subscription should be registered (no double onDidChangeCustomDocument)
    doc.applyRawSource('# Shared Edit 1\n', 'Raw edit');
    assert.strictEqual(
      changeEvents.length,
      1,
      'two panels for same URI must not double-fire custom document edits',
    );

    // Dispose panelA -> panelB and document must remain open and synced
    panelA.dispose();
    assert.strictEqual(provider.getOpenDocument(uri), doc);

    const postedBefore = panelB.webview.postedMessages.length;
    doc.applyRawSource('# Shared Edit 2\n', 'Raw edit');
    const newMessages = panelB.webview.postedMessages.slice(postedBefore);
    assert.ok(
      newMessages.some(
        (m) =>
          (m as { type?: string; markdownText?: string }).type === 'docUpdated' &&
          (m as { markdownText?: string }).markdownText === '# Shared Edit 2\n',
      ),
      'surviving panel must continue receiving docUpdated after sibling panel closes',
    );

    await provider.saveCustomDocument(doc, makeCancellationToken());
    const written = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    assert.strictEqual(written, '# Shared Edit 2\n');

    panelB.dispose();
    assert.strictEqual(provider.getOpenDocument(uri), undefined);
  });
});
