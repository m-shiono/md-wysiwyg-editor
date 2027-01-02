import { computeLineColumnFromOffset } from '../src/utils/document-stats';
import {
  extractOutlineHeadings,
  findLineStartOffset,
  type OutlineHeadingItem,
} from '../src/utils/editor-assist';
import { scheduleCursorStatusUpdate, updateRawLineNumbers } from './cursor-status';
import { getRawEditor, session } from './webview-context';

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

export function renderOutline(force = false): void {
  if (session.rawOutlineTimer) {
    clearTimeout(session.rawOutlineTimer);
    session.rawOutlineTimer = undefined;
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
      ? (getRawEditor()?.value ?? session.latestMarkdownText)
      : session.latestMarkdownText;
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

export function updateActiveOutlineFromPosition(): void {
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
    session.editorMode === 'preview' && session.previewSurface === 'marp'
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

export function jumpToOutlineHeading(item: OutlineHeadingItem): void {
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
    session.editorMode === 'preview' && session.previewSurface === 'marp'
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

export function attachOutlineHandlers(): void {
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
