import { computeLineColumnFromOffset, estimateVisualLineNumber } from '../src/utils/document-stats';
import { getRawEditor, session, vscode } from './webview-context';

export function getRawLineNumbers(): HTMLElement | null {
  return document.getElementById('raw-line-numbers');
}

let lastRawLineCount = 0;

let lastRawActiveLine = -1;

let cursorStatusTimer: ReturnType<typeof setTimeout> | undefined;

const CURSOR_STATUS_DEBOUNCE_MS = 120;

export function updateRawLineNumbers(activeLine?: number): void {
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
  const line = estimateVisualLineNumber(
    session.latestMarkdownText,
    anchorText,
    topIndex,
    totalBlocks,
  );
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

export function scheduleCursorStatusUpdate(immediate = false): void {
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
