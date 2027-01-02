/**
 * Webview の各モジュールが共有する状態。
 * 複数のモジュールが書き換える値はここに置き、session を通して参照する。
 * editor.ts を import するモジュールは作らない（循環を避ける）。
 */
import type { Editor } from '@tiptap/core';
import type { UndoInputEvent } from '../src/utils/undo-grouping';
import type { EditorSelectionSnapshot } from '../src/webviews/messages';
import { normalizeTablePipeAlignment, type TablePipeAlignment } from '../src/utils/table-formatter';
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
  latestMarkdownText: string;
  previewSurface: 'tiptap' | 'marp';
  rawOutlineTimer: ReturnType<typeof setTimeout> | undefined;
  insertTableFormat: 'gfm' | 'html';
  tablePipeAlignment: TablePipeAlignment;
  suppressUpdate: boolean;
  gfmConvertPending: boolean;
  visualUpdateTimer: ReturnType<typeof setTimeout> | undefined;
  updateEpoch: number;
  lastSyncedDocJsonStr: string;
  lastCommittedVisualSelection: EditorSelectionSnapshot | undefined;
  pendingVisualGroupId: string | undefined;
  pendingVisualSelectionBefore: EditorSelectionSnapshot | undefined;
  isVisualComposing: boolean;
  pendingContextMenuPayload: { plainText: string; html?: string } | null;
} = {
  editor: undefined,
  readonly: false,
  editorMode: 'markdown',
  rawLineEnding: '\n',
  nextVisualInputMeta: null,
  runTableOperation: () => {},
  latestMarkdownText: '',
  previewSurface: 'tiptap',
  rawOutlineTimer: undefined,
  insertTableFormat: 'gfm',
  tablePipeAlignment: normalizeTablePipeAlignment(document.body?.dataset?.tablePipeAlignment),
  suppressUpdate: false,
  gfmConvertPending: false,
  visualUpdateTimer: undefined,
  updateEpoch: 0,
  lastSyncedDocJsonStr: '',
  lastCommittedVisualSelection: undefined,
  pendingVisualGroupId: undefined,
  pendingVisualSelectionBefore: undefined,
  isVisualComposing: false,
  pendingContextMenuPayload: null,
};

export function getRawEditor(): HTMLTextAreaElement | null {
  return document.getElementById('raw-editor') as HTMLTextAreaElement | null;
}
