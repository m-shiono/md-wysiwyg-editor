import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from '../../../extension';
import { getMarkdownEditorProvider } from '../../../utils/extension-hooks';
import { registerClipboardCommands } from '../../../commands/editor-commands';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeMockExtras = typeof vscode & typeof vscodeMockTypes;
const vscodeExt = vscode as unknown as VscodeMockExtras;

function makeCancellationToken(): vscode.CancellationToken {
  return {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
}

function getCopyMessages(
  harness: ReturnType<typeof bootEditorWebviewInJsdom>,
): Array<{ type: string; text: string }> {
  return harness.postedMessages.filter(
    (m) => (m as { type?: string }).type === 'copyText',
  ) as Array<{ type: string; text: string }>;
}

interface ClipboardMockHandle {
  writtenItems: Array<Record<string, Blob>>;
  restore: () => void;
}

function installFakeClipboard(
  harness: ReturnType<typeof bootEditorWebviewInJsdom>,
  options?: { rejectWrite?: boolean },
): ClipboardMockHandle {
  const writtenItems: Array<Record<string, Blob>> = [];
  const win = harness.window as unknown as Window & typeof globalThis;
  const origWinClipboard = Object.getOwnPropertyDescriptor(win.navigator, 'clipboard');
  const origWinClipboardItem = (win as unknown as Record<string, unknown>).ClipboardItem;
  const origGlobalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
  const origGlobalClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem;

  class FakeClipboardItem {
    data: Record<string, Blob>;
    constructor(data: Record<string, Blob>) {
      this.data = data;
    }
  }

  const fakeClipboard = {
    write: async (items: FakeClipboardItem[]) => {
      if (options?.rejectWrite) {
        throw new Error('Clipboard write denied');
      }
      for (const item of items) {
        writtenItems.push(item.data);
      }
    },
  };

  Object.defineProperty(win.navigator, 'clipboard', { configurable: true, value: fakeClipboard });
  (win as unknown as Record<string, unknown>).ClipboardItem = FakeClipboardItem;
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: fakeClipboard,
  });
  (globalThis as Record<string, unknown>).ClipboardItem = FakeClipboardItem;

  return {
    writtenItems,
    restore: () => {
      if (origWinClipboard) {
        Object.defineProperty(win.navigator, 'clipboard', origWinClipboard);
      }
      if (origWinClipboardItem === undefined) {
        delete (win as unknown as Record<string, unknown>).ClipboardItem;
      } else {
        (win as unknown as Record<string, unknown>).ClipboardItem = origWinClipboardItem;
      }
      if (origGlobalClipboard) {
        Object.defineProperty(globalThis.navigator, 'clipboard', origGlobalClipboard);
      }
      if (origGlobalClipboardItem === undefined) {
        delete (globalThis as Record<string, unknown>).ClipboardItem;
      } else {
        (globalThis as Record<string, unknown>).ClipboardItem = origGlobalClipboardItem;
      }
    },
  };
}

suite('clipboard-copy (TC-COPY-001–016)', () => {
  teardown(() => {
    vscodeExt.resetVscodeMock();
  });

  test('TC-COPY-001: package.json registers copy/copyPlainText commands, activationEvents, and scoped ctrl+c/cmd+c keybinding', () => {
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
    const copyCmd = commands.find((c) => c.command === 'md-wysiwyg-editor.copy');
    const copyPlainCmd = commands.find((c) => c.command === 'md-wysiwyg-editor.copyPlainText');
    assert.ok(copyCmd, 'contributes.commands must define md-wysiwyg-editor.copy');
    assert.ok(copyPlainCmd, 'contributes.commands must define md-wysiwyg-editor.copyPlainText');

    const activation = new Set(pkg.activationEvents ?? []);
    assert.ok(activation.has('onCommand:md-wysiwyg-editor.copy'));
    assert.ok(activation.has('onCommand:md-wysiwyg-editor.copyPlainText'));

    const copyKb = (pkg.contributes?.keybindings ?? []).find(
      (k) => k.command === 'md-wysiwyg-editor.copy',
    );
    assert.ok(copyKb, 'contributes.keybindings must include md-wysiwyg-editor.copy');
    assert.strictEqual(copyKb.key, 'ctrl+c');
    assert.strictEqual(copyKb.mac, 'cmd+c');
    assert.ok(
      copyKb.when?.includes("activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg'") &&
        copyKb.when.includes('!terminalFocus') &&
        copyKb.when.includes('!inQuickOpen'),
      `unexpected when clause: ${String(copyKb.when)}`,
    );
  });

  test('TC-COPY-002: registerClipboardCommands forwards copy/copyPlainText to provider.requestCopyInActivePanel', async () => {
    const calls: boolean[] = [];
    const fakeProvider = {
      requestCopyInActivePanel(plainTextOnly: boolean): boolean {
        calls.push(plainTextOnly);
        return true;
      },
    } as unknown as MarkdownEditorProvider;

    const disposables = registerClipboardCommands(fakeProvider);
    try {
      await vscode.commands.executeCommand('md-wysiwyg-editor.copy');
      await vscode.commands.executeCommand('md-wysiwyg-editor.copyPlainText');
      assert.deepStrictEqual(calls, [false, true]);
    } finally {
      for (const d of disposables) {
        d.dispose();
      }
    }
  });

  test('TC-COPY-003: copy/copyPlainText commands route requestCopy only to active panel and no-op when inactive or disposed', async () => {
    const ctx = vscodeExt.createMockExtensionContext(process.cwd());
    activate(ctx as unknown as vscode.ExtensionContext);
    const provider = getMarkdownEditorProvider();
    assert.ok(provider, 'activate must register MarkdownEditorProvider');

    // No panel open -> safe no-op
    assert.strictEqual(provider.requestCopyInActivePanel(false), false);

    const uriA = vscode.Uri.file('/tmp/copy-003-a.md');
    const uriB = vscode.Uri.file('/tmp/copy-003-b.md');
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

      await vscode.commands.executeCommand('md-wysiwyg-editor.copy');
      await vscode.commands.executeCommand('md-wysiwyg-editor.copyPlainText');

      const copyA = panelA.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'requestCopy',
      );
      const copyB = panelB.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'requestCopy',
      );
      assert.strictEqual(copyA.length, 0, 'Inactive Panel A must not receive requestCopy');
      assert.deepStrictEqual(copyB, [
        { type: 'requestCopy', plainTextOnly: false },
        { type: 'requestCopy', plainTextOnly: true },
      ]);

      panelB.dispose();
      assert.strictEqual(provider.requestCopyInActivePanel(false), false);
    } finally {
      panelA.dispose();
      panelB.dispose();
      ctx.subscriptions.forEach((d) => d.dispose());
    }
  });

  test('TC-COPY-004: Host copyText handler writes non-empty text to clipboard and skips empty string', async () => {
    const ctx = vscodeExt.createMockExtensionContext(process.cwd());
    activate(ctx as unknown as vscode.ExtensionContext);
    const provider = getMarkdownEditorProvider()!;

    const uri = vscode.Uri.file('/tmp/copy-004.md');
    vscodeExt.setMockFile(uri, 'Sample\n');
    const doc = await provider.openCustomDocument(
      uri,
      { backupId: undefined, untitledDocumentData: undefined },
      makeCancellationToken(),
    );
    const panel = vscodeExt.createMockWebviewPanel(MarkdownEditorProvider.viewType, 'copy-004.md');

    const written: string[] = [];
    const origWriteText = vscode.env.clipboard.writeText;
    vscode.env.clipboard.writeText = async (text: string) => {
      written.push(text);
    };

    try {
      await provider.resolveCustomEditor(
        doc,
        panel as unknown as vscode.WebviewPanel,
        makeCancellationToken(),
      );
      panel.webview.simulateReceiveMessage({ type: 'copyText', text: '' });
      panel.webview.simulateReceiveMessage({ type: 'copyText', text: 'Copied text' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepStrictEqual(written, ['Copied text']);
    } finally {
      vscode.env.clipboard.writeText = origWriteText;
      panel.dispose();
      ctx.subscriptions.forEach((d) => d.dispose());
    }
  });

  test('TC-COPY-005: Source mode requestCopy posts copyText for selected text and skips empty selection', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }],
        }),
        markdownText: 'Hello world',
        readonly: false,
        editorMode: 'raw',
      },
    });
    try {
      const raw = harness.document.getElementById('raw-editor') as unknown as HTMLTextAreaElement;
      raw.value = 'Hello world';
      raw.selectionStart = 0;
      raw.selectionEnd = 0;
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      assert.strictEqual(
        getCopyMessages(harness).length,
        0,
        'empty selection must not emit copyText',
      );

      raw.selectionStart = 0;
      raw.selectionEnd = 5;
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Hello');
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-006: Preview contextmenu shows #selection-context-menu when text is selected and Copy as Plain Text posts copyText', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Preview copy target' }] },
          ],
        }),
        markdownText: 'Preview copy target',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const pEl = editorEl.querySelector('p') as unknown as Element | null;
      const textNode = pEl?.firstChild;
      assert.ok(textNode && pEl, 'preview paragraph text node must exist');

      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const range = doc.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 7);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      const menu = harness.document.getElementById('selection-context-menu')!;
      assert.strictEqual(menu.classList.contains('hidden'), true);

      const ctxEvt = new win.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 60,
      });
      pEl.dispatchEvent(ctxEvt);
      assert.strictEqual(ctxEvt.defaultPrevented, true);
      assert.strictEqual(menu.classList.contains('hidden'), false);

      const plainBtn = menu.querySelector('[data-copy-op="plain"]') as unknown as HTMLButtonElement;
      plainBtn.click();
      assert.strictEqual(menu.classList.contains('hidden'), true);

      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Preview');
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-007: Preview guard allows Cmd/Ctrl+C via event.code KeyC even if event.key is non-ASCII', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Guard test' }] }],
        }),
        markdownText: 'Guard test',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const evt = new harness.window.KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        metaKey: true,
        key: 'ç',
        code: 'KeyC',
      });
      editorEl.dispatchEvent(evt);
      assert.strictEqual(
        evt.defaultPrevented,
        false,
        'empty selection Cmd+KeyC must not be blocked by attachPreviewGuard',
      );
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-008: Plain text copy of nested bullet list removes extra blank lines between items', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item 1' }] }],
                },
                {
                  type: 'listItem',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'Item 2' }] },
                    {
                      type: 'bulletList',
                      content: [
                        {
                          type: 'listItem',
                          content: [
                            { type: 'paragraph', content: [{ type: 'text', text: 'Child A' }] },
                          ],
                        },
                        {
                          type: 'listItem',
                          content: [
                            { type: 'paragraph', content: [{ type: 'text', text: 'Child B' }] },
                          ],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item 3' }] }],
                },
              ],
            },
          ],
        }),
        markdownText: '- Item 1\n- Item 2\n  - Child A\n  - Child B\n- Item 3',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const ulEl = editorEl.querySelector('ul') as unknown as Element | null;
      assert.ok(ulEl, 'bullet list element must exist');

      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const range = doc.createRange();
      range.selectNodeContents(ulEl);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: true });
      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Item 1\nItem 2\nChild A\nChild B\nItem 3');
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-009: Plain text copy starting inside first list item has no blank line between 1st and 2nd items', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First item' }] }],
                },
                {
                  type: 'listItem',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'Second item' }] },
                  ],
                },
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Third item' }] }],
                },
              ],
            },
          ],
        }),
        markdownText: '- First item\n- Second item\n- Third item',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const items = (editorEl as unknown as Element).querySelectorAll('li p');
      assert.strictEqual(items.length, 3);

      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const range = doc.createRange();
      range.setStart(items[0].firstChild!, 0);
      range.setEnd(items[2].firstChild!, items[2].firstChild!.textContent?.length ?? 0);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: true });
      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'First item\nSecond item\nThird item');
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-010: Plain text copy of paragraph followed by list preserves blank line after paragraph only', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Intro paragraph' }] },
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Alpha' }] }],
                },
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Beta' }] }],
                },
              ],
            },
          ],
        }),
        markdownText: 'Intro paragraph\n\n- Alpha\n- Beta',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const introText = (editorEl as unknown as Element).querySelector('p')!.firstChild!;
      const listItems = (editorEl as unknown as Element).querySelectorAll('li p');
      const lastText = listItems[1].firstChild!;

      const range = doc.createRange();
      range.setStart(introText, 0);
      range.setEnd(lastText, lastText.textContent?.length ?? 0);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: true });
      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Intro paragraph\n\nAlpha\nBeta');
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-011: Rich copy preserves ancestor list and heading formatting when selecting inside first line', async () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First item' }] }],
                },
                {
                  type: 'listItem',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'Second item' }] },
                  ],
                },
              ],
            },
            {
              type: 'heading',
              attrs: { level: 2 },
              content: [{ type: 'text', text: 'Heading Title' }],
            },
          ],
        }),
        markdownText: '- First item\n- Second item\n\n## Heading Title',
        readonly: false,
        editorMode: 'preview',
      },
    });
    const clip = installFakeClipboard(harness);
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;

      const items = (editorEl as unknown as Element).querySelectorAll('li p');
      const range1 = doc.createRange();
      range1.setStart(items[0].firstChild!, 0);
      range1.setEnd(items[1].firstChild!, items[1].firstChild!.textContent?.length ?? 0);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range1);
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(clip.writtenItems.length, 1);
      const listHtml = await clip.writtenItems[0]['text/html'].text();
      assert.ok(
        listHtml.startsWith('<ul>'),
        `Expected HTML to keep <ul> wrapper, got: ${listHtml}`,
      );
      assert.ok(
        listHtml.includes('<li><p>First item</p></li>'),
        `Expected first <li> preserved, got: ${listHtml}`,
      );

      const h2Text = (editorEl as unknown as Element).querySelector('h2')!.firstChild!;
      const range2 = doc.createRange();
      range2.setStart(h2Text, 0);
      range2.setEnd(h2Text, 7);
      sel?.removeAllRanges();
      sel?.addRange(range2);
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(clip.writtenItems.length, 2);
      const headingHtml = await clip.writtenItems[1]['text/html'].text();
      assert.strictEqual(headingHtml, '<h2>Heading</h2>');
    } finally {
      clip.restore();
      harness.dispose();
    }
  });

  test('TC-COPY-012: Rich copy keeps inline <strong> formatting and avoids double-wrapping <ul>', async () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Bold Word', marks: [{ type: 'bold' }] }],
            },
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }],
                },
              ],
            },
          ],
        }),
        markdownText: '**Bold Word**\n\n- One',
        readonly: false,
        editorMode: 'preview',
      },
    });
    const clip = installFakeClipboard(harness);
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;

      const strongText = (editorEl as unknown as Element).querySelector('strong')!.firstChild!;
      const r1 = doc.createRange();
      r1.setStart(strongText, 0);
      r1.setEnd(strongText, 4);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r1);
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const strongHtml = await clip.writtenItems[0]['text/html'].text();
      assert.ok(
        strongHtml.includes('<strong>Bold</strong>'),
        `Expected <strong> preserved, got: ${strongHtml}`,
      );

      const ulEl = (editorEl as unknown as Element).querySelector('ul')!;
      const r2 = doc.createRange();
      r2.selectNode(ulEl);
      sel?.removeAllRanges();
      sel?.addRange(r2);
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const ulHtml = await clip.writtenItems[1]['text/html'].text();
      assert.strictEqual(
        ulHtml.startsWith('<ul><ul>'),
        false,
        `Unexpected double <ul> wrap: ${ulHtml}`,
      );
    } finally {
      clip.restore();
      harness.dispose();
    }
  });

  test('TC-COPY-013: Rich copy falls back to Host copyText when navigator.clipboard.write rejects', async () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fallback text' }] }],
        }),
        markdownText: 'Fallback text',
        readonly: false,
        editorMode: 'preview',
      },
    });
    const clip = installFakeClipboard(harness, { rejectWrite: true });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const textNode = (editorEl as unknown as Element).querySelector('p')!.firstChild!;
      const range = doc.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 8);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Fallback');
    } finally {
      clip.restore();
      harness.dispose();
    }
  });

  test('TC-COPY-014: Visual mode keydown guards and table cell context menu copy preserves selection', async () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'table',
              content: [
                {
                  type: 'tableRow',
                  content: [
                    {
                      type: 'tableHeader',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'HeaderCell' }] },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
        markdownText: '| HeaderCell |\n| --- |',
        readonly: false,
        editorMode: 'markdown',
      },
    });
    try {
      const editorEl = harness.document.getElementById('editor')!;
      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const thEl = (editorEl as unknown as Element).querySelector('th')!;
      const cellText = thEl.querySelector('p')!.firstChild!;

      const range = doc.createRange();
      range.setStart(cellText, 0);
      range.setEnd(cellText, 6);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      // Guarded keydowns must not trigger copy
      const shiftEvt = new win.KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        shiftKey: true,
        key: 'c',
        code: 'KeyC',
      });
      thEl.dispatchEvent(shiftEvt);
      assert.strictEqual(shiftEvt.defaultPrevented, false);

      const composingEvt = new win.KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        key: 'c',
        code: 'KeyC',
        isComposing: true,
      });
      thEl.dispatchEvent(composingEvt);
      assert.strictEqual(composingEvt.defaultPrevented, false);

      // Table cell context menu preserves selection and exposes enabled Copy as Plain Text
      const ctxEvt = new win.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 30,
        clientY: 30,
      });
      thEl.dispatchEvent(ctxEvt);
      const tableMenu = harness.document.getElementById('table-context-menu')!;
      assert.strictEqual(tableMenu.classList.contains('hidden'), false);
      const plainBtn = tableMenu.querySelector(
        '[data-copy-op="plain"]',
      ) as unknown as HTMLButtonElement;
      assert.strictEqual(plainBtn.disabled, false);
      plainBtn.click();

      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Header');

      // Direct Ctrl+C keydown triggers copy
      sel?.removeAllRanges();
      sel?.addRange(range);
      const copyEvt = new win.KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        key: 'c',
        code: 'KeyC',
      });
      thEl.dispatchEvent(copyEvt);
      assert.strictEqual(copyEvt.defaultPrevented, true);
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-015: Input field selection copy and #selection-context-menu close triggers & empty guard', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Raw copy text' }] }],
        }),
        markdownText: 'Raw copy text',
        readonly: false,
        editorMode: 'raw',
      },
    });
    try {
      const win = harness.window as unknown as Window & typeof globalThis;
      const raw = harness.document.getElementById('raw-editor') as unknown as HTMLTextAreaElement;
      const menu = harness.document.getElementById('selection-context-menu')!;

      // Empty selection contextmenu does not open menu
      raw.selectionStart = 0;
      raw.selectionEnd = 0;
      raw.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      assert.strictEqual(menu.classList.contains('hidden'), true);

      // Selected text in Source opens menu; Escape closes it
      raw.value = 'Raw copy text';
      raw.selectionStart = 0;
      raw.selectionEnd = 3;
      raw.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      assert.strictEqual(menu.classList.contains('hidden'), false);
      harness.document.dispatchEvent(
        new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      assert.strictEqual(menu.classList.contains('hidden'), true);

      // #find-input selection copy
      const findInput = harness.document.getElementById(
        'find-input',
      ) as unknown as HTMLInputElement;
      findInput.value = 'searchWord';
      findInput.selectionStart = 0;
      findInput.selectionEnd = 6;
      findInput.focus();
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: true });
      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'search');
    } finally {
      harness.dispose();
    }
  });

  test('TC-COPY-016: Marp Preview (#preview-marp-root) selection copy posts selected slide text', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Slide body' }] }],
        }),
        markdownText: '---\nmarp: true\n---\n\n# Slide Title',
        readonly: false,
        editorMode: 'preview',
      },
    });
    try {
      harness.sendHostMessage({
        type: 'previewMarpHtml',
        html: '<section><h1>Slide Title</h1></section>',
      });
      const marpRoot = harness.document.getElementById('preview-marp-root') as unknown as Element;
      const slideHeading = marpRoot.querySelector('h1')?.firstChild;
      assert.ok(slideHeading, 'Marp slide heading text node must exist');

      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const range = doc.createRange();
      range.setStart(slideHeading, 0);
      range.setEnd(slideHeading, 5);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: true });
      const msgs = getCopyMessages(harness);
      assert.strictEqual(msgs.length, 1);
      assert.strictEqual(msgs[0].text, 'Slide');
    } finally {
      harness.dispose();
    }
  });
});
