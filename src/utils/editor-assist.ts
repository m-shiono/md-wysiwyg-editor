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

export type CodeFenceState = { char: '`' | '~'; len: number } | null;

export function stepCodeFenceState(line: string, state: CodeFenceState): { next: CodeFenceState; isFenceLine: boolean } {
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

export type TocSlugStyle = 'github' | 'gitlab';

export interface TocOptions {
  minLevel?: number;
  maxLevel?: number;
  slugStyle?: TocSlugStyle;
  respectOmitComment?: boolean;
}

export interface ResolvedTocOptions {
  minLevel: number;
  maxLevel: number;
  slugStyle: TocSlugStyle;
  respectOmitComment: boolean;
}

export interface ShiftHeadingLevelsResult {
  updatedText: string;
  newSelectionStart: number;
  newSelectionEnd: number;
  changed: boolean;
}

const OMIT_TOC_INLINE_RE = /\s*<!--\s*omit\s+(?:from|in)\s+toc\s*-->\s*$/i;
const OMIT_TOC_LINE_RE = /^\s*<!--\s*omit\s+(?:from|in)\s+toc\s*-->\s*$/i;
const TOC_OPEN_RE = /<!--\s*TOC\s*-->/i;
const TOC_CLOSE_RE = /<!--\s*\/TOC\s*-->/i;

function clampHeadingLevel(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.min(6, Math.max(1, Math.floor(raw)));
}

/** Normalize TOC options with safe bounds clamping and fallback defaults. */
export function resolveTocOptions(raw?: Record<string, unknown> | TocOptions): ResolvedTocOptions {
  const minLevel = clampHeadingLevel(raw?.minLevel, 1);
  const rawMaxLevel = clampHeadingLevel(raw?.maxLevel, 6);
  const maxLevel = rawMaxLevel < minLevel ? minLevel : rawMaxLevel;
  const slugStyle: TocSlugStyle = raw?.slugStyle === 'gitlab' ? 'gitlab' : 'github';
  const respectOmitComment = raw?.respectOmitComment === true;
  return { minLevel, maxLevel, slugStyle, respectOmitComment };
}

/**
 * Clean markdown markup from heading text for safe display in TOC link labels.
 * Strips emphasis delimiters (`_italic_`, `__bold__`) at non-word boundaries while
 * preserving literal underscores inside identifiers (`foo_bar`).
 */
function cleanHeadingForToc(heading: string): string {
  let out = heading;
  if (out.includes('<!--')) {
    // A marker copied into a link label would close the generated block early.
    out = out.replace(OMIT_TOC_INLINE_RE, '').replace(/<!--\s*\/?TOC\s*-->/gi, '');
  }
  if (out.includes('](')) {
    out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  }
  if (/[*~`]/.test(out)) {
    out = out.replace(/[*~`]/g, '');
  }
  if (out.includes('_')) {
    out = out
      .replace(/(?<![\p{L}\p{N}_])__([^_]+?)__(?![\p{L}\p{N}_])/gu, '$1')
      .replace(/(?<![\p{L}\p{N}_])_([^_]+?)_(?![\p{L}\p{N}_])/gu, '$1');
  }
  return out.trim();
}

/**
 * Generate anchor slug from already-cleaned heading text (GitHub or GitLab compliant; preserves identifier `_`).
 */
function slugifyCleanedHeading(cleanedHeading: string, slugStyle: TocSlugStyle = 'github'): string {
  const cleaned = cleanedHeading
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '');
  if (slugStyle === 'gitlab') {
    return cleaned.replace(/[\s-]+/g, '-').replace(/^-+|-+$/g, '');
  }
  return cleaned.replace(/\s+/g, '-');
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

interface ScanResult {
  headings: OutlineHeadingItem[];
  tocMatchStart: number;
  tocMatchEnd: number;
  frontmatterBody: string | null;
  body: string;
}

function scanHeadingsAndTocBounds(
  markdown: string,
  options: ResolvedTocOptions,
  findTocBounds: boolean,
): ScanResult {
  const headings: OutlineHeadingItem[] = [];
  const fm = splitYamlFrontmatter(markdown);
  const body = fm.body;
  const bodyOffset = markdown.length - body.length;
  const frontmatterLineOffset =
    fm.frontmatterBody !== null
      ? markdown.slice(0, bodyOffset).split(/\r?\n/).length - 1
      : 0;

  const usedSlugs = new Set<string>();
  let fenceState: CodeFenceState = null;
  let prevNonBlankWasOmit = false;
  let openTocStart = -1;
  let tocMatchStart = -1;
  let tocMatchEnd = -1;

  let pos = 0;
  let lineIdx = 0;
  while (pos <= body.length) {
    const nl = body.indexOf('\n', pos);
    const rawEnd = nl === -1 ? body.length : nl;
    const lineEnd = rawEnd > pos && body[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
    const line = body.slice(pos, lineEnd);

    const stepped = stepCodeFenceState(line, fenceState);
    if (stepped.isFenceLine) {
      fenceState = stepped.next;
    } else if (fenceState === null) {
      if (findTocBounds && tocMatchStart < 0) {
        if (openTocStart < 0) {
          const openMatch = TOC_OPEN_RE.exec(line);
          if (openMatch) {
            openTocStart = bodyOffset + pos + openMatch.index;
            const sameLineClose = TOC_CLOSE_RE.exec(
              line.slice(openMatch.index + openMatch[0].length),
            );
            if (sameLineClose) {
              tocMatchStart = openTocStart;
              tocMatchEnd =
                openTocStart +
                openMatch[0].length +
                sameLineClose.index +
                sameLineClose[0].length;
            }
          }
        } else {
          const closeMatch = TOC_CLOSE_RE.exec(line);
          if (closeMatch) {
            tocMatchStart = openTocStart;
            tocMatchEnd = bodyOffset + pos + closeMatch.index + closeMatch[0].length;
          }
        }
      }

      if (line.trim() !== '') {
        if (OMIT_TOC_LINE_RE.test(line)) {
          prevNonBlankWasOmit = true;
        } else {
          const match = line.match(/^(#{1,6})\s+(.+)$/);
          if (match) {
            const level = match[1].length;
            const rawHeading = match[2].trim();
            const hasInlineOmit = rawHeading.includes('<!--') && OMIT_TOC_INLINE_RE.test(rawHeading);
            const isOmitted = hasInlineOmit || prevNonBlankWasOmit;
            prevNonBlankWasOmit = false;

            const inLevelRange = level >= options.minLevel && level <= options.maxLevel;
            if (inLevelRange && !(options.respectOmitComment && isOmitted)) {
              const headingText = cleanHeadingForToc(rawHeading);
              const baseSlug = slugifyCleanedHeading(headingText, options.slugStyle);
              let slug = baseSlug;
              if (usedSlugs.has(slug)) {
                let n = 1;
                while (usedSlugs.has(`${baseSlug}-${n}`)) {
                  n += 1;
                }
                slug = `${baseSlug}-${n}`;
              }
              usedSlugs.add(slug);

              headings.push({
                level,
                text: headingText,
                slug,
                line: frontmatterLineOffset + lineIdx + 1,
                index: headings.length,
              });
            }
          } else {
            prevNonBlankWasOmit = false;
          }
        }
      }
    }

    if (nl === -1) {
      break;
    }
    pos = nl + 1;
    lineIdx += 1;
  }

  return {
    headings,
    tocMatchStart,
    tocMatchEnd,
    frontmatterBody: fm.frontmatterBody,
    body,
  };
}

function formatTocBlock(headings: HeadingItem[]): string {
  if (headings.length === 0) {
    return '<!-- TOC -->\n<!-- /TOC -->';
  }
  let minLevel = 6;
  for (const h of headings) {
    if (h.level < minLevel) {
      minLevel = h.level;
    }
  }
  const listItems = headings.map((h) => {
    const indentLevel = Math.max(0, h.level - minLevel);
    const indent = '  '.repeat(indentLevel);
    return `${indent}- [${h.text}](#${h.slug})`;
  });
  return `<!-- TOC -->\n\n${listItems.join('\n')}\n\n<!-- /TOC -->`;
}

/**
 * Parse headings (H1-H6) from markdown text with 1-based line numbers and order index.
 * Defaults to `minLevel: 1, maxLevel: 6, slugStyle: 'github', respectOmitComment: false`
 * so Outline panel and HTML export title extraction remain unaffected by omit comments.
 */
export function extractOutlineHeadings(
  markdown: string,
  options?: TocOptions,
): OutlineHeadingItem[] {
  const resolved = resolveTocOptions(options);
  return scanHeadingsAndTocBounds(markdown, resolved, false).headings;
}

/**
 * Parse all headings (H1-H6) from markdown text.
 */
export function extractHeadings(markdown: string, options?: TocOptions): HeadingItem[] {
  return extractOutlineHeadings(markdown, options).map(({ level, text, slug }) => ({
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
 * Generate Markdown Table of Contents block from headings (always honors omit comments).
 */
export function generateTableOfContents(
  markdown: string,
  options?: Omit<TocOptions, 'respectOmitComment'>,
): string {
  const resolved = resolveTocOptions({ ...options, respectOmitComment: true });
  return formatTocBlock(scanHeadingsAndTocBounds(markdown, resolved, false).headings);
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
 * Insert or update TOC in the markdown text using a single scan pass.
 */
export function updateOrInsertTableOfContents(
  markdown: string,
  options?: Omit<TocOptions, 'respectOmitComment'>,
): string {
  const resolved = resolveTocOptions({ ...options, respectOmitComment: true });
  const scan = scanHeadingsAndTocBounds(markdown, resolved, true);
  // Headings between the markers are replaced below, so they must not be listed
  // (listing them made a second update produce a different TOC).
  const headings =
    scan.tocMatchStart < 0
      ? scan.headings
      : scanHeadingsAndTocBounds(
          `${markdown.slice(0, scan.tocMatchStart)}\n${markdown.slice(scan.tocMatchEnd)}`,
          resolved,
          false,
        ).headings;
  const rawTocBlock = formatTocBlock(headings);
  const eol: '\n' | '\r\n' = markdown.includes('\r\n') ? '\r\n' : '\n';
  const tocBlock = eol === '\r\n' ? rawTocBlock.replace(/\r?\n/g, '\r\n') : rawTocBlock;

  if (scan.tocMatchStart >= 0 && scan.tocMatchEnd >= scan.tocMatchStart) {
    return (
      markdown.slice(0, scan.tocMatchStart) +
      tocBlock +
      markdown.slice(scan.tocMatchEnd)
    );
  }

  // If no TOC exists, insert at the beginning (or after YAML frontmatter)
  if (scan.frontmatterBody !== null) {
    const bodyPrefix =
      scan.body.trimStart().length > 0 ? `${tocBlock}${eol}${eol}${scan.body}` : tocBlock;
    return joinYamlFrontmatter(scan.frontmatterBody, bodyPrefix, eol);
  }

  return `${tocBlock}${eol}${eol}${markdown}`;
}

/**
 * Promote (`delta: -1`) or demote (`delta: 1`) ATX heading levels on the cursor line
 * or within `[startOffset, endOffset]` (non-cascading). Preserves YAML frontmatter,
 * fenced code blocks, and line endings, returning `changed: false` on no-op.
 */
export function shiftHeadingLevels(
  markdown: string,
  startOffset: number,
  endOffset: number,
  delta: -1 | 1,
): ShiftHeadingLevelsResult {
  const selStart = Math.max(0, Math.min(markdown.length, Math.min(startOffset, endOffset)));
  const selEnd = Math.max(selStart, Math.min(markdown.length, Math.max(startOffset, endOffset)));
  const fm = splitYamlFrontmatter(markdown);
  const body = fm.body;
  const bodyOffset = markdown.length - body.length;

  let fenceState: CodeFenceState = null;
  let changed = false;
  let startDelta = 0;
  let endDelta = 0;
  const outParts: string[] = [];
  if (bodyOffset > 0) {
    outParts.push(markdown.slice(0, bodyOffset));
  }

  let pos = 0;
  while (pos <= body.length) {
    const nl = body.indexOf('\n', pos);
    const rawEnd = nl === -1 ? body.length : nl;
    const hasCr = rawEnd > pos && body[rawEnd - 1] === '\r';
    const contentEnd = hasCr ? rawEnd - 1 : rawEnd;
    const line = body.slice(pos, contentEnd);
    const eolPart = body.slice(contentEnd, nl === -1 ? body.length : nl + 1);

    const stepped = stepCodeFenceState(line, fenceState);
    let nextLine = line;
    if (stepped.isFenceLine) {
      fenceState = stepped.next;
    } else if (fenceState === null) {
      const absStart = bodyOffset + pos;
      const absEnd = bodyOffset + contentEnd;
      const overlaps =
        selStart === selEnd
          ? absStart <= selStart && selStart <= absEnd
          : absStart < selEnd && selStart < absEnd;
      if (overlaps) {
        const headingMatch = line.match(/^(#{1,6})(\s+.*)$/);
        if (headingMatch) {
          const curLevel = headingMatch[1].length;
          const nextLevel = Math.min(6, Math.max(1, curLevel + delta));
          if (nextLevel !== curLevel) {
            const diff = nextLevel - curLevel;
            nextLine = `${'#'.repeat(nextLevel)}${headingMatch[2]}`;
            changed = true;
            if (absStart < selStart) {
              startDelta += diff;
            }
            if (absStart < selEnd) {
              endDelta += diff;
            }
          }
        }
      }
    }

    outParts.push(nextLine, eolPart);
    if (nl === -1) {
      break;
    }
    pos = nl + 1;
  }

  if (!changed) {
    return {
      updatedText: markdown,
      newSelectionStart: selStart,
      newSelectionEnd: selEnd,
      changed: false,
    };
  }
  const updatedText = outParts.join('');
  const newSelectionStart = Math.max(0, Math.min(updatedText.length, selStart + startDelta));
  const newSelectionEnd = Math.max(
    newSelectionStart,
    Math.min(updatedText.length, selEnd + endDelta),
  );
  return { updatedText, newSelectionStart, newSelectionEnd, changed: true };
}
