import { isSelectionInHtmlTable } from './html-table-view';
import { Editor, type JSONContent } from '@tiptap/core';
import Blockquote from '@tiptap/extension-blockquote';
import Image from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import Strike from '@tiptap/extension-strike';
import { Table } from '@tiptap/extension-table';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TableRow from '@tiptap/extension-table-row';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import { TextSelection } from '@tiptap/pm/state';
import { fixTables } from '@tiptap/pm/tables';
import StarterKit from '@tiptap/starter-kit';
import {
  convertSmartPasteToMarkdown,
  convertSmartPasteToTipTapTable,
  shouldTriggerSmartTablePaste,
} from '../src/utils/csv-converter';
import {
  handleListAutoContinue,
  handleListIndent,
  handleSmartUrlPaste,
  isOffsetInsideCodeFence,
  shiftHeadingLevels,
  toggleFormatting,
  toggleTaskList,
} from '../src/utils/editor-assist';
import { ListKeymap, shouldDelegateToTextPaste } from '../src/utils/list-keymap';
import { handleThemeUpdated } from '../src/utils/mermaid-theme';
import { navigateTable } from '../src/utils/table-formatter';
import { UndoGroupTracker, type UndoInputEvent } from '../src/utils/undo-grouping';
import { describeMessage, isWebviewOutboundMessage } from '../src/webviews/message-guards';
import type { EditorMode, EditorSelectionSnapshot } from '../src/webviews/messages';
import { copySelectionToClipboard, getSelectedClipboardPayload } from './clipboard';
import {
  bindCopyOpMenuItems,
  closeSelectionContextMenu,
  positionContextMenu,
  updateContextMenuCopyButtons,
} from './context-menu';
import {
  getRawLineNumbers,
  scheduleCursorStatusUpdate,
  updateRawLineNumbers,
} from './cursor-status';
import { SearchAndReplace } from './extensions/search-and-replace';
import {
  FindWidget,
  MarpSearchAdapter,
  RawSearchAdapter,
  TipTapSearchAdapter,
} from './find-widget';
import {
  attachImageDragDropHandlers,
  attachImageEditingHandlers,
  hideImagePopover,
  isImageLightboxOpen,
} from './image';
import {
  attachLinkInputHandlers,
  attachLinkNavigationHandlers,
  hideLinkInputBar,
  hideLinkPopover,
  showLinkInputBar,
} from './link';
import {
  applyPreviewTypography,
  getOrCreateNonceStyle,
  mermaidFitCallbacks,
} from './mermaid-runtime';
import {
  encodeRawForHost,
  extractEditableText,
  FrontmatterNode,
  HtmlBlockNode,
  HtmlTableExtension,
  MermaidAwareCodeBlock,
  plantUmlCallbacks,
  RawMarkdownNode,
  TipTapDoc,
} from './nodes';
import { attachOutlineHandlers, renderOutline, updateActiveOutlineFromPosition } from './outline';
import { attachSlashMenuHandlers, hideSlashMenu, updateSlashMenuFromSelection } from './slash-menu';
import {
  attachTableContextMenuHandlers,
  attachTableMenuHandlers,
  attachTablePipeAlignmentToggleHandler,
  closeTableContextMenu,
  closeTableMenuPanel,
  handleTableOperation,
  setLocalTablePipeAlignment,
  toggleSessionTablePipeAlignment,
  updateTableMenuButtonStyle,
  updateTableMenuState,
  updateTablePipeAlignmentUi,
} from './table';
import {
  checkTableLimitsFromEditor,
  emitVisualUpdatePayload,
  flushPendingVisualUpdate,
  getCurrentVisualSelectionSnapshot,
  postDocUpdate,
  sendPendingVisualUpdate,
  serializeDocForHost,
  visualUndoTracker,
} from './visual-sync';
import { getRawEditor, session, vscode } from './webview-context';

/** AD-004: Strike 既定 Mod-Shift-s は Save All と衝突するため無効化。 */
const StrikeWithoutShortcut = Strike.extend({
  addKeyboardShortcuts() {
    return {};
  },
});

/** AD-004: Blockquote 既定 Mod-Shift-b は Run Build Task と衝突するため無効化。 */
const BlockquoteWithoutShortcut = Blockquote.extend({
  addKeyboardShortcuts() {
    return {};
  },
});

/** Rich image extension with CSP-safe data-width and data-align attributes (AD-001). */
const RichImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      originalSrc: {
        default: null,
      },
      width: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute('width') || element.getAttribute('data-width') || null,
        renderHTML: (attributes: Record<string, unknown>) => {
          if (!attributes.width) {
            return {};
          }
          return {
            width: attributes.width,
            'data-width': attributes.width,
          };
        },
      },
      align: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute('align') || element.getAttribute('data-align') || null,
        renderHTML: (attributes: Record<string, unknown>) => {
          if (!attributes.align) {
            return {};
          }
          return {
            align: attributes.align,
            'data-align': attributes.align,
          };
        },
      },
    };
  },
});
const RAW_SYNC_DEBOUNCE_MS = 200;
const RAW_UPDATE_DEBOUNCE_MS = 250;
let suppressRawUpdate = false;
/** True after the first successful initEditor — ready must not force a second full init. */
let isEditorInitialized = false;
let rawSyncTimer: ReturnType<typeof setTimeout> | undefined;
let rawUpdateTimer: ReturnType<typeof setTimeout> | undefined;
const VISUAL_UPDATE_DEBOUNCE_MS = 120;
const rawUndoTracker = new UndoGroupTracker({ prefix: 'rug' });
let isRawComposing = false;
let pendingRawGroupId: string | undefined;
let pendingRawSelectionBefore: EditorSelectionSnapshot | undefined;
let lastCommittedRawSelection: EditorSelectionSnapshot | undefined;
let lastSyncedRawText = '';
let awaitingRawModeSync = false;
let rawEditedSinceModeSwitch = false;

function getEditorExtensions() {
  return [
    StarterKit.configure({
      codeBlock: false,
      // StarterKit 同梱の Strike / Blockquote はショートカット付きのため差し替え（AD-004）
      strike: false,
      blockquote: false,
      link: false,
      // 単一正本 MarkdownDocument 履歴に一本化するため TipTap 内蔵履歴を無効化（AD-022）
      undoRedo: false,
    }),
    StrikeWithoutShortcut,
    BlockquoteWithoutShortcut,
    Link.configure({ openOnClick: false }),
    Table.configure({ resizable: true }),
    TableRow,
    TableCell,
    TableHeader,
    TaskList,
    TaskItem.configure({ nested: true }),
    ListKeymap,
    MermaidAwareCodeBlock,
    RichImage.configure({ inline: true, allowBase64: false }),
    HtmlTableExtension,
    FrontmatterNode,
    HtmlBlockNode,
    RawMarkdownNode,
    SearchAndReplace,
  ];
}

function isRawFocused(): boolean {
  const raw = getRawEditor();
  return !!raw && document.activeElement === raw;
}

function syncRawTextFromHost(
  text: string,
  immediate = false,
  rawSelection?: { start: number; end: number },
): void {
  session.latestMarkdownText = text;
  session.rawLineEnding = text.includes('\r\n') ? '\r\n' : '\n';
  const normalized = text.replace(/\r\n/g, '\n');
  // Host 正本の full sync（変換・undo 等）は Raw フォーカス中でも反映する。
  if (isRawFocused() && !immediate) {
    return;
  }
  const apply = (): void => {
    const raw = getRawEditor();
    if (!raw || (!immediate && isRawFocused())) {
      return;
    }
    const targetStart = rawSelection
      ? Math.max(0, Math.min(rawSelection.start, normalized.length))
      : Math.min(raw.selectionStart, normalized.length);
    const targetEnd = rawSelection
      ? Math.max(0, Math.min(rawSelection.end, normalized.length))
      : Math.min(raw.selectionEnd, normalized.length);
    if (raw.value !== normalized || rawSelection) {
      suppressRawUpdate = true;
      raw.value = normalized;
      raw.setSelectionRange(targetStart, targetEnd);
      suppressRawUpdate = false;
    }
    lastSyncedRawText = normalized;
    lastCommittedRawSelection = {
      raw: { start: targetStart, end: targetEnd },
    };
    if (session.editorMode === 'raw') {
      updateRawLineNumbers();
      if (findWidget?.isOpen()) {
        updateFindWidgetAdapter('raw');
      }
    }
  };
  if (immediate) {
    if (rawSyncTimer) {
      clearTimeout(rawSyncTimer);
      rawSyncTimer = undefined;
    }
    apply();
    return;
  }
  if (rawSyncTimer) {
    clearTimeout(rawSyncTimer);
  }
  rawSyncTimer = setTimeout(apply, RAW_SYNC_DEBOUNCE_MS);
}

function getEditorRoot(): HTMLElement | null {
  return document.getElementById('editor');
}

function applyPreviewMarpHtml(html: string): void {
  const marpRoot = document.getElementById('preview-marp-root');
  const editorEl = getEditorRoot();
  session.previewSurface = 'marp';
  if (marpRoot) {
    const styleChunks: string[] = [];
    const htmlWithoutStyles = html.replace(
      /<style\b[^>]*>([\s\S]*?)<\/style>/gi,
      (_m, css: string) => {
        styleChunks.push(css);
        return '';
      },
    );
    const marpStyleEl = getOrCreateNonceStyle('preview-marp-style');
    marpStyleEl.textContent = styleChunks.join('\n');
    marpRoot.innerHTML = htmlWithoutStyles;
    marpRoot.classList.remove('hidden');
  }
  if (editorEl) {
    editorEl.classList.add('hidden');
  }
  updateFindWidgetAdapter(session.editorMode);
  updateActiveOutlineFromPosition();
}

function applyPreviewTipTap(): void {
  const marpRoot = document.getElementById('preview-marp-root');
  const editorEl = getEditorRoot();
  session.previewSurface = 'tiptap';
  document.getElementById('preview-marp-style')?.remove();
  if (marpRoot) {
    marpRoot.innerHTML = '';
    marpRoot.classList.add('hidden');
  }
  if (editorEl) {
    editorEl.classList.remove('hidden');
  }
  updateFindWidgetAdapter(session.editorMode);
}

/** Persist in-progress YAML front matter edits before leaving Visual (blur may not fire). */
function flushFrontmatterEditsBeforeModeLeave(): void {
  if (!session.editor?.view) {
    return;
  }
  session.editor.view.dom.querySelectorAll<HTMLElement>('.frontmatter-yaml').forEach((code) => {
    if (code.dataset.composing === '1') {
      return;
    }
    if (document.activeElement === code) {
      code.blur();
    }
  });
  const tr = session.editor.state.tr;
  let dirty = false;
  session.editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'frontmatter') {
      return;
    }
    const nodeDom = session.editor!.view.nodeDOM(pos);
    if (!(nodeDom instanceof HTMLElement)) {
      return;
    }
    const code = nodeDom.querySelector<HTMLElement>('.frontmatter-yaml');
    if (!code || code.dataset.composing === '1') {
      return;
    }
    const next = extractEditableText(code);
    const current = (node.attrs.text as string) ?? '';
    if (next !== current) {
      tr.setNodeMarkup(pos, undefined, { text: next });
      dirty = true;
    }
  });
  if (dirty) {
    session.editor.view.dispatch(tr);
  }
}

function resetUndoTrackingState(): void {
  visualUndoTracker.reset();
  rawUndoTracker.reset();
  session.nextVisualInputMeta = null;
  session.pendingVisualGroupId = undefined;
  session.pendingVisualSelectionBefore = undefined;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
}

function setModeUi(mode: EditorMode): void {
  const previousMode = session.editorMode;
  if (previousMode === 'markdown' && mode !== 'markdown') {
    session.isVisualComposing = false;
    flushFrontmatterEditsBeforeModeLeave();
    flushPendingVisualUpdate(true);
  }
  if (previousMode !== mode) {
    resetUndoTrackingState();
  }
  session.editorMode = mode;
  document.body.setAttribute('data-mode', mode);

  document.querySelectorAll('#mode-toolbar button[data-mode]').forEach((btn) => {
    const el = btn as HTMLElement;
    el.classList.toggle('active', el.getAttribute('data-mode') === mode);
  });

  const editorEl = getEditorRoot();
  const rawEl = getRawEditor();
  const formatToolbar = document.getElementById('toolbar');
  const marpRoot = document.getElementById('preview-marp-root');

  if (mode !== 'preview') {
    document.getElementById('preview-marp-style')?.remove();
    if (marpRoot) {
      marpRoot.innerHTML = '';
      marpRoot.classList.add('hidden');
    }
    session.previewSurface = 'tiptap';
  } else if (session.previewSurface === 'marp') {
    if (marpRoot) {
      marpRoot.classList.remove('hidden');
    }
  } else if (marpRoot) {
    marpRoot.innerHTML = '';
    marpRoot.classList.add('hidden');
  }

  if (editorEl) {
    const hideEditor = mode === 'raw' || (mode === 'preview' && session.previewSurface === 'marp');
    editorEl.classList.toggle('hidden', hideEditor);
    editorEl.setAttribute('aria-readonly', String(mode === 'preview'));
  }
  if (rawEl) {
    rawEl.classList.toggle('hidden', mode !== 'raw');
  }
  const rawContainer = document.getElementById('raw-editor-container');
  if (rawContainer) {
    rawContainer.classList.toggle('hidden', mode !== 'raw');
  }
  if (formatToolbar) {
    // Format toolbar only for Markdown WYSIWYG (and hidden when file RO).
    formatToolbar.classList.toggle('hidden', mode !== 'markdown');
  }
  if (mode !== 'markdown' || session.readonly) {
    hideLinkInputBar();
    closeTableContextMenu();
    hideLinkPopover();
    hideSlashMenu();
    hideImagePopover();
    closeTableMenuPanel();
    closeSelectionContextMenu();
  }

  const canEdit = !session.readonly && (mode === 'markdown' || mode === 'raw');
  // emitUpdate=false — UI-only; must not post Host update / dirty on open or mode switch.
  session.editor?.setEditable(mode === 'markdown' && canEdit, false);
  if (mode === 'preview') {
    session.editor?.commands.blur();
  }
  session.editor?.view?.dom.querySelectorAll<HTMLElement>('.frontmatter-yaml').forEach((code) => {
    code.contentEditable = !session.readonly && mode === 'markdown' ? 'true' : 'false';
  });
  session.editor?.view?.dom
    .querySelectorAll<HTMLElement>('.html-table-block:not(.html-table-readonly) .html-table-text')
    .forEach((text) => {
      text.contentEditable = !session.readonly && mode === 'markdown' ? 'true' : 'false';
    });
  if (rawEl) {
    rawEl.readOnly = !canEdit || mode !== 'raw';
  }

  if (mode === 'markdown' || (mode === 'preview' && session.previewSurface === 'tiptap')) {
    requestAnimationFrame(() => {
      for (const fit of mermaidFitCallbacks) {
        fit();
      }
    });
  }

  updateFindWidgetAdapter(mode);
  updateTablePipeAlignmentUi();
}

let findWidget: FindWidget | undefined;
let rawSearchAdapter: RawSearchAdapter | null = null;
let tipTapSearchAdapter: TipTapSearchAdapter | null = null;
let marpSearchAdapter: MarpSearchAdapter | null = null;

function getFindWidget(): FindWidget {
  if (!findWidget) {
    findWidget = new FindWidget();
    findWidget.onClose = () => {
      if (session.editorMode === 'markdown') {
        session.editor?.commands.focus();
      } else if (session.editorMode === 'raw') {
        getRawEditor()?.focus();
      }
    };
    findWidget.onMutate = () => {
      if (session.editorMode === 'markdown') {
        postDocUpdate();
      } else if (session.editorMode === 'raw') {
        pendingRawGroupId = rawUndoTracker.nextGroupId({
          kind: 'command',
          timestamp: Date.now(),
        });
        flushPendingRawUpdate(true);
      }
    };
  }
  return findWidget;
}

function updateFindWidgetAdapter(mode: EditorMode): void {
  const fw = getFindWidget();
  fw.setContext(mode, session.readonly);
  if (mode === 'raw') {
    const raw = getRawEditor();
    if (raw) {
      if (!rawSearchAdapter) {
        rawSearchAdapter = new RawSearchAdapter(raw);
      }
      fw.setAdapter(rawSearchAdapter);
    } else {
      fw.setAdapter(null);
    }
  } else if (mode === 'preview' && session.previewSurface === 'marp') {
    const marpRoot = document.getElementById('preview-marp-root');
    if (marpRoot) {
      if (!marpSearchAdapter) {
        marpSearchAdapter = new MarpSearchAdapter(marpRoot);
      }
      fw.setAdapter(marpSearchAdapter);
    } else {
      fw.setAdapter(null);
    }
  } else {
    if (session.editor) {
      if (!tipTapSearchAdapter) {
        tipTapSearchAdapter = new TipTapSearchAdapter(session.editor);
      }
      fw.setAdapter(tipTapSearchAdapter);
    } else {
      fw.setAdapter(null);
    }
  }
}

function getSelectedText(): string {
  if (session.editorMode === 'markdown' && session.editor) {
    const { from, to } = session.editor.state.selection;
    if (from !== to) {
      return session.editor.state.doc.textBetween(from, to, ' ');
    }
  } else if (session.editorMode === 'raw') {
    const raw = getRawEditor();
    if (raw && raw.selectionStart !== raw.selectionEnd) {
      return raw.value.substring(raw.selectionStart, raw.selectionEnd);
    }
  } else {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      return sel.toString();
    }
  }
  return '';
}

const FIND_SHORTCUT_EXCLUDE_SELECTOR =
  '#link-input-bar input, #image-popover input, .html-table-part-editor textarea';

function isShortcutInEditorScope(event: KeyboardEvent): boolean {
  if (isImageLightboxOpen()) {
    return false;
  }
  const targetEl =
    event.target instanceof Element
      ? event.target
      : event.target instanceof Node
        ? event.target.parentElement
        : null;
  if (targetEl?.closest(FIND_SHORTCUT_EXCLUDE_SELECTOR)) {
    return false;
  }
  return true;
}

function attachClipboardShortcuts(): void {
  if (document.body.dataset.clipboardShortcutsBound === '1') {
    return;
  }
  document.body.dataset.clipboardShortcutsBound = '1';

  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.repeat) {
      return;
    }
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    const isMod = event.ctrlKey || event.metaKey;
    const isKeyC = event.key.toLowerCase() === 'c' || event.code === 'KeyC';
    if (!isMod || event.altKey || event.shiftKey || !isKeyC) {
      return;
    }
    const payload = getSelectedClipboardPayload();
    if (!payload) {
      return;
    }
    event.preventDefault();
    void copySelectionToClipboard(false, payload);
  });

  const selectionMenu = document.getElementById('selection-context-menu');
  if (selectionMenu && selectionMenu.dataset.bound !== '1') {
    selectionMenu.dataset.bound = '1';
    selectionMenu.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
    bindCopyOpMenuItems(selectionMenu, closeSelectionContextMenu);
  }

  document.addEventListener('contextmenu', (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      !session.readonly &&
      session.editorMode === 'markdown' &&
      session.editor &&
      target?.closest('td, th')
    ) {
      return;
    }
    const payload = getSelectedClipboardPayload();
    if (!payload) {
      closeSelectionContextMenu();
      return;
    }
    if (!selectionMenu) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    closeTableContextMenu();
    session.pendingContextMenuPayload = payload;
    updateContextMenuCopyButtons(selectionMenu, true);
    positionContextMenu(selectionMenu, event.clientX, event.clientY, 72);
  });

  document.addEventListener('click', () => closeSelectionContextMenu());
  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      closeSelectionContextMenu();
    }
  });
  window.addEventListener('resize', () => closeSelectionContextMenu());
  window.addEventListener('scroll', () => closeSelectionContextMenu(), true);
}

function attachFindWidgetShortcuts(): void {
  if (document.body.dataset.findShortcutsBound === '1') {
    return;
  }
  document.body.dataset.findShortcutsBound = '1';

  document.addEventListener('keydown', (event: KeyboardEvent) => {
    const isMod = event.ctrlKey || event.metaKey;
    const isKeyF = event.key.toLowerCase() === 'f' || event.code === 'KeyF';
    const isOptCmdF = event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && isKeyF;
    const isFind = isMod && !event.altKey && !event.shiftKey && isKeyF;
    const isReplace =
      (isMod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'h') || isOptCmdF;

    if (isReplace) {
      if (!isShortcutInEditorScope(event)) {
        return;
      }
      event.preventDefault();
      updateFindWidgetAdapter(session.editorMode);
      const initialQuery = getSelectedText();
      getFindWidget().open({ showReplace: true, initialQuery });
    } else if (isFind) {
      if (!isShortcutInEditorScope(event)) {
        return;
      }
      event.preventDefault();
      updateFindWidgetAdapter(session.editorMode);
      const initialQuery = getSelectedText();
      getFindWidget().open({ initialQuery });
    } else if (event.key === 'Escape') {
      if (isImageLightboxOpen()) {
        return;
      }
      if (findWidget?.isOpen()) {
        event.preventDefault();
        findWidget.close();
        if (session.editorMode === 'markdown') {
          session.editor?.commands.focus();
        } else if (session.editorMode === 'raw') {
          getRawEditor()?.focus();
        }
      }
    }
  });
}

const FIND_WIDGET_FIELD_SELECTOR = '#find-widget input, #find-widget textarea';
const OUTLINE_PANEL_FIELD_SELECTOR = '#outline-panel input, #outline-panel textarea';
const UNDO_REDO_EXCLUDE_SELECTOR = `#find-widget input, ${FIND_SHORTCUT_EXCLUDE_SELECTOR}`;

function isUndoRedoInEditorScope(event: KeyboardEvent): boolean {
  const targetEl = event.target instanceof Element ? event.target : null;
  if (targetEl?.closest(UNDO_REDO_EXCLUDE_SELECTOR)) {
    return false;
  }
  if (targetEl?.closest('#editor, #raw-editor')) {
    return true;
  }
  const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
  if (activeEl?.closest(UNDO_REDO_EXCLUDE_SELECTOR)) {
    return false;
  }
  if (activeEl?.closest('#editor, #raw-editor')) {
    return true;
  }
  return !targetEl || targetEl === document.body || targetEl === document.documentElement;
}

function attachUndoRedoShortcuts(): void {
  if (document.body.dataset.undoRedoShortcutsBound === '1') {
    return;
  }
  document.body.dataset.undoRedoShortcutsBound = '1';

  document.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (session.readonly || session.editorMode === 'preview' || event.altKey) {
        return;
      }
      const isMod = event.ctrlKey || event.metaKey;
      if (!isMod) {
        return;
      }
      const lower = event.key.toLowerCase();
      const isRedo = (lower === 'z' && event.shiftKey) || (lower === 'y' && !event.shiftKey);
      const isUndo = lower === 'z' && !event.shiftKey;
      if (!isUndo && !isRedo) {
        return;
      }
      if (!isUndoRedoInEditorScope(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (session.editorMode === 'markdown') {
        session.isVisualComposing = false;
        flushFrontmatterEditsBeforeModeLeave();
        flushPendingVisualUpdate(true);
      } else if (session.editorMode === 'raw') {
        isRawComposing = false;
        flushPendingRawUpdate(true);
      }
      resetUndoTrackingState();
      vscode.postMessage({ type: isRedo ? 'requestRedo' : 'requestUndo' });
    },
    true,
  );
}

/** Flush pending Raw debounce before leaving Raw, saving, or performing undo/redo. */
function flushPendingRawUpdate(forceCheckUnsynced = false): void {
  const hadTimer = !!rawUpdateTimer;
  if (rawUpdateTimer) {
    clearTimeout(rawUpdateTimer);
    rawUpdateTimer = undefined;
  }
  if (!hadTimer && !forceCheckUnsynced) {
    return;
  }
  if (session.readonly) {
    pendingRawGroupId = undefined;
    pendingRawSelectionBefore = undefined;
    return;
  }
  const raw = getRawEditor();
  if (!raw) {
    pendingRawGroupId = undefined;
    pendingRawSelectionBefore = undefined;
    return;
  }
  if (raw.value === lastSyncedRawText) {
    pendingRawGroupId = undefined;
    pendingRawSelectionBefore = undefined;
    return;
  }
  const undoGroupId =
    pendingRawGroupId ?? rawUndoTracker.nextGroupId({ kind: 'command', timestamp: Date.now() });
  const selectionBefore = pendingRawSelectionBefore ?? lastCommittedRawSelection;
  const selectionAfter: EditorSelectionSnapshot = {
    raw: { start: raw.selectionStart, end: raw.selectionEnd },
  };
  lastSyncedRawText = raw.value;
  lastCommittedRawSelection = selectionAfter;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
  // Host accepts late updateRaw when !readonly (even if UI already left Raw).
  vscode.postMessage({
    type: 'updateRaw',
    markdown: encodeRawForHost(raw.value),
    epoch: session.updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
}

/** Flush active editor edits (Raw or Visual) before save/blur/visibility change. */
function flushActiveEditorEdits(resetComposing = false): void {
  if (session.readonly) {
    return;
  }
  if (session.editorMode === 'raw') {
    if (resetComposing) {
      isRawComposing = false;
    }
    if (!isRawComposing) {
      flushPendingRawUpdate(true);
    }
  } else if (session.editorMode === 'markdown') {
    if (resetComposing) {
      session.isVisualComposing = false;
    }
    if (!session.isVisualComposing) {
      flushFrontmatterEditsBeforeModeLeave();
      flushPendingVisualUpdate(true);
    }
  }
}

function resolveUndoInputMeta(
  event: InputEvent,
  selectionReplaced: boolean,
  ignoreHistory: boolean,
): UndoInputEvent | null {
  const timestamp = Date.now();
  const inputType = event.inputType || '';
  if (
    inputType === 'deleteContentBackward' ||
    inputType === 'deleteWordBackward' ||
    inputType === 'deleteSoftLineBackward' ||
    inputType === 'deleteHardLineBackward'
  ) {
    return { kind: 'deleteBackward', timestamp, selectionReplaced };
  }
  if (
    inputType === 'deleteContentForward' ||
    inputType === 'deleteWordForward' ||
    inputType === 'deleteSoftLineForward' ||
    inputType === 'deleteHardLineForward'
  ) {
    return { kind: 'deleteForward', timestamp, selectionReplaced };
  }
  if (inputType === 'insertParagraph' || inputType === 'insertLineBreak') {
    return { kind: 'insertLineBreak', timestamp, selectionReplaced };
  }
  if (inputType === 'insertText') {
    return {
      kind: 'insertText',
      insertedText: typeof event.data === 'string' ? event.data : '',
      timestamp,
      selectionReplaced,
    };
  }
  if (ignoreHistory && inputType.startsWith('history')) {
    return null;
  }
  return { kind: 'command', timestamp, selectionReplaced };
}

function inferRawInputMetaFromDiff(prev: string, next: string): UndoInputEvent {
  const timestamp = Date.now();
  if (next.length === prev.length + 1) {
    let prefix = 0;
    while (prefix < prev.length && prev[prefix] === next[prefix]) {
      prefix += 1;
    }
    const inserted = next[prefix] ?? '';
    if (prev.slice(prefix) === next.slice(prefix + 1)) {
      if (inserted === '\n' || inserted === '\r') {
        return { kind: 'insertLineBreak', timestamp };
      }
      return { kind: 'insertText', insertedText: inserted, timestamp };
    }
  }
  if (next.length + 1 === prev.length) {
    let prefix = 0;
    while (prefix < next.length && prev[prefix] === next[prefix]) {
      prefix += 1;
    }
    if (prev.slice(prefix + 1) === next.slice(prefix)) {
      return { kind: 'deleteBackward', timestamp };
    }
  }
  return { kind: 'command', timestamp };
}

function attachVisualInputHandlers(): void {
  const editorEl = getEditorRoot();
  if (!editorEl || editorEl.dataset.undoInputBound === '1') {
    return;
  }
  editorEl.dataset.undoInputBound = '1';

  editorEl.addEventListener(
    'compositionstart',
    () => {
      if (session.readonly || session.editorMode !== 'markdown') {
        return;
      }
      flushPendingVisualUpdate();
      session.isVisualComposing = true;
      hideSlashMenu();
      session.pendingVisualSelectionBefore =
        getCurrentVisualSelectionSnapshot() ?? session.lastCommittedVisualSelection;
    },
    true,
  );

  editorEl.addEventListener(
    'compositionend',
    () => {
      if (session.readonly || session.editorMode !== 'markdown') {
        session.isVisualComposing = false;
        return;
      }
      session.isVisualComposing = false;
      const meta: UndoInputEvent = {
        kind: 'compositionConfirm',
        timestamp: Date.now(),
      };
      session.nextVisualInputMeta = meta;
      session.pendingVisualGroupId = visualUndoTracker.nextGroupId(meta);
      // ProseMirror schedules endComposition after 20ms; flush after it settles.
      setTimeout(() => {
        if (
          !session.isVisualComposing &&
          session.editor &&
          !session.readonly &&
          session.editorMode === 'markdown'
        ) {
          if (session.visualUpdateTimer) {
            clearTimeout(session.visualUpdateTimer);
            session.visualUpdateTimer = undefined;
          }
          sendPendingVisualUpdate(false);
        }
      }, 30);
    },
    true,
  );

  editorEl.addEventListener('focusout', (event: FocusEvent) => {
    if (session.readonly || session.editorMode !== 'markdown') {
      return;
    }
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && editorEl.contains(nextTarget)) {
      return;
    }
    session.isVisualComposing = false;
    flushFrontmatterEditsBeforeModeLeave();
    flushPendingVisualUpdate(true);
  });

  editorEl.addEventListener(
    'beforeinput',
    (event: Event) => {
      if (
        !session.editor ||
        session.readonly ||
        session.editorMode !== 'markdown' ||
        session.isVisualComposing
      ) {
        return;
      }
      const ie = event as InputEvent;
      if (ie.isComposing) {
        return;
      }
      const meta = resolveUndoInputMeta(ie, !session.editor.state.selection.empty, true);
      if (!meta) {
        return;
      }
      const nextGroupId = visualUndoTracker.nextGroupId(meta);
      if (
        session.visualUpdateTimer &&
        session.pendingVisualGroupId &&
        nextGroupId !== session.pendingVisualGroupId
      ) {
        flushPendingVisualUpdate();
      }
      if (!session.pendingVisualGroupId) {
        session.pendingVisualSelectionBefore =
          getCurrentVisualSelectionSnapshot() ?? session.lastCommittedVisualSelection;
      }
      session.pendingVisualGroupId = nextGroupId;
      session.nextVisualInputMeta = meta;
    },
    true,
  );
}

// --- Image Rich Editing (Popover, Lightbox, Drag & Drop) ---
let pendingInitialDoc: TipTapDoc | undefined;
let commonHandlersAttached = false;

function attachCommonHandlers(): void {
  if (commonHandlersAttached) {
    return;
  }
  commonHandlersAttached = true;
  attachModeToolbarHandlers();
  attachRawEditorHandlers();
  attachPreviewGuard();
  attachImageEditingHandlers();
  attachImageDragDropHandlers();
  document.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        // Do not preventDefault — VS Code must still perform Save.
        flushActiveEditorEdits(true);
      }
    },
    true,
  );
  window.addEventListener('blur', () => {
    flushActiveEditorEdits(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushActiveEditorEdits(true);
    }
  });
  window.addEventListener('resize', () => {
    hideImagePopover();
    hideLinkPopover();
    hideSlashMenu();
  });
  document.getElementById('editor')?.addEventListener(
    'scroll',
    () => {
      hideImagePopover();
      hideLinkPopover();
      hideSlashMenu();
    },
    { passive: true },
  );
  attachPasteHandler();
}

function ensureTipTapInitialized(): void {
  if (isEditorInitialized && session.editor) {
    return;
  }
  if (!pendingInitialDoc) {
    return;
  }
  initEditor(pendingInitialDoc);
}

function applyMode(mode: EditorMode, notifyHost: boolean): void {
  const previousMode = session.editorMode;
  if (previousMode === 'raw' && mode !== 'raw') {
    isRawComposing = false;
    awaitingRawModeSync = false;
    rawEditedSinceModeSwitch = false;
    flushPendingRawUpdate(true);
  }
  if ((mode === 'markdown' || mode === 'preview') && (!isEditorInitialized || !session.editor)) {
    ensureTipTapInitialized();
  }
  setModeUi(mode);
  if (mode === 'raw') {
    const enteringRawFromOtherMode = notifyHost && previousMode !== 'raw';
    if (enteringRawFromOtherMode) {
      awaitingRawModeSync = true;
      rawEditedSinceModeSwitch = false;
    }
    const skipOverwrite = !notifyHost && previousMode === 'raw' && rawEditedSinceModeSwitch;
    if (!skipOverwrite) {
      syncRawTextFromHost(session.latestMarkdownText, true);
    }
  }
  if (notifyHost) {
    vscode.postMessage({ type: 'setMode', editorMode: mode });
  }
  scheduleCursorStatusUpdate(true);
  renderOutline();
}

function initEditor(initialDoc: TipTapDoc): void {
  // Guard against double init without destroy (ready + duplicate init).
  tipTapSearchAdapter?.destroy();
  tipTapSearchAdapter = null;
  if (session.editor) {
    session.editor.destroy();
    session.editor = undefined;
  }

  session.suppressUpdate = true;
  try {
    const content = initialDoc as JSONContent;

    session.editor = new Editor({
      element: document.getElementById('editor')!,
      extensions: getEditorExtensions(),
      content,
      editable: !session.readonly && session.editorMode === 'markdown',
      onUpdate: ({ editor: ed }) => {
        if (
          session.suppressUpdate ||
          session.gfmConvertPending ||
          session.readonly ||
          session.editorMode !== 'markdown' ||
          session.isVisualComposing
        ) {
          return;
        }
        updateSlashMenuFromSelection();
        if (!session.pendingVisualGroupId) {
          const meta = session.nextVisualInputMeta ?? {
            kind: 'command',
            timestamp: Date.now(),
          };
          session.nextVisualInputMeta = null;
          session.pendingVisualSelectionBefore = session.lastCommittedVisualSelection;
          session.pendingVisualGroupId = visualUndoTracker.nextGroupId(meta);
        }
        if (session.visualUpdateTimer) {
          clearTimeout(session.visualUpdateTimer);
        }
        session.visualUpdateTimer = setTimeout(() => {
          session.visualUpdateTimer = undefined;
          if (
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
          const json = ed.getJSON();
          const docJson = serializeDocForHost(json);
          if (docJson === session.lastSyncedDocJsonStr) {
            session.pendingVisualGroupId = undefined;
            session.pendingVisualSelectionBefore = undefined;
            session.nextVisualInputMeta = null;
            return;
          }
          emitVisualUpdatePayload(docJson, false);
          checkTableLimitsFromEditor(ed, json);
        }, VISUAL_UPDATE_DEBOUNCE_MS);
      },
    });

    const fixTr = fixTables(session.editor.state);
    if (fixTr) {
      session.editor.view.dispatch(fixTr);
    }

    session.lastSyncedDocJsonStr = serializeDocForHost(session.editor.getJSON());
    session.lastCommittedVisualSelection = getCurrentVisualSelectionSnapshot();
    isEditorInitialized = true;
    (window as unknown as Record<string, unknown>).__mdWysiwygEditor = session.editor;
    attachToolbarHandlers();
    attachLinkInputHandlers();
    attachVisualInputHandlers();
    attachTableMenuHandlers();
    attachTableContextMenuHandlers();
    updateFormatToolbarPressedState();
    session.editor.on('selectionUpdate', ({ transaction }) => {
      scheduleCursorStatusUpdate();
      updateSlashMenuFromSelection();
      const tablePanel = document.getElementById('table-menu-panel');
      if (tablePanel && !tablePanel.classList.contains('hidden')) {
        updateTableMenuState();
      }
      if (
        !transaction.docChanged &&
        !session.suppressUpdate &&
        !session.isVisualComposing &&
        !session.pendingVisualGroupId &&
        session.editorMode === 'markdown'
      ) {
        const cur = getCurrentVisualSelectionSnapshot();
        if (
          cur?.visual &&
          session.lastCommittedVisualSelection?.visual &&
          (cur.visual.anchor !== session.lastCommittedVisualSelection.visual.anchor ||
            cur.visual.head !== session.lastCommittedVisualSelection.visual.head)
        ) {
          visualUndoTracker.notifyCursorMove();
          session.lastCommittedVisualSelection = cur;
        }
      }
    });
    session.editor.on('transaction', ({ transaction }) => {
      if (transaction.selectionSet || transaction.docChanged || transaction.storedMarksSet) {
        updateFormatToolbarPressedState();
      }
    });
    attachPasteHandler();
    updateTableMenuButtonStyle();
    setModeUi(session.editorMode);
  } finally {
    session.suppressUpdate = false;
  }
}

function applyExternalDoc(
  doc: TipTapDoc,
  options?: {
    force?: boolean;
    selection?: EditorSelectionSnapshot;
    isUndoRedo?: boolean;
  },
): void {
  if (!session.editor) {
    return;
  }
  // TC-067: skip re-apply during active Markdown typing unless Host pushes full docJson.
  if (session.editorMode === 'markdown' && session.editor.isFocused && !options?.force) {
    return;
  }
  if (session.visualUpdateTimer) {
    clearTimeout(session.visualUpdateTimer);
    session.visualUpdateTimer = undefined;
  }
  hideSlashMenu();
  session.pendingVisualGroupId = undefined;
  session.pendingVisualSelectionBefore = undefined;
  session.nextVisualInputMeta = null;
  visualUndoTracker.reset();

  session.suppressUpdate = true;
  try {
    const prepared = doc as JSONContent;
    let appliedDiff = false;
    const applyClampedSelection = (
      tr: NonNullable<typeof session.editor>['state']['tr'],
      visSel: { anchor: number; head: number },
    ): NonNullable<typeof session.editor>['state']['tr'] => {
      const maxPos = tr.doc.content.size;
      const anchor = Math.max(0, Math.min(visSel.anchor, maxPos));
      const head = Math.max(0, Math.min(visSel.head, maxPos));
      try {
        return tr.setSelection(TextSelection.create(tr.doc, anchor, head));
      } catch {
        try {
          return tr.setSelection(TextSelection.near(tr.doc.resolve(head)));
        } catch {
          return tr;
        }
      }
    };

    try {
      const newPmDoc = session.editor.schema.nodeFromJSON(prepared);
      const oldDoc = session.editor.state.doc;
      const diffStart = oldDoc.content.findDiffStart(newPmDoc.content);
      let tr = session.editor.state.tr;
      if (diffStart !== null) {
        const diffEnd = oldDoc.content.findDiffEnd(newPmDoc.content);
        if (diffEnd) {
          const endA = Math.max(diffStart, diffEnd.a);
          const endB = Math.max(diffStart, diffEnd.b);
          tr = tr.replace(diffStart, endA, newPmDoc.slice(diffStart, endB));
        } else {
          tr = tr.replaceWith(0, oldDoc.content.size, newPmDoc.content);
        }
      }
      const visSel = options?.selection?.visual;
      if (visSel) {
        tr = applyClampedSelection(tr, visSel);
      }
      if (tr.docChanged || tr.selectionSet) {
        session.editor.view.dispatch(tr.scrollIntoView());
      }
      appliedDiff = true;
    } catch {
      appliedDiff = false;
    }

    if (!appliedDiff) {
      session.editor.commands.setContent(prepared);
      const visSel = options?.selection?.visual;
      if (visSel) {
        const tr = applyClampedSelection(session.editor.state.tr, visSel);
        if (tr.selectionSet) {
          session.editor.view.dispatch(tr.scrollIntoView());
        }
      }
    }

    const fixTr = fixTables(session.editor.state);
    if (fixTr) {
      session.editor.view.dispatch(fixTr);
    }

    session.lastSyncedDocJsonStr = serializeDocForHost(session.editor.getJSON());
    session.lastCommittedVisualSelection = getCurrentVisualSelectionSnapshot();
    updateTableMenuState();
    if (options?.isUndoRedo && session.editorMode === 'markdown') {
      try {
        session.editor.view.focus();
      } catch {
        // Ignore focus error in non-interactive DOM environments
      }
    }
  } finally {
    session.suppressUpdate = false;
  }

  if (
    session.editorMode === 'markdown' ||
    (session.editorMode === 'preview' && session.previewSurface === 'tiptap')
  ) {
    requestAnimationFrame(() => {
      for (const fit of mermaidFitCallbacks) {
        fit();
      }
    });
  }
}

const NON_MUTATING_PREVIEW_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Tab',
  'Escape',
  'Shift',
  'Control',
  'Alt',
  'Meta',
]);

/** Block keyboard/paste/drop edits while Preview is active (strict RO). Scroll, selection copy, and navigation are allowed. */
function attachPreviewGuard(): void {
  const editorEl = getEditorRoot();
  if (!editorEl || editorEl.dataset.previewGuard === '1') {
    return;
  }
  editorEl.dataset.previewGuard = '1';

  const blockWhenPreview = (event: Event): void => {
    if (session.editorMode !== 'preview') {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  editorEl.addEventListener(
    'keydown',
    (event) => {
      if (session.editorMode !== 'preview') {
        return;
      }
      if (NON_MUTATING_PREVIEW_KEYS.has(event.key)) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (
          lower === 'c' ||
          event.code === 'KeyC' ||
          lower === 'a' ||
          event.code === 'KeyA' ||
          lower === 'f' ||
          event.code === 'KeyF'
        ) {
          return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  editorEl.addEventListener('beforeinput', blockWhenPreview, true);
  editorEl.addEventListener('paste', blockWhenPreview, true);
  editorEl.addEventListener('drop', blockWhenPreview, true);
}

function attachModeToolbarHandlers(): void {
  document.querySelectorAll('#mode-toolbar button[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-mode') as EditorMode | null;
      if (!mode || mode === session.editorMode) {
        return;
      }
      // Mode switch alone — no content mutation; Host does not write disk.
      applyMode(mode, true);
    });
  });
  attachNativePreviewHandler();
  attachOutlineHandlers();
  attachTablePipeAlignmentToggleHandler();
  attachLinkNavigationHandlers();
  attachSlashMenuHandlers();
}

function attachTablePipeAlignmentShortcut(): void {
  if (document.body.dataset.tablePipeAlignmentShortcutBound === '1') {
    return;
  }
  document.body.dataset.tablePipeAlignmentShortcutBound = '1';

  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.repeat) {
      return;
    }
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    if (session.readonly || session.editorMode !== 'raw') {
      return;
    }
    const isKeyT = event.code === 'KeyT' || event.key === 't' || event.key === 'T';
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || !isKeyT) {
      return;
    }
    if (!isShortcutInEditorScope(event)) {
      return;
    }
    const targetEl =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null;
    if (targetEl?.closest(FIND_WIDGET_FIELD_SELECTOR)) {
      return;
    }
    event.preventDefault();
    toggleSessionTablePipeAlignment();
  });
}

function shiftVisualHeadings(delta: -1 | 1): void {
  if (!session.editor || session.readonly || session.editorMode !== 'markdown') {
    return;
  }
  const { state } = session.editor;
  const { from, to } = state.selection;
  const tr = state.tr;
  let changed = false;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === 'heading') {
      const current = Number(node.attrs.level ?? 1);
      const next = Math.min(6, Math.max(1, current + delta));
      if (next !== current) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, level: next });
        changed = true;
      }
      return false;
    }
    return true;
  });
  if (changed) {
    flushPendingVisualUpdate();
    session.nextVisualInputMeta = { kind: 'command', timestamp: Date.now() };
    session.editor.view.dispatch(tr);
    updateFormatToolbarPressedState();
  }
}

function attachHeadingShiftShortcuts(): void {
  if (document.body.dataset.headingShiftShortcutBound === '1') {
    return;
  }
  document.body.dataset.headingShiftShortcutBound = '1';

  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.repeat || event.isComposing || event.keyCode === 229) {
      return;
    }
    if (session.readonly || session.editorMode === 'preview') {
      return;
    }
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) {
      return;
    }
    if (event.code !== 'BracketLeft' && event.code !== 'BracketRight') {
      return;
    }
    if (!isShortcutInEditorScope(event)) {
      return;
    }
    const targetEl =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null;
    if (targetEl?.closest(`${FIND_WIDGET_FIELD_SELECTOR}, ${OUTLINE_PANEL_FIELD_SELECTOR}`)) {
      return;
    }
    const delta: -1 | 1 = event.code === 'BracketLeft' ? -1 : 1;
    event.preventDefault();
    if (session.editorMode === 'raw') {
      const raw = getRawEditor();
      if (!raw) {
        return;
      }
      const res = shiftHeadingLevels(raw.value, raw.selectionStart, raw.selectionEnd, delta);
      if (res.changed) {
        applyRawTextChange(res.updatedText, res.newSelectionStart, res.newSelectionEnd);
      }
      return;
    }
    shiftVisualHeadings(delta);
  });
}

/** Non-mode Default Preview — must not call applyMode / change editorMode. */
function attachNativePreviewHandler(): void {
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="native-preview"]',
  ) as HTMLElement | null;
  if (!btn || btn.dataset.bound === '1') {
    return;
  }
  btn.dataset.bound = '1';
  btn.addEventListener('click', () => {
    vscode.postMessage({ type: 'openNativePreview' });
  });
}

function applyRawTextChange(
  updatedText: string,
  newCursorStart: number,
  newCursorEnd: number,
): void {
  const raw = getRawEditor();
  if (!raw) {
    return;
  }
  flushPendingRawUpdate();
  const selectionBefore: EditorSelectionSnapshot = {
    raw: { start: raw.selectionStart, end: raw.selectionEnd },
  };
  const selectionAfter: EditorSelectionSnapshot = {
    raw: { start: newCursorStart, end: newCursorEnd },
  };
  const undoGroupId = rawUndoTracker.nextGroupId({
    kind: 'command',
    timestamp: Date.now(),
  });
  suppressRawUpdate = true;
  raw.value = updatedText;
  raw.setSelectionRange(newCursorStart, newCursorEnd);
  // Notify RawSearchAdapter listener without triggering another updateRaw echo.
  raw.dispatchEvent(new Event('input'));
  suppressRawUpdate = false;
  rawEditedSinceModeSwitch = true;
  awaitingRawModeSync = false;
  lastSyncedRawText = updatedText;
  lastCommittedRawSelection = selectionAfter;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
  vscode.postMessage({
    type: 'updateRaw',
    markdown: encodeRawForHost(updatedText),
    epoch: session.updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
  updateRawLineNumbers();
  scheduleCursorStatusUpdate();
  renderOutline();
}

function attachRawEditorHandlers(): void {
  const raw = getRawEditor();
  if (!raw || raw.dataset.bound === '1') {
    return;
  }
  raw.dataset.bound = '1';

  const sendRawUpdateNow = (): void => {
    if (suppressRawUpdate || session.readonly || session.editorMode !== 'raw' || isRawComposing) {
      return;
    }
    flushPendingRawUpdate(true);
  };

  const triggerRawUpdate = (immediate = false): void => {
    if (suppressRawUpdate || session.readonly || session.editorMode !== 'raw' || isRawComposing) {
      return;
    }
    if (rawUpdateTimer) {
      clearTimeout(rawUpdateTimer);
      rawUpdateTimer = undefined;
    }
    if (immediate) {
      sendRawUpdateNow();
    } else {
      rawUpdateTimer = setTimeout(() => {
        rawUpdateTimer = undefined;
        sendRawUpdateNow();
      }, RAW_UPDATE_DEBOUNCE_MS);
    }
  };

  const trackRawCursorMove = (): void => {
    if (session.readonly || session.editorMode !== 'raw' || isRawComposing || rawUpdateTimer) {
      return;
    }
    const curStart = raw.selectionStart;
    const curEnd = raw.selectionEnd;
    const prev = lastCommittedRawSelection?.raw;
    if (!prev || prev.start !== curStart || prev.end !== curEnd) {
      rawUndoTracker.notifyCursorMove();
      lastCommittedRawSelection = { raw: { start: curStart, end: curEnd } };
    }
  };

  raw.addEventListener('mouseup', trackRawCursorMove);
  raw.addEventListener('select', trackRawCursorMove);
  raw.addEventListener('focus', () => {
    if (!rawUpdateTimer) {
      lastCommittedRawSelection = {
        raw: { start: raw.selectionStart, end: raw.selectionEnd },
      };
    }
  });
  raw.addEventListener('keyup', (e: KeyboardEvent) => {
    if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'Home' ||
      e.key === 'End' ||
      e.key === 'PageUp' ||
      e.key === 'PageDown'
    ) {
      trackRawCursorMove();
    }
  });

  raw.addEventListener('blur', () => {
    if (session.readonly || session.editorMode !== 'raw') {
      isRawComposing = false;
      return;
    }
    isRawComposing = false;
    flushPendingRawUpdate(true);
  });

  raw.addEventListener('compositionstart', () => {
    if (session.readonly || session.editorMode !== 'raw') {
      return;
    }
    flushPendingRawUpdate();
    isRawComposing = true;
    pendingRawSelectionBefore = {
      raw: { start: raw.selectionStart, end: raw.selectionEnd },
    };
  });

  raw.addEventListener('compositionend', () => {
    if (session.readonly || session.editorMode !== 'raw') {
      isRawComposing = false;
      return;
    }
    isRawComposing = false;
    pendingRawGroupId = rawUndoTracker.nextGroupId({
      kind: 'compositionConfirm',
      timestamp: Date.now(),
    });
    setTimeout(() => {
      if (
        !isRawComposing &&
        !session.readonly &&
        session.editorMode === 'raw' &&
        raw.value !== lastSyncedRawText
      ) {
        triggerRawUpdate(true);
      }
    }, 0);
  });

  raw.addEventListener('beforeinput', (e: Event) => {
    if (session.readonly || session.editorMode !== 'raw' || isRawComposing) {
      return;
    }
    const ie = e as InputEvent;
    if (ie.isComposing) {
      return;
    }
    if (ie.inputType === 'historyUndo' || ie.inputType === 'historyRedo') {
      ie.preventDefault();
      flushPendingRawUpdate(true);
      resetUndoTrackingState();
      vscode.postMessage({
        type: ie.inputType === 'historyRedo' ? 'requestRedo' : 'requestUndo',
      });
      return;
    }
    const meta = resolveUndoInputMeta(ie, raw.selectionStart !== raw.selectionEnd, false)!;
    const nextGroupId = rawUndoTracker.nextGroupId(meta);
    if (rawUpdateTimer && pendingRawGroupId && nextGroupId !== pendingRawGroupId) {
      flushPendingRawUpdate();
    }
    if (!pendingRawGroupId) {
      pendingRawSelectionBefore = {
        raw: { start: raw.selectionStart, end: raw.selectionEnd },
      };
    }
    pendingRawGroupId = nextGroupId;
  });

  raw.addEventListener('input', () => {
    if (suppressRawUpdate || session.readonly || session.editorMode !== 'raw' || isRawComposing) {
      return;
    }
    rawEditedSinceModeSwitch = true;
    awaitingRawModeSync = false;
    if (!pendingRawGroupId) {
      const inferred = inferRawInputMetaFromDiff(lastSyncedRawText, raw.value);
      pendingRawGroupId = rawUndoTracker.nextGroupId(inferred);
      if (!pendingRawSelectionBefore) {
        pendingRawSelectionBefore = lastCommittedRawSelection ?? {
          raw: { start: raw.selectionStart, end: raw.selectionEnd },
        };
      }
    }
    triggerRawUpdate(false);
    updateRawLineNumbers();
    scheduleCursorStatusUpdate();
    if (session.rawOutlineTimer) {
      clearTimeout(session.rawOutlineTimer);
    }
    session.rawOutlineTimer = setTimeout(() => {
      session.rawOutlineTimer = undefined;
      renderOutline();
    }, 150);
  });

  raw.addEventListener('scroll', () => {
    const gutter = getRawLineNumbers();
    if (gutter) {
      gutter.scrollTop = raw.scrollTop;
    }
  });

  const syncRawCursorAndStatus = (event?: Event): void => {
    if (session.editorMode === 'raw') {
      const isNavKey =
        event?.type === 'keyup' &&
        /^(?:ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/.test(
          (event as KeyboardEvent).key,
        );
      if (event?.type !== 'keyup' || isNavKey) {
        updateRawLineNumbers();
      }
      scheduleCursorStatusUpdate();
      updateActiveOutlineFromPosition();
    }
  };
  raw.addEventListener('keyup', syncRawCursorAndStatus);
  raw.addEventListener('click', syncRawCursorAndStatus);
  raw.addEventListener('select', syncRawCursorAndStatus);
  raw.addEventListener('focus', syncRawCursorAndStatus);

  raw.addEventListener('keydown', (e: KeyboardEvent) => {
    if (session.readonly || session.editorMode !== 'raw') {
      return;
    }
    if (e.isComposing || e.keyCode === 229) {
      return;
    }

    const isMod = e.metaKey || e.ctrlKey;

    // 1. Tab / Shift+Tab: Table alignment (cursor stays in place) or List indent
    if (e.key === 'Tab') {
      // Table formatting (cursor position change is forbidden: direction 'stay')
      const navResult = navigateTable(
        raw.value,
        raw.selectionStart,
        'stay',
        session.tablePipeAlignment,
      );
      if (navResult) {
        e.preventDefault();
        if (navResult.updatedText === raw.value) {
          raw.setSelectionRange(navResult.newCursorOffset, navResult.newCursorOffset);
          scheduleCursorStatusUpdate();
          return;
        }
        applyRawTextChange(
          navResult.updatedText,
          navResult.newCursorOffset,
          navResult.newCursorOffset,
        );
        return;
      }

      // List indentation
      const listIndentResult = handleListIndent(
        raw.value,
        raw.selectionStart,
        e.shiftKey ? 'outdent' : 'indent',
      );
      if (listIndentResult) {
        e.preventDefault();
        applyRawTextChange(
          listIndentResult.updatedText,
          listIndentResult.newSelectionStart,
          listIndentResult.newSelectionEnd,
        );
        return;
      }

      // Default indent with 2 spaces
      if (!e.shiftKey && raw.selectionStart === raw.selectionEnd) {
        e.preventDefault();
        const start = raw.selectionStart;
        applyRawTextChange(
          raw.value.slice(0, start) + '  ' + raw.value.slice(start),
          start + 2,
          start + 2,
        );
        return;
      }
    }

    // 2. Enter: List auto-continue
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      raw.selectionStart === raw.selectionEnd
    ) {
      const continueResult = handleListAutoContinue(raw.value, raw.selectionStart);
      if (continueResult) {
        e.preventDefault();
        applyRawTextChange(
          continueResult.updatedText,
          continueResult.newSelectionStart,
          continueResult.newSelectionEnd,
        );
        return;
      }
    }

    // 3. Alt+C: Toggle task list
    if (e.altKey && !isMod && !e.shiftKey && (e.key === 'c' || e.key === 'C')) {
      const taskResult = toggleTaskList(raw.value, raw.selectionStart);
      if (taskResult) {
        e.preventDefault();
        applyRawTextChange(
          taskResult.updatedText,
          taskResult.newSelectionStart,
          taskResult.newSelectionEnd,
        );
        return;
      }
    }

    // 4. Formatting shortcuts (guard modifiers so VS Code system shortcuts pass through)
    if (!e.shiftKey) {
      const lowerKey = e.key.toLowerCase();
      const rawWrapper: '**' | '*' | '~~' | '$' | null =
        isMod && !e.altKey && lowerKey === 'b'
          ? '**'
          : isMod && !e.altKey && lowerKey === 'i'
            ? '*'
            : e.altKey && !isMod && lowerKey === 's'
              ? '~~'
              : isMod && !e.altKey && lowerKey === 'm'
                ? '$'
                : null;
      if (rawWrapper) {
        e.preventDefault();
        const res = toggleFormatting(raw.value, raw.selectionStart, raw.selectionEnd, rawWrapper);
        applyRawTextChange(res.updatedText, res.newSelectionStart, res.newSelectionEnd);
        return;
      }
    }
    if (isMod && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      const start = raw.selectionStart;
      const end = raw.selectionEnd;
      const selected = raw.value.slice(start, end);
      const wrapped = `[${selected}]()`;
      const cursorPos = start + wrapped.length - 1;
      applyRawTextChange(
        raw.value.slice(0, start) + wrapped + raw.value.slice(end),
        cursorPos,
        cursorPos,
      );
      return;
    }
  });

  raw.addEventListener('paste', (e: ClipboardEvent) => {
    if (session.readonly || session.editorMode !== 'raw') {
      return;
    }
    const pasted = e.clipboardData?.getData('text/plain') ?? '';
    const htmlPasted = e.clipboardData?.getData('text/html') ?? '';
    if (!pasted && !htmlPasted) {
      return;
    }
    if (pasted && raw.selectionStart !== raw.selectionEnd) {
      const selected = raw.value.slice(raw.selectionStart, raw.selectionEnd);
      const smartLink = handleSmartUrlPaste(selected, pasted);
      if (smartLink) {
        e.preventDefault();
        const start = raw.selectionStart;
        applyRawTextChange(
          raw.value.slice(0, start) + smartLink + raw.value.slice(raw.selectionEnd),
          start + smartLink.length,
          start + smartLink.length,
        );
        return;
      }
    }

    const inCodeBlock = isOffsetInsideCodeFence(raw.value, raw.selectionStart);
    if (
      shouldTriggerSmartTablePaste({
        plainText: pasted,
        htmlText: htmlPasted,
        inCodeBlock,
        readonly: session.readonly,
        editorMode: session.editorMode,
      })
    ) {
      const mdTable = convertSmartPasteToMarkdown(
        { plainText: pasted, htmlText: htmlPasted },
        session.tablePipeAlignment,
      );
      if (mdTable) {
        e.preventDefault();
        const start = raw.selectionStart;
        const end = raw.selectionEnd;
        applyRawTextChange(
          raw.value.slice(0, start) + mdTable + raw.value.slice(end),
          start + mdTable.length,
          start + mdTable.length,
        );
        return;
      }
    }
  });
}

function attachToolbarHandlers(): void {
  const toolbar = document.getElementById('toolbar');
  if (!toolbar || toolbar.dataset.bound === '1') {
    return;
  }
  toolbar.dataset.bound = '1';
  toolbar.querySelectorAll('button[data-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (
        !session.editor ||
        session.readonly ||
        session.editorMode !== 'markdown' ||
        isSelectionInHtmlTable()
      ) {
        return;
      }
      const cmd = btn.getAttribute('data-cmd');
      if (cmd !== 'insertToc') {
        flushPendingVisualUpdate();
        session.nextVisualInputMeta = { kind: 'command', timestamp: Date.now() };
      }
      switch (cmd) {
        case 'bold':
          session.editor.chain().focus().toggleBold().run();
          break;
        case 'italic':
          session.editor.chain().focus().toggleItalic().run();
          break;
        case 'strike':
          session.editor.chain().focus().toggleStrike().run();
          break;
        case 'inlineCode':
          session.editor.chain().focus().toggleCode().run();
          break;
        case 'heading': {
          const level = parseInt(btn.getAttribute('data-level') ?? '1', 10) as
            1 | 2 | 3 | 4 | 5 | 6;
          session.editor.chain().focus().toggleHeading({ level }).run();
          break;
        }
        case 'bulletList':
          session.editor.chain().focus().toggleBulletList().run();
          break;
        case 'orderedList':
          session.editor.chain().focus().toggleOrderedList().run();
          break;
        case 'taskList':
          session.editor.chain().focus().toggleTaskList().run();
          break;
        case 'blockquote':
          session.editor.chain().focus().toggleBlockquote().run();
          break;
        case 'link':
          showLinkInputBar();
          break;
        case 'codeBlock':
          session.editor.chain().focus().toggleCodeBlock().run();
          break;
        case 'horizontalRule':
          session.editor.chain().focus().setHorizontalRule().run();
          break;
        case 'insertToc': {
          flushPendingVisualUpdate(true);
          vscode.postMessage({
            type: 'insertToc',
            undoGroupId: visualUndoTracker.nextGroupId({
              kind: 'command',
              timestamp: Date.now(),
            }),
            selectionBefore: getCurrentVisualSelectionSnapshot(),
          });
          break;
        }
      }
      updateFormatToolbarPressedState();
    });
  });
}

function setToolbarPressed(btn: Element, pressed: boolean): void {
  btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  btn.classList.toggle('pressed', pressed);
}

/** Sync aria-pressed / pressed class with TipTap selection (AD-012). HR is insert-only. */
function updateFormatToolbarPressedState(): void {
  const currentEditor = session.editor;
  if (!currentEditor || session.editorMode !== 'markdown') {
    return;
  }
  const activeMap: Record<string, boolean> = {
    bold: currentEditor.isActive('bold'),
    italic: currentEditor.isActive('italic'),
    strike: currentEditor.isActive('strike'),
    inlineCode: currentEditor.isActive('code'),
    bulletList: currentEditor.isActive('bulletList'),
    orderedList: currentEditor.isActive('orderedList'),
    taskList: currentEditor.isActive('taskList'),
    blockquote: currentEditor.isActive('blockquote'),
    link: currentEditor.isActive('link'),
    codeBlock: currentEditor.isActive('codeBlock'),
  };
  document.querySelectorAll('#toolbar button[data-cmd]').forEach((btn) => {
    const cmd = btn.getAttribute('data-cmd');
    if (!cmd) {
      return;
    }
    if (cmd === 'heading') {
      const level = parseInt(btn.getAttribute('data-level') ?? '0', 10);
      setToolbarPressed(btn, currentEditor.isActive('heading', { level }));
      return;
    }
    if (cmd in activeMap) {
      setToolbarPressed(btn, activeMap[cmd] ?? false);
    }
  });
}

let pasteHandlerAttached = false;
function attachPasteHandler(): void {
  if (pasteHandlerAttached) {
    return;
  }
  pasteHandlerAttached = true;
  document.addEventListener('paste', (event) => {
    if (
      event.defaultPrevented ||
      session.readonly ||
      (session.editorMode !== 'markdown' && session.editorMode !== 'raw') ||
      !event.clipboardData
    ) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest?.(UNDO_REDO_EXCLUDE_SELECTOR)) {
      return;
    }

    // クリップボードにテキスト（text/plain や text/html）が含まれている場合、
    // ユーザーは文字を貼り付けようとしている。WebやOffice等からコピーした際、
    // 同時にプレビュー用 image/png が含まれることがあるが、テキストがある場合は通常ペーストへ委譲する。
    const clipboardData = event.clipboardData;
    if (shouldDelegateToTextPaste(clipboardData)) {
      if (session.editorMode === 'markdown' && session.editor) {
        const plainText = clipboardData.getData('text/plain') ?? '';
        const htmlText = clipboardData.getData('text/html') ?? '';
        const inCodeBlock = session.editor.isActive('codeBlock');
        const inInlineCode = session.editor.isActive('code');
        if (
          shouldTriggerSmartTablePaste({
            plainText,
            htmlText,
            inCodeBlock,
            inInlineCode,
            readonly: session.readonly,
            editorMode: session.editorMode,
          })
        ) {
          const tableNode = convertSmartPasteToTipTapTable(
            { plainText, htmlText },
            session.insertTableFormat,
          );
          if (tableNode) {
            event.preventDefault();
            flushPendingVisualUpdate();
            session.editor
              .chain()
              .focus()
              .insertContent(tableNode as JSONContent)
              .run();
            postDocUpdate();
            return;
          }
        }
      }
      return;
    }

    const items = clipboardData.items;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (!file) {
          continue;
        }
        event.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result as string;
          const base64 = result.split(',')[1] ?? '';
          vscode.postMessage({
            type: 'pasteImage',
            mime: item.type,
            dataBase64: base64,
          });
        };
        reader.readAsDataURL(file);
        return;
      }
    }
  });
}

function setRawParseBanner(failed: boolean, message?: string): void {
  const el = document.getElementById('raw-parse-banner');
  if (!el) {
    return;
  }
  if (failed) {
    el.textContent = message ?? 'Raw Markdown parse failed. Save is blocked until fixed.';
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
    el.textContent = '';
  }
}

window.addEventListener('message', (event) => {
  const raw = event.data as unknown;
  if (!isWebviewOutboundMessage(raw)) {
    console.warn(`Ignored an invalid host message (${describeMessage(raw)})`);
    return;
  }
  const message = raw;
  switch (message.type) {
    case 'init': {
      session.readonly = message.readonly;
      session.gfmConvertPending = false;
      document.body.setAttribute('data-readonly', String(session.readonly));
      if (message.tablePipeAlignment === 'aligned' || message.tablePipeAlignment === 'compact') {
        session.tablePipeAlignment = message.tablePipeAlignment;
      }
      session.latestMarkdownText = message.markdownText ?? '';
      session.editorMode = message.editorMode ?? 'markdown';
      if (typeof message.updateEpoch === 'number') {
        session.updateEpoch = Math.max(session.updateEpoch, message.updateEpoch);
      }
      if (typeof message.docJson !== 'string') {
        break;
      }
      let parsedDoc: TipTapDoc;
      try {
        parsedDoc = JSON.parse(message.docJson) as TipTapDoc;
      } catch {
        break;
      }
      pendingInitialDoc = parsedDoc;

      // ready must not force a second full init if already initialized —
      // apply content refresh instead of destroying a live editing session.
      if (isEditorInitialized && session.editor) {
        applyExternalDoc(parsedDoc);
        syncRawTextFromHost(session.latestMarkdownText, false);
        setModeUi(session.editorMode);
        break;
      }
      if (session.editorMode === 'markdown' || session.editorMode === 'preview') {
        initEditor(parsedDoc);
      }
      syncRawTextFromHost(session.latestMarkdownText, true);
      // Ensure UI matches Host mode after init (DEFAULT may be raw before first paint).
      if (!isEditorInitialized || session.editorMode === 'raw') {
        setModeUi(session.editorMode);
      }
      scheduleCursorStatusUpdate(true);
      renderOutline(true);
      break;
    }
    case 'docUpdated': {
      session.latestMarkdownText = message.markdownText ?? session.latestMarkdownText;
      if (typeof message.updateEpoch === 'number') {
        session.updateEpoch = Math.max(session.updateEpoch, message.updateEpoch);
      }
      if (typeof message.docJson !== 'string') {
        // Markdown-originated sync (TC-067): markdownText only.
        if (session.editorMode === 'raw' && awaitingRawModeSync && !rawEditedSinceModeSwitch) {
          syncRawTextFromHost(session.latestMarkdownText, true);
          awaitingRawModeSync = false;
        } else {
          syncRawTextFromHost(session.latestMarkdownText, false);
        }
        scheduleCursorStatusUpdate();
        renderOutline();
        break;
      }
      let nextDoc: TipTapDoc;
      try {
        nextDoc = JSON.parse(message.docJson) as TipTapDoc;
      } catch {
        break;
      }
      pendingInitialDoc = nextDoc;
      awaitingRawModeSync = false;
      if (message.isUndoRedo) {
        resetUndoTrackingState();
      }
      const skipRawEcho =
        message.origin === 'raw' && session.editorMode === 'raw' && !message.isUndoRedo;
      if (isEditorInitialized && session.editor) {
        if (session.editorMode === 'preview') {
          applyPreviewTipTap();
        }
        // Host-initiated full doc (table convert, Raw parse, revert, undo/redo).
        session.gfmConvertPending = false;
        if (!skipRawEcho) {
          syncRawTextFromHost(session.latestMarkdownText, true, message.selection?.raw);
        }
        applyExternalDoc(nextDoc, {
          force: true,
          selection: message.selection,
          isUndoRedo: !!message.isUndoRedo,
        });
      } else {
        session.gfmConvertPending = false;
        if (!skipRawEcho) {
          syncRawTextFromHost(session.latestMarkdownText, true, message.selection?.raw);
        }
        if (session.editorMode === 'preview') {
          ensureTipTapInitialized();
          applyPreviewTipTap();
        }
      }
      scheduleCursorStatusUpdate();
      renderOutline();
      break;
    }
    case 'previewMarpHtml':
      if (session.editorMode === 'preview' && typeof message.html === 'string') {
        applyPreviewMarpHtml(message.html);
      }
      break;
    case 'convertToGfmCancelled':
      session.gfmConvertPending = false;
      if (session.editor) {
        session.editor.setEditable(!session.readonly && session.editorMode === 'markdown', false);
      }
      break;
    case 'modeChanged':
      if (typeof message.updateEpoch === 'number') {
        session.updateEpoch = Math.max(session.updateEpoch, message.updateEpoch);
      }
      if (
        message.editorMode === 'preview' ||
        message.editorMode === 'markdown' ||
        message.editorMode === 'raw'
      ) {
        applyMode(message.editorMode, false);
      }
      break;
    case 'rawParseFailed':
      if (message.failed) {
        lastSyncedRawText = '';
      }
      setRawParseBanner(!!message.failed, message.message);
      break;
    case 'readonlyChanged':
      session.readonly = message.readonly;
      if (session.readonly) {
        session.gfmConvertPending = false;
      }
      document.body.setAttribute('data-readonly', String(session.readonly));
      setModeUi(session.editorMode);
      break;
    case 'openFind':
      updateFindWidgetAdapter(session.editorMode);
      getFindWidget().open({
        showReplace: !!message.showReplace,
        initialQuery: getSelectedText(),
      });
      break;
    case 'requestCopy':
      void copySelectionToClipboard(!!message.plainTextOnly);
      break;
    case 'flushBeforeSave':
      flushActiveEditorEdits(true);
      if (typeof message.requestId === 'string') {
        vscode.postMessage({
          type: 'flushComplete',
          requestId: message.requestId,
        });
      }
      break;
    case 'tableLimitWarning': {
      const el = document.getElementById('table-warning');
      if (el) {
        if (message.exceeded) {
          el.textContent = message.message ?? 'Table size warning';
          el.classList.remove('hidden');
        } else {
          el.classList.add('hidden');
        }
      }
      break;
    }
    case 'imageInserted':
      if (!session.readonly && session.editorMode === 'markdown') {
        ensureTipTapInitialized();
        if (session.editor) {
          flushPendingVisualUpdate();
          const displaySrc =
            typeof message.displaySrc === 'string' && message.displaySrc.length > 0
              ? message.displaySrc
              : message.relativePath;
          session.editor
            .chain()
            .focus()
            .setImage({
              src: displaySrc,
              alt: message.relativePath,
              originalSrc: message.relativePath,
            } as Parameters<typeof session.editor.commands.setImage>[0] & {
              originalSrc?: string;
            })
            .run();
          postDocUpdate();
        }
      } else if (!session.readonly && session.editorMode === 'raw') {
        const raw = getRawEditor();
        if (raw && typeof message.relativePath === 'string' && message.relativePath.length > 0) {
          const val = raw.value;
          const start = typeof raw.selectionStart === 'number' ? raw.selectionStart : val.length;
          const end = typeof raw.selectionEnd === 'number' ? raw.selectionEnd : start;
          const snippet = `![](${message.relativePath})`;
          const updatedText = val.slice(0, start) + snippet + val.slice(end);
          const nextCursor = start + snippet.length;
          applyRawTextChange(updatedText, nextCursor, nextCursor);
          raw.focus();
        }
      }
      break;
    case 'themeUpdated':
      if (message.kind === 'light' || message.kind === 'dark' || message.kind === 'highContrast') {
        handleThemeUpdated(message.kind);
      }
      break;
    case 'previewTypographyUpdated':
      applyPreviewTypography({
        fontFamily: message.fontFamily,
        fontSize: message.fontSize,
        lineHeight: message.lineHeight,
      });
      break;
    case 'tablePipeAlignmentUpdated':
      if (message.alignment === 'aligned' || message.alignment === 'compact') {
        setLocalTablePipeAlignment(message.alignment, { notifyHost: false });
      }
      break;
    case 'plantUmlRendered': {
      if (typeof message.id === 'string') {
        const cb = plantUmlCallbacks.get(message.id);
        if (cb) {
          cb(message.svg ?? '', !!message.available);
        }
      }
      break;
    }
    case 'testDiagnosticRequest': {
      const requestId = typeof message.requestId === 'string' ? message.requestId : '';
      const deadline = Date.now() + 6000;
      const sendSnapshot = (): void => {
        const blocks = Array.from(document.querySelectorAll('#editor .mermaid-block'));
        const allBlocksSettled = blocks.every(
          (block) =>
            !!block.querySelector('.mermaid-preview svg') ||
            !!block.querySelector('.mermaid-error'),
        );
        const readyToReply =
          (isEditorInitialized || session.editorMode === 'raw') &&
          (blocks.length === 0 || allBlocksSettled);
        if (!readyToReply && Date.now() < deadline) {
          setTimeout(sendSnapshot, 50);
          return;
        }
        const cspMeta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
        vscode.postMessage({
          type: 'testDiagnosticResponse',
          requestId,
          readyReceived: true,
          hasProseMirror: !!document.querySelector('#editor .ProseMirror'),
          editorText: document.getElementById('editor')?.textContent ?? '',
          mermaidSvgCount: document.querySelectorAll('.mermaid-preview svg').length,
          mermaidErrors: Array.from(document.querySelectorAll('.mermaid-error')).map(
            (el) => el.textContent ?? '',
          ),
          csp: cspMeta?.getAttribute('content') ?? '',
        });
      };
      sendSnapshot();
      break;
    }
  }
});

session.runTableOperation = handleTableOperation;
attachCommonHandlers();
attachClipboardShortcuts();
attachFindWidgetShortcuts();
attachTablePipeAlignmentShortcut();
attachHeadingShiftShortcuts();
attachUndoRedoShortcuts();

vscode.postMessage({ type: 'ready' });
