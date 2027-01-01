/**
 * Markdown Table Formatter and Navigation Utility
 */

export type TablePipeAlignment = 'aligned' | 'compact';

export function normalizeTablePipeAlignment(value: unknown): TablePipeAlignment {
  return value === 'compact' ? 'compact' : 'aligned';
}

const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f000, 0x1f9ff],
  [0x20000, 0x3ffff],
];

function isWideCodePoint(codePoint: number): boolean {
  if (codePoint < 0x1100 || codePoint === 0x303f) {
    return false;
  }
  let lo = 0;
  let hi = WIDE_RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = WIDE_RANGES[mid];
    if (codePoint < range[0]) {
      hi = mid - 1;
    } else if (codePoint > range[1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export function padMatrixColumns(rows: string[][], minCols = 1): string[][] {
  let maxCols = minCols;
  for (const r of rows) {
    if (r.length > maxCols) {
      maxCols = r.length;
    }
  }
  return rows.map((row) => {
    const filled = [...row];
    while (filled.length < maxCols) {
      filled.push('');
    }
    return filled;
  });
}

/**
 * Calculate visual display width of a string considering East Asian Width and Unicode code points.
 * Full-width characters (Hiragana, Katakana, CJK Ideographs, full-width punctuation/ascii,
 * emojis and SIP/TIP ideographs) count as 2 width units, whereas standard ASCII and half-width count as 1.
 */
export function calculateStringWidth(str: string): number {
  let width = 0;
  let i = 0;
  while (i < str.length) {
    const codePoint = str.codePointAt(i);
    if (codePoint === undefined) {
      break;
    }

    // Advance index by 2 if surrogate pair (codePoint >= 0x10000), else 1
    i += codePoint >= 0x10000 ? 2 : 1;

    // Zero-width / non-printing characters (control chars, combining marks, ZWSP/ZWNJ/ZWJ, BOM, variation selectors)
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0x0300 && codePoint <= 0x036f) || // Combining Diacritical Marks
      (codePoint >= 0x1ab0 && codePoint <= 0x1aff) || // Combining Diacritical Marks Extended
      (codePoint >= 0x1dc0 && codePoint <= 0x1dff) || // Combining Diacritical Marks Supplement
      (codePoint >= 0x20d0 && codePoint <= 0x20ff) || // Combining Diacritical Marks for Symbols
      codePoint === 0x200b || // Zero-width space
      codePoint === 0x200c || // Zero-width non-joiner
      codePoint === 0x200d || // Zero-width joiner
      codePoint === 0x3099 || // Combining Katakana-Hiragana Voiced Sound Mark
      codePoint === 0x309a || // Combining Katakana-Hiragana Semi-Voiced Sound Mark
      (codePoint >= 0xfe20 && codePoint <= 0xfe2f) || // Combining Half Marks
      codePoint === 0xfeff || // BOM / Zero-width no-break space
      (codePoint >= 0xfe00 && codePoint <= 0xfe0f) || // Variation Selectors 1-16
      (codePoint >= 0xe0100 && codePoint <= 0xe01ef) // Variation Selectors Supplement
    ) {
      continue;
    }

    width += isWideCodePoint(codePoint) ? 2 : 1;
  }
  return width;
}

/**
 * Detect delimiter alignment pattern: :---:, :---, ---:, or ---
 */
export function parseDelimiterAlignment(cellText: string): 'left' | 'center' | 'right' | 'none' {
  const trimmed = cellText.trim();
  const startsWithColon = trimmed.startsWith(':');
  const endsWithColon = trimmed.endsWith(':');
  if (startsWithColon && endsWithColon) {
    return 'center';
  }
  if (startsWithColon) {
    return 'left';
  }
  if (endsWithColon) {
    return 'right';
  }
  return 'none';
}

/**
 * Format delimiter cell with appropriate alignment colons and min width.
 */
export function formatDelimiterCell(
  align: 'left' | 'center' | 'right' | 'none',
  width: number,
): string {
  if (align === 'center') {
    const hyphens = Math.max(3, width - 2);
    return `:${'-'.repeat(hyphens)}:`;
  }
  if (align === 'left') {
    const hyphens = Math.max(3, width - 1);
    return `:${'-'.repeat(hyphens)}`;
  }
  if (align === 'right') {
    const hyphens = Math.max(3, width - 1);
    return `${'-'.repeat(hyphens)}:`;
  }
  return '-'.repeat(Math.max(3, width));
}

/**
 * Pad a cell string to the target width based on alignment.
 */
function padCell(
  content: string,
  targetWidth: number,
  align: 'left' | 'center' | 'right' | 'none',
): string {
  const currentWidth = calculateStringWidth(content);
  const paddingNeeded = Math.max(0, targetWidth - currentWidth);
  if (paddingNeeded === 0) {
    return content;
  }
  if (align === 'right') {
    return ' '.repeat(paddingNeeded) + content;
  }
  if (align === 'center') {
    const leftPad = Math.floor(paddingNeeded / 2);
    const rightPad = paddingNeeded - leftPad;
    return ' '.repeat(leftPad) + content + ' '.repeat(rightPad);
  }
  // Default to left align
  return content + ' '.repeat(paddingNeeded);
}

/**
 * Check if a single line is a markdown table delimiter row (e.g. | --- | :---: |)
 */
export function isDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) {
    return false;
  }
  const hasLeadingPipe = trimmed.startsWith('|');
  const hasTrailingPipe = trimmed.endsWith('|');
  // Reject broken single-sided delimiter lines like "| ---" or "--- |" with no internal separator
  if (hasLeadingPipe !== hasTrailingPipe) {
    const inner = hasLeadingPipe ? trimmed.slice(1) : trimmed.slice(0, -1);
    if (!inner.includes('|')) {
      return false;
    }
  }
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

/**
 * Check if a single line looks like a markdown table row (contains pipe)
 */
function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|');
}

/** Return true when `line[idx]` is an unescaped pipe (even number of preceding backslashes). */
function isUnescapedPipeAt(line: string, idx: number): boolean {
  if (line[idx] !== '|') {
    return false;
  }
  let backslashCount = 0;
  for (let j = idx - 1; j >= 0 && line[j] === '\\'; j--) {
    backslashCount++;
  }
  return backslashCount % 2 === 0;
}

/** Precompute last starting offset for each backtick run length for O(L) matching. */
function buildLastBacktickRunMap(line: string): Map<number, number> {
  const lastByLen = new Map<number, number>();
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '`') {
      let j = i;
      while (j < line.length && line[j] === '`') {
        j++;
      }
      lastByLen.set(j - i, i);
      i = j - 1;
    }
  }
  return lastByLen;
}

/**
 * Split a table row into cells, taking care of escaped pipes \| and inline code spans `...`
 */
export function splitRowCells(row: string): string[] {
  const trimmed = row.trim();
  // Strip outer pipes if present
  let inner = trimmed;
  if (inner.startsWith('|')) {
    inner = inner.slice(1);
  }
  if (isUnescapedPipeAt(inner, inner.length - 1)) {
    inner = inner.slice(0, -1);
  }

  const lastBacktickRun = inner.includes('`') ? buildLastBacktickRunMap(inner) : null;
  const cells: string[] = [];
  let current = '';
  let escaped = false;
  let codeFenceLen = 0;

  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (codeFenceLen > 0) {
      if (char === '`') {
        let j = i;
        while (j < inner.length && inner[j] === '`') {
          j++;
        }
        const runLen = j - i;
        current += inner.slice(i, j);
        if (runLen === codeFenceLen) {
          codeFenceLen = 0;
        }
        i = j - 1;
      } else {
        current += char;
      }
      continue;
    }

    if (escaped) {
      current += char;
      escaped = false;
    } else if (char === '\\') {
      current += char;
      escaped = true;
    } else if (char === '`') {
      let j = i;
      while (j < inner.length && inner[j] === '`') {
        j++;
      }
      const runLen = j - i;
      // CommonMark §6.1: only open a code span when an exact matching closing run exists
      if ((lastBacktickRun?.get(runLen) ?? -1) > i) {
        codeFenceLen = runLen;
      }
      current += inner.slice(i, j);
      i = j - 1;
    } else if (char === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Format a Markdown table block (all consecutive lines).
 */
export function formatMarkdownTable(
  tableSource: string,
  alignment: TablePipeAlignment = 'aligned',
): string {
  const lines = tableSource.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return tableSource;
  }

  // Parse lines into 2D cell array and normalize column count
  const normalizedRows = padMatrixColumns(lines.map(splitRowCells));
  const columnCount = normalizedRows[0].length;

  // Identify delimiter row index (usually index 1)
  let delimiterIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isDelimiterRow(lines[i])) {
      delimiterIndex = i;
      break;
    }
  }

  // Determine alignments per column
  const alignments: ('left' | 'center' | 'right' | 'none')[] = [];
  if (delimiterIndex !== -1) {
    const delimiterCells = normalizedRows[delimiterIndex];
    for (let c = 0; c < columnCount; c++) {
      alignments.push(parseDelimiterAlignment(delimiterCells[c] || '---'));
    }
  } else {
    for (let c = 0; c < columnCount; c++) {
      alignments.push('none');
    }
  }

  if (alignment === 'compact') {
    // Compact: minimal 1-space padding: | cell | cell |
    return normalizedRows
      .map((row, rIdx) => {
        if (rIdx === delimiterIndex) {
          const cells = row.map((_, cIdx) => formatDelimiterCell(alignments[cIdx], 3));
          return `| ${cells.join(' | ')} |`;
        }
        return `| ${row.join(' | ')} |`;
      })
      .join('\n');
  }

  // Aligned: calculate max width for each column (respect minimum delimiter width: :--- = 4, :---: = 5, --- = 3)
  const colWidths: number[] = alignments.map((a) => {
    if (a === 'center') return 5;
    if (a === 'left' || a === 'right') return 4;
    return 3;
  });
  for (let rIdx = 0; rIdx < normalizedRows.length; rIdx++) {
    if (rIdx === delimiterIndex) {
      continue;
    }
    const row = normalizedRows[rIdx];
    for (let cIdx = 0; cIdx < columnCount; cIdx++) {
      const w = calculateStringWidth(row[cIdx]);
      if (w > colWidths[cIdx]) {
        colWidths[cIdx] = w;
      }
    }
  }

  return normalizedRows
    .map((row, rIdx) => {
      if (rIdx === delimiterIndex) {
        const cells = row.map((_, cIdx) => formatDelimiterCell(alignments[cIdx], colWidths[cIdx]));
        return `| ${cells.join(' | ')} |`;
      }
      const cells = row.map((cell, cIdx) => padCell(cell, colWidths[cIdx], alignments[cIdx]));
      return `| ${cells.join(' | ')} |`;
    })
    .join('\n');
}

interface TableBlockRange {
  startOffset: number;
  endOffset: number;
  tableText: string;
  cursorRow: number;
  cursorCol: number;
  columnCount: number;
  rowCount: number;
}

/**
 * Locate table block at cursor position in full text.
 */
export function findTableBlockAtCursor(text: string, cursorOffset: number): TableBlockRange | null {
  const lines = text.split('\n');
  let currentOffset = 0;
  let cursorLineIdx = -1;
  let cursorColInLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineLen = lines[i].length;
    const lineEnd = currentOffset + lineLen;
    if (cursorOffset >= currentOffset && cursorOffset <= lineEnd) {
      cursorLineIdx = i;
      cursorColInLine = cursorOffset - currentOffset;
      break;
    }
    currentOffset += lineLen + 1; // +1 for '\n'
  }

  if (cursorLineIdx === -1 || !isTableRow(lines[cursorLineIdx])) {
    return null;
  }

  // Scan backwards for table start
  let startLine = cursorLineIdx;
  while (startLine > 0 && isTableRow(lines[startLine - 1])) {
    startLine--;
  }

  // Scan forwards for table end
  let endLine = cursorLineIdx;
  while (endLine < lines.length - 1 && isTableRow(lines[endLine + 1])) {
    endLine++;
  }

  // Calculate start and end character offsets
  let startOffset = 0;
  for (let i = 0; i < startLine; i++) {
    startOffset += lines[i].length + 1;
  }

  const tableLines = lines.slice(startLine, endLine + 1);
  const tableText = tableLines.join('\n');
  const endOffset = startOffset + tableText.length;

  // Determine cursor row and col within table
  const relativeRow = cursorLineIdx - startLine;
  const cursorLineText = lines[cursorLineIdx];

  // Count pipes before cursor in this line to determine column (ignoring pipes inside code spans)
  const pipeCount = findPipeIndices(cursorLineText, cursorColInLine).length;
  const relativeCol = Math.max(0, pipeCount - 1);

  const parsed = tableLines.map(splitRowCells);
  const columnCount = Math.max(...parsed.map((r) => r.length), 1);

  return {
    startOffset,
    endOffset,
    tableText,
    cursorRow: relativeRow,
    cursorCol: relativeCol,
    columnCount,
    rowCount: tableLines.length,
  };
}

interface TableNavigationResult {
  updatedText: string;
  newCursorOffset: number;
  tableRange?: {
    startOffset: number;
    endOffset: number;
    tableText: string;
  };
}

function lineStartOffset(baseOffset: number, lines: string[], lineIndex: number): number {
  let offset = baseOffset;
  for (let i = 0; i < lineIndex; i++) {
    offset += lines[i].length + 1;
  }
  return offset;
}

function findPipeIndices(line: string, limit = line.length): number[] {
  const lastBacktickRun = line.includes('`') ? buildLastBacktickRunMap(line) : null;
  const indices: number[] = [];
  let escaped = false;
  let codeFenceLen = 0;

  for (let i = 0; i < limit && i < line.length; i++) {
    const char = line[i];
    if (codeFenceLen > 0) {
      if (char === '`') {
        let j = i;
        while (j < line.length && line[j] === '`') {
          j++;
        }
        if (j - i === codeFenceLen) {
          codeFenceLen = 0;
        }
        i = j - 1;
      }
      continue;
    }

    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === '`') {
      let j = i;
      while (j < line.length && line[j] === '`') {
        j++;
      }
      const runLen = j - i;
      // CommonMark §6.1: only open a code span when an exact matching closing run exists on the line
      if ((lastBacktickRun?.get(runLen) ?? -1) > i) {
        codeFenceLen = runLen;
      }
      i = j - 1;
    } else if (char === '|') {
      indices.push(i);
    }
  }
  return indices;
}

function normalizeEol(source: string, formatted: string): string {
  return source.includes('\r\n') ? formatted.replace(/\n/g, '\r\n') : formatted;
}

/**
 * Handle Tab / Shift+Tab or formatting in a Markdown table.
 * When direction is 'stay', table is aligned while preserving the exact cursor position within the cell.
 */
export function navigateTable(
  text: string,
  cursorOffset: number,
  direction: 'next' | 'prev' | 'stay' = 'stay',
  alignment: TablePipeAlignment = 'aligned',
): TableNavigationResult | null {
  const block = findTableBlockAtCursor(text, cursorOffset);
  if (!block) {
    return null;
  }

  const tableLines = block.tableText.split('\n');
  const formatted = normalizeEol(block.tableText, formatMarkdownTable(block.tableText, alignment));
  const formattedLines = formatted.split('\n');

  if (direction === 'stay') {
    const targetRow = Math.min(block.cursorRow, formattedLines.length - 1);

    // Calculate cursor line offset in document before format
    const lineStartOffsetInDoc = lineStartOffset(block.startOffset, tableLines, targetRow);
    const cursorInRawLine = Math.max(0, cursorOffset - lineStartOffsetInDoc);
    const rawLine = tableLines[targetRow].replace(/\r$/, '');

    // Count pipes before cursor in rawLine to identify cell
    const rawPipes = findPipeIndices(rawLine, Math.min(cursorInRawLine, rawLine.length));
    const colIdx = Math.max(0, rawPipes.length - 1);
    const lastPipeIdx = rawPipes.length > 0 ? rawPipes[rawPipes.length - 1] : -1;

    // Count non-space characters in cell before cursor
    let nonSpaceBeforeCursor = 0;
    const rawCellTextStart = lastPipeIdx + 1;
    if (rawCellTextStart < cursorInRawLine) {
      const textBefore = rawLine.slice(rawCellTextStart, cursorInRawLine);
      nonSpaceBeforeCursor = textBefore.replace(/\s/g, '').length;
    }

    // Find corresponding cell in formattedLine
    const formattedLine = formattedLines[targetRow].replace(/\r$/, '');
    const formattedPipes = findPipeIndices(formattedLine);
    const targetPipeIdx = formattedPipes[colIdx] ?? -1;

    let cellOffsetInFormattedLine: number;
    if (targetPipeIdx !== -1) {
      const targetNextPipeIdx = formattedPipes[colIdx + 1] ?? formattedLine.length;

      const formattedCell = formattedLine.slice(targetPipeIdx + 1, targetNextPipeIdx);
      if (nonSpaceBeforeCursor === 0) {
        if (formattedCell.trim().length === 0) {
          cellOffsetInFormattedLine = targetPipeIdx + 2;
        } else {
          // Cursor was before text -> place right after leading spaces
          const leadingSpaces = formattedCell.length - formattedCell.trimStart().length;
          cellOffsetInFormattedLine = targetPipeIdx + 1 + Math.max(1, leadingSpaces);
        }
      } else {
        // Place after the same number of non-space characters
        let nonSpaceSeen = 0;
        let posInCell = formattedCell.length;
        for (let i = 0; i < formattedCell.length; i++) {
          if (!/\s/.test(formattedCell[i])) {
            nonSpaceSeen++;
            if (nonSpaceSeen === nonSpaceBeforeCursor) {
              posInCell = i + 1;
              break;
            }
          }
        }
        cellOffsetInFormattedLine = targetPipeIdx + 1 + posInCell;
      }
      cellOffsetInFormattedLine = Math.min(cellOffsetInFormattedLine, targetNextPipeIdx);
    } else {
      cellOffsetInFormattedLine = Math.min(cursorInRawLine, formattedLine.length);
    }

    const newCursorOffset =
      lineStartOffset(block.startOffset, formattedLines, targetRow) + cellOffsetInFormattedLine;

    const updatedText = text.slice(0, block.startOffset) + formatted + text.slice(block.endOffset);

    return {
      updatedText,
      newCursorOffset,
      tableRange: {
        startOffset: block.startOffset,
        endOffset: block.endOffset,
        tableText: formatted,
      },
    };
  }

  let targetRow = block.cursorRow;
  let targetCol = block.cursorCol;

  if (direction === 'next') {
    targetCol++;
    if (targetCol >= block.columnCount) {
      targetCol = 0;
      targetRow++;
    }
    // If target is delimiter row, skip it
    if (targetRow < formattedLines.length && isDelimiterRow(formattedLines[targetRow])) {
      targetRow++;
    }
    // If passed the last row, insert a new row
    if (targetRow >= formattedLines.length) {
      const emptyRow = `| ${new Array(block.columnCount).fill(' ').join(' | ')} |`;
      formattedLines.push(emptyRow);
      targetRow = formattedLines.length - 1;
      targetCol = 0;
    }
  } else {
    // 'prev'
    targetCol--;
    if (targetCol < 0) {
      targetCol = block.columnCount - 1;
      targetRow--;
    }
    // If target is delimiter row, skip backwards
    if (targetRow >= 0 && isDelimiterRow(formattedLines[targetRow])) {
      targetRow--;
    }
    if (targetRow < 0) {
      targetRow = 0;
      targetCol = 0;
    }
  }

  // Re-format if a row was appended
  const finalTable = normalizeEol(
    block.tableText,
    formatMarkdownTable(formattedLines.join('\n'), alignment),
  );
  const finalLines = finalTable.split('\n');

  // Clamp targetRow
  targetRow = Math.min(Math.max(0, targetRow), finalLines.length - 1);

  // Find cursor offset for target cell: right after the (targetCol + 1)-th pipe + 1 space
  const targetLine = finalLines[targetRow].replace(/\r$/, '');
  const targetPipes = findPipeIndices(targetLine);
  const cellOffsetInLine = targetCol < targetPipes.length ? targetPipes[targetCol] + 2 : 0;

  // Calculate global cursor offset
  const newCursorOffset =
    lineStartOffset(block.startOffset, finalLines, targetRow) +
    Math.min(cellOffsetInLine, targetLine.length);

  const updatedText = text.slice(0, block.startOffset) + finalTable + text.slice(block.endOffset);

  return {
    updatedText,
    newCursorOffset,
    tableRange: {
      startOffset: block.startOffset,
      endOffset: block.endOffset,
      tableText: finalTable,
    },
  };
}
