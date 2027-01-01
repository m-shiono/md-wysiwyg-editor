import type { EditorMode } from '../utils/editor-mode';

export type { EditorMode };

import type { TablePipeAlignment } from '../utils/table-formatter';

export interface EditorSelectionSnapshot {
  visual?: { anchor: number; head: number };
  raw?: { start: number; end: number };
}

export type WebviewOutboundMessage =
  | {
      type: 'init';
      docJson: string;
      markdownText: string;
      readonly: boolean;
      editorMode: EditorMode;
      tablePipeAlignment?: TablePipeAlignment;
      updateEpoch?: number;
    }
  /** docJson omitted for Markdown-originated sync (markdownText only — TC-067). */
  | {
      type: 'docUpdated';
      docJson?: string;
      markdownText: string;
      updateEpoch?: number;
      selection?: EditorSelectionSnapshot;
      isUndoRedo?: boolean;
      origin?: 'raw';
    }
  | { type: 'convertToGfmCancelled' }
  | { type: 'readonlyChanged'; readonly: boolean }
  | { type: 'tableLimitWarning'; exceeded: boolean; message?: string }
  | { type: 'imageInserted'; relativePath: string; displaySrc?: string }
  | { type: 'rawParseFailed'; failed: boolean; message?: string }
  | { type: 'modeChanged'; editorMode: EditorMode; updateEpoch?: number }
  | { type: 'previewMarpHtml'; html: string }
  | { type: 'themeUpdated'; kind: 'light' | 'dark' | 'highContrast' }
  | {
      type: 'previewTypographyUpdated';
      fontFamily: string;
      fontSize: number;
      lineHeight: number;
    }
  | { type: 'tablePipeAlignmentUpdated'; alignment: TablePipeAlignment }
  | { type: 'plantUmlRendered'; id: string; svg: string; available: boolean }
  | { type: 'openFind'; showReplace: boolean }
  | { type: 'requestCopy'; plainTextOnly: boolean }
  | { type: 'flushBeforeSave'; requestId: string }
  | { type: 'testDiagnosticRequest'; requestId: string };

export type WebviewDiagnosticSnapshot = {
  readyReceived?: boolean;
  hasProseMirror: boolean;
  editorText: string;
  mermaidSvgCount: number;
  mermaidErrors: string[];
  csp: string;
};

export type WebviewInboundMessage =
  | { type: 'ready' }
  | {
      type: 'update';
      docJson: string;
      epoch?: number;
      undoGroupId?: string;
      selectionBefore?: EditorSelectionSnapshot;
      selectionAfter?: EditorSelectionSnapshot;
    }
  | {
      type: 'updateRaw';
      markdown: string;
      epoch?: number;
      undoGroupId?: string;
      selectionBefore?: EditorSelectionSnapshot;
      selectionAfter?: EditorSelectionSnapshot;
    }
  | { type: 'requestUndo' }
  | { type: 'requestRedo' }
  | { type: 'setMode'; editorMode: EditorMode }
  | {
      type: 'requestConvertToGfm';
      tableIndex: number;
      docJson?: string;
      epoch?: number;
    }
  | { type: 'checkTableLimits'; rows: number; cols: number }
  | {
      type: 'pasteImage';
      mime: string;
      dataBase64: string;
      fileName?: string;
      isMultiDrop?: boolean;
    }
  | { type: 'mermaidError'; error: string }
  | { type: 'renderPlantUml'; id: string; source: string }
  | { type: 'setTablePipeAlignment'; alignment: TablePipeAlignment; persist?: boolean }
  | { type: 'openNativePreview' }
  | { type: 'openLink'; href: string }
  | { type: 'copyText'; text: string }
  | {
      type: 'insertToc';
      undoGroupId?: string;
      selectionBefore?: EditorSelectionSnapshot;
    }
  | {
      type: 'cursorStatus';
      mode: EditorMode;
      line: number;
      column?: number;
      selectedText?: string;
    }
  | { type: 'flushComplete'; requestId: string }
  | ({ type: 'testDiagnosticResponse'; requestId: string } & WebviewDiagnosticSnapshot);
