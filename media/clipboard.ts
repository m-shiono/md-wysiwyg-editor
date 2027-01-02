import { getRawEditor, session, vscode } from './webview-context';

function serializePlainTextWithCompactLists(root: Element, startsInList = false): string {
  const parts: string[] = [];

  const appendNewline = (count = 1): void => {
    if (parts.length === 0) {
      return;
    }
    let trailingCount = 0;
    for (let i = parts.length - 1; i >= 0 && trailingCount < count; i--) {
      const part = parts[i];
      for (let j = part.length - 1; j >= 0 && trailingCount < count; j--) {
        if (part[j] === '\n') {
          trailingCount++;
        } else {
          i = -1;
          break;
        }
      }
    }
    if (trailingCount < count) {
      parts.push('\n'.repeat(count - trailingCount));
    }
  };

  const walk = (node: Node, inListItem: boolean): void => {
    // Use numeric constants (3=TEXT_NODE, 1=ELEMENT_NODE) so Webview/JSDOM sandboxes without global Node work reliably.
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? '';
      if (value.length > 0) {
        parts.push(value);
      }
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === 'br') {
      parts.push('\n');
      return;
    }
    if (tag === 'pre') {
      appendNewline(inListItem ? 1 : 2);
      parts.push(el.textContent ?? '');
      appendNewline(inListItem ? 1 : 2);
      return;
    }
    if (tag === 'li') {
      appendNewline(1);
      for (const child of Array.from(el.childNodes)) {
        walk(child, true);
      }
      appendNewline(1);
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      appendNewline(inListItem ? 1 : 2);
      for (const child of Array.from(el.childNodes)) {
        walk(child, inListItem);
      }
      appendNewline(inListItem ? 1 : 2);
      return;
    }
    if (
      tag === 'p' ||
      tag === 'div' ||
      tag === 'blockquote' ||
      /^h[1-6]$/.test(tag) ||
      tag === 'tr'
    ) {
      appendNewline(inListItem ? 1 : 2);
      for (const child of Array.from(el.childNodes)) {
        walk(child, inListItem);
      }
      appendNewline(inListItem ? 1 : 2);
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child, inListItem);
    }
  };

  let inLeadingListItem = startsInList;
  for (const child of Array.from(root.childNodes)) {
    const tag = child.nodeType === 1 ? (child as HTMLElement).tagName.toLowerCase() : '';
    if (tag === 'li' || tag === 'ul' || tag === 'ol') {
      walk(child, inLeadingListItem);
      inLeadingListItem = false;
    } else {
      walk(child, inLeadingListItem);
    }
  }
  return parts.join('').replace(/\n+$/, '');
}

const RICH_COPY_WRAPPER_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'li',
  'strong',
  'b',
  'em',
  'i',
  's',
  'del',
  'u',
  'code',
  'a',
  'mark',
]);

function buildRichClipboardHtml(container: HTMLElement, range: Range): string {
  const inner = container.innerHTML;
  if (inner.length === 0) {
    return '';
  }

  let current: Element | null =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;

  const wrapperChain: Element[] = [];
  while (current) {
    if (
      current.id === 'editor' ||
      current.id === 'preview-marp-root' ||
      current.classList?.contains('ProseMirror') ||
      current.tagName.toLowerCase() === 'body' ||
      current.tagName.toLowerCase() === 'html'
    ) {
      break;
    }
    const tag = current.tagName.toLowerCase();
    if (RICH_COPY_WRAPPER_TAGS.has(tag)) {
      wrapperChain.push(current);
    }
    current = current.parentElement;
  }

  if (wrapperChain.length === 0) {
    return inner;
  }

  let wrapped: HTMLElement = container.cloneNode(true) as HTMLElement;
  const firstChildTag =
    wrapped.children.length === 1 ? wrapped.children[0].tagName.toLowerCase() : '';

  for (let i = 0; i < wrapperChain.length; i++) {
    const ancestor = wrapperChain[i];
    const tag = ancestor.tagName.toLowerCase();
    // Avoid double-wrapping when cloneContents() already contains the outer element itself.
    if (i === 0 && firstChildTag === tag) {
      continue;
    }
    const clone = ancestor.cloneNode(false) as HTMLElement;
    while (wrapped.firstChild) {
      clone.appendChild(wrapped.firstChild);
    }
    const holder = document.createElement('div');
    holder.appendChild(clone);
    wrapped = holder;
  }

  return wrapped.innerHTML;
}

export function getSelectedClipboardPayload(): { plainText: string; html?: string } | null {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (typeof start === 'number' && typeof end === 'number' && start !== end) {
      const selected = active.value.substring(start, end);
      if (selected.length > 0) {
        return { plainText: selected };
      }
    }
    return null;
  }

  if (session.editorMode === 'raw') {
    const raw = getRawEditor();
    if (raw && raw.selectionStart !== raw.selectionEnd) {
      const selected = raw.value.substring(raw.selectionStart, raw.selectionEnd);
      if (selected.length > 0) {
        return { plainText: selected };
      }
    }
    return null;
  }

  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    let plainText = sel.toString();
    if (plainText.length > 0) {
      let html: string | undefined;
      try {
        const range = sel.getRangeAt(0);
        const container = document.createElement('div');
        container.appendChild(range.cloneContents());
        const serialized = buildRichClipboardHtml(container, range);
        if (serialized.length > 0) {
          html = serialized;
        }
        if (container.querySelector('li')) {
          const startNode = range.startContainer;
          const startEl =
            startNode.nodeType === 1 ? (startNode as Element) : startNode.parentElement;
          const startsInList = !!startEl?.closest?.('li');
          const compact = serializePlainTextWithCompactLists(container, startsInList);
          if (compact.length > 0) {
            plainText = compact;
          }
        }
      } catch {
        html = undefined;
      }
      return { plainText, html };
    }
  }

  if (session.editorMode === 'markdown' && session.editor) {
    const { from, to } = session.editor.state.selection;
    if (from !== to) {
      const plainText = session.editor.state.doc.textBetween(from, to, ' ');
      if (plainText.length > 0) {
        return { plainText };
      }
    }
  }

  return null;
}

export async function copySelectionToClipboard(
  plainTextOnly: boolean,
  explicitPayload?: { plainText: string; html?: string } | null,
): Promise<boolean> {
  const payload = explicitPayload !== undefined ? explicitPayload : getSelectedClipboardPayload();
  if (!payload || payload.plainText.length === 0) {
    return false;
  }

  if (
    !plainTextOnly &&
    payload.html &&
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem === 'function'
  ) {
    try {
      const item = new ClipboardItem({
        'text/plain': new Blob([payload.plainText], { type: 'text/plain' }),
        'text/html': new Blob([payload.html], { type: 'text/html' }),
      });
      await navigator.clipboard.write([item]);
      return true;
    } catch {
      // Fallback to Host plain-text clipboard write when Webview async rich write is blocked.
    }
  }

  vscode.postMessage({ type: 'copyText', text: payload.plainText });
  return true;
}
