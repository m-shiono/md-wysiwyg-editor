/**
 * Webview と拡張ホストの間のメッセージを、受け取った場所で検証する（doc/rules.md §5）。
 * 表は型から導くので、メッセージやフィールドを増やすとここを直すまで型チェックが通らない。
 */
import type {
  EditorMode,
  EditorSelectionSnapshot,
  WebviewInboundMessage,
  WebviewOutboundMessage,
} from './messages';

type Check<V> = (value: unknown) => value is V;
type Shape<M> = { [K in Exclude<keyof M, 'type'>]-?: Check<M[K]> };
type Shapes<U extends { type: string }> = { [T in U['type']]: Shape<Extract<U, { type: T }>> };

const str: Check<string> = (v): v is string => typeof v === 'string';
const num: Check<number> = (v): v is number => typeof v === 'number' && Number.isFinite(v);
const bool: Check<boolean> = (v): v is boolean => typeof v === 'boolean';

function optional<V>(check: Check<V>): Check<V | undefined> {
  return (v): v is V | undefined => v === undefined || check(v);
}

function oneOf<const V extends string>(...values: V[]): Check<V> {
  return (v): v is V => (values as unknown[]).includes(v);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const mode: Check<EditorMode> = oneOf('preview', 'markdown', 'raw');
const alignment = oneOf('aligned', 'compact');
const strings: Check<string[]> = (v): v is string[] => Array.isArray(v) && v.every(str);

const selection: Check<EditorSelectionSnapshot> = (v): v is EditorSelectionSnapshot => {
  if (!isRecord(v)) {
    return false;
  }
  const { visual, raw } = v;
  return (
    (visual === undefined || (isRecord(visual) && num(visual.anchor) && num(visual.head))) &&
    (raw === undefined || (isRecord(raw) && num(raw.start) && num(raw.end)))
  );
};

const editFields = {
  epoch: optional(num),
  undoGroupId: optional(str),
  selectionBefore: optional(selection),
  selectionAfter: optional(selection),
};

const INBOUND: Shapes<WebviewInboundMessage> = {
  ready: {},
  update: { docJson: str, ...editFields },
  updateRaw: { markdown: str, ...editFields },
  requestUndo: {},
  requestRedo: {},
  setMode: { editorMode: mode },
  requestConvertToGfm: { tableIndex: num, docJson: optional(str), epoch: optional(num) },
  checkTableLimits: { rows: num, cols: num },
  pasteImage: { mime: str, dataBase64: str, fileName: optional(str), isMultiDrop: optional(bool) },
  mermaidError: { error: str },
  renderPlantUml: { id: str, source: str },
  setTablePipeAlignment: { alignment, persist: optional(bool) },
  openNativePreview: {},
  openLink: { href: str },
  copyText: { text: str },
  insertToc: { undoGroupId: optional(str), selectionBefore: optional(selection) },
  cursorStatus: { mode, line: num, column: optional(num), selectedText: optional(str) },
  flushComplete: { requestId: str },
  testDiagnosticResponse: {
    requestId: str,
    readyReceived: optional(bool),
    hasProseMirror: bool,
    editorText: str,
    mermaidSvgCount: num,
    mermaidErrors: strings,
    csp: str,
  },
};

const OUTBOUND: Shapes<WebviewOutboundMessage> = {
  init: {
    docJson: str,
    markdownText: str,
    readonly: bool,
    editorMode: mode,
    tablePipeAlignment: optional(alignment),
    updateEpoch: optional(num),
  },
  docUpdated: {
    docJson: optional(str),
    markdownText: str,
    updateEpoch: optional(num),
    selection: optional(selection),
    isUndoRedo: optional(bool),
    origin: optional(oneOf('raw')),
  },
  convertToGfmCancelled: {},
  readonlyChanged: { readonly: bool },
  tableLimitWarning: { exceeded: bool, message: optional(str) },
  imageInserted: { relativePath: str, displaySrc: optional(str) },
  rawParseFailed: { failed: bool, message: optional(str) },
  modeChanged: { editorMode: mode, updateEpoch: optional(num) },
  previewMarpHtml: { html: str },
  themeUpdated: { kind: oneOf('light', 'dark', 'highContrast') },
  previewTypographyUpdated: { fontFamily: str, fontSize: num, lineHeight: num },
  tablePipeAlignmentUpdated: { alignment },
  plantUmlRendered: { id: str, svg: str, available: bool },
  openFind: { showReplace: bool },
  requestCopy: { plainTextOnly: bool },
  flushBeforeSave: { requestId: str },
  testDiagnosticRequest: { requestId: str },
};

function matches(shapes: object, raw: unknown): boolean {
  if (!isRecord(raw) || !str(raw.type) || !Object.prototype.hasOwnProperty.call(shapes, raw.type)) {
    return false;
  }
  const shape = (shapes as Record<string, Record<string, Check<unknown>>>)[raw.type];
  return Object.entries(shape).every(([key, check]) => check(raw[key]));
}

/** ログ用。本文は利用者の内容を含み得るので type だけを出す。 */
export function describeMessage(raw: unknown): string {
  return isRecord(raw) && str(raw.type) ? raw.type.slice(0, 40) : typeof raw;
}

export function isWebviewInboundMessage(raw: unknown): raw is WebviewInboundMessage {
  return matches(INBOUND, raw);
}

export function isWebviewOutboundMessage(raw: unknown): raw is WebviewOutboundMessage {
  return matches(OUTBOUND, raw);
}
