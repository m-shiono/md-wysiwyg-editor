/**
 * Find & Replace Widget for MD WYSIWYG Editor.
 * Supports Visual (TipTap), Source (Textarea), and Preview (Marp / RO) modes.
 */
import type { Editor, EditorEvents } from '@tiptap/core';
import { TextSelection, type Transaction } from '@tiptap/pm/state';
import {
  advanceRegexLastIndex,
  compileRegex,
  createDecorations,
  findMatchesInDoc,
  searchPluginKey,
  type SearchMatch,
  type SearchQuery,
} from './extensions/search-and-replace';
import { escapeHtml } from '../src/utils/sanitize';
import { readSourceTable, replaceText as replaceTableText } from '../src/utils/html-table-source';

export { compileRegex, type SearchQuery };

export interface SearchResult {
  total: number;
  current: number;
}

export interface SearchAdapter {
  find(query: SearchQuery, jumpToMatch?: boolean): SearchResult;
  next(): SearchResult;
  previous(): SearchResult;
  replace(replaceText: string): boolean;
  replaceAll(replaceText: string): number;
  clear(): void;
  onResultsChanged?: (result: SearchResult) => void;
}

/**
 * Adapter for Raw Markdown textarea editor.
 */
export class RawSearchAdapter implements SearchAdapter {
  private textarea: HTMLTextAreaElement;
  private backdrop: HTMLElement | null = null;
  private matches: Array<{ start: number; end: number }> = [];
  private currentIndex = -1;
  private currentQuery: SearchQuery | null = null;
  private scrollHandler: (() => void) | null = null;
  private inputHandler: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private isInternalEdit = false;
  public onResultsChanged?: (result: SearchResult) => void;

  private runInternalEdit(fn: () => void): void {
    this.isInternalEdit = true;
    try {
      fn();
    } finally {
      this.isInternalEdit = false;
    }
  }

  private stepIndex(delta: number): SearchResult {
    if (this.matches.length === 0) {
      return { total: 0, current: 0 };
    }
    this.currentIndex = (this.currentIndex + delta + this.matches.length) % this.matches.length;
    this.renderBackdrop();
    this.highlightCurrent();
    return {
      total: this.matches.length,
      current: this.currentIndex + 1,
    };
  }

  constructor(textarea: HTMLTextAreaElement) {
    this.textarea = textarea;
    this.backdrop = document.getElementById('raw-search-backdrop');
    this.scrollHandler = () => this.syncScroll();
    this.textarea.addEventListener('scroll', this.scrollHandler);
    this.inputHandler = () => {
      if (this.isInternalEdit) {
        return;
      }
      if (this.currentQuery && this.currentQuery.term) {
        const res = this.find(this.currentQuery, false);
        this.onResultsChanged?.(res);
      } else if (this.matches.length > 0 || (this.backdrop && this.backdrop.innerHTML !== '')) {
        this.clear();
        this.onResultsChanged?.({ total: 0, current: 0 });
      }
    };
    this.textarea.addEventListener('input', this.inputHandler);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncSize();
        this.syncScroll();
      });
      this.resizeObserver.observe(this.textarea);
    }
  }

  private syncSize(): void {
    if (this.backdrop && this.textarea.clientWidth > 0) {
      this.backdrop.style.width = `${this.textarea.clientWidth}px`;
      this.backdrop.style.height = `${this.textarea.clientHeight}px`;
    }
  }

  private syncScroll(): void {
    if (!this.backdrop || this.matches.length === 0) {
      return;
    }
    this.backdrop.scrollTop = this.textarea.scrollTop;
    this.backdrop.scrollLeft = this.textarea.scrollLeft;
  }

  find(query: SearchQuery, jumpToMatch = false): SearchResult {
    this.currentQuery = query;
    this.matches = [];
    this.currentIndex = -1;

    const regex = compileRegex(query);
    if (!regex) {
      this.renderBackdrop();
      return { total: 0, current: 0 };
    }

    const text = this.textarea.value;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        advanceRegexLastIndex(regex, text);
        continue;
      }
      this.matches.push({
        start: match.index,
        end: match.index + match[0].length,
      });
    }

    if (this.matches.length > 0) {
      const selStart = this.textarea.selectionStart;
      let nextIdx = this.matches.findIndex((m) => m.start >= selStart);
      if (nextIdx === -1) {
        nextIdx = 0;
      }
      this.currentIndex = nextIdx;
      this.renderBackdrop();
      if (jumpToMatch) {
        this.highlightCurrent();
      }
    } else {
      this.renderBackdrop();
    }

    return {
      total: this.matches.length,
      current: this.currentIndex >= 0 ? this.currentIndex + 1 : 0,
    };
  }

  next(): SearchResult {
    return this.stepIndex(1);
  }

  previous(): SearchResult {
    return this.stepIndex(-1);
  }

  private renderBackdrop(): void {
    if (!this.backdrop) {
      this.backdrop = document.getElementById('raw-search-backdrop');
      if (!this.backdrop) {
        return;
      }
    }
    if (this.matches.length === 0) {
      this.backdrop.innerHTML = '';
      return;
    }

    const text = this.textarea.value;
    let html = '';
    let lastIndex = 0;

    for (let i = 0; i < this.matches.length; i++) {
      const m = this.matches[i];
      if (m.start > lastIndex) {
        html += escapeHtml(text.slice(lastIndex, m.start));
      }
      const matchText = escapeHtml(text.slice(m.start, m.end));
      const isCurrent = i === this.currentIndex;
      const cls = isCurrent ? 'find-highlight find-highlight-current' : 'find-highlight';
      html += `<mark class="${cls}">${matchText}</mark>`;
      lastIndex = m.end;
    }

    if (lastIndex < text.length) {
      html += escapeHtml(text.slice(lastIndex));
    }

    if (text.endsWith('\n')) {
      html += ' ';
    }

    this.backdrop.innerHTML = html;
    this.syncSize();
    this.syncScroll();
  }

  private highlightCurrent(): void {
    if (this.currentIndex < 0 || this.currentIndex >= this.matches.length) {
      return;
    }
    const m = this.matches[this.currentIndex];
    // Set selection range
    this.textarea.setSelectionRange(m.start, m.end);

    // Scroll textarea to view centered
    const currentMark = this.backdrop?.querySelector(
      'mark.find-highlight-current',
    ) as HTMLElement | null;
    if (currentMark) {
      const markTop = currentMark.offsetTop;
      const targetScrollTop = Math.max(0, markTop - this.textarea.clientHeight / 2);
      this.textarea.scrollTop = targetScrollTop;
    } else {
      const textUpToMatch = this.textarea.value.substring(0, m.start);
      const lineCount = textUpToMatch.split('\n').length;
      const cs = window.getComputedStyle(this.textarea);
      const lineHeight = parseFloat(cs.lineHeight) || 20;
      const targetScrollTop = Math.max(
        0,
        (lineCount - 1) * lineHeight - this.textarea.clientHeight / 2,
      );
      this.textarea.scrollTop = targetScrollTop;
    }
    this.syncScroll();
  }

  replace(replaceText: string): boolean {
    if (this.currentIndex < 0 || this.currentIndex >= this.matches.length) {
      return false;
    }
    const m = this.matches[this.currentIndex];
    const val = this.textarea.value;
    const newVal = val.slice(0, m.start) + replaceText + val.slice(m.end);
    const nextCursor = m.start + replaceText.length;
    this.textarea.value = newVal;
    try {
      this.textarea.setSelectionRange(nextCursor, nextCursor);
    } catch {
      // Ignore if selection API unavailable
    }

    // Trigger input event so Document synchronizes without double re-search
    this.runInternalEdit(() => {
      this.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    return true;
  }

  replaceAll(replaceText: string): number {
    if (this.matches.length === 0) {
      return 0;
    }
    const val = this.textarea.value;
    // Single-pass linear build avoids O(M*N) repeated slicing on many matches.
    const parts: string[] = [];
    let cursor = 0;
    for (const m of this.matches) {
      if (m.start < cursor) {
        continue;
      }
      parts.push(val.slice(cursor, m.start), replaceText);
      cursor = m.end;
    }
    parts.push(val.slice(cursor));
    const count = this.matches.length;
    this.textarea.value = parts.join('');
    this.runInternalEdit(() => {
      this.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    this.matches = [];
    this.currentIndex = -1;
    this.renderBackdrop();
    return count;
  }

  clear(): void {
    this.matches = [];
    this.currentIndex = -1;
    this.currentQuery = null;
    if (this.backdrop) {
      this.backdrop.innerHTML = '';
    }
  }

  destroy(): void {
    if (this.scrollHandler) {
      this.textarea.removeEventListener('scroll', this.scrollHandler);
    }
    if (this.inputHandler) {
      this.textarea.removeEventListener('input', this.inputHandler);
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }
    this.clear();
  }
}

/** Rewrites matches inside tables kept as source; returns how many could be replaced. */
function replaceInTables(tr: Transaction, matches: SearchMatch[], text: string): number {
  let count = 0;
  for (const pos of new Set(matches.map((m) => m.from))) {
    const node = tr.doc.nodeAt(pos);
    const table = readSourceTable((node?.attrs.source as string | undefined) ?? '');
    if (!node || !table.editable) {
      continue;
    }
    const replacements = matches.flatMap((m) =>
      m.from === pos && m.table
        ? [{ segment: table.texts[m.table.segment], from: m.table.from, to: m.table.to, text }]
        : [],
    );
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      source: replaceTableText(table.source, replacements),
    });
    count += replacements.length;
  }
  return count;
}

/**
 * Adapter for TipTap (Visual mode and RO Preview mode).
 */
export class TipTapSearchAdapter implements SearchAdapter {
  private editor: Editor;
  private matches: SearchMatch[] = [];
  private currentIndex = -1;
  private currentQuery: SearchQuery | null = null;
  private isInternalEdit = false;
  private transactionHandler: (props: EditorEvents['transaction']) => void;
  public onResultsChanged?: (result: SearchResult) => void;

  constructor(editor: Editor) {
    this.editor = editor;
    this.transactionHandler = ({ transaction }) => {
      if (
        !this.isInternalEdit &&
        this.isEditorAlive() &&
        transaction.docChanged &&
        !transaction.getMeta(searchPluginKey) &&
        this.currentQuery?.term
      ) {
        const pluginState = searchPluginKey.getState(this.editor.state);
        if (pluginState) {
          this.matches = pluginState.results;
          this.currentIndex = pluginState.currentIndex;
          this.onResultsChanged?.({
            total: this.matches.length,
            current: this.currentIndex >= 0 ? this.currentIndex + 1 : 0,
          });
        }
      }
    };
    this.editor.on('transaction', this.transactionHandler);
  }

  destroy(): void {
    if (typeof this.editor.off === 'function') {
      this.editor.off('transaction', this.transactionHandler);
    }
    this.matches = [];
    this.currentIndex = -1;
    this.currentQuery = null;
  }

  private isEditorAlive(): boolean {
    return (
      !this.editor.isDestroyed &&
      !!this.editor.view &&
      !(this.editor.view as { isDestroyed?: boolean }).isDestroyed
    );
  }

  find(query: SearchQuery, jumpToMatch = false): SearchResult {
    this.currentQuery = query;
    this.matches = [];
    this.currentIndex = -1;

    if (!this.isEditorAlive()) {
      return { total: 0, current: 0 };
    }

    const regex = compileRegex(query);
    if (!regex) {
      this.updateDecorations();
      return { total: 0, current: 0 };
    }

    this.matches = findMatchesInDoc(this.editor.state.doc, regex);

    if (this.matches.length > 0) {
      const currentPos = this.editor.state.selection.from;
      let nextIdx = this.matches.findIndex((m) => m.from >= currentPos);
      if (nextIdx === -1) {
        nextIdx = 0;
      }
      this.currentIndex = nextIdx;
      this.updateDecorations();
      if (jumpToMatch) {
        this.scrollCurrentIntoView();
      }
    } else {
      this.updateDecorations();
    }

    return {
      total: this.matches.length,
      current: this.currentIndex >= 0 ? this.currentIndex + 1 : 0,
    };
  }

  private runInternalEdit(fn: () => void): void {
    this.isInternalEdit = true;
    try {
      fn();
    } finally {
      this.isInternalEdit = false;
    }
  }

  private stepIndex(delta: number): SearchResult {
    if (this.matches.length === 0) {
      return { total: 0, current: 0 };
    }
    this.currentIndex = (this.currentIndex + delta + this.matches.length) % this.matches.length;
    this.updateDecorations();
    this.scrollCurrentIntoView();
    return {
      total: this.matches.length,
      current: this.currentIndex + 1,
    };
  }

  next(): SearchResult {
    return this.stepIndex(1);
  }

  previous(): SearchResult {
    return this.stepIndex(-1);
  }

  private scrollCurrentIntoView(): void {
    if (
      this.currentIndex < 0 ||
      this.currentIndex >= this.matches.length ||
      !this.isEditorAlive()
    ) {
      return;
    }
    const m = this.matches[this.currentIndex];

    // 1. Dispatch TextSelection + scrollIntoView to ProseMirror (tables only scroll the DOM)
    if (!m.table) {
      try {
        const tr = this.editor.state.tr
          .setSelection(TextSelection.create(this.editor.state.doc, m.from, m.to))
          .scrollIntoView();
        this.editor.view.dispatch(tr);
      } catch {
        // Fallback if selection fails
      }
    }

    // 2. Direct DOM scroll to current highlight element
    requestAnimationFrame(() => {
      if (!this.isEditorAlive()) {
        return;
      }
      const currentEl = this.editor.view.dom.querySelector('.find-highlight-current');
      if (currentEl) {
        currentEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }

  private updateDecorations(): void {
    if (!this.isEditorAlive()) {
      return;
    }
    const { state, view } = this.editor;
    const decorations = createDecorations(state.doc, this.matches, this.currentIndex);

    const tr = state.tr.setMeta(searchPluginKey, {
      results: this.matches,
      currentIndex: this.currentIndex,
      decorations,
      query: this.currentQuery,
    });
    view.dispatch(tr);
  }

  replace(replaceText: string): boolean {
    if (
      this.currentIndex < 0 ||
      this.currentIndex >= this.matches.length ||
      !this.isEditorAlive()
    ) {
      return false;
    }
    const m = this.matches[this.currentIndex];
    if (m.table) {
      const tr = this.editor.state.tr;
      if (!replaceInTables(tr, [m], replaceText)) {
        return false;
      }
      this.runInternalEdit(() => {
        this.editor.view.dispatch(tr);
      });
      return true;
    }
    let tr = this.editor.state.tr.insertText(replaceText, m.from, m.to);
    const nextPos = Math.min(m.from + replaceText.length, tr.doc.content.size);
    try {
      tr = tr.setSelection(TextSelection.create(tr.doc, nextPos));
    } catch {
      // Ignore if selection position is invalid for node boundary
    }
    this.runInternalEdit(() => {
      this.editor.view.dispatch(tr);
    });

    return true;
  }

  replaceAll(replaceText: string): number {
    if (this.matches.length === 0 || !this.isEditorAlive()) {
      return 0;
    }
    const inTables = this.matches.filter((m) => m.table);
    let tr = this.editor.state.tr;
    // Tables first: their node sizes do not change, so text positions stay valid.
    const count =
      replaceInTables(tr, inTables, replaceText) + this.matches.length - inTables.length;
    // Replace in reverse order so positions remain valid
    for (let i = this.matches.length - 1; i >= 0; i--) {
      const m = this.matches[i];
      if (!m.table) {
        tr = tr.insertText(replaceText, m.from, m.to);
      }
    }
    this.runInternalEdit(() => {
      this.editor.view.dispatch(tr);
    });

    this.matches = [];
    this.currentIndex = -1;
    return count;
  }

  clear(): void {
    this.matches = [];
    this.currentIndex = -1;
    this.currentQuery = null;
    this.updateDecorations();
  }
}

/**
 * Adapter for Marp Preview DOM (Readonly).
 */
export class MarpSearchAdapter implements SearchAdapter {
  private container: HTMLElement;
  private matches: HTMLElement[] = [];
  private currentIndex = -1;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  find(query: SearchQuery, jumpToMatch = false): SearchResult {
    this.clear();
    const regex = compileRegex(query);
    if (!regex || !this.container) {
      return { total: 0, current: 0 };
    }

    const walker = document.createTreeWalker(this.container, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (parent && parent.closest('style, script, noscript')) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent && parent.closest('svg') && !parent.closest('foreignObject')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes: Text[] = [];
    let currentNode = walker.nextNode();
    while (currentNode) {
      const content = currentNode.textContent;
      if (content && content.length > 0) {
        const parentTag = currentNode.parentElement?.tagName;
        const isInterElementWhitespace =
          !/\S/.test(content) &&
          !!parentTag &&
          /^(TABLE|THEAD|TBODY|TFOOT|TR|COLGROUP|UL|OL|DL|SECTION)$/.test(parentTag);
        if (!isInterElementWhitespace) {
          textNodes.push(currentNode as Text);
        }
      }
      currentNode = walker.nextNode();
    }

    for (const node of textNodes) {
      const text = node.textContent ?? '';
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      let lastIndex = 0;
      const fragments: Node[] = [];

      while ((match = regex.exec(text)) !== null) {
        if (match[0].length === 0) {
          advanceRegexLastIndex(regex, text);
          continue;
        }
        if (match.index > lastIndex) {
          fragments.push(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        const mark = document.createElement('mark');
        mark.className = 'find-highlight';
        mark.textContent = match[0];
        fragments.push(mark);
        this.matches.push(mark);
        lastIndex = match.index + match[0].length;
      }

      if (fragments.length > 0) {
        if (lastIndex < text.length) {
          fragments.push(document.createTextNode(text.slice(lastIndex)));
        }
        const parent = node.parentNode;
        if (parent) {
          for (const frag of fragments) {
            parent.insertBefore(frag, node);
          }
          parent.removeChild(node);
        }
      }
    }

    if (this.matches.length > 0) {
      this.currentIndex = 0;
      if (jumpToMatch) {
        this.highlightCurrent();
      } else {
        this.toggleCurrentHighlight(0);
      }
    }

    return {
      total: this.matches.length,
      current: this.currentIndex >= 0 ? this.currentIndex + 1 : 0,
    };
  }

  private stepIndex(delta: number): SearchResult {
    if (this.matches.length === 0) {
      return { total: 0, current: 0 };
    }
    this.currentIndex = (this.currentIndex + delta + this.matches.length) % this.matches.length;
    this.highlightCurrent();
    return {
      total: this.matches.length,
      current: this.currentIndex + 1,
    };
  }

  next(): SearchResult {
    return this.stepIndex(1);
  }

  previous(): SearchResult {
    return this.stepIndex(-1);
  }

  private toggleCurrentHighlight(activeIndex: number): void {
    this.matches.forEach((el, idx) => {
      el.classList.toggle('find-highlight-current', idx === activeIndex);
    });
  }

  private highlightCurrent(): void {
    this.toggleCurrentHighlight(this.currentIndex);
    if (this.currentIndex >= 0 && this.currentIndex < this.matches.length) {
      this.matches[this.currentIndex].scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }

  replace(): boolean {
    return false; // RO
  }

  replaceAll(): number {
    return 0; // RO
  }

  clear(): void {
    if (!this.container) {
      return;
    }
    const marks = this.container.querySelectorAll('mark.find-highlight');
    const parents = new Set<Node>();
    marks.forEach((mark) => {
      const parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
        parents.add(parent);
      }
    });
    parents.forEach((parent) => parent.normalize());
    this.matches = [];
    this.currentIndex = -1;
  }
}

/**
 * Main Find & Replace Widget controller.
 */
export class FindWidget {
  private widgetEl: HTMLElement | null = null;
  private findInput: HTMLInputElement | null = null;
  private replaceInput: HTMLInputElement | null = null;
  private countLabel: HTMLElement | null = null;
  private toggleReplaceBtn: HTMLButtonElement | null = null;
  private replaceRow: HTMLElement | null = null;

  private adapter: SearchAdapter | null = null;
  private matchCase = false;
  private matchWholeWord = false;
  private useRegex = false;
  private isReplaceOpen = false;
  private isReadonly = false;
  private currentMode: 'preview' | 'markdown' | 'raw' = 'raw';
  private eventsBound = false;
  public onClose?: () => void;
  public onMutate?: () => void;

  constructor() {
    this.initElements();
    this.bindEvents();
  }

  private initElements(): void {
    this.widgetEl = document.getElementById('find-widget');
    this.findInput = document.getElementById('find-input') as HTMLInputElement | null;
    this.replaceInput = document.getElementById('replace-input') as HTMLInputElement | null;
    this.countLabel = document.getElementById('find-count');
    this.toggleReplaceBtn = document.getElementById(
      'find-toggle-replace',
    ) as HTMLButtonElement | null;
    this.replaceRow = document.getElementById('replace-row');
  }

  private bindEvents(): void {
    if (!this.widgetEl || this.eventsBound) {
      return;
    }
    this.eventsBound = true;

    // Input changes (typing search query without losing input focus or jumping)
    this.findInput?.addEventListener('input', () => this.executeSearch());
    this.findInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) {
          this.previous();
        } else {
          this.next();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });

    this.replaceInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.altKey || e.metaKey || e.ctrlKey) {
          this.replaceAll();
        } else {
          this.replace();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });

    // Option buttons
    const optionKeys = ['matchCase', 'matchWholeWord', 'useRegex'] as const;
    this.widgetEl.querySelectorAll('.find-opt-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const opt = btn.getAttribute('data-option');
        if (opt && (optionKeys as readonly string[]).includes(opt)) {
          const key = opt as (typeof optionKeys)[number];
          this[key] = !this[key];
          btn.classList.toggle('active', this[key]);
          btn.setAttribute('aria-pressed', String(this[key]));
        }
        this.executeSearch();
      });
    });

    // Action buttons
    const prevBtn = this.widgetEl.querySelector('[data-action="find-prev"]');
    const nextBtn = this.widgetEl.querySelector('[data-action="find-next"]');

    prevBtn?.addEventListener('mousedown', (e) => e.preventDefault());
    prevBtn?.addEventListener('click', (e) => {
      e.preventDefault();
      this.previous();
      this.findInput?.focus();
    });

    nextBtn?.addEventListener('mousedown', (e) => e.preventDefault());
    nextBtn?.addEventListener('click', (e) => {
      e.preventDefault();
      this.next();
      this.findInput?.focus();
    });

    this.widgetEl
      .querySelector('[data-action="find-close"]')
      ?.addEventListener('click', () => this.close());
    this.widgetEl
      .querySelector('[data-action="replace-one"]')
      ?.addEventListener('click', () => this.replace());
    this.widgetEl
      .querySelector('[data-action="replace-all"]')
      ?.addEventListener('click', () => this.replaceAll());

    // Toggle replace
    this.toggleReplaceBtn?.addEventListener('click', () => {
      this.toggleReplace(!this.isReplaceOpen);
    });
  }

  setAdapter(adapter: SearchAdapter | null): void {
    if (this.adapter && this.adapter !== adapter) {
      this.adapter.onResultsChanged = undefined;
      this.adapter.clear();
    }
    this.adapter = adapter;
    if (this.adapter) {
      this.adapter.onResultsChanged = (res) => {
        if (this.isOpen()) {
          this.updateCount(res);
        }
      };
      if (this.isOpen() && this.findInput?.value) {
        this.executeSearch();
      }
    } else if (this.isOpen()) {
      this.updateCount({ total: 0, current: 0 });
    }
  }

  setContext(mode: 'preview' | 'markdown' | 'raw', readonly: boolean): void {
    this.currentMode = mode;
    this.isReadonly = readonly;
    this.updateReadonlyState();
  }

  private isReplaceDisabled(): boolean {
    return this.isReadonly || this.currentMode === 'preview';
  }

  private updateReadonlyState(): void {
    const disableReplace = this.isReplaceDisabled();
    if (disableReplace) {
      this.toggleReplace(false);
      if (this.toggleReplaceBtn) {
        this.toggleReplaceBtn.style.display = 'none';
      }
    } else {
      if (this.toggleReplaceBtn) {
        this.toggleReplaceBtn.style.display = '';
      }
    }
  }

  toggleReplace(open: boolean): void {
    if (this.isReplaceDisabled()) {
      open = false;
    }
    this.isReplaceOpen = open;
    this.replaceRow?.classList.toggle('hidden', !open);
    this.toggleReplaceBtn?.setAttribute('aria-expanded', String(open));
    this.toggleReplaceBtn?.classList.toggle('active', open);
    const arrow = this.toggleReplaceBtn?.querySelector('.codicon-arrow');
    if (arrow) {
      arrow.textContent = open ? '▾' : '▸';
    }
  }

  open(options?: { showReplace?: boolean; initialQuery?: string }): void {
    if (!this.widgetEl) {
      this.initElements();
      this.bindEvents();
    }
    this.widgetEl?.classList.remove('hidden');
    this.updateReadonlyState();

    if (options?.showReplace && !this.isReplaceDisabled()) {
      this.toggleReplace(true);
    } else if (options?.showReplace === false) {
      this.toggleReplace(false);
    }

    if (options?.initialQuery && this.findInput) {
      this.findInput.value = options.initialQuery;
    }

    this.findInput?.focus();
    this.findInput?.select();
    this.executeSearch();
  }

  close(): void {
    this.widgetEl?.classList.add('hidden');
    this.findInput?.classList.remove('input-error');
    this.adapter?.clear();
    if (this.countLabel) {
      this.countLabel.textContent = 'No results';
    }
    this.onClose?.();
  }

  isOpen(): boolean {
    return !!this.widgetEl && !this.widgetEl.classList.contains('hidden');
  }

  private executeSearch(): void {
    if (!this.findInput || !this.adapter) {
      return;
    }
    const query: SearchQuery = {
      term: this.findInput.value,
      matchCase: this.matchCase,
      matchWholeWord: this.matchWholeWord,
      useRegex: this.useRegex,
    };

    // Check regex safety using the same compileRegex flags as execution
    if (query.useRegex && query.term) {
      if (!compileRegex(query)) {
        this.findInput.classList.add('input-error');
        if (this.countLabel) {
          this.countLabel.textContent = 'Invalid regex';
        }
        this.adapter.clear();
        return;
      }
      this.findInput.classList.remove('input-error');
    } else {
      this.findInput.classList.remove('input-error');
    }

    if (!query.term) {
      this.adapter.clear();
      if (this.countLabel) {
        this.countLabel.textContent = 'No results';
      }
      return;
    }

    const res = this.adapter.find(query, false);
    this.updateCount(res);
  }

  next(): void {
    if (this.adapter) {
      const res = this.adapter.next();
      this.updateCount(res);
    }
  }

  previous(): void {
    if (this.adapter) {
      const res = this.adapter.previous();
      this.updateCount(res);
    }
  }

  replace(): void {
    if (this.isReplaceDisabled()) {
      return;
    }
    if (this.adapter && this.replaceInput) {
      const replaced = this.adapter.replace(this.replaceInput.value);
      if (replaced) {
        this.executeSearch();
        this.onMutate?.();
      }
    }
  }

  replaceAll(): void {
    if (this.isReplaceDisabled()) {
      return;
    }
    if (this.adapter && this.replaceInput) {
      const count = this.adapter.replaceAll(this.replaceInput.value);
      if (count > 0) {
        this.executeSearch();
        this.onMutate?.();
      }
    }
  }

  private updateCount(res: SearchResult): void {
    if (!this.countLabel) {
      return;
    }
    if (res.total === 0) {
      this.countLabel.textContent = 'No results';
    } else {
      this.countLabel.textContent = `${res.current} of ${res.total}`;
    }
  }
}
