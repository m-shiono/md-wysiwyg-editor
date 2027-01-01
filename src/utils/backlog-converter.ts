/**
 * Backlog Format Converter Utility
 * Supports bidirectional conversion between Markdown and Backlog formats,
 * including tables, headings, lists, code blocks, quotes, decorations, and links.
 */

import {
  formatMarkdownTable,
  padMatrixColumns,
  splitRowCells,
  isDelimiterRow,
  parseDelimiterAlignment,
  formatDelimiterCell,
} from './table-formatter';
import { stepCodeFenceState, type CodeFenceState } from './editor-assist';

/**
 * Convert a Markdown table to Backlog table syntax.
 */
export function markdownTableToBacklogTable(markdownTableText: string): string {
  const lines = markdownTableText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return '';
  }

  // Find delimiter row
  let delimiterIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isDelimiterRow(lines[i])) {
      delimiterIndex = i;
      break;
    }
  }

  const rawRows: string[][] = padMatrixColumns(lines.map(splitRowCells), 1);
  const colCount = rawRows[0].length;

  // Column alignments
  const alignments: ('left' | 'center' | 'right' | 'none')[] = [];
  if (delimiterIndex !== -1) {
    const delimiterCells = rawRows[delimiterIndex];
    for (let c = 0; c < colCount; c++) {
      alignments.push(parseDelimiterAlignment(delimiterCells[c] || '---'));
    }
  } else {
    for (let c = 0; c < colCount; c++) {
      alignments.push('none');
    }
  }

  const backlogLines: string[] = [];
  let isHeaderDone = false;

  for (let r = 0; r < rawRows.length; r++) {
    if (r === delimiterIndex) {
      continue;
    }
    const row = rawRows[r];

    if (!isHeaderDone) {
      // First non-delimiter row is header in Backlog
      backlogLines.push(`|${row.join('|')}|h`);
      isHeaderDone = true;
    } else {
      // Data row with alignments
      const cells = row.map((cell, cIdx) => {
        const align = alignments[cIdx];
        let prefix = '';
        if (align === 'left') {
          prefix = 'LEFT:';
        } else if (align === 'center') {
          prefix = 'CENTER:';
        } else if (align === 'right') {
          prefix = 'RIGHT:';
        }
        return `${prefix}${cell}`;
      });
      backlogLines.push(`|${cells.join('|')}|`);
    }
  }

  return backlogLines.join('\n');
}

/**
 * Check if a line is a Backlog table row.
 */
function isBacklogTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && (trimmed.endsWith('|') || trimmed.endsWith('|h'));
}

function mapOutsideInlineCode(text: string, transform: (segment: string) => string): string {
  if (!text.includes('`')) {
    return transform(text);
  }
  const parts: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let j = i;
      while (j < text.length && text[j] === '`') {
        j++;
      }
      const runLen = j - i;
      let closeIdx = -1;
      for (let k = j; k < text.length; k++) {
        if (text[k] === '`') {
          let m = k;
          while (m < text.length && text[m] === '`') {
            m++;
          }
          if (m - k === runLen) {
            closeIdx = m;
            break;
          }
          k = m - 1;
        }
      }
      if (closeIdx >= 0) {
        if (i > cursor) {
          parts.push(transform(text.slice(cursor, i)));
        }
        parts.push(text.slice(i, closeIdx));
        cursor = closeIdx;
        i = closeIdx;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }
  if (cursor < text.length) {
    parts.push(transform(text.slice(cursor)));
  }
  return parts.join('');
}

function convertInlineMarkdownToBacklog(text: string): string {
  return mapOutsideInlineCode(text, (segment) =>
    segment
      .replace(/\*\*([^*]+)\*\*/g, "''$1''")
      .replace(/~~([^~]+)~~/g, '%%$1%%')
      .replace(/(?<!!)\[([^[\]]+)\]\(([^)]+)\)/g, '[[$1>$2]]'),
  );
}

function formatNestedMarker(indent: string, markerChar: string, text: string): string {
  const expandedLen = indent.replace(/\t/g, '  ').length;
  const nestLevel = Math.floor(expandedLen / 2) + 1;
  return `${markerChar.repeat(Math.min(nestLevel, 6))} ${convertInlineMarkdownToBacklog(text)}`;
}

function convertInlineBacklogToMarkdown(text: string): string {
  return mapOutsideInlineCode(text, (segment) => {
    const styled = segment.replace(/''([^']+)''/g, '**$1**').replace(/%%([^%]+)%%/g, '~~$1~~');
    // No link can end after the last `]]`; leaving the tail out keeps `[[[[…` linear.
    const end = styled.lastIndexOf(']]') + 2;
    if (end < 2) {
      return styled;
    }
    return (
      styled
        .slice(0, end)
        .replace(/\[\[([^>\]]+)>([^\]]+)\]\]/g, '[$1]($2)')
        .replace(/\[\[([^\]]+)\]\]/g, '[$1]($1)') + styled.slice(end)
    );
  });
}

/**
 * Convert Backlog table text to GFM Markdown table.
 */
export function backlogTableToMarkdownTable(backlogTableText: string): string {
  const lines = backlogTableText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return '';
  }

  let headerRowCells: string[] = [];
  const dataRows: string[][] = [];
  const colAlignments: Map<number, 'left' | 'center' | 'right'> = new Map();

  for (const line of lines) {
    const isHeader = line.endsWith('|h');
    const content = isHeader ? line.slice(0, -1) : line; // strip trailing 'h'
    const rawCells = splitRowCells(content);

    if (isHeader && headerRowCells.length === 0) {
      headerRowCells = rawCells;
    } else {
      // Data row: check for LEFT:, CENTER:, RIGHT:
      const cleanedCells = rawCells.map((cell, idx) => {
        const alignMatch = /^(LEFT|CENTER|RIGHT):/i.exec(cell);
        if (alignMatch) {
          colAlignments.set(idx, alignMatch[1].toLowerCase() as 'left' | 'center' | 'right');
          return cell.slice(alignMatch[0].length).trim();
        }
        return cell.trim();
      });
      dataRows.push(cleanedCells);
    }
  }

  let colCount = Math.max(headerRowCells.length, 1);
  for (const r of dataRows) {
    if (r.length > colCount) {
      colCount = r.length;
    }
  }

  const [paddedHeader, ...normalizedDataRows] = padMatrixColumns(
    [headerRowCells, ...dataRows],
    colCount,
  );
  headerRowCells = paddedHeader;

  // Construct delimiter cells
  const delimiterCells: string[] = [];
  for (let c = 0; c < colCount; c++) {
    const align = colAlignments.get(c) || 'none';
    delimiterCells.push(formatDelimiterCell(align, 3));
  }

  const rawMdTable = [
    `| ${headerRowCells.join(' | ')} |`,
    `| ${delimiterCells.join(' | ')} |`,
    ...normalizedDataRows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');

  return formatMarkdownTable(rawMdTable, 'aligned');
}

/**
 * Convert full Markdown document or snippet to Backlog format.
 */
export function markdownToBacklog(markdownText: string): string {
  const lines = markdownText.split(/\r?\n/);
  const resultLines: string[] = [];

  let fenceState: CodeFenceState = null;
  let inTable = false;
  const tableLines: string[] = [];
  let inQuote = false;
  const quoteLines: string[] = [];

  const flushTable = () => {
    if (tableLines.length > 0) {
      resultLines.push(markdownTableToBacklogTable(tableLines.join('\n')));
      tableLines.length = 0;
    }
    inTable = false;
  };

  const flushQuote = () => {
    if (quoteLines.length > 0) {
      resultLines.push('>>');
      resultLines.push(quoteLines.join('\n'));
      resultLines.push('<<');
      quoteLines.length = 0;
    }
    inQuote = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. Code blocks: ```lang ... ``` or ~~~lang ... ~~~ -> {code:lang} ... {/code}
    const stepped = stepCodeFenceState(line, fenceState);
    if (stepped.isFenceLine) {
      if (fenceState === null) {
        flushTable();
        flushQuote();
        const codeBlockLang = line
          .trim()
          .replace(/^(?:`{3,}|~{3,})/, '')
          .trim();
        resultLines.push(codeBlockLang ? `{code:${codeBlockLang}}` : '{code}');
      } else {
        resultLines.push('{/code}');
      }
      fenceState = stepped.next;
      continue;
    }

    if (fenceState !== null) {
      resultLines.push(line);
      continue;
    }

    // 2. Tables
    const isTable = line.trim().startsWith('|') && line.trim().endsWith('|');
    if (isTable) {
      flushQuote();
      inTable = true;
      tableLines.push(line);
      continue;
    } else if (inTable) {
      flushTable();
    }

    // 3. Blockquotes: > quote -> >> ... <<
    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      flushTable();
      inQuote = true;
      quoteLines.push(convertInlineMarkdownToBacklog(quoteMatch[1]));
      continue;
    } else if (inQuote) {
      flushQuote();
    }

    // 4. Headings: # -> *
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      resultLines.push(`${'*'.repeat(level)} ${convertInlineMarkdownToBacklog(headingMatch[2])}`);
      continue;
    }

    // 5. Bullet Lists: - or * with indentation -> - or --
    const bulletMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
    if (
      bulletMatch &&
      !bulletMatch[3].startsWith('[ ]') &&
      !bulletMatch[3].startsWith('[x]') &&
      !bulletMatch[3].startsWith('[X]')
    ) {
      resultLines.push(formatNestedMarker(bulletMatch[1], '-', bulletMatch[3]));
      continue;
    }

    // 6. Numbered Lists: 1. with indentation -> + or ++
    const numMatch = line.match(/^(\s*)\d+\.\s+(.*)$/);
    if (numMatch) {
      resultLines.push(formatNestedMarker(numMatch[1], '+', numMatch[2]));
      continue;
    }

    // 7. Inline conversions: bold, strike, links
    resultLines.push(convertInlineMarkdownToBacklog(line));
  }

  flushTable();
  flushQuote();

  return resultLines.join('\n');
}

/**
 * Convert full Backlog document or snippet to Markdown format.
 */
export function backlogToMarkdown(backlogText: string): string {
  const lines = backlogText.split(/\r?\n/);
  const resultLines: string[] = [];

  let inCodeBlock = false;
  let inTable = false;
  const tableLines: string[] = [];
  let inQuote = false;
  const quoteLines: string[] = [];

  const flushTable = () => {
    if (tableLines.length > 0) {
      resultLines.push(backlogTableToMarkdownTable(tableLines.join('\n')));
      tableLines.length = 0;
    }
    inTable = false;
  };

  const flushQuote = () => {
    if (quoteLines.length > 0) {
      for (const q of quoteLines) {
        resultLines.push(`> ${q}`);
      }
      quoteLines.length = 0;
    }
    inQuote = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. Code blocks: {code:lang} ... {/code}
    const codeStartMatch = line.match(/^\{code(?::([a-zA-Z0-9_.+-]+))?\}$/);
    if (codeStartMatch) {
      flushTable();
      flushQuote();
      inCodeBlock = true;
      const lang = codeStartMatch[1] || '';
      resultLines.push(`\`\`\`${lang}`);
      continue;
    }
    if (inCodeBlock && line.trim() === '{/code}') {
      inCodeBlock = false;
      resultLines.push('```');
      continue;
    }

    if (inCodeBlock) {
      resultLines.push(line);
      continue;
    }

    // 2. Quotes: >> ... <<
    if (line.trim() === '>>') {
      flushTable();
      flushQuote();
      inQuote = true;
      continue;
    }
    if (inQuote && line.trim() === '<<') {
      flushQuote();
      continue;
    }
    if (inQuote) {
      quoteLines.push(convertInlineBacklogToMarkdown(line));
      continue;
    }

    // 3. Tables
    if (isBacklogTableRow(line)) {
      inTable = true;
      tableLines.push(line);
      continue;
    } else if (inTable) {
      flushTable();
    }

    // 4. Headings: * -> #
    const headingMatch = line.match(/^(\*{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      resultLines.push(`${'#'.repeat(level)} ${convertInlineBacklogToMarkdown(headingMatch[2])}`);
      continue;
    }

    // 5. Bullet Lists: - -> -
    const bulletMatch = line.match(/^(-{1,6})\s+(.*)$/);
    if (bulletMatch) {
      const level = bulletMatch[1].length;
      const indent = '  '.repeat(level - 1);
      resultLines.push(`${indent}- ${convertInlineBacklogToMarkdown(bulletMatch[2])}`);
      continue;
    }

    // 6. Numbered Lists: + -> 1.
    const numMatch = line.match(/^(\+{1,6})\s+(.*)$/);
    if (numMatch) {
      const level = numMatch[1].length;
      const indent = '  '.repeat(level - 1);
      resultLines.push(`${indent}1. ${convertInlineBacklogToMarkdown(numMatch[2])}`);
      continue;
    }

    // 7. Inline conversions: bold, strike, links
    resultLines.push(convertInlineBacklogToMarkdown(line));
  }

  flushTable();
  flushQuote();

  return resultLines.join('\n');
}
