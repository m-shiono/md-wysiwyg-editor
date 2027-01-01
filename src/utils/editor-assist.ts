import { joinYamlFrontmatter, splitYamlFrontmatter } from './yaml-frontmatter';

/**
 * Markdown Editor Assist Utility
 * Provides list continuation, indentation, task list toggle, formatting toggles,
 * smart URL paste, and Table of Contents (TOC) generation.
 */

interface KeyActionResult {
  updatedText: string;
  newSelectionStart: number;
  newSelectionEnd: number;
  handled: boolean;
}

function getLineBounds(text: string, cursorOffset: number): { lineStart: number; lineEnd: number; currentLine: string } {
  const lineStart = text.lastIndexOf('\n', cursorOffset - 1) + 1;
  let lineEnd = text.indexOf('\n', cursorOffset);
  if (lineEnd === -1) {
    lineEnd = text.length;
  }
  return { lineStart, lineEnd, currentLine: text.slice(lineStart, lineEnd) };
}

type CodeFenceState = { char: '`' | '~'; len: number } | null;

function stepCodeFenceState(line: string, state: CodeFenceState): { next: CodeFenceState; isFenceLine: boolean } {
  const trimmed = line.trim();
  const match = trimmed.match(/^(`{3,}|~{3,})/);
  if (!match) {
    return { next: state, isFenceLine: false };
  }
  const ch = match[1][0] as '`' | '~';
  const len = match[1].length;
  if (state === null) {
    return { next: { char: ch, len }, isFenceLine: true };
  }
  if (ch === state.char && len >= state.len && trimmed.slice(len).trim() === '') {
    return { next: null, isFenceLine: true };
  }
  return { next: state, isFenceLine: false };
}

/**
 * Handle Enter key in list items (continue list or terminate on empty item).
 */
export function handleListAutoContinue(
  text: string,
  cursorOffset: number
): KeyActionResult | null {
  const { lineStart, lineEnd, currentLine } = getLineBounds(text, cursorOffset);
  const textBeforeCursorInLine = text.slice(lineStart, cursorOffset);

  // 1: indent, 2: bullet or number, 3: optional task checkbox, 4: content after marker
  const listMatch = currentLine.match(/^(\s*)([-*+]|\d+\.)(?:\s+(\[[ xX]\]))?(?:\s+(.*))?$/);
  if (!listMatch) {
    return null;
  }

  const indent = listMatch[1];
  const marker = listMatch[2];
  const hasCheckbox = Boolean(listMatch[3]);
  const content = listMatch[4] || '';

  // Case 1: Empty list item (user pressed Enter on empty bullet) -> terminate list
  if (content.trim().length === 0) {
    // Delete the bullet on the current line and leave an empty line
    const updatedText = text.slice(0, lineStart) + indent + text.slice(lineEnd);
    const newPos = lineStart + indent.length;
    return {
      updatedText,
      newSelectionStart: newPos,
      newSelectionEnd: newPos,
      handled: true,
    };
  }

  // Case 2: Only continue list if cursor is after marker
  const markerLength = indent.length + marker.length + (hasCheckbox ? 5 : 1);
  if (textBeforeCursorInLine.length < markerLength) {
    return null;
  }

  let nextMarker = marker;
  // If ordered list, increment number
  const numMatch = marker.match(/^(\d+)\.$/);
  if (numMatch) {
    const nextNum = parseInt(numMatch[1], 10) + 1;
    nextMarker = `${nextNum}.`;
  }

  // Reset task checkbox to unchecked [ ] for new item
  const nextCheckbox = hasCheckbox ? '[ ] ' : '';
  const continuation = `\n${indent}${nextMarker} ${nextCheckbox}`;

  const updatedText =
    text.slice(0, cursorOffset) + continuation + text.slice(cursorOffset);
  const newPos = cursorOffset + continuation.length;

  return {
    updatedText,
    newSelectionStart: newPos,
    newSelectionEnd: newPos,
    handled: true,
  };
}

/**
 * Handle Tab / Shift+Tab indentation for lists.
 */
export function handleListIndent(
  text: string,
  cursorOffset: number,
  direction: 'indent' | 'outdent'
): KeyActionResult | null {
  const { lineStart, currentLine } = getLineBounds(text, cursorOffset);
  // Match list items
  const isList = /^\s*([-*+]|\d+\.)\s+/.test(currentLine);
  if (!isList) {
    return null;
  }

  if (direction === 'indent') {
    // Add 2 spaces at line start
    const updatedText = text.slice(0, lineStart) + '  ' + text.slice(lineStart);
    const newPos = cursorOffset + 2;
    return {
      updatedText,
      newSelectionStart: newPos,
      newSelectionEnd: newPos,
      handled: true,
    };
  } else {
    // Outdent: Remove up to 2 leading spaces if present
    const leadingSpaces = currentLine.match(/^ {1,2}/);
    if (!leadingSpaces) {
      return null;
    }
    const removedCount = leadingSpaces[0].length;
    const updatedText = text.slice(0, lineStart) + text.slice(lineStart + removedCount);
    const newPos = Math.max(lineStart, cursorOffset - removedCount);
    return {
      updatedText,
      newSelectionStart: newPos,
      newSelectionEnd: newPos,
      handled: true,
    };
  }
}

/**
 * Toggle task list item checkbox (- [ ] <-> - [x]).
 */
export function toggleTaskList(
  text: string,
  cursorOffset: number
): KeyActionResult | null {
  const { lineStart, lineEnd, currentLine } = getLineBounds(text, cursorOffset);

  // Case 1: Unchecked to Checked
  if (/^(\s*[-*+]\s+)\[ \]/i.test(currentLine)) {
    const updatedLine = currentLine.replace(/^(\s*[-*+]\s+)\[ \]/i, '$1[x]');
    const updatedText = text.slice(0, lineStart) + updatedLine + text.slice(lineEnd);
    return {
      updatedText,
      newSelectionStart: cursorOffset,
      newSelectionEnd: cursorOffset,
      handled: true,
    };
  }

  // Case 2: Checked to Unchecked
  if (/^(\s*[-*+]\s+)\[[xX]\]/.test(currentLine)) {
    const updatedLine = currentLine.replace(/^(\s*[-*+]\s+)\[[xX]\]/, '$1[ ]');
    const updatedText = text.slice(0, lineStart) + updatedLine + text.slice(lineEnd);
    return {
      updatedText,
      newSelectionStart: cursorOffset,
      newSelectionEnd: cursorOffset,
      handled: true,
    };
  }

  // Case 3: Regular list item -> convert to task item
  if (/^(\s*[-*+]\s+)(?!\[[ xX]\])/.test(currentLine)) {
    const updatedLine = currentLine.replace(/^(\s*[-*+]\s+)/, '$1[ ] ');
    const updatedText = text.slice(0, lineStart) + updatedLine + text.slice(lineEnd);
    const newPos = cursorOffset + 4;
    return {
      updatedText,
      newSelectionStart: newPos,
      newSelectionEnd: newPos,
      handled: true,
    };
  }

  return null;
}

/**
 * Toggle inline formatting wrap around selection.
 */
export function toggleFormatting(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  wrapper: '**' | '*' | '~~' | '$' | '`'
): KeyActionResult {
  const wrapLen = wrapper.length;
  const isCollapsed = selectionStart === selectionEnd;

  if (isCollapsed) {
    // If collapsed, insert wrapper twice and put cursor between them
    const updatedText =
      text.slice(0, selectionStart) + wrapper + wrapper + text.slice(selectionEnd);
    const newPos = selectionStart + wrapLen;
    return {
      updatedText,
      newSelectionStart: newPos,
      newSelectionEnd: newPos,
      handled: true,
    };
  }

  const selectedText = text.slice(selectionStart, selectionEnd);

  // Check if selection itself is already wrapped
  if (
    selectedText.startsWith(wrapper) &&
    selectedText.endsWith(wrapper) &&
    selectedText.length >= wrapLen * 2
  ) {
    const unwrapped = selectedText.slice(wrapLen, -wrapLen);
    const updatedText = text.slice(0, selectionStart) + unwrapped + text.slice(selectionEnd);
    return {
      updatedText,
      newSelectionStart: selectionStart,
      newSelectionEnd: selectionStart + unwrapped.length,
      handled: true,
    };
  }

  // Check if text immediately surrounding selection is wrapped (do not strip half of `**` when toggling `*`)
  const before = text.slice(Math.max(0, selectionStart - wrapLen), selectionStart);
  const after = text.slice(selectionEnd, selectionEnd + wrapLen);
  const isPartOfDoubleWrapper =
    wrapper === '*' &&
    (text[selectionStart - 2] === '*' || text[selectionEnd + 1] === '*');
  if (before === wrapper && after === wrapper && !isPartOfDoubleWrapper) {
    const updatedText =
      text.slice(0, selectionStart - wrapLen) + selectedText + text.slice(selectionEnd + wrapLen);
    return {
      updatedText,
      newSelectionStart: selectionStart - wrapLen,
      newSelectionEnd: selectionEnd - wrapLen,
      handled: true,
    };
  }

  // Otherwise, wrap selection
  const wrapped = wrapper + selectedText + wrapper;
  const updatedText = text.slice(0, selectionStart) + wrapped + text.slice(selectionEnd);
  return {
    updatedText,
    newSelectionStart: selectionStart,
    newSelectionEnd: selectionStart + wrapped.length,
    handled: true,
  };
}

/**
 * Smart URL Paste: If text is selected and clipboard contains a valid URL,
 * format as `[selectedText](url)`.
 */
export function handleSmartUrlPaste(
  selectedText: string,
  pastedText: string
): string | null {
  const trimmedUrl = pastedText.trim();
  const isUrl = /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(trimmedUrl);
  if (!isUrl || selectedText.trim().length === 0) {
    return null;
  }
  // Disallow multiline selection for link creation
  if (selectedText.includes('\n') || selectedText.includes('\r')) {
    return null;
  }
  // If already a markdown link [Title](url), replace url
  const existingLinkMatch = selectedText.match(/^\[(.*)\]\([^)]+\)$/);
  if (existingLinkMatch) {
    return `[${existingLinkMatch[1]}](${trimmedUrl})`;
  }
  return `[${selectedText}](${trimmedUrl})`;
}

/**
 * Clean markdown markup from heading text for safe display in TOC link labels.
 */
function cleanHeadingForToc(heading: string): string {
  return heading
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // [link](url) -> link
    .replace(/[*_~`]/g, '') // remove *, _, ~, `
    .trim();
}

/**
 * Generate anchor slug for heading (GitHub Flavored Markdown compliant).
 */
function slugifyHeading(heading: string): string {
  const cleaned = cleanHeadingForToc(heading);
  return cleaned
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, '') // preserve letters, numbers, whitespace, hyphens across all languages
    .replace(/\s+/g, '-');
}

interface HeadingItem {
  level: number;
  text: string;
  slug: string;
}

export interface OutlineHeadingItem extends HeadingItem {
  line: number;
  index: number;
}

/**
 * Parse all headings (H1-H6) from markdown text with 1-based line numbers and order index.
 */
export function extractOutlineHeadings(markdown: string): OutlineHeadingItem[] {
  const headings: OutlineHeadingItem[] = [];
  const fm = splitYamlFrontmatter(markdown);
  const body = fm.body;
  const frontmatterLineOffset =
    fm.frontmatterBody !== null
      ? markdown.slice(0, markdown.length - body.length).split(/\r?\n/).length - 1
      : 0;
  const lines = body.split(/\r?\n/);
  let fenceState: CodeFenceState = null;

  const slugCounts = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const stepped = stepCodeFenceState(line, fenceState);
    if (stepped.isFenceLine) {
      fenceState = stepped.next;
      continue;
    }
    if (fenceState !== null) {
      continue;
    }

    const match = line.match(/^(#{1,6})\s+(.+)$/);
    if (match) {
      const level = match[1].length;
      const rawHeading = match[2].trim();
      const headingText = cleanHeadingForToc(rawHeading);
      let slug = slugifyHeading(rawHeading);

      // Handle duplicate slugs by appending -1, -2 etc.
      const count = slugCounts.get(slug) || 0;
      slugCounts.set(slug, count + 1);
      if (count > 0) {
        slug = `${slug}-${count}`;
      }

      headings.push({
        level,
        text: headingText,
        slug,
        line: frontmatterLineOffset + i + 1,
        index: headings.length,
      });
    }
  }
  return headings;
}

/**
 * Parse all headings (H1-H6) from markdown text.
 */
export function extractHeadings(markdown: string): HeadingItem[] {
  return extractOutlineHeadings(markdown).map(({ level, text, slug }) => ({
    level,
    text,
    slug,
  }));
}

/**
 * Find the UTF-16 offset of the start of a 1-based line number (clamped safely).
 */
export function findLineStartOffset(text: string, lineNumber: number): number {
  if (!text || lineNumber <= 1) {
    return 0;
  }
  let currentLine = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      currentLine++;
      if (currentLine === lineNumber) {
        return i + 1;
      }
    }
  }
  // Clamp to start of last line if lineNumber exceeds total lines
  const lastNewline = text.lastIndexOf('\n');
  return lastNewline === -1 ? 0 : lastNewline + 1;
}

/**
 * Generate Markdown Table of Contents block from headings.
 */
export function generateTableOfContents(markdown: string): string {
  const headings = extractHeadings(markdown);
  if (headings.length === 0) {
    return '<!-- TOC -->\n<!-- /TOC -->';
  }

  const minLevel = Math.min(...headings.map((h) => h.level));
  const listItems = headings.map((h) => {
    const indentLevel = Math.max(0, h.level - minLevel);
    const indent = '  '.repeat(indentLevel);
    return `${indent}- [${h.text}](#${h.slug})`;
  });

  return `<!-- TOC -->\n\n${listItems.join('\n')}\n\n<!-- /TOC -->`;
}

/**
 * Determine whether a character offset lies inside a CommonMark fenced code block.
 */
export function isOffsetInsideCodeFence(text: string, offset: number): boolean {
  const before = text.slice(0, Math.max(0, offset));
  const lines = before.split(/\r?\n/);
  // Inspect only lines strictly before the current line
  let fenceState: CodeFenceState = null;
  for (let i = 0; i < lines.length - 1; i++) {
    fenceState = stepCodeFenceState(lines[i], fenceState).next;
  }
  return fenceState !== null;
}

/**
 * Insert or update TOC in the markdown text.
 */
export function updateOrInsertTableOfContents(markdown: string): string {
  const tocBlock = generateTableOfContents(markdown);
  const tocRegex = /<!--\s*TOC\s*-->[\s\S]*?<!--\s*\/TOC\s*-->/i;

  // Locate an existing TOC marker block outside CommonMark fenced code blocks
  let matchStart = -1;
  let matchEnd = -1;
  const lineStarts: number[] = [];
  const lineTexts: string[] = [];
  {
    let pos = 0;
    while (pos <= markdown.length) {
      const nl = markdown.indexOf('\n', pos);
      const end = nl === -1 ? markdown.length : nl;
      lineStarts.push(pos);
      lineTexts.push(markdown.slice(pos, end));
      if (nl === -1) {
        break;
      }
      pos = nl + 1;
    }
  }
  let fenceState: CodeFenceState = null;
  let openTocStart = -1;
  for (let i = 0; i < lineTexts.length; i++) {
    const line = lineTexts[i];
    const stepped = stepCodeFenceState(line, fenceState);
    if (stepped.isFenceLine) {
      fenceState = stepped.next;
      continue;
    }
    if (fenceState !== null) {
      continue;
    }
    if (openTocStart < 0) {
      const openMatch = /<!--\s*TOC\s*-->/i.exec(line);
      if (openMatch) {
        openTocStart = lineStarts[i] + openMatch.index;
        const sameLineClose = /<!--\s*\/TOC\s*-->/i.exec(
          line.slice(openMatch.index + openMatch[0].length),
        );
        if (sameLineClose) {
          matchStart = openTocStart;
          matchEnd =
            openTocStart +
            openMatch[0].length +
            sameLineClose.index +
            sameLineClose[0].length;
          break;
        }
      }
    } else {
      const closeMatch = /<!--\s*\/TOC\s*-->/i.exec(line);
      if (closeMatch) {
        matchStart = openTocStart;
        matchEnd = lineStarts[i] + closeMatch.index + closeMatch[0].length;
        break;
      }
    }
  }

  if (matchStart >= 0 && matchEnd >= matchStart) {
    return markdown.slice(0, matchStart) + tocBlock + markdown.slice(matchEnd);
  }
  // Defensive fallback only if no fenced code block exists
  if (fenceState === null && !/^\s*(?:`{3,}|~{3,})/m.test(markdown) && tocRegex.test(markdown)) {
    return markdown.replace(tocRegex, () => tocBlock);
  }

  // If no TOC exists, insert at the beginning (or after YAML frontmatter)
  const fm = splitYamlFrontmatter(markdown);
  if (fm.frontmatterBody !== null) {
    const eol: '\n' | '\r\n' = markdown.includes('\r\n') ? '\r\n' : '\n';
    const normalizedToc = eol === '\r\n' ? tocBlock.replace(/\r?\n/g, '\r\n') : tocBlock;
    const bodyPrefix =
      fm.body.trimStart().length > 0 ? `${normalizedToc}${eol}${eol}${fm.body}` : normalizedToc;
    return joinYamlFrontmatter(fm.frontmatterBody, bodyPrefix, eol);
  }

  return `${tocBlock}\n\n${markdown}`;
}
