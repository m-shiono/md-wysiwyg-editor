import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerClipboardCommands } from '../../../commands/clipboard';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';
import type { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeMockExtras = typeof vscode & typeof vscodeMockTypes;
const vscodeExt = vscode as unknown as VscodeMockExtras;

suite('clipboard-copy', () => {
  teardown(() => {
    vscodeExt.resetVscodeMock();
  });

  test('package.json registers copy/copyPlainText commands, activationEvents, and scoped ctrl+c/cmd+c keybinding', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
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

  test('registerClipboardCommands forwards copy/copyPlainText to provider.requestCopyInActivePanel', async () => {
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

  test('Webview requestCopy in Source mode posts copyText for selected text and skips empty selection', () => {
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
        harness.postedMessages.filter((m) => (m as { type?: string }).type === 'copyText').length,
        0,
        'empty selection must not emit copyText',
      );

      raw.selectionStart = 0;
      raw.selectionEnd = 5;
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      const copyMessages = harness.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'copyText',
      ) as Array<{ type: string; text: string }>;
      assert.strictEqual(copyMessages.length, 1);
      assert.strictEqual(copyMessages[0].text, 'Hello');
    } finally {
      harness.dispose();
    }
  });

  test('Webview contextmenu shows #selection-context-menu when text is selected and Copy as Plain Text posts copyText', () => {
    const harness = bootEditorWebviewInJsdom({
      initMessage: {
        docJson: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Preview copy target' }] }],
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

      const copyMessages = harness.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'copyText',
      ) as Array<{ type: string; text: string }>;
      assert.strictEqual(copyMessages.length, 1);
      assert.strictEqual(copyMessages[0].text, 'Preview');
    } finally {
      harness.dispose();
    }
  });

  test('Preview guard allows Cmd/Ctrl+C via event.code KeyC even if event.key is non-ASCII', () => {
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

  test('Plain text copy of bullet list removes extra blank lines between list items', () => {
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
                          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Child A' }] }],
                        },
                        {
                          type: 'listItem',
                          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Child B' }] }],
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

      const copyMessages = harness.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'copyText',
      ) as Array<{ type: string; text: string }>;
      assert.strictEqual(copyMessages.length, 1);
      assert.strictEqual(copyMessages[0].text, 'Item 1\nItem 2\nChild A\nChild B\nItem 3');
    } finally {
      harness.dispose();
    }
  });

  test('Plain text copy starting inside first list item has no blank line between 1st and 2nd items', () => {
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
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second item' }] }],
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
      const firstText = items[0].firstChild!;
      const lastText = items[2].firstChild!;

      const doc = harness.document as unknown as Document;
      const win = harness.window as unknown as Window & typeof globalThis;
      const range = doc.createRange();
      range.setStart(firstText, 0);
      range.setEnd(lastText, lastText.textContent?.length ?? 0);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: true });

      const copyMessages = harness.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'copyText',
      ) as Array<{ type: string; text: string }>;
      assert.strictEqual(copyMessages.length, 1);
      assert.strictEqual(copyMessages[0].text, 'First item\nSecond item\nThird item');
    } finally {
      harness.dispose();
    }
  });

  test('Rich copy preserves ancestor list and heading formatting when selecting inside first line', async () => {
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
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second item' }] }],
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
    const writtenItems: Array<Record<string, Blob>> = [];
    const win = harness.window as unknown as Window & typeof globalThis;
    const origClipboard = Object.getOwnPropertyDescriptor(win.navigator, 'clipboard');
    const origClipboardItem = (win as unknown as Record<string, unknown>).ClipboardItem;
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
        for (const item of items) {
          writtenItems.push(item.data);
        }
      },
    };
    Object.defineProperty(win.navigator, 'clipboard', {
      configurable: true,
      value: fakeClipboard,
    });
    (win as unknown as Record<string, unknown>).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: fakeClipboard,
    });
    (globalThis as Record<string, unknown>).ClipboardItem = FakeClipboardItem;

    try {
      const editorEl = harness.document.getElementById('editor')!;
      const doc = harness.document as unknown as Document;

      // 1. Select from inside first <li> text to second <li> text
      const items = (editorEl as unknown as Element).querySelectorAll('li p');
      const range1 = doc.createRange();
      range1.setStart(items[0].firstChild!, 0);
      range1.setEnd(items[1].firstChild!, items[1].firstChild!.textContent?.length ?? 0);
      const sel = win.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range1);
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(writtenItems.length, 1);
      const listHtml = await writtenItems[0]['text/html'].text();
      assert.ok(listHtml.startsWith('<ul>'), `Expected HTML to keep <ul> wrapper, got: ${listHtml}`);
      assert.ok(listHtml.includes('<li><p>First item</p></li>'), `Expected first <li> preserved, got: ${listHtml}`);

      // 2. Partial selection inside <h2>
      const h2Text = (editorEl as unknown as Element).querySelector('h2')!.firstChild!;
      const range2 = doc.createRange();
      range2.setStart(h2Text, 0);
      range2.setEnd(h2Text, 7);
      sel?.removeAllRanges();
      sel?.addRange(range2);
      harness.sendHostMessage({ type: 'requestCopy', plainTextOnly: false });
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(writtenItems.length, 2);
      const headingHtml = await writtenItems[1]['text/html'].text();
      assert.strictEqual(headingHtml, '<h2>Heading</h2>');
    } finally {
      if (origClipboard) {
        Object.defineProperty(win.navigator, 'clipboard', origClipboard);
      }
      if (origClipboardItem === undefined) {
        delete (win as unknown as Record<string, unknown>).ClipboardItem;
      } else {
        (win as unknown as Record<string, unknown>).ClipboardItem = origClipboardItem;
      }
      if (origGlobalClipboard) {
        Object.defineProperty(globalThis.navigator, 'clipboard', origGlobalClipboard);
      }
      if (origGlobalClipboardItem === undefined) {
        delete (globalThis as Record<string, unknown>).ClipboardItem;
      } else {
        (globalThis as Record<string, unknown>).ClipboardItem = origGlobalClipboardItem;
      }
      harness.dispose();
    }
  });
});
