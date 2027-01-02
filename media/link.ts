import { extractOutlineHeadings } from '../src/utils/editor-assist';
import { classifyLinkHref } from '../src/utils/link-navigation';
import { jumpToOutlineHeading } from './outline';
import { flushPendingVisualUpdate } from './visual-sync';
import { session, vscode } from './webview-context';

let activeLinkHref = '';

let activeLinkElement: HTMLElement | null = null;

function getLinkPopover(): HTMLElement | null {
  return document.getElementById('link-popover');
}

export function hideLinkPopover(): void {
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
    const headings = extractOutlineHeadings(session.latestMarkdownText);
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

export function attachLinkNavigationHandlers(): void {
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

function getLinkInputBar(): HTMLElement | null {
  return document.getElementById('link-input-bar');
}

function getLinkUrlInput(): HTMLInputElement | null {
  return document.getElementById('link-url-input') as HTMLInputElement | null;
}

export function hideLinkInputBar(): void {
  getLinkInputBar()?.classList.add('hidden');
}

export function showLinkInputBar(): void {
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

export function attachLinkInputHandlers(): void {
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
