import { Editor, type JSONContent } from '@tiptap/core';
import { UndoGroupTracker } from '../src/utils/undo-grouping';
import type { EditorSelectionSnapshot } from '../src/webviews/messages';
import { session, vscode } from './webview-context';

export const visualUndoTracker = new UndoGroupTracker({ prefix: 'vug' });

export function getCurrentVisualSelectionSnapshot(): EditorSelectionSnapshot | undefined {
  if (!session.editor) {
    return undefined;
  }
  const { anchor, head } = session.editor.state.selection;
  return { visual: { anchor, head } };
}

export function emitVisualUpdatePayload(docJson: string, forceCommandGroup = false): void {
  const undoGroupId = forceCommandGroup
    ? visualUndoTracker.nextGroupId({ kind: 'command', timestamp: Date.now() })
    : (session.pendingVisualGroupId ??
      visualUndoTracker.nextGroupId(
        session.nextVisualInputMeta ?? { kind: 'command', timestamp: Date.now() },
      ));
  const selectionBefore =
    session.pendingVisualSelectionBefore ?? session.lastCommittedVisualSelection;
  const selectionAfter = getCurrentVisualSelectionSnapshot();
  session.lastSyncedDocJsonStr = docJson;
  session.lastCommittedVisualSelection = selectionAfter;
  session.pendingVisualGroupId = undefined;
  session.pendingVisualSelectionBefore = undefined;
  session.nextVisualInputMeta = null;
  vscode.postMessage({
    type: 'update',
    docJson,
    epoch: session.updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
}

/** Flush pending Visual debounce before mode switch or explicit actions. */
export function sendPendingVisualUpdate(forceCommandGroup = false): void {
  if (
    !session.editor ||
    session.suppressUpdate ||
    session.gfmConvertPending ||
    session.readonly ||
    session.editorMode !== 'markdown'
  ) {
    session.pendingVisualGroupId = undefined;
    session.pendingVisualSelectionBefore = undefined;
    session.nextVisualInputMeta = null;
    return;
  }
  const json = session.editor.getJSON();
  const docJson = serializeDocForHost(json);
  if (docJson === session.lastSyncedDocJsonStr) {
    session.pendingVisualGroupId = undefined;
    session.pendingVisualSelectionBefore = undefined;
    session.nextVisualInputMeta = null;
    return;
  }
  emitVisualUpdatePayload(docJson, forceCommandGroup);
  checkTableLimitsFromEditor(session.editor, json);
}

export function flushPendingVisualUpdate(forceCheckUnsynced = false): void {
  const hadTimer = !!session.visualUpdateTimer;
  if (session.visualUpdateTimer) {
    clearTimeout(session.visualUpdateTimer);
    session.visualUpdateTimer = undefined;
  }
  if (!hadTimer && !forceCheckUnsynced) {
    return;
  }
  sendPendingVisualUpdate(false);
}

function restoreOriginalImageSrcs(node: JSONContent): JSONContent {
  let nextAttrs = node.attrs;
  if (
    node.type === 'image' &&
    node.attrs &&
    typeof node.attrs.originalSrc === 'string' &&
    node.attrs.originalSrc.length > 0 &&
    node.attrs.src !== node.attrs.originalSrc
  ) {
    nextAttrs = {
      ...node.attrs,
      src: node.attrs.originalSrc,
    };
  }
  const nextContent = Array.isArray(node.content)
    ? node.content.map(restoreOriginalImageSrcs)
    : undefined;
  if (nextAttrs === node.attrs && nextContent === undefined) {
    return node;
  }
  return {
    ...node,
    ...(nextAttrs !== undefined ? { attrs: nextAttrs } : {}),
    ...(nextContent !== undefined ? { content: nextContent } : {}),
  };
}

export function serializeDocForHost(json: JSONContent): string {
  return JSON.stringify(restoreOriginalImageSrcs(json));
}

export function postDocUpdate(): void {
  if (
    !session.editor ||
    session.readonly ||
    session.editorMode !== 'markdown' ||
    session.gfmConvertPending
  ) {
    return;
  }
  if (session.visualUpdateTimer) {
    clearTimeout(session.visualUpdateTimer);
    session.visualUpdateTimer = undefined;
  }
  sendPendingVisualUpdate(true);
}

export function checkTableLimitsFromEditor(ed: Editor, precomputedJson?: JSONContent): void {
  const json = precomputedJson ?? ed.getJSON();
  let maxRows = 0;
  let maxCols = 0;
  const visit = (nodes: JSONContent[] | undefined): void => {
    for (const node of nodes ?? []) {
      if (node.type === 'table') {
        const rows = node.content?.length ?? 0;
        const firstRow = node.content?.[0];
        const cols =
          firstRow &&
          typeof firstRow === 'object' &&
          'content' in firstRow &&
          Array.isArray(firstRow.content)
            ? firstRow.content.length
            : 0;
        maxRows = Math.max(maxRows, rows);
        maxCols = Math.max(maxCols, cols);
      } else if (Array.isArray(node.content)) {
        visit(node.content);
      }
    }
  };
  visit(json.content);
  if (maxRows > 0 || maxCols > 0) {
    vscode.postMessage({
      type: 'checkTableLimits',
      rows: maxRows,
      cols: maxCols,
    });
  } else {
    const warningEl = document.getElementById('table-warning');
    if (warningEl && !warningEl.classList.contains('hidden')) {
      warningEl.textContent = '';
      warningEl.classList.add('hidden');
    }
  }
}
