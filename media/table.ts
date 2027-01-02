import { selectHtmlTableCell, selectedHtmlTable } from './html-table-view';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import {
  duplicateTableRow,
  inferTableFormat,
  moveTableColumn,
  moveTableRow,
  setColumnAlignment,
  type ColumnAlignment,
  type TipTapNodeLike,
} from '../src/utils/table-convert';
import { type TablePipeAlignment } from '../src/utils/table-formatter';
import { isHtmlTableOperation } from '../src/utils/html-table-grid';
import { getSelectedClipboardPayload } from './clipboard';
import {
  bindCopyOpMenuItems,
  closeSelectionContextMenu,
  positionContextMenu,
  updateContextMenuCopyButtons,
} from './context-menu';
import {
  emitVisualUpdatePayload,
  flushPendingVisualUpdate,
  postDocUpdate,
  serializeDocForHost,
} from './visual-sync';
import { getRawEditor, session, vscode } from './webview-context';

type TableFormat = 'gfm' | 'html';

type TableContext = {
  inTable: boolean;
  tableIndex: number;
  tableFormat: TableFormat | null;
};

export function updateTablePipeAlignmentUi(): void {
  if (document.body) {
    document.body.dataset.tablePipeAlignment = session.tablePipeAlignment;
  }
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
  ) as HTMLButtonElement | null;
  if (btn) {
    btn.dataset.alignment = session.tablePipeAlignment;
    btn.textContent =
      session.tablePipeAlignment === 'compact' ? 'Table: Compact' : 'Table: Aligned';
    btn.setAttribute('aria-pressed', String(session.tablePipeAlignment === 'aligned'));
    btn.classList.toggle('hidden', session.editorMode !== 'raw');
    btn.disabled = session.readonly;
  }
  updateTableMenuState();
}

export function setLocalTablePipeAlignment(
  alignment: TablePipeAlignment,
  options?: { notifyHost?: boolean; persist?: boolean },
): void {
  session.tablePipeAlignment = alignment;
  updateTablePipeAlignmentUi();
  if (options?.notifyHost) {
    vscode.postMessage({
      type: 'setTablePipeAlignment',
      alignment,
      persist: options.persist ?? false,
    });
  }
}

export function toggleSessionTablePipeAlignment(): void {
  if (session.readonly) {
    return;
  }
  const next: TablePipeAlignment = session.tablePipeAlignment === 'aligned' ? 'compact' : 'aligned';
  setLocalTablePipeAlignment(next, { notifyHost: true, persist: false });
}

export function attachTablePipeAlignmentToggleHandler(): void {
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
  ) as HTMLButtonElement | null;
  if (!btn || btn.dataset.bound === '1') {
    return;
  }
  btn.dataset.bound = '1';
  btn.addEventListener('click', () => {
    if (session.readonly || session.editorMode !== 'raw') {
      return;
    }
    toggleSessionTablePipeAlignment();
    getRawEditor()?.focus();
  });
}

function getActiveTableCellPosition(ed: Editor): {
  tablePos: number;
  tableNode: TipTapNodeLike;
  rowIndex: number;
  colIndex: number;
} | null {
  const { $from } = ed.state.selection;
  let tableDepth = -1;
  let rowDepth = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (cellDepth < 0 && (name === 'tableCell' || name === 'tableHeader')) {
      cellDepth = d;
    } else if (rowDepth < 0 && name === 'tableRow') {
      rowDepth = d;
    } else if (tableDepth < 0 && name === 'table') {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth < 0 || rowDepth < 0 || cellDepth < 0) {
    return null;
  }
  const tablePos = $from.before(tableDepth);
  const tableNode = $from.node(tableDepth).toJSON() as TipTapNodeLike;
  const rowIndex = $from.index(tableDepth);
  const colIndex = $from.index(rowDepth);
  return { tablePos, tableNode, rowIndex, colIndex };
}

function applyModifiedTableNode(
  ed: Editor,
  tablePos: number,
  updatedTableJson: TipTapNodeLike,
  targetRowIndex: number,
  targetColIndex: number,
): void {
  const { state, view } = ed;
  const oldTableNode = state.doc.nodeAt(tablePos);
  if (!oldTableNode) {
    return;
  }
  const newTablePmNode = state.schema.nodeFromJSON(updatedTableJson);
  if (newTablePmNode.childCount === 0) {
    return;
  }
  const tr = state.tr.replaceWith(tablePos, tablePos + oldTableNode.nodeSize, newTablePmNode);

  // Compute position inside target cell to keep caret following the moved/duplicated cell
  let offsetInTable = 1; // inside table
  const safeRow = Math.max(0, Math.min(targetRowIndex, newTablePmNode.childCount - 1));
  for (let r = 0; r < safeRow; r++) {
    offsetInTable += newTablePmNode.child(r).nodeSize;
  }
  const rowNode = newTablePmNode.child(safeRow);
  offsetInTable += 1; // inside tableRow
  const safeCol = Math.max(0, Math.min(targetColIndex, Math.max(0, rowNode.childCount - 1)));
  for (let c = 0; c < safeCol; c++) {
    offsetInTable += rowNode.child(c).nodeSize;
  }
  const targetPos = Math.min(tr.doc.content.size, tablePos + offsetInTable + 2);
  try {
    tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos)));
  } catch {
    // Fallback if position resolution fails
  }
  view.dispatch(tr.scrollIntoView());
  ed.view.focus();
}

function getTableContext(ed: Editor): TableContext {
  if (!ed.isActive('table')) {
    return { inTable: false, tableIndex: -1, tableFormat: null };
  }

  const $from = ed.state.selection.$from;
  let tableDepth = -1;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === 'table') {
      tableDepth = depth;
      break;
    }
  }
  if (tableDepth < 0) {
    return { inTable: false, tableIndex: -1, tableFormat: null };
  }

  const tableAttrs = ed.getAttributes('table') as Record<string, unknown>;
  const tableFormat = inferTableFormat(tableAttrs);

  // Index among top-level doc blocks only — must match convertTableToGfmAtIndex(doc.content).
  const currentPos = $from.before(tableDepth);
  let tableIndex = 0;
  let matched = false;
  ed.state.doc.forEach((node, offset) => {
    if (matched || node.type.name !== 'table') {
      return;
    }
    if (offset === currentPos) {
      matched = true;
      return;
    }
    tableIndex += 1;
  });

  if (!matched) {
    return { inTable: false, tableIndex: -1, tableFormat: null };
  }

  return { inTable: true, tableIndex, tableFormat };
}

export function updateTableMenuButtonStyle(): void {
  const btn = document.getElementById('table-menu-btn');
  if (!btn) {
    return;
  }
  btn.classList.toggle('table-format-html', session.insertTableFormat === 'html');
}

export function closeTableMenuPanel(): void {
  document.getElementById('table-menu-panel')?.classList.add('hidden');
}

function openTableMenuPanel(): void {
  updateTableMenuState();
  document.getElementById('table-menu-panel')?.classList.remove('hidden');
}

export function closeTableContextMenu(): void {
  document.getElementById('table-context-menu')?.classList.add('hidden');
  session.pendingContextMenuPayload = null;
}

function openTableContextMenu(
  clientX: number,
  clientY: number,
  precomputedPayload?: { plainText: string; html?: string } | null,
): void {
  const menu = document.getElementById('table-context-menu');
  if (!menu) {
    return;
  }
  closeSelectionContextMenu();
  const payload =
    precomputedPayload !== undefined ? precomputedPayload : getSelectedClipboardPayload();
  session.pendingContextMenuPayload = payload;
  updateHtmlTableMenuItems(menu);
  updateContextMenuCopyButtons(menu, !!payload);
  positionContextMenu(menu, clientX, clientY, 220);
}

/** Operations that only change settings, wherever the caret is. */
const SETTING_OPERATIONS = new Set([
  'setDefaultGfm',
  'setDefaultHtml',
  'setPipeAligned',
  'setPipeCompact',
]);

/** In a table kept as source only rows and columns can be changed from a menu. */
function updateHtmlTableMenuItems(menu: HTMLElement): void {
  const table = selectedHtmlTable();
  menu.querySelectorAll<HTMLButtonElement>('[data-table-op]').forEach((item) => {
    const op = item.dataset.tableOp ?? '';
    delete item.dataset.reason;
    item.removeAttribute('title');
    if (!table) {
      item.disabled = false;
      return;
    }
    const reason = isHtmlTableOperation(op) ? table.reasonAgainst(op) : undefined;
    item.disabled = !isHtmlTableOperation(op) ? !SETTING_OPERATIONS.has(op) : !!reason;
    if (reason) {
      item.title = reason;
      if (op.startsWith('move')) {
        item.dataset.reason = reason;
      }
    }
  });
}

export function updateTableMenuState(): void {
  const panel = document.getElementById('table-menu-panel');
  if (!panel) {
    return;
  }

  const disabled = session.readonly || session.editorMode !== 'markdown';
  const ctx = session.editor
    ? getTableContext(session.editor)
    : { inTable: false, tableIndex: -1, tableFormat: null };

  panel.querySelectorAll('[data-table-op]').forEach((item) => {
    const el = item as HTMLButtonElement;
    const op = el.getAttribute('data-table-op');
    let isDisabled = disabled;

    if (
      op === 'addRowBefore' ||
      op === 'addRowAfter' ||
      op === 'moveRowUp' ||
      op === 'moveRowDown' ||
      op === 'duplicateRow' ||
      op === 'deleteRow' ||
      op === 'addColumnBefore' ||
      op === 'addColumnAfter' ||
      op === 'moveColumnLeft' ||
      op === 'moveColumnRight' ||
      op === 'deleteColumn' ||
      op === 'alignLeft' ||
      op === 'alignCenter' ||
      op === 'alignRight' ||
      op === 'deleteTable' ||
      op === 'convertToGfm' ||
      op === 'convertToHtml' ||
      op === 'formatTable'
    ) {
      isDisabled = disabled || !ctx.inTable;
      if (!isDisabled && op === 'convertToGfm' && ctx.tableFormat === 'gfm') {
        isDisabled = true;
      }
      if (!isDisabled && op === 'convertToHtml' && ctx.tableFormat === 'html') {
        isDisabled = true;
      }
    }

    el.disabled = isDisabled;
    el.classList.toggle('menu-checked', false);

    if (op === 'convertToGfm' && ctx.inTable && ctx.tableFormat === 'gfm') {
      el.classList.add('menu-checked');
    }
    if (op === 'convertToHtml' && ctx.inTable && ctx.tableFormat === 'html') {
      el.classList.add('menu-checked');
    }
    if (op === 'setDefaultGfm' && session.insertTableFormat === 'gfm') {
      el.classList.add('menu-checked');
    }
    if (op === 'setDefaultHtml' && session.insertTableFormat === 'html') {
      el.classList.add('menu-checked');
    }
    if (op === 'setPipeAligned' && session.tablePipeAlignment === 'aligned') {
      el.classList.add('menu-checked');
    }
    if (op === 'setPipeCompact' && session.tablePipeAlignment === 'compact') {
      el.classList.add('menu-checked');
    }
  });
  if (selectedHtmlTable()) {
    updateHtmlTableMenuItems(panel);
  } else {
    panel.querySelectorAll<HTMLButtonElement>('[data-table-op]').forEach((item) => {
      delete item.dataset.reason;
      item.removeAttribute('title');
    });
  }
}

export function handleTableOperation(op: string): void {
  closeTableMenuPanel();
  closeTableContextMenu();

  if (session.readonly) {
    return;
  }

  if (op === 'setPipeAligned') {
    setLocalTablePipeAlignment('aligned', { notifyHost: true, persist: true });
    return;
  }
  if (op === 'setPipeCompact') {
    setLocalTablePipeAlignment('compact', { notifyHost: true, persist: true });
    return;
  }
  if (op === 'formatTable') {
    if (session.editorMode === 'markdown' && session.editor && !session.gfmConvertPending) {
      flushPendingVisualUpdate();
      const cellPos = getActiveTableCellPosition(session.editor);
      if (cellPos) {
        const oldTableNode = session.editor.state.doc.nodeAt(cellPos.tablePos);
        if (oldTableNode) {
          const tr = session.editor.state.tr.setNodeMarkup(cellPos.tablePos, undefined, {
            ...oldTableNode.attrs,
            gfmSourceMarkdown: null,
            gfmContentFingerprint: null,
          });
          session.editor.view.dispatch(tr);
        }
      }
      if (session.visualUpdateTimer) {
        clearTimeout(session.visualUpdateTimer);
        session.visualUpdateTimer = undefined;
      }
      emitVisualUpdatePayload(serializeDocForHost(session.editor.getJSON()), true);
    }
    return;
  }

  if (!session.editor || session.editorMode !== 'markdown') {
    return;
  }

  // The editor selection is not where the caret is, so no editor command may run.
  const htmlTable = SETTING_OPERATIONS.has(op) ? undefined : selectedHtmlTable();
  if (htmlTable) {
    if (isHtmlTableOperation(op)) {
      htmlTable.run(op);
    }
    return;
  }

  if (op !== 'convertToGfm' && op !== 'setDefaultGfm' && op !== 'setDefaultHtml') {
    flushPendingVisualUpdate();
  }

  switch (op) {
    case 'insert':
      session.editor
        .chain()
        .focus()
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .updateAttributes('table', { tableFormat: session.insertTableFormat })
        .run();
      postDocUpdate();
      break;
    case 'addRowBefore':
      session.editor.chain().focus().addRowBefore().run();
      postDocUpdate();
      break;
    case 'addRowAfter':
      session.editor.chain().focus().addRowAfter().run();
      postDocUpdate();
      break;
    case 'deleteRow':
      session.editor.chain().focus().deleteRow().run();
      postDocUpdate();
      break;
    case 'addColumnBefore':
      session.editor.chain().focus().addColumnBefore().run();
      postDocUpdate();
      break;
    case 'addColumnAfter':
      session.editor.chain().focus().addColumnAfter().run();
      postDocUpdate();
      break;
    case 'deleteColumn':
      session.editor.chain().focus().deleteColumn().run();
      postDocUpdate();
      break;
    case 'moveRowUp':
    case 'moveRowDown': {
      const cellPos = getActiveTableCellPosition(session.editor);
      if (!cellPos) {
        return;
      }
      const res = moveTableRow(
        cellPos.tableNode,
        cellPos.rowIndex,
        op === 'moveRowUp' ? 'up' : 'down',
      );
      if (!res.moved) {
        return;
      }
      applyModifiedTableNode(
        session.editor,
        cellPos.tablePos,
        res.table,
        res.targetRowIndex,
        cellPos.colIndex,
      );
      postDocUpdate();
      break;
    }
    case 'duplicateRow': {
      const cellPos = getActiveTableCellPosition(session.editor);
      if (!cellPos) {
        return;
      }
      const res = duplicateTableRow(cellPos.tableNode, cellPos.rowIndex);
      applyModifiedTableNode(
        session.editor,
        cellPos.tablePos,
        res.table,
        res.targetRowIndex,
        cellPos.colIndex,
      );
      postDocUpdate();
      break;
    }
    case 'moveColumnLeft':
    case 'moveColumnRight': {
      const cellPos = getActiveTableCellPosition(session.editor);
      if (!cellPos) {
        return;
      }
      const res = moveTableColumn(
        cellPos.tableNode,
        cellPos.colIndex,
        op === 'moveColumnLeft' ? 'left' : 'right',
      );
      if (!res.moved) {
        return;
      }
      applyModifiedTableNode(
        session.editor,
        cellPos.tablePos,
        res.table,
        cellPos.rowIndex,
        res.targetColIndex,
      );
      postDocUpdate();
      break;
    }
    case 'alignLeft':
    case 'alignCenter':
    case 'alignRight': {
      const cellPos = getActiveTableCellPosition(session.editor);
      if (!cellPos) {
        return;
      }
      const alignMap: Record<string, ColumnAlignment> = {
        alignLeft: 'left',
        alignCenter: 'center',
        alignRight: 'right',
      };
      const updatedTable = setColumnAlignment(
        cellPos.tableNode,
        cellPos.colIndex,
        alignMap[op] ?? null,
      );
      applyModifiedTableNode(
        session.editor,
        cellPos.tablePos,
        updatedTable,
        cellPos.rowIndex,
        cellPos.colIndex,
      );
      postDocUpdate();
      break;
    }
    case 'deleteTable':
      session.editor.chain().focus().deleteTable().run();
      postDocUpdate();
      break;
    case 'convertToHtml': {
      const ctx = getTableContext(session.editor);
      if (!ctx.inTable || ctx.tableFormat === 'html') {
        return;
      }
      session.editor.chain().focus().updateAttributes('table', { tableFormat: 'html' }).run();
      postDocUpdate();
      break;
    }
    case 'convertToGfm': {
      const ctx = getTableContext(session.editor);
      if (!ctx.inTable || ctx.tableFormat === 'gfm') {
        return;
      }
      // Confirm on Host. Do not postDocUpdate first — that HTML snapshot races the convert.
      if (session.visualUpdateTimer) {
        clearTimeout(session.visualUpdateTimer);
        session.visualUpdateTimer = undefined;
      }
      session.gfmConvertPending = true;
      session.updateEpoch += 1;
      session.editor.setEditable(false, false);
      vscode.postMessage({
        type: 'requestConvertToGfm',
        tableIndex: ctx.tableIndex,
        docJson: serializeDocForHost(session.editor.getJSON()),
        epoch: session.updateEpoch,
      });
      break;
    }
    case 'setDefaultGfm':
      session.insertTableFormat = 'gfm';
      updateTableMenuButtonStyle();
      updateTableMenuState();
      break;
    case 'setDefaultHtml':
      session.insertTableFormat = 'html';
      updateTableMenuButtonStyle();
      updateTableMenuState();
      break;
    default:
      break;
  }
}

export function attachTableMenuHandlers(): void {
  const btn = document.getElementById('table-menu-btn');
  const panel = document.getElementById('table-menu-panel');
  if (!btn || !panel || btn.dataset.bound === '1') {
    return;
  }
  btn.dataset.bound = '1';

  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (session.readonly || session.editorMode !== 'markdown') {
      return;
    }
    if (panel.classList.contains('hidden')) {
      openTableMenuPanel();
    } else {
      closeTableMenuPanel();
    }
  });

  panel.querySelectorAll('[data-table-op]').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute('data-table-op');
      if (op) {
        handleTableOperation(op);
      }
    });
  });

  if (!document.body.dataset.tableMenuBound) {
    document.body.dataset.tableMenuBound = '1';
    document.addEventListener('click', () => closeTableMenuPanel());
  }
}

export function attachTableContextMenuHandlers(): void {
  const menu = document.getElementById('table-context-menu');
  if (!menu || menu.dataset.bound === '1') {
    return;
  }
  menu.dataset.bound = '1';

  menu.addEventListener('mousedown', (event) => {
    event.preventDefault();
  });

  bindCopyOpMenuItems(menu, closeTableContextMenu);

  menu.querySelectorAll('[data-table-op]').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute('data-table-op');
      closeTableContextMenu();
      if (op) {
        handleTableOperation(op);
      }
    });
  });

  document.addEventListener('contextmenu', (event: MouseEvent) => {
    if (session.readonly || session.editorMode !== 'markdown' || !session.editor) {
      return;
    }
    const target = event.target as HTMLElement | null;
    const cell = target?.closest('td, th');
    if (cell?.closest('.html-table-block:not(.html-table-readonly)')) {
      event.preventDefault();
      event.stopPropagation();
      selectHtmlTableCell(cell);
      openTableContextMenu(event.clientX, event.clientY);
      return;
    }
    const isEditableTableCell =
      !!cell &&
      !!cell.closest('#editor .ProseMirror table') &&
      !cell.closest('[data-html-block], .mermaid-preview, .plantuml-preview');
    if (!isEditableTableCell) {
      closeTableContextMenu();
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    let payload = getSelectedClipboardPayload();
    if (!payload) {
      const pos = session.editor.view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      if (pos) {
        session.editor.chain().focus().setTextSelection(pos.pos).run();
      } else {
        session.editor.chain().focus().run();
      }
    } else if (!session.editor.isActive('table')) {
      const pos = session.editor.view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      if (pos) {
        session.editor.chain().focus().setTextSelection(pos.pos).run();
        payload = null;
      }
    }

    openTableContextMenu(event.clientX, event.clientY, payload);
  });

  if (!document.body.dataset.tableContextMenuBound) {
    document.body.dataset.tableContextMenuBound = '1';
    document.addEventListener('click', () => closeTableContextMenu());
    document.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeTableContextMenu();
      }
    });
    window.addEventListener('resize', () => closeTableContextMenu());
    window.addEventListener('scroll', () => closeTableContextMenu(), true);
  }
}
