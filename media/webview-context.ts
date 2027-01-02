/**
 * Webview の各モジュールが共有する状態。
 * 値を持つのはここだけで、モジュールは互いに import せず session を通して参照する。
 */
import type { Editor } from '@tiptap/core';
import type { UndoInputEvent } from '../src/utils/undo-grouping';
import type { EditorMode, WebviewInboundMessage } from '../src/webviews/messages';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewInboundMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

export const vscode = acquireVsCodeApi();

export const session: {
  editor: Editor | undefined;
  readonly: boolean;
  editorMode: EditorMode;
  rawLineEnding: '\r\n' | '\n';
  nextVisualInputMeta: UndoInputEvent | null;
  /** NodeView のメニューから呼ぶ表操作。editor.ts が起動時に設定する。 */
  runTableOperation: (op: string) => void;
} = {
  editor: undefined,
  readonly: false,
  editorMode: 'markdown',
  rawLineEnding: '\n',
  nextVisualInputMeta: null,
  runTableOperation: () => {},
};

export function getRawEditor(): HTMLTextAreaElement | null {
  return document.getElementById('raw-editor') as HTMLTextAreaElement | null;
}
