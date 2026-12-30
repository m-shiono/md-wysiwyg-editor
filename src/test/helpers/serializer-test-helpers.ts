import {
  parseMarkdown,
  serializeMarkdown,
  type TipTapDoc,
  type TipTapNode,
} from '../../serializers/markdown-serializer';
import {
  flattenTipTapNodesToText,
  mapTableAtIndex,
} from '../../utils/table-convert';

export type TableFormat = 'gfm' | 'html';

export interface CreateInsertTableDocOptions {
  insertTableFormat: TableFormat;
  rows?: number;
  cols?: number;
  withHeaderRow?: boolean;
}

/** Round-trip helper for tests. */
export function roundTrip(markdown: string): string {
  const doc = parseMarkdown(markdown);
  return serializeMarkdown(doc);
}

/** Create a 3×3 table document for insert operations (§3). */
export function createInsertTableDoc(options: CreateInsertTableDocOptions): TipTapDoc {
  const rowCount = options.rows ?? 3;
  const colCount = options.cols ?? 3;
  const withHeaderRow = options.withHeaderRow ?? true;
  const tableRows: TipTapNode[] = [];
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const cells: TipTapNode[] = [];
    for (let colIndex = 0; colIndex < colCount; colIndex += 1) {
      const isHeader = withHeaderRow && rowIndex === 0;
      cells.push({
        type: isHeader ? 'tableHeader' : 'tableCell',
        content: [{ type: 'paragraph' }],
      });
    }
    tableRows.push({ type: 'tableRow', content: cells });
  }
  return {
    type: 'doc',
    content: [
      {
        type: 'table',
        attrs: { tableFormat: options.insertTableFormat },
        content: tableRows,
      },
    ],
  };
}

/** Explicit GFM→HTML format conversion for one table (§3). */
export function convertTableToHtml(doc: TipTapDoc, tableIndex = 0): TipTapDoc {
  return mapTableAtIndex(doc, tableIndex, (table) => ({
    ...table,
    attrs: { ...table.attrs, tableFormat: 'html' },
  }));
}

function cloneDoc(doc: TipTapDoc): TipTapDoc {
  return JSON.parse(JSON.stringify(doc)) as TipTapDoc;
}

function flattenBlockText(node: TipTapNode): string {
  return flattenTipTapNodesToText([node]);
}

/** TipTap heading toggle for unit tests (TC-108). */
export function applyToggleHeading(doc: TipTapDoc, level: number): TipTapDoc {
  const next = cloneDoc(doc);
  const first = next.content[0];
  if (!first) {
    return next;
  }
  if (first.type === 'heading' && first.attrs?.level === level) {
    next.content[0] = { type: 'paragraph', content: first.content ?? [] };
    return next;
  }
  next.content[0] = {
    type: 'heading',
    attrs: { level },
    content: first.content ?? [],
  };
  return next;
}

/** TipTap inline code toggle for unit tests (TC-109). */
export function applyToggleInlineCode(doc: TipTapDoc): TipTapDoc {
  const next = cloneDoc(doc);
  const first = next.content[0];
  if (!first || first.type !== 'paragraph') {
    return next;
  }
  first.content = (first.content ?? []).map((node) => {
    if (node.type !== 'text') {
      return node;
    }
    const marks = [...(node.marks ?? [])];
    const codeIndex = marks.findIndex((m) => m.type === 'code');
    if (codeIndex >= 0) {
      marks.splice(codeIndex, 1);
    } else {
      marks.push({ type: 'code' });
    }
    return { ...node, marks: marks.length > 0 ? marks : undefined };
  });
  return next;
}

/** TipTap code block toggle for unit tests (TC-109). */
export function applyToggleCodeBlock(doc: TipTapDoc): TipTapDoc {
  const next = cloneDoc(doc);
  const first = next.content[0];
  if (!first) {
    return next;
  }
  if (first.type === 'codeBlock') {
    next.content[0] = { type: 'paragraph', content: first.content ?? [] };
    return next;
  }
  const text = flattenBlockText(first);
  next.content[0] = {
    type: 'codeBlock',
    attrs: { language: null },
    content: text ? [{ type: 'text', text }] : [],
  };
  return next;
}

/** Exclusive list conversion: bullet / ordered / task (TC-112). checked is dropped off-task. */
export function convertExclusiveList(
  doc: TipTapDoc,
  target: 'bulletList' | 'orderedList' | 'taskList',
): TipTapDoc {
  const next = cloneDoc(doc);
  const first = next.content[0];
  if (!first || !['bulletList', 'orderedList', 'taskList'].includes(first.type)) {
    return next;
  }
  next.content[0] = {
    type: target,
    content: (first.content ?? []).map((item) => {
      if (target === 'taskList') {
        return {
          type: 'taskItem',
          attrs: { checked: false },
          content: item.content ?? [],
        };
      }
      return {
        type: 'listItem',
        content: item.content ?? [],
      };
    }),
  };
  return next;
}

/** Insert horizontal rule (not a toggle) — TC-113. */
export function insertHorizontalRule(doc: TipTapDoc): TipTapDoc {
  const next = cloneDoc(doc);
  next.content.push({ type: 'horizontalRule' });
  return next;
}

/** Toggle taskItem checked at index within the first taskList (TC-111). */
export function toggleTaskItemChecked(doc: TipTapDoc, itemIndex: number): TipTapDoc {
  const next = cloneDoc(doc);
  const walk = (nodes: TipTapNode[]): boolean => {
    for (const node of nodes) {
      if (node.type === 'taskList') {
        const item = node.content?.[itemIndex];
        if (item?.type === 'taskItem') {
          item.attrs = {
            ...item.attrs,
            checked: !(item.attrs?.checked === true),
          };
          return true;
        }
        return false;
      }
      if (node.content && walk(node.content)) {
        return true;
      }
    }
    return false;
  };
  walk(next.content);
  return next;
}
