import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from '../../../extension';
import { getMarkdownEditorProvider } from '../../../utils/extension-hooks';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import { MarpPreviewManager } from '../../../commands/marp-preview';
import type { WebviewOutboundMessage } from '../../../webviews/messages';
import { bootEditorWebviewInJsdom, mountJsdomGlobals } from '../../helpers/webview-jsdom-harness';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeMockExtras = typeof vscode & typeof vscodeMockTypes;
const vscodeExt = vscode as unknown as VscodeMockExtras;

type OpenFindPayload = { type: 'openFind'; showReplace: boolean };

interface TipTapEditorLike {
  state: {
    doc: { textContent: string };
    selection: { from: number; to: number };
  };
  commands: {
    setTextSelection: (range: number | { from: number; to: number }) => boolean;
    insertContent: (content: string) => boolean;
    insertContentAt: (range: number | { from: number; to: number }, content: string) => boolean;
    setContent: (content: string | Record<string, unknown>, emitUpdate?: boolean) => boolean;
  };
}

interface SearchQueryLike {
  term: string;
  matchCase: boolean;
  matchWholeWord: boolean;
  useRegex: boolean;
}

interface SearchResultLike {
  total: number;
  current: number;
}

interface SearchAdapterLike {
  find(query: SearchQueryLike, jumpToMatch?: boolean): SearchResultLike;
  next(): SearchResultLike;
  previous(): SearchResultLike;
  replace(replaceText: string): boolean;
  replaceAll(replaceText: string): number;
  clear(): void;
}

interface FindWidgetLike {
  setAdapter(adapter: SearchAdapterLike | null): void;
  setContext(mode: 'preview' | 'markdown' | 'raw', readonly: boolean): void;
  open(options?: { showReplace?: boolean; initialQuery?: string }): void;
  close(): void;
  isOpen(): boolean;
  next(): void;
  previous(): void;
  replace(): void;
  replaceAll(): void;
}

interface FindWidgetModule {
  RawSearchAdapter: new (textarea: unknown) => SearchAdapterLike;
  FindWidget: new () => FindWidgetLike;
}

function loadFindWidgetModule(): FindWidgetModule {
  return require('../../../../media/find-widget') as FindWidgetModule;
}

function makeCancellationToken(): vscode.CancellationToken {
  return new vscode.CancellationTokenSource().token;
}

function makeDocJson(text: string): string {
  return JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }],
  });
}

function getTipTap(harness: ReturnType<typeof bootEditorWebviewInJsdom>): TipTapEditorLike {
  return (harness.window as unknown as { __mdWysiwygEditor: TipTapEditorLike }).__mdWysiwygEditor;
}

async function openProviderWithJsdom(
  uri: vscode.Uri,
  initialMarkdown: string,
  editorMode: 'preview' | 'markdown' | 'raw' = 'markdown',
  readonly = false,
) {
  vscodeExt.setMockFile(uri, initialMarkdown);
  const ctx = vscodeExt.createMockExtensionContext(process.cwd());
  vscodeExt.setMockConfiguration('md-wysiwyg-editor', {
    defaultMode: editorMode === 'raw' ? 'source' : editorMode === 'preview' ? 'preview' : 'visual',
  });
  if (readonly) {
    await ctx.workspaceState.update(`readonly:${uri.toString()}`, true);
  }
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
  const panel = vscodeExt.createMockWebviewPanel(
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
          panel.webview.simulateReceiveMessage(msg);
        }
      }
      await new Promise((r) => setTimeout(r, 15));
      while (cursorFromHost < panel.webview.postedMessages.length) {
        const msg = panel.webview.postedMessages[cursorFromHost++] as Record<string, unknown>;
        progressed = true;
        harness.sendHostMessage(msg);
      }
      if (!progressed) {
        break;
      }
    }
  };

  await flushBridge();
  return { ctx, provider, doc, panel, harness, flushBridge };
}

function openFindInWebview(
  harness: ReturnType<typeof bootEditorWebviewInJsdom>,
  query: string,
  showReplace = false,
): void {
  harness.sendHostMessage({ type: 'openFind', showReplace });
  const findInput = harness.document.getElementById('find-input')!;
  findInput.value = query;
  findInput.dispatchEvent(new harness.window.Event('input', { bubbles: true }));
}

suite('search-broken-fix Tests (TC-SBF-001 to TC-SBF-019)', () => {
  setup(() => {
    vscodeExt.resetVscodeMock();
  });

  teardown(() => {
    vscodeExt.resetVscodeMock();
  });

  test('TC-SBF-001: package.json registers find/replace/copy commands, scoped keybindings, all 20 activationEvents, and #mode-toolbar has no find button', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as {
      activationEvents?: string[];
      contributes?: {
        commands?: Array<{ command: string; title?: string; category?: string }>;
        keybindings?: Array<{ command: string; key?: string; mac?: string; when?: string }>;
      };
    };

    const commands = pkg.contributes?.commands ?? [];
    assert.strictEqual(
      commands.length,
      20,
      `Expected 20 contributed commands, got ${commands.length}`,
    );

    const findCmd = commands.find((c) => c.command === 'md-wysiwyg-editor.find');
    const replaceCmd = commands.find((c) => c.command === 'md-wysiwyg-editor.replace');
    assert.ok(findCmd, 'contributes.commands must define md-wysiwyg-editor.find');
    assert.strictEqual(findCmd.title, 'Find');
    assert.strictEqual(findCmd.category, 'MD WYSIWYG Editor');

    assert.ok(replaceCmd, 'contributes.commands must define md-wysiwyg-editor.replace');
    assert.strictEqual(replaceCmd.title, 'Replace');
    assert.strictEqual(replaceCmd.category, 'MD WYSIWYG Editor');

    const activationEvents = new Set(pkg.activationEvents ?? []);
    for (const cmd of commands) {
      assert.ok(
        activationEvents.has(`onCommand:${cmd.command}`),
        `activationEvents missing onCommand:${cmd.command}`,
      );
    }

    const keybindings = pkg.contributes?.keybindings ?? [];
    assert.strictEqual(
      keybindings.length,
      3,
      `Expected exactly 3 keybindings, got ${keybindings.length}`,
    );

    const findKb = keybindings.find((k) => k.command === 'md-wysiwyg-editor.find');
    const replaceKb = keybindings.find((k) => k.command === 'md-wysiwyg-editor.replace');
    assert.ok(findKb, 'contributes.keybindings must include md-wysiwyg-editor.find');
    assert.strictEqual(findKb.key, 'ctrl+f');
    assert.strictEqual(findKb.mac, 'cmd+f');
    assert.ok(
      findKb.when?.includes("activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg'") &&
        findKb.when.includes('!terminalFocus') &&
        findKb.when.includes('!inQuickOpen'),
      `find keybinding when must scope to activeCustomEditorId && !terminalFocus && !inQuickOpen, got: ${String(findKb.when)}`,
    );

    assert.ok(replaceKb, 'contributes.keybindings must include md-wysiwyg-editor.replace');
    assert.strictEqual(replaceKb.key, 'ctrl+h');
    assert.strictEqual(replaceKb.mac, 'alt+cmd+f');
    assert.ok(
      replaceKb.when?.includes("activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg'") &&
        replaceKb.when.includes('!terminalFocus') &&
        replaceKb.when.includes('!inQuickOpen'),
      `replace keybinding when must scope to activeCustomEditorId && !terminalFocus && !inQuickOpen, got: ${String(replaceKb.when)}`,
    );

    const providerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/providers/markdown-editor-provider.ts'),
      'utf8',
    );
    const toolbarMatch = providerSrc.match(/<div id="mode-toolbar"[\s\S]*?<\/div>/);
    assert.ok(toolbarMatch, '#mode-toolbar must exist in provider HTML');
    assert.strictEqual(
      /find|search/i.test(toolbarMatch[0]),
      false,
      'Non-Goal: #mode-toolbar must not contain a find/search button',
    );
  });

  test('TC-SBF-002: WebviewOutboundMessage defines typed openFind { showReplace: boolean } minimal payload', () => {
    const messagesSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/webviews/messages.ts'),
      'utf8',
    );
    assert.match(
      messagesSrc,
      /type:\s*['"]openFind['"];\s*showReplace:\s*boolean/,
      'WebviewOutboundMessage in src/webviews/messages.ts must define { type: "openFind"; showReplace: boolean }',
    );

    const sampleFind: OpenFindPayload = { type: 'openFind', showReplace: false };
    const sampleReplace: OpenFindPayload = { type: 'openFind', showReplace: true };
    const outboundCompat = sampleFind as unknown as WebviewOutboundMessage;
    assert.strictEqual((outboundCompat as unknown as OpenFindPayload).type, 'openFind');
    assert.deepStrictEqual(Object.keys(sampleFind).sort(), ['showReplace', 'type']);
    assert.deepStrictEqual(Object.keys(sampleReplace).sort(), ['showReplace', 'type']);
  });

  test('TC-SBF-003: md-wysiwyg-editor.find and replace commands post openFind only to the active Custom Editor panel', async () => {
    const ctx = vscodeExt.createMockExtensionContext(process.cwd());
    activate(ctx as unknown as vscode.ExtensionContext);
    const provider = getMarkdownEditorProvider();
    assert.ok(provider, 'activate must register MarkdownEditorProvider');

    const uriA = vscode.Uri.file('/tmp/sbf-003-a.md');
    const uriB = vscode.Uri.file('/tmp/sbf-003-b.md');
    vscodeExt.setMockFile(uriA, '# Panel A\n');
    vscodeExt.setMockFile(uriB, '# Panel B\n');

    const docA = await provider.openCustomDocument(
      uriA,
      { backupId: undefined, untitledDocumentData: undefined },
      makeCancellationToken(),
    );
    const docB = await provider.openCustomDocument(
      uriB,
      { backupId: undefined, untitledDocumentData: undefined },
      makeCancellationToken(),
    );

    const panelA = vscodeExt.createMockWebviewPanel(MarkdownEditorProvider.viewType, 'a.md');
    const panelB = vscodeExt.createMockWebviewPanel(MarkdownEditorProvider.viewType, 'b.md');
    try {
      await provider.resolveCustomEditor(
        docA,
        panelA as unknown as vscode.WebviewPanel,
        makeCancellationToken(),
      );
      await provider.resolveCustomEditor(
        docB,
        panelB as unknown as vscode.WebviewPanel,
        makeCancellationToken(),
      );

      panelA.setActive(false);
      panelB.setActive(true);
      panelA.webview.postedMessages.length = 0;
      panelB.webview.postedMessages.length = 0;

      await vscode.commands.executeCommand('md-wysiwyg-editor.find');
      await vscode.commands.executeCommand('md-wysiwyg-editor.replace');

      const openFindsA = panelA.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'openFind',
      );
      const openFindsB = panelB.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'openFind',
      );

      assert.strictEqual(openFindsA.length, 0, 'Inactive Panel A must not receive openFind');
      assert.deepStrictEqual(openFindsB, [
        { type: 'openFind', showReplace: false },
        { type: 'openFind', showReplace: true },
      ]);
    } finally {
      panelA.dispose();
      panelB.dispose();
      ctx.subscriptions.forEach((d) => d.dispose());
    }
  });

  test('TC-SBF-004: find and replace commands are safe no-ops when no active panel exists or after panel dispose', async () => {
    const ctx = vscodeExt.createMockExtensionContext(process.cwd());
    activate(ctx as unknown as vscode.ExtensionContext);
    try {
      const registered = await vscode.commands.getCommands();
      assert.ok(registered.includes('md-wysiwyg-editor.find'), 'find command must be registered');
      assert.ok(
        registered.includes('md-wysiwyg-editor.replace'),
        'replace command must be registered',
      );
      const provider = getMarkdownEditorProvider()!;

      // 1. No panels open
      await assert.doesNotReject(async () => {
        await vscode.commands.executeCommand('md-wysiwyg-editor.find');
        await vscode.commands.executeCommand('md-wysiwyg-editor.replace');
      });
      assert.strictEqual(
        vscodeExt.getRecordedMessages().filter((m) => m.level === 'error' || m.level === 'warn')
          .length,
        0,
      );

      // 2. All panels inactive
      const uri = vscode.Uri.file('/tmp/sbf-004.md');
      vscodeExt.setMockFile(uri, '# Inactive\n');
      const doc = await provider.openCustomDocument(
        uri,
        { backupId: undefined, untitledDocumentData: undefined },
        makeCancellationToken(),
      );
      const panel = vscodeExt.createMockWebviewPanel(MarkdownEditorProvider.viewType, 'sbf-004.md');
      await provider.resolveCustomEditor(
        doc,
        panel as unknown as vscode.WebviewPanel,
        makeCancellationToken(),
      );
      panel.setActive(false);
      panel.webview.postedMessages.length = 0;

      await vscode.commands.executeCommand('md-wysiwyg-editor.find');
      await vscode.commands.executeCommand('md-wysiwyg-editor.replace');
      assert.strictEqual(panel.webview.postedMessages.length, 0);

      // 3. After panel dispose
      panel.setActive(true);
      panel.dispose();
      panel.webview.postedMessages.length = 0;

      await assert.doesNotReject(async () => {
        await vscode.commands.executeCommand('md-wysiwyg-editor.find');
        await vscode.commands.executeCommand('md-wysiwyg-editor.replace');
      });
      assert.strictEqual(panel.webview.postedMessages.length, 0);
      assert.strictEqual(
        vscodeExt.getRecordedMessages().filter((m) => m.level === 'error' || m.level === 'warn')
          .length,
        0,
      );
    } finally {
      ctx.subscriptions.forEach((d) => d.dispose());
    }
  });

  test('TC-SBF-005: Webview openFind opens find/replace in Visual and Source modes and seeds selected text', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('prefix targetWord suffix targetWord'),
        markdownText: 'prefix targetWord suffix targetWord',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      const widget = harness.document.getElementById('find-widget')!;
      const findInput = harness.document.getElementById('find-input')!;
      const replaceRow = harness.document.getElementById('replace-row')!;
      const toggleBtn = harness.document.getElementById('find-toggle-replace')!;
      const countEl = harness.document.getElementById('find-count')!;

      // (a) Visual mode with selection, showReplace: false
      const tiptap = getTipTap(harness);
      tiptap.commands.setTextSelection({ from: 8, to: 18 }); // "targetWord"
      harness.sendHostMessage({ type: 'openFind', showReplace: false });

      assert.strictEqual(
        widget.classList.contains('hidden'),
        false,
        'Visual openFind must show #find-widget',
      );
      assert.strictEqual(harness.document.activeElement, findInput, '#find-input must be focused');
      assert.strictEqual(findInput.value, 'targetWord');
      assert.strictEqual(countEl.textContent, '1 of 2');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);

      // (b) Visual mode showReplace: true
      harness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(replaceRow.classList.contains('hidden'), false);
      assert.strictEqual(toggleBtn.getAttribute('aria-expanded'), 'true');

      // Switch to Source mode
      harness.dispatchKeydown(findInput, { key: 'Escape' });
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });

      const rawTextarea = harness.document.getElementById('raw-editor')!;
      rawTextarea.value = 'prefix targetWord suffix targetWord';
      rawTextarea.setSelectionRange?.(7, 17);

      harness.sendHostMessage({ type: 'openFind', showReplace: false });
      assert.strictEqual(
        widget.classList.contains('hidden'),
        false,
        'Source openFind must show #find-widget',
      );
      assert.strictEqual(harness.document.activeElement, findInput);
      assert.strictEqual(findInput.value, 'targetWord');
      assert.strictEqual(countEl.textContent, '1 of 2');

      harness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(replaceRow.classList.contains('hidden'), false);
      assert.strictEqual(toggleBtn.getAttribute('aria-expanded'), 'true');
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-006: openFind in Preview (TipTap RO / Marp) and Readonly suppresses replace UI even when showReplace: true', () => {
    // 1. Non-Marp Preview & Marp Preview
    const previewHarness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('preview needle text'),
        markdownText: 'preview needle text',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const widget = previewHarness.document.getElementById('find-widget')!;
      const toggleBtn = previewHarness.document.getElementById('find-toggle-replace')!;
      const replaceRow = previewHarness.document.getElementById('replace-row')!;
      const countEl = previewHarness.document.getElementById('find-count')!;

      openFindInWebview(previewHarness, 'needle', false);
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(countEl.textContent, '1 of 1');
      assert.strictEqual(toggleBtn.style.display, 'none');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);

      previewHarness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(toggleBtn.style.display, 'none');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);

      // Marp Preview
      previewHarness.sendHostMessage({
        type: 'previewMarpHtml',
        html: '<section><h1>Marp needle</h1></section>',
      });
      openFindInWebview(previewHarness, 'needle', false);
      assert.strictEqual(countEl.textContent, '1 of 1');
      previewHarness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(toggleBtn.style.display, 'none');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);
    } finally {
      previewHarness.dispose();
    }

    // 2. Readonly Visual & Readonly Source
    const roHarness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('readonly needle text'),
        markdownText: 'readonly needle text',
        readonly: true,
        editorMode: 'markdown',
      },
    });
    try {
      const widget = roHarness.document.getElementById('find-widget')!;
      const toggleBtn = roHarness.document.getElementById('find-toggle-replace')!;
      const replaceRow = roHarness.document.getElementById('replace-row')!;
      const roCountEl = roHarness.document.getElementById('find-count')!;

      openFindInWebview(roHarness, 'needle', false);
      assert.strictEqual(roCountEl.textContent, '1 of 1');
      roHarness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(toggleBtn.style.display, 'none');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);

      roHarness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });
      openFindInWebview(roHarness, 'needle', false);
      assert.strictEqual(roCountEl.textContent, '1 of 1');
      roHarness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(toggleBtn.style.display, 'none');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);
    } finally {
      roHarness.dispose();
    }
  });

  test('TC-SBF-007: Cmd/Ctrl+F opens #find-widget from unfocused body and chrome targets across all modes', async () => {
    const uri = vscode.Uri.file('/tmp/sbf-007.md');
    const { harness, panel } = await openProviderWithJsdom(
      uri,
      '# Heading\n\nBody text\n',
      'markdown',
      false,
    );
    try {
      const widget = harness.document.getElementById('find-widget')!;
      const findInput = harness.document.getElementById('find-input')!;

      const visualTargets = [
        harness.document.body,
        (harness.document as unknown as { documentElement: typeof harness.document.body })
          .documentElement,
        harness.document.getElementById('mode-toolbar')!,
        harness.document.getElementById('editor-workspace')!,
        harness.document.getElementById('outline-panel')!,
      ];

      for (const target of visualTargets) {
        const cmdEv = harness.dispatchKeydown(target, { key: 'f', metaKey: true });
        assert.strictEqual(
          cmdEv.defaultPrevented,
          true,
          `Cmd+F must be prevented on #${target.id || target.tagName}`,
        );
        assert.strictEqual(widget.classList.contains('hidden'), false);
        assert.strictEqual(harness.document.activeElement, findInput);
        harness.dispatchKeydown(findInput, { key: 'Escape' });

        const ctrlEv = harness.dispatchKeydown(target, { key: 'f', ctrlKey: true });
        assert.strictEqual(
          ctrlEv.defaultPrevented,
          true,
          `Ctrl+F must be prevented on #${target.id || target.tagName}`,
        );
        assert.strictEqual(widget.classList.contains('hidden'), false);
        harness.dispatchKeydown(findInput, { key: 'Escape' });
      }

      // Raw container
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });
      const rawContainer = harness.document.getElementById('raw-editor-container')!;
      assert.strictEqual(
        harness.dispatchKeydown(rawContainer, { key: 'f', ctrlKey: true }).defaultPrevented,
        true,
      );
      assert.strictEqual(widget.classList.contains('hidden'), false);
      harness.dispatchKeydown(findInput, { key: 'Escape' });

      // Preview TipTap RO & Marp root
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'preview' });
      const previewEditor = harness.document.getElementById('editor')!;
      assert.strictEqual(
        harness.dispatchKeydown(previewEditor, { key: 'f', metaKey: true }).defaultPrevented,
        true,
      );
      assert.strictEqual(widget.classList.contains('hidden'), false);
      harness.dispatchKeydown(findInput, { key: 'Escape' });

      harness.sendHostMessage({ type: 'previewMarpHtml', html: '<section><p>Marp</p></section>' });
      const marpRoot = harness.document.getElementById('preview-marp-root')!;
      assert.strictEqual(
        harness.dispatchKeydown(marpRoot, { key: 'f', ctrlKey: true }).defaultPrevented,
        true,
      );
      assert.strictEqual(widget.classList.contains('hidden'), false);
      harness.dispatchKeydown(findInput, { key: 'Escape' });

      // Readonly Visual
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'markdown' });
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      assert.strictEqual(
        harness.dispatchKeydown(previewEditor, { key: 'f', metaKey: true }).defaultPrevented,
        true,
      );
      assert.strictEqual(widget.classList.contains('hidden'), false);
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });

  test('TC-SBF-008: Cmd/Ctrl+H and macOS Opt+Cmd+F (including key="ƒ", code="KeyF") open replace or find-only in RO/Preview', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('Shortcut replace check'),
        markdownText: 'Shortcut replace check',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      const widget = harness.document.getElementById('find-widget')!;
      const findInput = harness.document.getElementById('find-input')!;
      const replaceRow = harness.document.getElementById('replace-row')!;
      const editorEl = harness.document.getElementById('editor')!;

      for (const target of [harness.document.body, editorEl]) {
        // 1. Ctrl+H & Cmd+H
        for (const init of [
          { key: 'h', ctrlKey: true },
          { key: 'h', metaKey: true },
        ]) {
          const ev = harness.dispatchKeydown(target, init);
          assert.strictEqual(ev.defaultPrevented, true);
          assert.strictEqual(widget.classList.contains('hidden'), false);
          assert.strictEqual(replaceRow.classList.contains('hidden'), false);
          harness.dispatchKeydown(findInput, { key: 'Escape' });
        }

        // 2. Opt+Cmd+F (key: 'f', code: 'KeyF')
        const optF = harness.dispatchKeydown(target, {
          key: 'f',
          code: 'KeyF',
          metaKey: true,
          altKey: true,
        });
        assert.strictEqual(optF.defaultPrevented, true);
        assert.strictEqual(widget.classList.contains('hidden'), false);
        assert.strictEqual(replaceRow.classList.contains('hidden'), false);
        harness.dispatchKeydown(findInput, { key: 'Escape' });

        // 3. macOS Opt+Cmd+F producing 'ƒ' (key: 'ƒ', code: 'KeyF')
        const optSpecial = harness.dispatchKeydown(target, {
          key: 'ƒ',
          code: 'KeyF',
          metaKey: true,
          altKey: true,
        });
        assert.strictEqual(
          optSpecial.defaultPrevented,
          true,
          'Opt+Cmd+F ("ƒ") must preventDefault',
        );
        assert.strictEqual(widget.classList.contains('hidden'), false);
        assert.strictEqual(replaceRow.classList.contains('hidden'), false);
        harness.dispatchKeydown(findInput, { key: 'Escape' });
      }

      // 4. Preview & Readonly: Opt+Cmd+F ("ƒ") is captured but replace row stays hidden
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'preview' });
      const previewOptEv = harness.dispatchKeydown(harness.document.body, {
        key: 'ƒ',
        code: 'KeyF',
        metaKey: true,
        altKey: true,
      });
      assert.strictEqual(previewOptEv.defaultPrevented, true);
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);
      harness.dispatchKeydown(findInput, { key: 'Escape' });

      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'markdown' });
      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      const roEv = harness.dispatchKeydown(harness.document.body, {
        key: 'ƒ',
        code: 'KeyF',
        metaKey: true,
        altKey: true,
      });
      assert.strictEqual(roEv.defaultPrevented, true);
      assert.strictEqual(widget.classList.contains('hidden'), false);
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);
      harness.dispatchKeydown(findInput, { key: 'Escape' });

      // 5. Shift-modified global search shortcuts (Cmd+Shift+F / Ctrl+Shift+H) are not hijacked
      assert.strictEqual(
        harness.dispatchKeydown(harness.document.body, {
          key: 'F',
          code: 'KeyF',
          metaKey: true,
          shiftKey: true,
        }).defaultPrevented,
        false,
      );
      assert.strictEqual(
        harness.dispatchKeydown(harness.document.body, {
          key: 'H',
          code: 'KeyH',
          ctrlKey: true,
          shiftKey: true,
        }).defaultPrevented,
        false,
      );
      assert.strictEqual(widget.classList.contains('hidden'), true);
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-009: popover <input> editing excludes find shortcut hijacking and Lightbox Escape takes priority', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('Popover exclusion test'),
        markdownText: 'Popover exclusion test',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      const findInput = harness.document.getElementById('find-input')!;
      const findWidget = harness.document.getElementById('find-widget')!;

      // 1. #link-input-bar <input id="link-url-input">
      const linkBar = harness.document.getElementById('link-input-bar')!;
      const linkInput = harness.document.getElementById('link-url-input')!;
      linkBar.classList.remove('hidden');
      linkInput.focus();
      harness.dispatchKeydown(linkInput, { key: 'f', metaKey: true });
      assert.notStrictEqual(
        harness.document.activeElement,
        findInput,
        'Must not steal focus from #link-url-input',
      );
      assert.strictEqual(findWidget.classList.contains('hidden'), true);
      linkBar.classList.add('hidden');

      // 2. #image-popover <input id="image-alt-input">
      const imagePopover = harness.document.getElementById('image-popover')!;
      const imageAltInput = harness.document.getElementById('image-alt-input')!;
      imagePopover.classList.remove('hidden');
      imageAltInput.focus();
      harness.dispatchKeydown(imageAltInput, {
        key: 'ƒ',
        code: 'KeyF',
        metaKey: true,
        altKey: true,
      });
      assert.notStrictEqual(
        harness.document.activeElement,
        findInput,
        'Must not steal focus from #image-alt-input',
      );
      assert.strictEqual(findWidget.classList.contains('hidden'), true);
      imagePopover.classList.add('hidden');

      // 3. #image-lightbox modal open blocks find shortcut & takes Escape priority over #find-widget
      const lightbox = harness.document.getElementById('image-lightbox')!;
      lightbox.classList.remove('hidden');
      harness.dispatchKeydown(harness.document.body, { key: 'f', metaKey: true });
      assert.strictEqual(
        findWidget.classList.contains('hidden'),
        true,
        'Search shortcut must not open #find-widget while #image-lightbox modal is active',
      );
      lightbox.classList.add('hidden');

      harness.sendHostMessage({ type: 'openFind', showReplace: false });
      assert.strictEqual(findWidget.classList.contains('hidden'), false);
      lightbox.classList.remove('hidden');

      harness.dispatchKeydown(harness.document.body, { key: 'Escape' });
      assert.strictEqual(
        lightbox.classList.contains('hidden'),
        true,
        '1st Escape must close #image-lightbox first',
      );
      assert.strictEqual(
        findWidget.classList.contains('hidden'),
        false,
        '#find-widget must stay open when Escape was consumed by #image-lightbox',
      );

      harness.dispatchKeydown(harness.document.body, { key: 'Escape' });
      assert.strictEqual(
        findWidget.classList.contains('hidden'),
        true,
        '2nd Escape closes #find-widget',
      );
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-010: Cmd/Ctrl+K remains strictly scoped to #raw-editor', async () => {
    const uri = vscode.Uri.file('/tmp/sbf-010.md');
    const { harness, panel } = await openProviderWithJsdom(uri, 'link text\n', 'markdown', false);
    try {
      for (const target of [
        harness.document.body,
        harness.document.getElementById('mode-toolbar')!,
        harness.document.getElementById('editor-workspace')!,
        harness.document.getElementById('editor')!,
      ]) {
        assert.strictEqual(
          harness.dispatchKeydown(target, { key: 'k', metaKey: true }).defaultPrevented,
          false,
        );
        assert.strictEqual(
          harness.dispatchKeydown(target, { key: 'k', ctrlKey: true }).defaultPrevented,
          false,
        );
      }

      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });
      const rawTextarea = harness.document.getElementById('raw-editor')!;
      rawTextarea.value = 'link';
      rawTextarea.setSelectionRange?.(0, 4);
      rawTextarea.focus();

      const rawCmdK = harness.dispatchKeydown(rawTextarea, { key: 'k', metaKey: true });
      assert.strictEqual(rawCmdK.defaultPrevented, true);
      assert.ok((rawTextarea.value ?? '').includes('[link]('));
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });

  test('TC-SBF-011: single replace() immediately updates #find-count from 3 -> 2 -> 1 -> No results in Source and Visual', () => {
    // 1. Source (RawSearchAdapter + FindWidget)
    const dom = mountJsdomGlobals();
    try {
      const { RawSearchAdapter, FindWidget } = loadFindWidgetModule();
      const textarea = dom.document.getElementById('raw-editor') as unknown as {
        value: string;
        setSelectionRange: (s: number, e: number) => void;
      };
      textarea.value = 'foo bar foo baz foo';
      textarea.setSelectionRange(0, 0);

      const widget = new FindWidget();
      widget.setContext('raw', false);
      widget.setAdapter(new RawSearchAdapter(textarea));
      widget.open({ showReplace: true, initialQuery: 'foo' });

      const countEl = dom.document.getElementById('find-count')!;
      const replaceInput = dom.document.getElementById('replace-input')!;
      assert.strictEqual(countEl.textContent, '1 of 3');

      replaceInput.value = 'qux';
      widget.replace();
      assert.match(countEl.textContent ?? '', /^[12] of 2$/);

      widget.replace();
      assert.strictEqual(countEl.textContent, '1 of 1');

      widget.replace();
      assert.strictEqual(countEl.textContent, 'No results');
    } finally {
      dom.dispose();
    }

    // 2. Visual (TipTapSearchAdapter + Webview)
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('foo bar foo baz foo'),
        markdownText: 'foo bar foo baz foo',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      openFindInWebview(harness, 'foo', true);
      const countEl = harness.document.getElementById('find-count')!;
      const replaceInput = harness.document.getElementById('replace-input')!;
      const replaceOneBtn = harness.document.querySelector('[data-action="replace-one"]')!;

      assert.strictEqual(countEl.textContent, '1 of 3');
      replaceInput.value = 'qux';

      replaceOneBtn.click();
      assert.match(countEl.textContent ?? '', /^[12] of 2$/);

      harness.dispatchKeydown(replaceInput, { key: 'Enter' });
      assert.strictEqual(countEl.textContent, '1 of 1');

      replaceOneBtn.click();
      assert.strictEqual(countEl.textContent, 'No results');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 0);
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-012: replaceAll() immediately updates #find-count to No results and clears highlights in Source and Visual', () => {
    // 1. Source
    const dom = mountJsdomGlobals();
    try {
      const { RawSearchAdapter, FindWidget } = loadFindWidgetModule();
      const textarea = dom.document.getElementById('raw-editor') as unknown as {
        value: string;
        setSelectionRange: (s: number, e: number) => void;
      };
      textarea.value = 'Alpha beta alpha ALPHA';
      textarea.setSelectionRange(0, 0);

      const widget = new FindWidget();
      widget.setContext('raw', false);
      widget.setAdapter(new RawSearchAdapter(textarea));
      widget.open({ showReplace: true, initialQuery: 'alpha' });

      const countEl = dom.document.getElementById('find-count')!;
      assert.strictEqual(countEl.textContent, '1 of 3');

      dom.document.getElementById('replace-input')!.value = 'Gamma';
      widget.replaceAll();

      assert.strictEqual(textarea.value, 'Gamma beta Gamma Gamma');
      assert.strictEqual(countEl.textContent, 'No results');
      assert.strictEqual(dom.document.querySelectorAll('#raw-search-backdrop mark').length, 0);
    } finally {
      dom.dispose();
    }

    // 2. Visual
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('Alpha beta alpha ALPHA'),
        markdownText: 'Alpha beta alpha ALPHA',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      openFindInWebview(harness, 'alpha', true);
      const countEl = harness.document.getElementById('find-count')!;
      const replaceInput = harness.document.getElementById('replace-input')!;
      const replaceAllBtn = harness.document.querySelector('[data-action="replace-all"]')!;

      assert.strictEqual(countEl.textContent, '1 of 3');
      replaceInput.value = 'Gamma';
      replaceAllBtn.click();

      assert.strictEqual(getTipTap(harness).state.doc.textContent, 'Gamma beta Gamma Gamma');
      assert.strictEqual(countEl.textContent, 'No results');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 0);
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-013: empty replacement deletion and self-containing replacement complete cleanly without infinite loop', () => {
    const dom = mountJsdomGlobals();
    try {
      const { RawSearchAdapter, FindWidget } = loadFindWidgetModule();
      const textarea = dom.document.getElementById('raw-editor') as unknown as {
        value: string;
        setSelectionRange: (s: number, e: number) => void;
      };
      const countEl = dom.document.getElementById('find-count')!;
      const replaceInput = dom.document.getElementById('replace-input')!;

      // 1. Empty deletion ""
      textarea.value = 'drop me and me';
      textarea.setSelectionRange(0, 0);
      const widget = new FindWidget();
      widget.setContext('raw', false);
      widget.setAdapter(new RawSearchAdapter(textarea));
      widget.open({ showReplace: true, initialQuery: 'me' });

      assert.strictEqual(countEl.textContent, '1 of 2');
      replaceInput.value = '';
      widget.replace();
      assert.strictEqual(countEl.textContent, '1 of 1');
      widget.replaceAll();
      assert.strictEqual(textarea.value, 'drop  and ');
      assert.strictEqual(countEl.textContent, 'No results');

      // 2. Self-containing replacement ("cat" -> "catalog") single replace & replaceAll
      textarea.value = 'cat and cat';
      textarea.setSelectionRange(0, 0);
      widget.open({ showReplace: true, initialQuery: 'cat' });
      assert.strictEqual(countEl.textContent, '1 of 2');
      replaceInput.value = 'catalog';
      widget.replace();
      assert.strictEqual(textarea.value, 'catalog and cat');
      assert.match(countEl.textContent ?? '', /^[12] of 2$/);

      textarea.value = 'cat and cat';
      textarea.setSelectionRange(0, 0);
      widget.open({ showReplace: true, initialQuery: 'cat' });
      replaceInput.value = 'catalog';
      widget.replaceAll();
      assert.strictEqual(textarea.value, 'catalog and catalog');
      assert.strictEqual(countEl.textContent, '1 of 2');
      assert.strictEqual(dom.document.querySelectorAll('#raw-search-backdrop mark').length, 2);
    } finally {
      dom.dispose();
    }

    // Visual self-containing replacement ("cat" -> "catalog")
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('cat and cat'),
        markdownText: 'cat and cat',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      openFindInWebview(harness, 'cat', true);
      const countEl = harness.document.getElementById('find-count')!;
      harness.document.getElementById('replace-input')!.value = 'catalog';
      harness.document.querySelector('[data-action="replace-all"]')!.click();
      assert.strictEqual(getTipTap(harness).state.doc.textContent, 'catalog and catalog');
      assert.strictEqual(countEl.textContent, '1 of 2');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 2);
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-014: Visual mode tr.docChanged preserves search decorations and updates #find-count across edits', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('apple banana apple'),
        markdownText: 'apple banana apple',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      openFindInWebview(harness, 'apple', false);
      const countEl = harness.document.getElementById('find-count')!;
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 2);
      assert.strictEqual(countEl.textContent, '1 of 2');

      const tiptap = getTipTap(harness);

      // 1. Insert "head " at start (position shift)
      tiptap.commands.insertContentAt(1, 'head ');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 2);
      assert.match(countEl.textContent ?? '', /^[12] of 2$/);

      // 2. Append " apple" at end (2 -> 3 matches)
      const endPos = tiptap.state.doc.textContent.length + 1;
      tiptap.commands.insertContentAt(endPos, ' apple');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 3);
      assert.match(countEl.textContent ?? '', /^[123] of 3$/);

      // 3. Remove all "apple" -> "banana" only (3 -> 0 matches)
      tiptap.commands.setContent('<p>banana</p>', true);
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 0);
      assert.strictEqual(countEl.textContent, 'No results');

      // 4. Re-insert " apple" (0 -> 1 match)
      const bananaEnd = tiptap.state.doc.textContent.length + 1;
      tiptap.commands.insertContentAt(bananaEnd, ' apple');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 1);
      assert.strictEqual(countEl.textContent, '1 of 1');
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-015: Visual mode tr.docChanged preserves matchCase, matchWholeWord, and useRegex options', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('Word'),
        markdownText: 'Word',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      const tiptap = getTipTap(harness);
      const matchCaseBtn = harness.document.querySelector('[data-option="matchCase"]')!;
      const wholeWordBtn = harness.document.querySelector('[data-option="matchWholeWord"]')!;
      const regexBtn = harness.document.querySelector('[data-option="useRegex"]')!;
      const countEl = harness.document.getElementById('find-count')!;

      // 1. matchCase: true
      openFindInWebview(harness, 'Word', false);
      matchCaseBtn.click();
      assert.strictEqual(countEl.textContent, '1 of 1');
      tiptap.commands.insertContentAt(tiptap.state.doc.textContent.length + 1, ' word Word');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 2);
      assert.match(countEl.textContent ?? '', /^[12] of 2$/);
      matchCaseBtn.click();

      // 2. matchWholeWord: true
      tiptap.commands.setContent('<p>word</p>', true);
      openFindInWebview(harness, 'word', false);
      wholeWordBtn.click();
      assert.strictEqual(countEl.textContent, '1 of 1');
      tiptap.commands.insertContentAt(tiptap.state.doc.textContent.length + 1, ' subword word');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 2);
      wholeWordBtn.click();

      // 3. useRegex: true
      tiptap.commands.setContent('<p>word</p>', true);
      openFindInWebview(harness, 'w[o0]rd', false);
      regexBtn.click();
      assert.strictEqual(countEl.textContent, '1 of 1');
      tiptap.commands.insertContentAt(tiptap.state.doc.textContent.length + 1, ' w0rd');
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 2);
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-016: async previewMarpHtml syncs FindWidget to MarpSearchAdapter and reruns search on render/re-render', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('---\nmarp: true\n---\n# SlideKey 1'),
        markdownText: '---\nmarp: true\n---\n# SlideKey 1',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const marpRoot = harness.document.getElementById('preview-marp-root')!;
      const countEl = harness.document.getElementById('find-count')!;

      // 1. Open find before previewMarpHtml arrives, then receive previewMarpHtml
      openFindInWebview(harness, 'SlideKey', false);
      harness.sendHostMessage({
        type: 'previewMarpHtml',
        html: '<section><h1>SlideKey 1</h1><p>SlideKey 2</p></section>',
      });

      assert.strictEqual(marpRoot.querySelectorAll('mark.find-highlight').length, 2);
      assert.strictEqual(countEl.textContent, '1 of 2');

      // 2. Re-open via openFind after Marp is active
      harness.dispatchKeydown(harness.document.getElementById('find-input')!, { key: 'Escape' });
      openFindInWebview(harness, 'SlideKey', false);
      assert.strictEqual(marpRoot.querySelectorAll('mark.find-highlight').length, 2);
      assert.strictEqual(countEl.textContent, '1 of 2');

      // 3. Re-render with 3 occurrences while widget is open
      harness.sendHostMessage({
        type: 'previewMarpHtml',
        html: '<section><h1>SlideKey 1</h1><p>SlideKey 2</p><p>SlideKey 3</p></section>',
      });
      assert.strictEqual(marpRoot.querySelectorAll('mark.find-highlight').length, 3);
      assert.strictEqual(countEl.textContent, '1 of 3');
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-017: mode/surface transitions (Marp -> Visual -> Source -> TipTap Preview) and readonlyChanged keep FindWidget synced', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson('SharedTerm in doc'),
        markdownText: 'SharedTerm in doc',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const marpRoot = harness.document.getElementById('preview-marp-root')!;
      const countEl = harness.document.getElementById('find-count')!;
      const toggleBtn = harness.document.getElementById('find-toggle-replace')!;
      const replaceRow = harness.document.getElementById('replace-row')!;

      harness.sendHostMessage({
        type: 'previewMarpHtml',
        html: '<section><p>SharedTerm slide</p></section>',
      });
      openFindInWebview(harness, 'SharedTerm', false);
      assert.strictEqual(marpRoot.querySelectorAll('mark.find-highlight').length, 1);
      assert.strictEqual(countEl.textContent, '1 of 1');

      // Marp Preview -> Visual
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'markdown' });
      assert.strictEqual(marpRoot.querySelectorAll('mark.find-highlight').length, 0);
      assert.strictEqual(harness.document.querySelectorAll('.find-highlight').length, 1);
      assert.strictEqual(countEl.textContent, '1 of 1');

      // Visual -> Source (including Host docUpdated & live Raw input count sync)
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'raw' });
      assert.strictEqual(harness.document.querySelectorAll('#raw-search-backdrop mark').length, 1);
      assert.strictEqual(countEl.textContent, '1 of 1');

      harness.sendHostMessage({
        type: 'docUpdated',
        docJson: makeDocJson('SharedTerm in doc SharedTerm'),
        markdownText: 'SharedTerm in doc SharedTerm',
      });
      assert.strictEqual(harness.document.querySelectorAll('#raw-search-backdrop mark').length, 2);
      assert.strictEqual(countEl.textContent, '1 of 2');

      harness.sendHostMessage({
        type: 'docUpdated',
        docJson: makeDocJson('SharedTerm in doc'),
        markdownText: 'SharedTerm in doc',
      });
      assert.strictEqual(countEl.textContent, '1 of 1');

      // Source -> Non-Marp Preview
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'preview' });
      assert.strictEqual(harness.document.querySelectorAll('#raw-search-backdrop mark').length, 0);
      assert.strictEqual(countEl.textContent, '1 of 1');

      // Visual readonlyChanged true -> false
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'markdown' });
      harness.sendHostMessage({ type: 'openFind', showReplace: true });
      assert.strictEqual(replaceRow.classList.contains('hidden'), false);

      harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
      assert.strictEqual(toggleBtn.style.display, 'none');
      assert.strictEqual(replaceRow.classList.contains('hidden'), true);

      harness.sendHostMessage({ type: 'readonlyChanged', readonly: false });
      assert.notStrictEqual(toggleBtn.style.display, 'none');
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-018: Unicode CJK and surrogate-pair emoji at first/last offsets search, wrap, and replace cleanly', () => {
    const initial = '🎯検索テスト middle 検索テスト🎯';

    // 1. Source
    const dom = mountJsdomGlobals();
    try {
      const { RawSearchAdapter, FindWidget } = loadFindWidgetModule();
      const textarea = dom.document.getElementById('raw-editor') as unknown as {
        value: string;
        setSelectionRange: (s: number, e: number) => void;
      };
      textarea.value = initial;
      textarea.setSelectionRange(0, 0);

      const widget = new FindWidget();
      widget.setContext('raw', false);
      widget.setAdapter(new RawSearchAdapter(textarea));
      widget.open({ showReplace: true, initialQuery: '🎯' });

      const countEl = dom.document.getElementById('find-count')!;
      assert.strictEqual(countEl.textContent, '1 of 2');
      widget.next();
      assert.strictEqual(countEl.textContent, '2 of 2');
      widget.next();
      assert.strictEqual(countEl.textContent, '1 of 2');
      widget.previous();
      assert.strictEqual(countEl.textContent, '2 of 2');

      dom.document.getElementById('replace-input')!.value = '✅';
      widget.replaceAll();
      assert.strictEqual(textarea.value, '✅検索テスト middle 検索テスト✅');
      assert.strictEqual(countEl.textContent, 'No results');
    } finally {
      dom.dispose();
    }

    // 2. Visual
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: makeDocJson(initial),
        markdownText: initial,
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      openFindInWebview(harness, '検索テスト', true);
      const countEl = harness.document.getElementById('find-count')!;
      assert.strictEqual(countEl.textContent, '1 of 2');

      harness.document.getElementById('replace-input')!.value = '✅';
      harness.document.querySelector('[data-action="replace-all"]')!.click();
      assert.strictEqual(getTipTap(harness).state.doc.textContent, '🎯✅ middle ✅🎯');
      assert.strictEqual(countEl.textContent, 'No results');
    } finally {
      harness.dispose();
    }
  });

  test('TC-SBF-019: search-only operations keep isDirty === false and Visual replaceAll() records a single Undo step', async () => {
    const uri = vscode.Uri.file('/tmp/sbf-019.md');
    const initial = 'dup one dup two dup';
    const { doc, harness, panel, flushBridge } = await openProviderWithJsdom(
      uri,
      initial,
      'markdown',
      false,
    );
    try {
      assert.strictEqual(doc.isDirty, false);

      // 1. Search + next/prev + Escape close across modes must not mark document dirty
      for (const mode of ['markdown', 'raw', 'preview'] as const) {
        harness.sendHostMessage({ type: 'modeChanged', editorMode: mode });
        openFindInWebview(harness, 'dup', false);
        harness.document.querySelector('[data-action="find-next"]')!.click();
        harness.document.querySelector('[data-action="find-prev"]')!.click();
        harness.dispatchKeydown(harness.document.getElementById('find-input')!, { key: 'Escape' });
        await flushBridge();
        assert.strictEqual(
          doc.isDirty,
          false,
          `Search-only in ${mode} must keep isDirty === false`,
        );
      }

      // 2. Visual replaceAll() -> single Undo reverts all 3 occurrences
      harness.sendHostMessage({ type: 'modeChanged', editorMode: 'markdown' });
      openFindInWebview(harness, 'dup', true);
      harness.document.getElementById('replace-input')!.value = 'fixed';
      harness.document.querySelector('[data-action="replace-all"]')!.click();
      await flushBridge();

      assert.strictEqual(getTipTap(harness).state.doc.textContent, 'fixed one fixed two fixed');
      assert.strictEqual(doc.isDirty, true);

      // Single Undo via Host requestUndo
      panel.webview.simulateReceiveMessage({ type: 'requestUndo' });
      await flushBridge();

      assert.strictEqual(getTipTap(harness).state.doc.textContent, initial);
      assert.strictEqual(
        doc.isDirty,
        false,
        'Single Undo after replaceAll must restore all 3 matches',
      );
    } finally {
      harness.dispose();
      panel.dispose();
    }
  });
});
