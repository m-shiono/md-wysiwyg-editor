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
import { computeLineColumnFromOffset, estimateVisualLineNumber } from '../src/utils/document-stats';
import {
  extractOutlineHeadings,
  findLineStartOffset,
  handleListAutoContinue,
  handleListIndent,
  handleSmartUrlPaste,
  isOffsetInsideCodeFence,
  shiftHeadingLevels,
  toggleFormatting,
  toggleTaskList,
  type OutlineHeadingItem,
} from '../src/utils/editor-assist';
import {
  applyImageSizePreset,
  isImageFileDrag,
  shouldCloseLightbox,
  shouldOpenLightbox,
  toggleImageAlign,
  type Align as ImageAlign,
} from '../src/utils/image-operations';
import { classifyLinkHref } from '../src/utils/link-navigation';
import { ListKeymap, shouldDelegateToTextPaste } from '../src/utils/list-keymap';
import { handleThemeUpdated } from '../src/utils/mermaid-theme';
import {
  detectSlashTrigger,
  filterSlashCommands,
  type SlashCommandItem,
} from '../src/utils/slash-commands';
import {
  duplicateTableRow,
  inferTableFormat,
  moveTableColumn,
  moveTableRow,
  setColumnAlignment,
  type ColumnAlignment,
  type TipTapNodeLike,
} from '../src/utils/table-convert';
import {
  navigateTable,
  normalizeTablePipeAlignment,
  type TablePipeAlignment,
} from '../src/utils/table-formatter';
import { UndoGroupTracker, type UndoInputEvent } from '../src/utils/undo-grouping';
import { describeMessage, isWebviewOutboundMessage } from '../src/webviews/message-guards';
import type { EditorMode, EditorSelectionSnapshot } from '../src/webviews/messages';
import { copySelectionToClipboard, getSelectedClipboardPayload } from './clipboard';
import { SearchAndReplace } from './extensions/search-and-replace';
import {
  FindWidget,
  MarpSearchAdapter,
  RawSearchAdapter,
  TipTapSearchAdapter,
} from './find-widget';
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
  prepareDocForEditor,
  RawMarkdownNode,
  TipTapDoc,
  plantUmlCallbacks,
} from './nodes';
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

type TableFormat = 'gfm' | 'html';

type TableContext = {
  inTable: boolean;
  tableIndex: number;
  tableFormat: TableFormat | null;
};
const RAW_SYNC_DEBOUNCE_MS = 200;
const RAW_UPDATE_DEBOUNCE_MS = 250;
let insertTableFormat: TableFormat = 'gfm';
let tablePipeAlignment: TablePipeAlignment = normalizeTablePipeAlignment(
  document.body?.dataset?.tablePipeAlignment,
);
let previewSurface: 'tiptap' | 'marp' = 'tiptap';
let suppressUpdate = false;
let suppressRawUpdate = false;
/** True after the first successful initEditor — ready must not force a second full init. */
let isEditorInitialized = false;
let latestMarkdownText = '';
let rawSyncTimer: ReturnType<typeof setTimeout> | undefined;
let rawOutlineTimer: ReturnType<typeof setTimeout> | undefined;
let rawUpdateTimer: ReturnType<typeof setTimeout> | undefined;
const VISUAL_UPDATE_DEBOUNCE_MS = 120;
let visualUpdateTimer: ReturnType<typeof setTimeout> | undefined;
let lastSyncedDocJsonStr = '';
/** Bumped on HTML→GFM convert and Undo/Redo so Host can drop stale `update` messages. */
let updateEpoch = 0;
let gfmConvertPending = false;

const visualUndoTracker = new UndoGroupTracker({ prefix: 'vug' });
const rawUndoTracker = new UndoGroupTracker({ prefix: 'rug' });
let isVisualComposing = false;
let pendingVisualGroupId: string | undefined;
let pendingVisualSelectionBefore: EditorSelectionSnapshot | undefined;
let lastCommittedVisualSelection: EditorSelectionSnapshot | undefined;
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

function getRawLineNumbers(): HTMLElement | null {
  return document.getElementById('raw-line-numbers');
}

let lastRawLineCount = 0;
let lastRawActiveLine = -1;
let cursorStatusTimer: ReturnType<typeof setTimeout> | undefined;
const CURSOR_STATUS_DEBOUNCE_MS = 120;

function updateRawLineNumbers(activeLine?: number): void {
  const raw = getRawEditor();
  const gutter = getRawLineNumbers();
  if (!raw || !gutter) {
    return;
  }
  const text = raw.value;
  const lineCount = text.length === 0 ? 1 : text.split(/\r?\n/).length;
  const currentLine = activeLine ?? computeLineColumnFromOffset(text, raw.selectionStart).line;

  if (lineCount !== lastRawLineCount) {
    if (lineCount > lastRawLineCount) {
      const frag = document.createDocumentFragment();
      for (let i = lastRawLineCount + 1; i <= lineCount; i++) {
        const div = document.createElement('div');
        div.className = 'line-num';
        div.textContent = String(i);
        frag.appendChild(div);
      }
      gutter.appendChild(frag);
    } else {
      while (gutter.children.length > lineCount && gutter.lastElementChild) {
        gutter.removeChild(gutter.lastElementChild);
      }
    }
    if (lastRawActiveLine >= 1 && lastRawActiveLine <= gutter.children.length) {
      gutter.children[lastRawActiveLine - 1]?.classList.remove('active-line');
    }
    if (currentLine >= 1 && currentLine <= gutter.children.length) {
      gutter.children[currentLine - 1]?.classList.add('active-line');
    }
    lastRawLineCount = lineCount;
    lastRawActiveLine = currentLine;
  } else if (currentLine !== lastRawActiveLine) {
    const children = gutter.children;
    if (lastRawActiveLine >= 1 && lastRawActiveLine <= children.length) {
      children[lastRawActiveLine - 1]?.classList.remove('active-line');
    }
    if (currentLine >= 1 && currentLine <= children.length) {
      children[currentLine - 1]?.classList.add('active-line');
    }
    lastRawActiveLine = currentLine;
  }
  gutter.scrollTop = raw.scrollTop;
}

function computeVisualCursorContext(): { line: number; selectedText: string } {
  if (!session.editor) {
    return { line: 1, selectedText: '' };
  }
  const { from, to } = session.editor.state.selection;
  const selectedText = from !== to ? session.editor.state.doc.textBetween(from, to, '\n') : '';
  const $from = session.editor.state.selection.$from;
  const topIndex = $from.depth >= 1 ? $from.index(0) : 0;
  const totalBlocks = session.editor.state.doc.childCount;
  const topNode =
    topIndex >= 0 && topIndex < totalBlocks ? session.editor.state.doc.child(topIndex) : null;
  const anchorText = topNode ? topNode.textContent : '';
  const line = estimateVisualLineNumber(latestMarkdownText, anchorText, topIndex, totalBlocks);
  return { line, selectedText };
}

function sendCursorStatusNow(): void {
  if (session.editorMode === 'raw') {
    const raw = getRawEditor();
    if (!raw) {
      return;
    }
    const { line, column } = computeLineColumnFromOffset(raw.value, raw.selectionStart);
    updateRawLineNumbers(line);
    const start = Math.min(raw.selectionStart, raw.selectionEnd);
    const end = Math.max(raw.selectionStart, raw.selectionEnd);
    const selectedText = start !== end ? raw.value.slice(start, end) : '';
    vscode.postMessage({
      type: 'cursorStatus',
      mode: 'raw',
      line,
      column,
      selectedText,
    });
    return;
  }
  if (session.editorMode === 'markdown') {
    const { line, selectedText } = computeVisualCursorContext();
    vscode.postMessage({
      type: 'cursorStatus',
      mode: 'markdown',
      line,
      selectedText,
    });
    return;
  }
  vscode.postMessage({
    type: 'cursorStatus',
    mode: 'preview',
    line: 1,
    selectedText: '',
  });
}

function scheduleCursorStatusUpdate(immediate = false): void {
  if (cursorStatusTimer) {
    clearTimeout(cursorStatusTimer);
    cursorStatusTimer = undefined;
  }
  if (immediate) {
    sendCursorStatusNow();
    return;
  }
  cursorStatusTimer = setTimeout(() => {
    cursorStatusTimer = undefined;
    sendCursorStatusNow();
  }, CURSOR_STATUS_DEBOUNCE_MS);
}

let isOutlineOpen = false;
let currentOutlineHeadings: OutlineHeadingItem[] = [];
let lastOutlineSignature = '';
let activeOutlineIndex = -1;

function setActiveOutlineItem(index: number): void {
  if (index === activeOutlineIndex) {
    return;
  }
  activeOutlineIndex = index;
  const list = document.getElementById('outline-list');
  if (!list) {
    return;
  }
  const items = list.querySelectorAll('.outline-item');
  items.forEach((el) => {
    const itemIdx = Number(el.getAttribute('data-heading-index'));
    el.classList.toggle('active', itemIdx === index);
  });
}

function renderOutline(force = false): void {
  if (rawOutlineTimer) {
    clearTimeout(rawOutlineTimer);
    rawOutlineTimer = undefined;
  }
  if (!isOutlineOpen && !force) {
    return;
  }
  const list = document.getElementById('outline-list');
  if (!list) {
    return;
  }
  const sourceText =
    session.editorMode === 'raw'
      ? (getRawEditor()?.value ?? latestMarkdownText)
      : latestMarkdownText;
  const headings = extractOutlineHeadings(sourceText);
  const sig = JSON.stringify(headings);
  if (!force && sig === lastOutlineSignature) {
    return;
  }
  lastOutlineSignature = sig;
  currentOutlineHeadings = headings;
  list.textContent = '';

  if (headings.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'outline-empty';
    empty.textContent = 'No headings';
    list.appendChild(empty);
    activeOutlineIndex = -1;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const h of headings) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = h.index === activeOutlineIndex ? 'outline-item active' : 'outline-item';
    btn.setAttribute('role', 'listitem');
    btn.setAttribute('data-level', String(h.level));
    btn.setAttribute('data-heading-index', String(h.index));
    btn.setAttribute('data-line', String(h.line));
    btn.setAttribute('data-slug', h.slug);
    btn.title = h.text;
    btn.textContent = h.text;
    frag.appendChild(btn);
  }
  list.appendChild(frag);
  updateActiveOutlineFromPosition();
}

function updateActiveOutlineFromPosition(): void {
  if (!isOutlineOpen || currentOutlineHeadings.length === 0) {
    return;
  }
  if (session.editorMode === 'raw') {
    const raw = getRawEditor();
    if (!raw) {
      return;
    }
    const { line } = computeLineColumnFromOffset(raw.value, raw.selectionStart);
    let activeIdx = currentOutlineHeadings[0].index;
    for (const h of currentOutlineHeadings) {
      if (h.line <= line) {
        activeIdx = h.index;
      } else {
        break;
      }
    }
    setActiveOutlineItem(activeIdx);
    return;
  }
  const container =
    session.editorMode === 'preview' && previewSurface === 'marp'
      ? document.getElementById('preview-marp-root')
      : document.getElementById('editor');
  if (!container) {
    return;
  }
  const containerRect = container.getBoundingClientRect();
  const headingEls = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  if (headingEls.length === 0) {
    return;
  }
  let activeIdx = currentOutlineHeadings[0]?.index ?? 0;
  for (let i = 0; i < headingEls.length; i++) {
    const rect = headingEls[i].getBoundingClientRect();
    if (rect.top <= containerRect.top + 48) {
      activeIdx = currentOutlineHeadings[i]?.index ?? i;
    } else {
      break;
    }
  }
  setActiveOutlineItem(activeIdx);
}

function toggleOutlinePanel(forceOpen?: boolean): void {
  const panel = document.getElementById('outline-panel');
  const toggleBtn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-outline"]',
  ) as HTMLElement | null;
  const nextOpen = forceOpen !== undefined ? forceOpen : !isOutlineOpen;
  isOutlineOpen = nextOpen;
  if (panel) {
    panel.classList.toggle('hidden', !nextOpen);
  }
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-pressed', String(nextOpen));
    toggleBtn.classList.toggle('active', nextOpen);
  }
  if (nextOpen) {
    renderOutline(true);
  }
}

function jumpToOutlineHeading(item: OutlineHeadingItem): void {
  if (session.editorMode === 'raw') {
    const raw = getRawEditor();
    if (!raw) {
      return;
    }
    const offset = findLineStartOffset(raw.value, item.line);
    raw.setSelectionRange(offset, offset);
    raw.focus();
    const computedLineHeight =
      typeof getComputedStyle === 'function'
        ? parseFloat(getComputedStyle(raw).lineHeight) || 21
        : 21;
    raw.scrollTop = Math.max(0, (item.line - 2) * computedLineHeight);
    updateRawLineNumbers(item.line);
    scheduleCursorStatusUpdate(true);
    setActiveOutlineItem(item.index);
    return;
  }

  const container =
    session.editorMode === 'preview' && previewSurface === 'marp'
      ? document.getElementById('preview-marp-root')
      : document.getElementById('editor');
  if (!container) {
    return;
  }
  const headingEls = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  const target =
    headingEls[item.index] ?? headingEls.find((el) => (el.textContent ?? '').trim() === item.text);
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  setActiveOutlineItem(item.index);
}

function attachOutlineHandlers(): void {
  const toggleBtn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-outline"]',
  ) as HTMLElement | null;
  if (toggleBtn && toggleBtn.dataset.bound !== '1') {
    toggleBtn.dataset.bound = '1';
    toggleBtn.addEventListener('click', () => {
      toggleOutlinePanel();
    });
  }

  const closeBtn = document.getElementById('outline-close-btn');
  if (closeBtn && closeBtn.dataset.bound !== '1') {
    closeBtn.dataset.bound = '1';
    closeBtn.addEventListener('click', () => {
      toggleOutlinePanel(false);
    });
  }

  const list = document.getElementById('outline-list');
  if (list && list.dataset.bound !== '1') {
    list.dataset.bound = '1';
    list.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement | null)?.closest(
        '.outline-item',
      ) as HTMLElement | null;
      if (!target) {
        return;
      }
      const idx = Number(target.getAttribute('data-heading-index'));
      const item = currentOutlineHeadings.find((h) => h.index === idx);
      if (item) {
        jumpToOutlineHeading(item);
      }
    });
  }

  let outlineScrollTimer: ReturnType<typeof setTimeout> | undefined;
  const onOutlineScroll = (): void => {
    if (!isOutlineOpen) {
      return;
    }
    if (outlineScrollTimer) {
      clearTimeout(outlineScrollTimer);
    }
    outlineScrollTimer = setTimeout(() => {
      outlineScrollTimer = undefined;
      updateActiveOutlineFromPosition();
    }, 100);
  };
  for (const scrollId of ['editor', 'preview-marp-root']) {
    const el = document.getElementById(scrollId);
    if (el && el.dataset.outlineScrollBound !== '1') {
      el.dataset.outlineScrollBound = '1';
      el.addEventListener('scroll', onOutlineScroll);
    }
  }
}

let activeLinkHref = '';
let activeLinkElement: HTMLElement | null = null;

function getLinkPopover(): HTMLElement | null {
  return document.getElementById('link-popover');
}

function hideLinkPopover(): void {
  getLinkPopover()?.classList.add('hidden');
  activeLinkHref = '';
  activeLinkElement = null;
}

function showLinkPopover(anchorEl: HTMLElement, href: string): void {
  const popover = getLinkPopover();
  const urlEl = document.getElementById('link-popover-url');
  if (!popover || !urlEl) {
    return;
  }
  activeLinkHref = href;
  activeLinkElement = anchorEl;
  urlEl.textContent = href;
  urlEl.title = href;
  popover.classList.remove('hidden');
  const rect = anchorEl.getBoundingClientRect();
  const top = Math.max(8, Math.min((window.innerHeight || 600) - 40, rect.bottom + 6));
  const left = Math.max(8, Math.min((window.innerWidth || 800) - 280, rect.left));
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
}

function selectActiveLinkInEditor(): boolean {
  if (!session.editor || !activeLinkElement || !activeLinkElement.isConnected) {
    return false;
  }
  try {
    const startPos = session.editor.view.posAtDOM(activeLinkElement, 0);
    const endPos = session.editor.view.posAtDOM(
      activeLinkElement,
      activeLinkElement.childNodes.length,
    );
    const maxPos = session.editor.state.doc.content.size;
    if (startPos >= 0 && startPos <= maxPos) {
      if (endPos > startPos && endPos <= maxPos) {
        session.editor.chain().focus().setTextSelection({ from: startPos, to: endPos }).run();
      } else {
        session.editor.chain().focus().setTextSelection(startPos).extendMarkRange('link').run();
      }
      return true;
    }
  } catch {
    // Fallback below if DOM node is detached
  }
  return false;
}

function navigateToLinkHref(href: string): void {
  const classified = classifyLinkHref(href);
  if (classified.kind === 'anchor') {
    const headings = extractOutlineHeadings(latestMarkdownText);
    const targetSlug = classified.slug.toLowerCase();
    const found =
      headings.find((h) => h.slug === classified.slug) ??
      headings.find((h) => h.slug.toLowerCase() === targetSlug);
    if (found) {
      jumpToOutlineHeading(found);
    }
    return;
  }
  if (classified.kind === 'external' || classified.kind === 'relative') {
    vscode.postMessage({ type: 'openLink', href });
  }
}

function attachLinkNavigationHandlers(): void {
  const handleLinkContainerClick = (event: MouseEvent): void => {
    const linkEl = (event.target as HTMLElement | null)?.closest(
      'a[href]',
    ) as HTMLAnchorElement | null;
    if (!linkEl) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const href = linkEl.getAttribute('href') ?? '';
    if (!href) {
      return;
    }
    if (session.editorMode === 'preview' || session.readonly) {
      hideLinkPopover();
      navigateToLinkHref(href);
      return;
    }
    if (session.editorMode === 'markdown') {
      if (event.metaKey || event.ctrlKey) {
        hideLinkPopover();
        navigateToLinkHref(href);
      } else {
        showLinkPopover(linkEl, href);
      }
    }
  };

  for (const rootId of ['editor', 'preview-marp-root']) {
    const rootEl = document.getElementById(rootId);
    if (rootEl && rootEl.dataset.linkNavBound !== '1') {
      rootEl.dataset.linkNavBound = '1';
      rootEl.addEventListener('click', handleLinkContainerClick, true);
    }
  }

  const popover = getLinkPopover();
  if (popover && popover.dataset.bound !== '1') {
    popover.dataset.bound = '1';
    popover.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest(
        'button[data-link-action]',
      ) as HTMLElement | null;
      if (!btn) {
        return;
      }
      const action = btn.getAttribute('data-link-action');
      if (action === 'open') {
        const href = activeLinkHref;
        hideLinkPopover();
        if (href) {
          navigateToLinkHref(href);
        }
      } else if (action === 'edit') {
        selectActiveLinkInEditor();
        hideLinkPopover();
        showLinkInputBar();
      } else if (action === 'unlink') {
        if (
          !session.readonly &&
          session.editorMode === 'markdown' &&
          session.editor &&
          selectActiveLinkInEditor()
        ) {
          flushPendingVisualUpdate();
          session.nextVisualInputMeta = { kind: 'command', timestamp: Date.now() };
          session.editor.chain().focus().extendMarkRange('link').unsetLink().run();
        }
        hideLinkPopover();
      }
    });
  }

  if (document.body.dataset.linkDismissBound !== '1') {
    document.body.dataset.linkDismissBound = '1';
    document.addEventListener('mousedown', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('#link-popover') && !target?.closest('a[href]')) {
        hideLinkPopover();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        hideLinkPopover();
      }
    });
  }
}

let slashMenuOpen = false;
let slashMenuItems: SlashCommandItem[] = [];
let slashMenuSelectedIndex = 0;
let slashTriggerRange: { from: number; to: number } | null = null;

function getSlashMenuEl(): HTMLElement | null {
  return document.getElementById('slash-menu');
}

function hideSlashMenu(): void {
  slashMenuOpen = false;
  slashMenuItems = [];
  slashMenuSelectedIndex = 0;
  slashTriggerRange = null;
  getSlashMenuEl()?.classList.add('hidden');
}

function renderSlashMenuItems(): void {
  const menu = getSlashMenuEl();
  if (!menu) {
    return;
  }
  menu.textContent = '';
  const frag = document.createDocumentFragment();
  slashMenuItems.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = idx === slashMenuSelectedIndex ? 'slash-menu-item active' : 'slash-menu-item';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === slashMenuSelectedIndex));
    btn.setAttribute('data-slash-index', String(idx));
    btn.setAttribute('data-slash-id', item.id);

    const label = document.createElement('span');
    label.className = 'slash-menu-label';
    label.textContent = item.label;

    const desc = document.createElement('span');
    desc.className = 'slash-menu-desc';
    desc.textContent = item.description;

    btn.appendChild(label);
    btn.appendChild(desc);
    frag.appendChild(btn);
  });
  menu.appendChild(frag);
  const activeEl = menu.querySelector('.slash-menu-item.active') as HTMLElement | null;
  if (activeEl && typeof activeEl.scrollIntoView === 'function') {
    activeEl.scrollIntoView({ block: 'nearest' });
  }
}

function positionSlashMenu(pos: number): void {
  const menu = getSlashMenuEl();
  if (!menu || !session.editor) {
    return;
  }
  let left = 24;
  let top = 120;
  try {
    const coords = session.editor.view.coordsAtPos(pos);
    left = Math.max(8, Math.min((window.innerWidth || 800) - 290, coords.left));
    top = Math.max(8, Math.min((window.innerHeight || 600) - 270, coords.bottom + 6));
  } catch {
    const editorEl = document.getElementById('editor');
    if (editorEl) {
      const rect = editorEl.getBoundingClientRect();
      left = rect.left + 24;
      top = rect.top + 32;
    }
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.remove('hidden');
}

function updateSlashMenuFromSelection(): void {
  if (
    !session.editor ||
    suppressUpdate ||
    session.readonly ||
    session.editorMode !== 'markdown' ||
    isVisualComposing
  ) {
    hideSlashMenu();
    return;
  }
  const { from, to, $from } = session.editor.state.selection;
  if (from !== to) {
    hideSlashMenu();
    return;
  }
  if ($from.parent.type.name === 'codeBlock' || session.editor.isActive('code')) {
    hideSlashMenu();
    return;
  }
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  const match = detectSlashTrigger(textBefore);
  if (!match) {
    hideSlashMenu();
    return;
  }
  const filtered = filterSlashCommands(match.query);
  if (filtered.length === 0) {
    hideSlashMenu();
    return;
  }
  slashMenuItems = filtered;
  slashMenuSelectedIndex = 0;
  slashTriggerRange = { from: from - match.matchLength, to: from };
  slashMenuOpen = true;
  renderSlashMenuItems();
  positionSlashMenu(from);
}

function executeSlashCommand(item: SlashCommandItem): void {
  if (
    !session.editor ||
    session.readonly ||
    session.editorMode !== 'markdown' ||
    !slashTriggerRange
  ) {
    hideSlashMenu();
    return;
  }
  const range = slashTriggerRange;
  hideSlashMenu();
  flushPendingVisualUpdate();
  session.nextVisualInputMeta = { kind: 'command', timestamp: Date.now() };

  switch (item.id) {
    case 'h1':
      session.editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
      break;
    case 'h2':
      session.editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
      break;
    case 'h3':
      session.editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
      break;
    case 'bulletList':
      session.editor.chain().focus().deleteRange(range).toggleBulletList().run();
      break;
    case 'orderedList':
      session.editor.chain().focus().deleteRange(range).toggleOrderedList().run();
      break;
    case 'taskList':
      session.editor.chain().focus().deleteRange(range).toggleTaskList().run();
      break;
    case 'table':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .updateAttributes('table', { tableFormat: insertTableFormat })
        .run();
      break;
    case 'codeBlock':
      session.editor.chain().focus().deleteRange(range).setCodeBlock().run();
      break;
    case 'mermaid':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: 'mermaid' })
        .insertContent('flowchart TD\n  A[Start] --> B[End]')
        .run();
      break;
    case 'plantuml':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: 'plantuml' })
        .insertContent('@startuml\nAlice -> Bob: Hello\n@enduml')
        .run();
      break;
    case 'math':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: 'math' })
        .insertContent('E = mc^2')
        .run();
      break;
    case 'blockquote':
      session.editor.chain().focus().deleteRange(range).toggleBlockquote().run();
      break;
    case 'horizontalRule':
      session.editor.chain().focus().deleteRange(range).setHorizontalRule().run();
      break;
    case 'toc': {
      const beforeSel = getCurrentVisualSelectionSnapshot();
      const groupId = visualUndoTracker.nextGroupId({
        kind: 'command',
        timestamp: Date.now(),
      });
      pendingVisualGroupId = groupId;
      pendingVisualSelectionBefore = beforeSel;
      session.editor.chain().focus().deleteRange(range).run();
      flushPendingVisualUpdate(true);
      vscode.postMessage({
        type: 'insertToc',
        undoGroupId: groupId,
        selectionBefore: beforeSel,
      });
      return;
    }
  }
  flushPendingVisualUpdate();
}

function attachSlashMenuHandlers(): void {
  const menu = getSlashMenuEl();
  if (menu && menu.dataset.bound !== '1') {
    menu.dataset.bound = '1';
    menu.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
    menu.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest(
        '.slash-menu-item',
      ) as HTMLElement | null;
      if (!btn) {
        return;
      }
      const idx = Number(btn.getAttribute('data-slash-index'));
      const item = slashMenuItems[idx];
      if (item) {
        executeSlashCommand(item);
      }
    });
  }

  const editorEl = document.getElementById('editor');
  if (editorEl && editorEl.dataset.slashKeyBound !== '1') {
    editorEl.dataset.slashKeyBound = '1';
    editorEl.addEventListener(
      'keydown',
      (event: KeyboardEvent) => {
        if (!slashMenuOpen || isVisualComposing || event.isComposing) {
          return;
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          slashMenuSelectedIndex = (slashMenuSelectedIndex + 1) % slashMenuItems.length;
          renderSlashMenuItems();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          slashMenuSelectedIndex =
            (slashMenuSelectedIndex - 1 + slashMenuItems.length) % slashMenuItems.length;
          renderSlashMenuItems();
        } else if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          const item = slashMenuItems[slashMenuSelectedIndex];
          if (item) {
            executeSlashCommand(item);
          }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          hideSlashMenu();
        }
      },
      true,
    );
  }

  if (document.body.dataset.slashDismissBound !== '1') {
    document.body.dataset.slashDismissBound = '1';
    document.addEventListener('mousedown', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('#slash-menu')) {
        hideSlashMenu();
      }
    });
  }
}

function getLinkInputBar(): HTMLElement | null {
  return document.getElementById('link-input-bar');
}

function getLinkUrlInput(): HTMLInputElement | null {
  return document.getElementById('link-url-input') as HTMLInputElement | null;
}

function hideLinkInputBar(): void {
  getLinkInputBar()?.classList.add('hidden');
}

function showLinkInputBar(): void {
  if (!session.editor || session.readonly || session.editorMode !== 'markdown') {
    return;
  }
  session.editor.chain().focus().extendMarkRange('link').run();
  const href = (session.editor.getAttributes('link').href as string) ?? '';
  const bar = getLinkInputBar();
  const input = getLinkUrlInput();
  if (!bar || !input) {
    return;
  }
  input.value = href;
  bar.classList.remove('hidden');
  input.focus();
  input.select();
}

function applyLinkFromInput(): void {
  if (!session.editor || session.readonly || session.editorMode !== 'markdown') {
    hideLinkInputBar();
    return;
  }
  const input = getLinkUrlInput();
  if (!input) {
    return;
  }
  flushPendingVisualUpdate();
  session.nextVisualInputMeta = { kind: 'command', timestamp: Date.now() };
  const url = input.value.trim();
  if (url) {
    session.editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
  } else {
    session.editor.chain().focus().extendMarkRange('link').unsetLink().run();
  }
  hideLinkInputBar();
  session.editor.commands.focus();
}

function attachLinkInputHandlers(): void {
  const input = getLinkUrlInput();
  if (!input || input.dataset.bound === '1') {
    return;
  }
  input.dataset.bound = '1';
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      applyLinkFromInput();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      hideLinkInputBar();
      session.editor?.commands.focus();
    }
  });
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
  latestMarkdownText = text;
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
  previewSurface = 'marp';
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
  previewSurface = 'tiptap';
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
  pendingVisualGroupId = undefined;
  pendingVisualSelectionBefore = undefined;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
}

function setModeUi(mode: EditorMode): void {
  const previousMode = session.editorMode;
  if (previousMode === 'markdown' && mode !== 'markdown') {
    isVisualComposing = false;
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
    previewSurface = 'tiptap';
  } else if (previewSurface === 'marp') {
    if (marpRoot) {
      marpRoot.classList.remove('hidden');
    }
  } else if (marpRoot) {
    marpRoot.innerHTML = '';
    marpRoot.classList.add('hidden');
  }

  if (editorEl) {
    const hideEditor = mode === 'raw' || (mode === 'preview' && previewSurface === 'marp');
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
  if (rawEl) {
    rawEl.readOnly = !canEdit || mode !== 'raw';
  }

  if (mode === 'markdown' || (mode === 'preview' && previewSurface === 'tiptap')) {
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
  } else if (mode === 'preview' && previewSurface === 'marp') {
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

const FIND_SHORTCUT_EXCLUDE_SELECTOR = '#link-input-bar input, #image-popover input';

function isImageLightboxOpen(): boolean {
  const lb = getImageLightbox();
  return !!lb && !lb.classList.contains('hidden');
}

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

let pendingContextMenuPayload: { plainText: string; html?: string } | null = null;

function closeSelectionContextMenu(): void {
  document.getElementById('selection-context-menu')?.classList.add('hidden');
  pendingContextMenuPayload = null;
}

function positionContextMenu(
  menu: HTMLElement,
  clientX: number,
  clientY: number,
  fallbackHeight: number,
): void {
  menu.classList.remove('hidden');

  const menuWidth = menu.offsetWidth || 180;
  const menuHeight = menu.offsetHeight || fallbackHeight;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  let left = clientX;
  let top = clientY;

  if (left + menuWidth > viewportWidth) {
    left = Math.max(0, viewportWidth - menuWidth - 8);
  }
  if (top + menuHeight > viewportHeight) {
    top = Math.max(0, viewportHeight - menuHeight - 8);
  }

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function updateContextMenuCopyButtons(menu: HTMLElement, hasSelection: boolean): void {
  menu.querySelectorAll<HTMLButtonElement>('[data-copy-op]').forEach((btn) => {
    btn.disabled = !hasSelection;
  });
}

function bindCopyOpMenuItems(menuEl: HTMLElement, closeMenu: () => void): void {
  menuEl.querySelectorAll('[data-copy-op]').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute('data-copy-op');
      const snapshot = pendingContextMenuPayload;
      closeMenu();
      if (op === 'plain') {
        void copySelectionToClipboard(true, snapshot);
      } else if (op === 'rich') {
        void copySelectionToClipboard(false, snapshot);
      }
    });
  });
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
    pendingContextMenuPayload = payload;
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
        isVisualComposing = false;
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
    epoch: updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
}

function getCurrentVisualSelectionSnapshot(): EditorSelectionSnapshot | undefined {
  if (!session.editor) {
    return undefined;
  }
  const { anchor, head } = session.editor.state.selection;
  return { visual: { anchor, head } };
}

function emitVisualUpdatePayload(docJson: string, forceCommandGroup = false): void {
  const undoGroupId = forceCommandGroup
    ? visualUndoTracker.nextGroupId({ kind: 'command', timestamp: Date.now() })
    : (pendingVisualGroupId ??
      visualUndoTracker.nextGroupId(
        session.nextVisualInputMeta ?? { kind: 'command', timestamp: Date.now() },
      ));
  const selectionBefore = pendingVisualSelectionBefore ?? lastCommittedVisualSelection;
  const selectionAfter = getCurrentVisualSelectionSnapshot();
  lastSyncedDocJsonStr = docJson;
  lastCommittedVisualSelection = selectionAfter;
  pendingVisualGroupId = undefined;
  pendingVisualSelectionBefore = undefined;
  session.nextVisualInputMeta = null;
  vscode.postMessage({
    type: 'update',
    docJson,
    epoch: updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
}

/** Flush pending Visual debounce before mode switch or explicit actions. */
function sendPendingVisualUpdate(forceCommandGroup = false): void {
  if (
    !session.editor ||
    suppressUpdate ||
    gfmConvertPending ||
    session.readonly ||
    session.editorMode !== 'markdown'
  ) {
    pendingVisualGroupId = undefined;
    pendingVisualSelectionBefore = undefined;
    session.nextVisualInputMeta = null;
    return;
  }
  const json = session.editor.getJSON();
  const docJson = serializeDocForHost(json);
  if (docJson === lastSyncedDocJsonStr) {
    pendingVisualGroupId = undefined;
    pendingVisualSelectionBefore = undefined;
    session.nextVisualInputMeta = null;
    return;
  }
  emitVisualUpdatePayload(docJson, forceCommandGroup);
  checkTableLimitsFromEditor(session.editor, json);
}

function flushPendingVisualUpdate(forceCheckUnsynced = false): void {
  const hadTimer = !!visualUpdateTimer;
  if (visualUpdateTimer) {
    clearTimeout(visualUpdateTimer);
    visualUpdateTimer = undefined;
  }
  if (!hadTimer && !forceCheckUnsynced) {
    return;
  }
  sendPendingVisualUpdate(false);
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
      isVisualComposing = false;
    }
    if (!isVisualComposing) {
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
      isVisualComposing = true;
      hideSlashMenu();
      pendingVisualSelectionBefore =
        getCurrentVisualSelectionSnapshot() ?? lastCommittedVisualSelection;
    },
    true,
  );

  editorEl.addEventListener(
    'compositionend',
    () => {
      if (session.readonly || session.editorMode !== 'markdown') {
        isVisualComposing = false;
        return;
      }
      isVisualComposing = false;
      const meta: UndoInputEvent = {
        kind: 'compositionConfirm',
        timestamp: Date.now(),
      };
      session.nextVisualInputMeta = meta;
      pendingVisualGroupId = visualUndoTracker.nextGroupId(meta);
      // ProseMirror schedules endComposition after 20ms; flush after it settles.
      setTimeout(() => {
        if (
          !isVisualComposing &&
          session.editor &&
          !session.readonly &&
          session.editorMode === 'markdown'
        ) {
          if (visualUpdateTimer) {
            clearTimeout(visualUpdateTimer);
            visualUpdateTimer = undefined;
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
    isVisualComposing = false;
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
        isVisualComposing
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
      if (visualUpdateTimer && pendingVisualGroupId && nextGroupId !== pendingVisualGroupId) {
        flushPendingVisualUpdate();
      }
      if (!pendingVisualGroupId) {
        pendingVisualSelectionBefore =
          getCurrentVisualSelectionSnapshot() ?? lastCommittedVisualSelection;
      }
      pendingVisualGroupId = nextGroupId;
      session.nextVisualInputMeta = meta;
    },
    true,
  );
}

// --- Image Rich Editing (Popover, Lightbox, Drag & Drop) ---

let activeImageElement: HTMLImageElement | null = null;
let imagePopoverReopenTimer: ReturnType<typeof setTimeout> | undefined;
let imageEditingHandlersAttached = false;

function getImagePopover(): HTMLElement | null {
  return document.getElementById('image-popover');
}

function getImageLightbox(): HTMLElement | null {
  return document.getElementById('image-lightbox');
}

function openLightbox(src: string, alt: string): void {
  const lightbox = getImageLightbox();
  if (!lightbox) {
    return;
  }
  const img = lightbox.querySelector('.lightbox-image') as HTMLImageElement | null;
  const caption = lightbox.querySelector('.lightbox-caption') as HTMLElement | null;
  if (img) {
    img.setAttribute('src', src);
    img.setAttribute('alt', alt || '');
  }
  if (caption) {
    caption.textContent = alt || '';
  }
  lightbox.classList.remove('hidden');
}

function closeLightbox(): void {
  const lightbox = getImageLightbox();
  if (!lightbox) {
    return;
  }
  lightbox.classList.add('hidden');
}

function hideImagePopover(): void {
  if (imagePopoverReopenTimer !== undefined) {
    clearTimeout(imagePopoverReopenTimer);
    imagePopoverReopenTimer = undefined;
  }
  const popover = getImagePopover();
  if (popover) {
    popover.classList.add('hidden');
  }
  activeImageElement = null;
}

function positionImagePopover(img: HTMLImageElement): void {
  const popover = getImagePopover();
  if (!popover) {
    return;
  }
  const rect = img.getBoundingClientRect();
  popover.style.left = '';
  popover.style.top = '';
  popover.classList.remove('hidden');
  const popRect = popover.getBoundingClientRect();
  const margin = 8;
  let top = window.scrollY + rect.bottom + 6;
  if (popRect.height > 0 && rect.bottom + 6 + popRect.height > window.innerHeight - margin) {
    top = Math.max(window.scrollY + margin, window.scrollY + rect.top - popRect.height - 6);
  }
  const clampedLeft = Math.max(margin, rect.left);
  let left = window.scrollX + clampedLeft;
  if (popRect.width > 0 && clampedLeft + popRect.width > window.innerWidth - margin) {
    left = Math.max(
      window.scrollX + margin,
      window.scrollX + window.innerWidth - popRect.width - margin,
    );
  }
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
}

function showImagePopover(img: HTMLImageElement): void {
  if (session.readonly || session.editorMode !== 'markdown') {
    hideImagePopover();
    return;
  }
  activeImageElement = img;
  const popover = getImagePopover();
  if (!popover) {
    return;
  }

  const altInput = popover.querySelector('#image-alt-input') as HTMLInputElement | null;
  if (altInput) {
    altInput.value = img.getAttribute('alt') || '';
  }

  const currentWidth = img.getAttribute('width') || img.getAttribute('data-width') || '';
  for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-preset]')) {
    const preset = btn.getAttribute('data-preset');
    const isActive = preset === currentWidth || (preset === '100%' && !currentWidth);
    btn.classList.toggle('active', isActive);
  }

  const currentAlign = img.getAttribute('align') || img.getAttribute('data-align') || '';
  for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-align]')) {
    const a = btn.getAttribute('data-align');
    btn.classList.toggle('active', a === currentAlign);
  }

  positionImagePopover(img);
}

function updateActiveImageAttributes(attrs: {
  width?: string | null;
  align?: ImageAlign;
  alt?: string;
}): void {
  if (!session.editor || !activeImageElement) {
    return;
  }
  try {
    flushPendingVisualUpdate();
    const rawPos = session.editor.view.posAtDOM(activeImageElement, 0);
    if (typeof rawPos !== 'number' || rawPos < 0) {
      return;
    }
    let targetPos = rawPos;
    let node = session.editor.state.doc.nodeAt(targetPos);
    if (!node || node.type.name !== 'image') {
      const resolved = session.editor.state.doc.resolve(rawPos);
      if (resolved.nodeBefore && resolved.nodeBefore.type.name === 'image') {
        targetPos = rawPos - resolved.nodeBefore.nodeSize;
        node = resolved.nodeBefore;
      } else if (resolved.nodeAfter && resolved.nodeAfter.type.name === 'image') {
        node = resolved.nodeAfter;
      } else {
        return;
      }
    }
    const updatedAttrs: Record<string, unknown> = {
      ...node.attrs,
    };
    if (attrs.width !== undefined) {
      updatedAttrs.width = attrs.width;
    }
    if (attrs.align !== undefined) {
      updatedAttrs.align = attrs.align;
    }
    if (attrs.alt !== undefined) {
      updatedAttrs.alt = attrs.alt;
    }

    const tr = session.editor.state.tr.setNodeMarkup(targetPos, undefined, updatedAttrs);
    session.editor.view.dispatch(tr);
    postDocUpdate();

    if (imagePopoverReopenTimer !== undefined) {
      clearTimeout(imagePopoverReopenTimer);
    }
    imagePopoverReopenTimer = setTimeout(() => {
      imagePopoverReopenTimer = undefined;
      const domNode = session.editor?.view.nodeDOM(targetPos);
      const newImg =
        domNode instanceof HTMLImageElement
          ? domNode
          : domNode instanceof HTMLElement
            ? domNode.querySelector('img')
            : null;
      if (newImg) {
        showImagePopover(newImg);
      }
    }, 10);
  } catch {
    // DOM to node lookup failed
  }
}

function attachImageEditingHandlers(): void {
  if (imageEditingHandlersAttached) {
    return;
  }
  imageEditingHandlersAttached = true;
  const popover = getImagePopover();
  if (popover) {
    for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-preset]')) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const preset = btn.getAttribute('data-preset') || '';
        const newWidth = applyImageSizePreset(preset);
        updateActiveImageAttributes({ width: newWidth });
      });
    }

    for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-align]')) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const clicked = btn.getAttribute('data-align') as 'left' | 'center' | 'right';
        const curAlign = (activeImageElement?.getAttribute('data-align') ||
          activeImageElement?.getAttribute('align') ||
          null) as ImageAlign;
        const newAlign = toggleImageAlign(curAlign, clicked);
        updateActiveImageAttributes({ align: newAlign });
      });
    }

    const altInput = popover.querySelector('#image-alt-input') as HTMLInputElement | null;
    if (altInput) {
      let altCommittedByEnter = false;
      altInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const currentAlt = activeImageElement?.getAttribute('alt') ?? '';
          if (altInput.value !== currentAlt) {
            altCommittedByEnter = true;
            updateActiveImageAttributes({ alt: altInput.value });
          }
          try {
            altInput.blur();
          } finally {
            altCommittedByEnter = false;
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          hideImagePopover();
        }
      });
      altInput.addEventListener('change', () => {
        if (altCommittedByEnter) {
          altCommittedByEnter = false;
          return;
        }
        const currentAlt = activeImageElement?.getAttribute('alt') ?? '';
        if (altInput.value !== currentAlt) {
          updateActiveImageAttributes({ alt: altInput.value });
        }
      });
    }

    const zoomBtn = popover.querySelector("button[data-action='zoom']") as HTMLButtonElement | null;
    if (zoomBtn) {
      zoomBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (activeImageElement) {
          openLightbox(activeImageElement.src, activeImageElement.alt);
        }
      });
    }
  }

  const lightbox = getImageLightbox();
  if (lightbox) {
    lightbox.querySelector('.lightbox-backdrop')?.addEventListener('click', () => {
      if (shouldCloseLightbox({ target: 'backdrop' })) {
        closeLightbox();
      }
    });
    lightbox.querySelector('.lightbox-close')?.addEventListener('click', () => {
      closeLightbox();
    });
    lightbox.querySelector('.lightbox-image')?.addEventListener('click', (e) => {
      e.stopPropagation();
    });
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        if (isImageLightboxOpen()) {
          if (shouldCloseLightbox({ key: 'Escape', target: 'none' })) {
            e.preventDefault();
            e.stopPropagation();
            closeLightbox();
            return;
          }
        }
        hideImagePopover();
      }
    },
    true,
  );

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === 'IMG' && !target.classList.contains('lightbox-image')) {
      const img = target as HTMLImageElement;
      const mode = session.editorMode === 'preview' ? 'preview' : 'visual';
      if (shouldOpenLightbox({ mode, readonly: session.readonly, trigger: 'click' })) {
        openLightbox(img.src, img.alt);
      } else if (!session.readonly && session.editorMode === 'markdown') {
        showImagePopover(img);
      }
      return;
    }
    if (popover && !popover.contains(target) && target !== activeImageElement) {
      hideImagePopover();
    }
  });

  document.addEventListener('dblclick', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === 'IMG' && !target.classList.contains('lightbox-image')) {
      const img = target as HTMLImageElement;
      const mode = session.editorMode === 'preview' ? 'preview' : 'visual';
      if (shouldOpenLightbox({ mode, readonly: session.readonly, trigger: 'dblclick' })) {
        openLightbox(img.src, img.alt);
      }
    }
  });
}

function inferImageMimeFromName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

function attachImageDragDropHandlers(): void {
  if (document.body.dataset.imageDropBound === '1') {
    return;
  }
  document.body.dataset.imageDropBound = '1';

  window.addEventListener('dragover', (event) => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (isImageFileDrag(types)) {
      event.preventDefault();
    }
  });

  window.addEventListener('drop', (event) => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (isImageFileDrag(types)) {
      event.preventDefault();
      if (session.readonly || session.editorMode === 'preview') {
        return;
      }
      const files = Array.from(event.dataTransfer?.files ?? []).filter(
        (file) => file.type.startsWith('image/') || /\.(png|jpe?g|gif|svg|webp)$/i.test(file.name),
      );
      if (files.length === 0) {
        return;
      }
      void (async () => {
        for (const file of files) {
          const base64 = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => {
              const result = typeof reader.result === 'string' ? reader.result : '';
              resolve(result.split(',')[1] ?? '');
            };
            reader.onerror = () => resolve('');
            reader.readAsDataURL(file);
          });
          if (base64) {
            vscode.postMessage({
              type: 'pasteImage',
              mime: file.type || inferImageMimeFromName(file.name),
              dataBase64: base64,
              fileName: file.name,
              isMultiDrop: files.length > 1,
            });
          }
        }
      })();
    }
  });
}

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
      syncRawTextFromHost(latestMarkdownText, true);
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

  suppressUpdate = true;
  try {
    const content = prepareDocForEditor(initialDoc);

    session.editor = new Editor({
      element: document.getElementById('editor')!,
      extensions: getEditorExtensions(),
      content,
      editable: !session.readonly && session.editorMode === 'markdown',
      onUpdate: ({ editor: ed }) => {
        if (
          suppressUpdate ||
          gfmConvertPending ||
          session.readonly ||
          session.editorMode !== 'markdown' ||
          isVisualComposing
        ) {
          return;
        }
        updateSlashMenuFromSelection();
        if (!pendingVisualGroupId) {
          const meta = session.nextVisualInputMeta ?? {
            kind: 'command',
            timestamp: Date.now(),
          };
          session.nextVisualInputMeta = null;
          pendingVisualSelectionBefore = lastCommittedVisualSelection;
          pendingVisualGroupId = visualUndoTracker.nextGroupId(meta);
        }
        if (visualUpdateTimer) {
          clearTimeout(visualUpdateTimer);
        }
        visualUpdateTimer = setTimeout(() => {
          visualUpdateTimer = undefined;
          if (
            suppressUpdate ||
            gfmConvertPending ||
            session.readonly ||
            session.editorMode !== 'markdown'
          ) {
            pendingVisualGroupId = undefined;
            pendingVisualSelectionBefore = undefined;
            session.nextVisualInputMeta = null;
            return;
          }
          const json = ed.getJSON();
          const docJson = serializeDocForHost(json);
          if (docJson === lastSyncedDocJsonStr) {
            pendingVisualGroupId = undefined;
            pendingVisualSelectionBefore = undefined;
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

    lastSyncedDocJsonStr = serializeDocForHost(session.editor.getJSON());
    lastCommittedVisualSelection = getCurrentVisualSelectionSnapshot();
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
        !suppressUpdate &&
        !isVisualComposing &&
        !pendingVisualGroupId &&
        session.editorMode === 'markdown'
      ) {
        const cur = getCurrentVisualSelectionSnapshot();
        if (
          cur?.visual &&
          lastCommittedVisualSelection?.visual &&
          (cur.visual.anchor !== lastCommittedVisualSelection.visual.anchor ||
            cur.visual.head !== lastCommittedVisualSelection.visual.head)
        ) {
          visualUndoTracker.notifyCursorMove();
          lastCommittedVisualSelection = cur;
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
    suppressUpdate = false;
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
  if (visualUpdateTimer) {
    clearTimeout(visualUpdateTimer);
    visualUpdateTimer = undefined;
  }
  hideSlashMenu();
  pendingVisualGroupId = undefined;
  pendingVisualSelectionBefore = undefined;
  session.nextVisualInputMeta = null;
  visualUndoTracker.reset();

  suppressUpdate = true;
  try {
    const prepared = prepareDocForEditor(doc);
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

    lastSyncedDocJsonStr = serializeDocForHost(session.editor.getJSON());
    lastCommittedVisualSelection = getCurrentVisualSelectionSnapshot();
    updateTableMenuState();
    if (options?.isUndoRedo && session.editorMode === 'markdown') {
      try {
        session.editor.view.focus();
      } catch {
        // Ignore focus error in non-interactive DOM environments
      }
    }
  } finally {
    suppressUpdate = false;
  }

  if (
    session.editorMode === 'markdown' ||
    (session.editorMode === 'preview' && previewSurface === 'tiptap')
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

function updateTablePipeAlignmentUi(): void {
  if (document.body) {
    document.body.dataset.tablePipeAlignment = tablePipeAlignment;
  }
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
  ) as HTMLButtonElement | null;
  if (btn) {
    btn.dataset.alignment = tablePipeAlignment;
    btn.textContent = tablePipeAlignment === 'compact' ? 'Table: Compact' : 'Table: Aligned';
    btn.setAttribute('aria-pressed', String(tablePipeAlignment === 'aligned'));
    btn.classList.toggle('hidden', session.editorMode !== 'raw');
    btn.disabled = session.readonly;
  }
  updateTableMenuState();
}

function setLocalTablePipeAlignment(
  alignment: TablePipeAlignment,
  options?: { notifyHost?: boolean; persist?: boolean },
): void {
  tablePipeAlignment = alignment;
  updateTablePipeAlignmentUi();
  if (options?.notifyHost) {
    vscode.postMessage({
      type: 'setTablePipeAlignment',
      alignment,
      persist: options.persist ?? false,
    });
  }
}

function toggleSessionTablePipeAlignment(): void {
  if (session.readonly) {
    return;
  }
  const next: TablePipeAlignment = tablePipeAlignment === 'aligned' ? 'compact' : 'aligned';
  setLocalTablePipeAlignment(next, { notifyHost: true, persist: false });
}

function attachTablePipeAlignmentToggleHandler(): void {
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
    epoch: updateEpoch,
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
    if (rawOutlineTimer) {
      clearTimeout(rawOutlineTimer);
    }
    rawOutlineTimer = setTimeout(() => {
      rawOutlineTimer = undefined;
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
      const navResult = navigateTable(raw.value, raw.selectionStart, 'stay', tablePipeAlignment);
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
        tablePipeAlignment,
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

function attachToolbarHandlers(): void {
  const toolbar = document.getElementById('toolbar');
  if (!toolbar || toolbar.dataset.bound === '1') {
    return;
  }
  toolbar.dataset.bound = '1';
  toolbar.querySelectorAll('button[data-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!session.editor || session.readonly || session.editorMode !== 'markdown') {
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

function updateTableMenuButtonStyle(): void {
  const btn = document.getElementById('table-menu-btn');
  if (!btn) {
    return;
  }
  btn.classList.toggle('table-format-html', insertTableFormat === 'html');
}

function closeTableMenuPanel(): void {
  document.getElementById('table-menu-panel')?.classList.add('hidden');
}

function openTableMenuPanel(): void {
  updateTableMenuState();
  document.getElementById('table-menu-panel')?.classList.remove('hidden');
}

function closeTableContextMenu(): void {
  document.getElementById('table-context-menu')?.classList.add('hidden');
  pendingContextMenuPayload = null;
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
  pendingContextMenuPayload = payload;
  updateContextMenuCopyButtons(menu, !!payload);
  positionContextMenu(menu, clientX, clientY, 220);
}

function updateTableMenuState(): void {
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
    if (op === 'setDefaultGfm' && insertTableFormat === 'gfm') {
      el.classList.add('menu-checked');
    }
    if (op === 'setDefaultHtml' && insertTableFormat === 'html') {
      el.classList.add('menu-checked');
    }
    if (op === 'setPipeAligned' && tablePipeAlignment === 'aligned') {
      el.classList.add('menu-checked');
    }
    if (op === 'setPipeCompact' && tablePipeAlignment === 'compact') {
      el.classList.add('menu-checked');
    }
  });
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

function serializeDocForHost(json: JSONContent): string {
  return JSON.stringify(restoreOriginalImageSrcs(json));
}

function postDocUpdate(): void {
  if (
    !session.editor ||
    session.readonly ||
    session.editorMode !== 'markdown' ||
    gfmConvertPending
  ) {
    return;
  }
  if (visualUpdateTimer) {
    clearTimeout(visualUpdateTimer);
    visualUpdateTimer = undefined;
  }
  sendPendingVisualUpdate(true);
}

function handleTableOperation(op: string): void {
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
    if (session.editorMode === 'markdown' && session.editor && !gfmConvertPending) {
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
      if (visualUpdateTimer) {
        clearTimeout(visualUpdateTimer);
        visualUpdateTimer = undefined;
      }
      emitVisualUpdatePayload(serializeDocForHost(session.editor.getJSON()), true);
    }
    return;
  }

  if (!session.editor || session.editorMode !== 'markdown') {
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
        .updateAttributes('table', { tableFormat: insertTableFormat })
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
      if (visualUpdateTimer) {
        clearTimeout(visualUpdateTimer);
        visualUpdateTimer = undefined;
      }
      gfmConvertPending = true;
      updateEpoch += 1;
      session.editor.setEditable(false, false);
      vscode.postMessage({
        type: 'requestConvertToGfm',
        tableIndex: ctx.tableIndex,
        docJson: serializeDocForHost(session.editor.getJSON()),
        epoch: updateEpoch,
      });
      break;
    }
    case 'setDefaultGfm':
      insertTableFormat = 'gfm';
      updateTableMenuButtonStyle();
      updateTableMenuState();
      break;
    case 'setDefaultHtml':
      insertTableFormat = 'html';
      updateTableMenuButtonStyle();
      updateTableMenuState();
      break;
    default:
      break;
  }
}

function attachTableMenuHandlers(): void {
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

function attachTableContextMenuHandlers(): void {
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
            insertTableFormat,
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

function checkTableLimitsFromEditor(ed: Editor, precomputedJson?: JSONContent): void {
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
      gfmConvertPending = false;
      document.body.setAttribute('data-readonly', String(session.readonly));
      if (message.tablePipeAlignment === 'aligned' || message.tablePipeAlignment === 'compact') {
        tablePipeAlignment = message.tablePipeAlignment;
      }
      latestMarkdownText = message.markdownText ?? '';
      session.editorMode = message.editorMode ?? 'markdown';
      if (typeof message.updateEpoch === 'number') {
        updateEpoch = Math.max(updateEpoch, message.updateEpoch);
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
        syncRawTextFromHost(latestMarkdownText, false);
        setModeUi(session.editorMode);
        break;
      }
      if (session.editorMode === 'markdown' || session.editorMode === 'preview') {
        initEditor(parsedDoc);
      }
      syncRawTextFromHost(latestMarkdownText, true);
      // Ensure UI matches Host mode after init (DEFAULT may be raw before first paint).
      if (!isEditorInitialized || session.editorMode === 'raw') {
        setModeUi(session.editorMode);
      }
      scheduleCursorStatusUpdate(true);
      renderOutline(true);
      break;
    }
    case 'docUpdated': {
      latestMarkdownText = message.markdownText ?? latestMarkdownText;
      if (typeof message.updateEpoch === 'number') {
        updateEpoch = Math.max(updateEpoch, message.updateEpoch);
      }
      if (typeof message.docJson !== 'string') {
        // Markdown-originated sync (TC-067): markdownText only.
        if (session.editorMode === 'raw' && awaitingRawModeSync && !rawEditedSinceModeSwitch) {
          syncRawTextFromHost(latestMarkdownText, true);
          awaitingRawModeSync = false;
        } else {
          syncRawTextFromHost(latestMarkdownText, false);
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
        gfmConvertPending = false;
        if (!skipRawEcho) {
          syncRawTextFromHost(latestMarkdownText, true, message.selection?.raw);
        }
        applyExternalDoc(nextDoc, {
          force: true,
          selection: message.selection,
          isUndoRedo: !!message.isUndoRedo,
        });
      } else {
        gfmConvertPending = false;
        if (!skipRawEcho) {
          syncRawTextFromHost(latestMarkdownText, true, message.selection?.raw);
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
      gfmConvertPending = false;
      if (session.editor) {
        session.editor.setEditable(!session.readonly && session.editorMode === 'markdown', false);
      }
      break;
    case 'modeChanged':
      if (typeof message.updateEpoch === 'number') {
        updateEpoch = Math.max(updateEpoch, message.updateEpoch);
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
        gfmConvertPending = false;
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
