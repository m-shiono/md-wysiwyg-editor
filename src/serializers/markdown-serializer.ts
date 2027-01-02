import type {
  Root,
  Content,
  PhrasingContent,
  Table,
  TableCell,
  TableRow,
  Html,
  Code,
  BlockContent,
  List,
  ListItem,
} from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown, gfmTableToMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import {
  gfmStrikethroughFromMarkdown,
  gfmStrikethroughToMarkdown,
} from 'mdast-util-gfm-strikethrough';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';
import {
  gfmTaskListItemFromMarkdown,
  gfmTaskListItemToMarkdown,
} from 'mdast-util-gfm-task-list-item';
import { toMarkdown } from 'mdast-util-to-markdown';
import {
  decodeBasicHtmlEntities,
  escapeHtml,
  isDangerousUri,
  sanitizeHtml,
  sanitizeTableHtml,
  stripHtmlTagsToText,
} from '../utils/sanitize';
import {
  extractAlignFromAttrString,
  flattenTipTapNodesToText,
  inferTableFormat,
} from '../utils/table-convert';
import { calculateStringWidth, TablePipeAlignment } from '../utils/table-formatter';
import { splitYamlFrontmatter, joinYamlFrontmatter } from '../utils/yaml-frontmatter';
import { isSafeImagePath } from '../utils/image-numbering';
import { isEditableHtmlTable, openTableCount } from './html-table';
import { needsRawPreservation } from './lossless';

/** mdast GFM delete node (strikethrough). */
type DeleteNode = { type: 'delete'; children: PhrasingContent[] };

export interface TipTapNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TipTapNode[];
  text?: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
}

export interface TipTapDoc {
  type: 'doc';
  content: TipTapNode[];
}

export type SerializeBullet = '-' | '*' | '+';
export type SerializeEmphasis = '*' | '_';
export type SerializeStrong = '**' | '__';
export type SerializeRule = '-' | '*' | '_';
export type SerializeListItemIndent = 'one' | 'tab' | 'mixed';

export interface SerializeOptions {
  tablePipeAlignment?: TablePipeAlignment;
  bullet?: SerializeBullet;
  emphasis?: SerializeEmphasis;
  strong?: SerializeStrong;
  rule?: SerializeRule;
  listItemIndent?: SerializeListItemIndent;
}

export type ResolvedSerializeOptions = Required<SerializeOptions>;

const DEFAULT_SERIALIZE_OPTIONS: ResolvedSerializeOptions = {
  tablePipeAlignment: 'aligned',
  bullet: '-',
  emphasis: '*',
  strong: '**',
  rule: '-',
  listItemIndent: 'one',
};

const ALLOWED_BULLETS = new Set<string>(['-', '*', '+']);
const ALLOWED_EMPHASIS = new Set<string>(['*', '_']);
const ALLOWED_STRONG = new Set<string>(['**', '__']);
const ALLOWED_RULES = new Set<string>(['-', '*', '_']);
const ALLOWED_LIST_ITEM_INDENTS = new Set<string>(['one', 'tab', 'mixed']);

function readOwnProperty(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/** Normalize raw/untrusted serialize options without throwing. */
export function resolveSerializeOptions(raw?: unknown): ResolvedSerializeOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SERIALIZE_OPTIONS };
  }
  const rec = raw as Record<string, unknown>;
  const tablePipeAlignment = readOwnProperty(rec, 'tablePipeAlignment');
  const bullet = readOwnProperty(rec, 'bullet');
  const emphasis = readOwnProperty(rec, 'emphasis');
  const strong = readOwnProperty(rec, 'strong');
  const rule = readOwnProperty(rec, 'rule');
  const listItemIndent = readOwnProperty(rec, 'listItemIndent');
  return {
    tablePipeAlignment:
      tablePipeAlignment === 'compact' || tablePipeAlignment === 'aligned'
        ? tablePipeAlignment
        : DEFAULT_SERIALIZE_OPTIONS.tablePipeAlignment,
    bullet:
      typeof bullet === 'string' && ALLOWED_BULLETS.has(bullet)
        ? (bullet as SerializeBullet)
        : DEFAULT_SERIALIZE_OPTIONS.bullet,
    emphasis:
      typeof emphasis === 'string' && ALLOWED_EMPHASIS.has(emphasis)
        ? (emphasis as SerializeEmphasis)
        : DEFAULT_SERIALIZE_OPTIONS.emphasis,
    strong:
      typeof strong === 'string' && ALLOWED_STRONG.has(strong)
        ? (strong as SerializeStrong)
        : DEFAULT_SERIALIZE_OPTIONS.strong,
    rule:
      typeof rule === 'string' && ALLOWED_RULES.has(rule)
        ? (rule as SerializeRule)
        : DEFAULT_SERIALIZE_OPTIONS.rule,
    listItemIndent:
      typeof listItemIndent === 'string' && ALLOWED_LIST_ITEM_INDENTS.has(listItemIndent)
        ? (listItemIndent as SerializeListItemIndent)
        : DEFAULT_SERIALIZE_OPTIONS.listItemIndent,
  };
}

/** Build an injective cache key across all normalized SerializeOptions fields. */
export function buildSerializeOptionsCacheKey(options?: Partial<SerializeOptions>): string {
  const opts = resolveSerializeOptions(options);
  return `${opts.tablePipeAlignment}|${opts.bullet}|${opts.emphasis}|${opts.strong}|${opts.rule}|${opts.listItemIndent}`;
}

let serializeFailureMock = false;
let parseFailureMock = false;

/** Test hook for TC-056. */
export function setSerializeFailureMock(enabled: boolean): void {
  serializeFailureMock = enabled;
}

/** Test hook for TC-078 / TC-079 (Raw parse failure). */
export function setParseFailureMock(enabled: boolean): void {
  parseFailureMock = enabled;
}

/** Parse Markdown string into TipTap document model. */
export function parseMarkdown(markdown: string): TipTapDoc {
  if (parseFailureMock) {
    throw new Error('Parse failure (mocked)');
  }
  if (markdown.includes('\0')) {
    throw new Error('Invalid markdown: null byte');
  }
  const { frontmatterBody, body } = splitYamlFrontmatter(markdown);
  const parseSource = frontmatterBody !== null ? body : markdown;
  const tree = fromMarkdown(parseSource, {
    extensions: [
      gfmTable(),
      // singleTilde: false — 単独 ~ は取り消し線にしない（AD-002 / TC-121）
      gfmStrikethrough({ singleTilde: false }),
      gfmTaskListItem(),
    ],
    mdastExtensions: [
      gfmTableFromMarkdown(),
      gfmStrikethroughFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
    ],
  });
  const doc = mdastToTipTap(tree, { parseSource }) as TipTapDoc;
  if (frontmatterBody !== null) {
    doc.content.unshift({
      type: 'frontmatter',
      attrs: { text: frontmatterBody },
    });
  }
  return doc;
}

/** Serialize TipTap document model to deterministic Markdown. */
export function serializeMarkdown(doc: TipTapDoc, options?: Partial<SerializeOptions>): string {
  if (serializeFailureMock) {
    throw new Error('Serialize failure (mocked)');
  }
  const opts = resolveSerializeOptions(options);
  // Only index-0 `frontmatter` is emitted as `---` fences (parse always unshifts there).
  const leadingFrontmatter =
    doc.content[0]?.type === 'frontmatter'
      ? String((doc.content[0].attrs?.text as string | undefined) ?? '')
      : null;
  const bodyDoc: TipTapDoc =
    leadingFrontmatter !== null ? { type: 'doc', content: doc.content.slice(1) } : doc;
  // Raw and HTML blocks skip Markdown generation and normalization: placeholders (NUL
  // cannot occur in a document) are swapped back for the original text afterwards.
  const rawBlocks: string[] = [];
  const keptText = (node: TipTapNode): string | undefined => {
    if (node.type === 'rawMarkdown') {
      return flattenTipTapNodesToText(node.content ?? []);
    }
    const source = node.type === 'htmlBlock' ? node.attrs?.source : undefined;
    return typeof source === 'string'
      ? source.replace(/\r\n/g, '\n').replace(/\n+$/, '')
      : undefined;
  };
  const mdast = tipTapToMdast({
    type: 'doc',
    content: bodyDoc.content.map((node) => {
      const text = keptText(node);
      if (text === undefined) {
        return node;
      }
      const index = rawBlocks.push(text) - 1;
      return { type: 'htmlBlock', attrs: { source: `\u0000${index}\u0000` } };
    }),
  });
  const pipeAlign = opts.tablePipeAlignment !== 'compact';
  const strongChar: '*' | '_' = opts.strong === '__' ? '_' : '*';
  const result = toMarkdown(mdast, {
    extensions: [
      gfmTableToMarkdown({
        tablePipeAlign: pipeAlign,
        stringLength: calculateStringWidth,
      }),
      gfmStrikethroughToMarkdown(),
      gfmTaskListItemToMarkdown(),
    ],
    bullet: opts.bullet,
    emphasis: opts.emphasis,
    strong: strongChar,
    rule: opts.rule,
    listItemIndent: opts.listItemIndent,
    fences: true,
  });
  const bodyMarkdown = normalizeOutput(result).replace(
    // eslint-disable-next-line no-control-regex
    /\u0000(\d+)\u0000/g,
    (_m, index: string) => rawBlocks[Number(index)],
  );
  if (leadingFrontmatter !== null) {
    return joinYamlFrontmatter(leadingFrontmatter, bodyMarkdown);
  }
  return bodyMarkdown;
}

/** Collapses blank-line runs and pads short table delimiters, leaving fenced code alone. */
function normalizeOutsideFences(markdown: string): string {
  const lines = markdown.split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  const out: string[] = [];
  let previousBlank = false;
  for (let i = 0; i < lines.length; i++) {
    if (fenceChar === null && lines[i] === '') {
      if (!previousBlank) {
        out.push('');
      }
      previousBlank = true;
      continue;
    }
    previousBlank = false;
    const trimmed = lines[i].trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const char = fenceMatch[1][0] as '`' | '~';
      const len = fenceMatch[1].length;
      if (fenceChar === null) {
        fenceChar = char;
        fenceLen = len;
      } else if (char === fenceChar && len >= fenceLen && trimmed.slice(len).trim() === '') {
        fenceChar = null;
        fenceLen = 0;
      }
      out.push(lines[i]);
      continue;
    }
    if (fenceChar !== null || !trimmed.startsWith('|') || !trimmed.endsWith('|')) {
      out.push(lines[i]);
      continue;
    }
    const inner = trimmed.slice(1, -1);
    const cells = inner.split('|');
    if (cells.length > 0 && cells.every((c) => /^\s*:?-+:?\s*$/.test(c))) {
      const normalizedCells = cells.map((cell) => {
        const match = cell.match(/^(\s*)(:?)(-+)((?::)?)(\s*)$/);
        if (!match) {
          return cell;
        }
        const [, lead, leftColon, hyphens, rightColon, trail] = match;
        const fixedHyphens = hyphens.length < 3 ? '---' : hyphens;
        return `${lead}${leftColon}${fixedHyphens}${rightColon}${trail}`;
      });
      out.push(`|${normalizedCells.join('|')}|`);
    } else {
      out.push(lines[i]);
    }
  }
  return out.join('\n');
}

function normalizeOutput(text: string): string {
  return normalizeOutsideFences(text.replace(/\r\n/g, '\n')).trimEnd() + '\n';
}

function extractTopLevelGfmTableSource(parseSource: string, node: Table): string | undefined {
  const startOffset = node.position?.start?.offset;
  const endOffset = node.position?.end?.offset;
  const startColumn = node.position?.start?.column;
  if (
    typeof startOffset !== 'number' ||
    typeof endOffset !== 'number' ||
    endOffset <= startOffset ||
    startColumn !== 1
  ) {
    return undefined;
  }
  const source = parseSource.slice(startOffset, endOffset).replace(/\r\n/g, '\n');
  return source.trim().length > 0 ? source : undefined;
}

function stripDefaultCellAttrs(node: TipTapNode): TipTapNode {
  const copy: TipTapNode = { ...node };
  if (copy.type === 'tableHeader' || copy.type === 'tableCell') {
    if (copy.attrs) {
      const cleanAttrs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(copy.attrs)) {
        if (v === null || v === undefined) continue;
        if ((k === 'colspan' || k === 'rowspan') && v === 1) continue;
        cleanAttrs[k] = v;
      }
      if (Object.keys(cleanAttrs).length > 0) {
        copy.attrs = cleanAttrs;
      } else {
        delete copy.attrs;
      }
    }
  }
  if (copy.content) {
    copy.content = copy.content.map(stripDefaultCellAttrs);
  }
  return copy;
}

function tableContentFingerprint(node: TipTapNode): string {
  const normalized = (node.content ?? []).map(stripDefaultCellAttrs);
  return JSON.stringify(normalized);
}

interface MdastToTipTapContext {
  parseSource: string;
}

function mdastToTipTap(
  node: Root | Content,
  context: MdastToTipTapContext = { parseSource: '' },
  isTopLevel = false,
): TipTapNode | TipTapDoc {
  if (node.type === 'root') {
    const content: TipTapNode[] = [];
    // Adjacent preserved blocks are kept as one slice so their line breaks survive.
    let raw: { node: TipTapNode; start: number } | undefined;
    for (let index = 0; index < node.children.length; index++) {
      const child = node.children[index];
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const splitTableEnd = findSplitTableEnd(node.children, index, context.parseSource);
      if (start !== undefined && splitTableEnd !== undefined) {
        // A blank line split one table into several blocks: keep them together.
        const from = context.parseSource.lastIndexOf('\n', start) + 1;
        const to = node.children[splitTableEnd].position!.end.offset;
        content.push(preservedTableBlock(context.parseSource.slice(from, to)));
        index = splitTableEnd;
        raw = undefined;
        continue;
      }
      if (
        start !== undefined &&
        end !== undefined &&
        needsRawPreservation(child, context.parseSource)
      ) {
        const from = raw?.start ?? context.parseSource.lastIndexOf('\n', start) + 1;
        // An unclosed fence reaches the end of the file; the serializer adds the final newline.
        const text = context.parseSource
          .slice(from, end)
          .replace(/\r\n/g, '\n')
          .replace(/\n+$/, '');
        if (raw) {
          raw.node.content = [{ type: 'text', text }];
        } else {
          raw = { node: { type: 'rawMarkdown', content: [{ type: 'text', text }] }, start: from };
          content.push(raw.node);
        }
        continue;
      }
      raw = undefined;
      const converted = mdastToTipTap(child, context, true);
      if ('type' in converted && converted.type !== 'doc') {
        content.push(converted as TipTapNode);
      }
    }
    return { type: 'doc', content };
  }

  switch (node.type) {
    case 'heading':
      return {
        type: 'heading',
        attrs: { level: node.depth },
        content: phrasingToTipTap(node.children),
      };
    case 'paragraph':
      return {
        type: 'paragraph',
        content: phrasingToTipTap(node.children),
      };
    case 'blockquote':
      return {
        type: 'blockquote',
        // paragraph-only フィルタは引用内の見出し・リスト等を落とすため禁止（AD-006）
        content: node.children.map((c) => mdastToTipTap(c, context) as TipTapNode),
      };
    case 'code':
      return {
        type: 'codeBlock',
        attrs: { language: node.lang ?? null },
        content: node.value ? [{ type: 'text', text: node.value }] : [],
      };
    case 'list': {
      const listNode = node as List;
      const isTaskList = listNode.children.some(
        (item) => typeof (item as ListItem).checked === 'boolean',
      );
      if (isTaskList) {
        // 1. [ ] も unordered taskList へ正規化（番号は保持しない — AD-003）
        return {
          type: 'taskList',
          content: listNode.children.map((item) => ({
            type: 'taskItem' as const,
            attrs: { checked: (item as ListItem).checked === true },
            content: item.children.map((c) => mdastToTipTap(c, context) as TipTapNode),
          })),
        };
      }
      const listType = listNode.ordered ? 'orderedList' : 'bulletList';
      return {
        type: listType,
        content: listNode.children.map((item) => ({
          type: 'listItem',
          content: item.children.map((c) => mdastToTipTap(c, context) as TipTapNode),
        })),
      };
    }
    case 'table': {
      const tableNode = gfmTableToHtmlTable(node);
      const source = isTopLevel
        ? extractTopLevelGfmTableSource(context.parseSource, node)
        : undefined;
      if (source) {
        tableNode.attrs = {
          ...tableNode.attrs,
          gfmSourceMarkdown: source,
          gfmContentFingerprint: tableContentFingerprint(tableNode),
        };
      }
      return tableNode;
    }
    case 'html':
      return htmlToTipTap(node);
    case 'thematicBreak':
      return { type: 'horizontalRule' };
    default:
      return {
        type: 'paragraph',
        content: [{ type: 'text', text: extractRawText(node) }],
      };
  }
}

const WEBVIEW_IMG_ORIGIN_RE =
  /^(?:https?:\/\/[^/]*(?:vscode-resource|vscode-cdn)|vscode-webview(?:-resource)?:\/\/)/i;

export function cleanImageSrc(src?: string | null, originalSrc?: string | null): string {
  if (originalSrc && !WEBVIEW_IMG_ORIGIN_RE.test(originalSrc)) {
    return originalSrc;
  }
  if (!src) {
    return '';
  }
  if (WEBVIEW_IMG_ORIGIN_RE.test(src)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(src);
    } catch {
      return '';
    }
    const imgMatch = /(?:^|\/)(img\/[^?#]+)/.exec(decoded);
    if (imgMatch && isSafeImagePath('file:///ws/doc.md', imgMatch[1])) {
      return imgMatch[1];
    }
    // Never fall back to arbitrary webview URL path segments (avoids OS absolute-path leaks).
    return '';
  }
  return src;
}

function serializeHtmlImageTag(
  attrs: Record<string, unknown> | undefined,
  cleanSrc: string,
  width: string | null,
  align: 'left' | 'center' | 'right' | null,
): string {
  const alt = typeof attrs?.alt === 'string' ? attrs.alt : '';
  const title = typeof attrs?.title === 'string' && attrs.title ? attrs.title : null;

  let tag = `<img src="${escapeHtml(cleanSrc)}" alt="${escapeHtml(alt)}"`;
  if (title) {
    tag += ` title="${escapeHtml(title)}"`;
  }
  if (width) {
    tag += ` width="${escapeHtml(width)}"`;
  }
  if (align) {
    tag += ` align="${escapeHtml(align)}"`;
  }
  tag += ' />';
  return tag;
}

function parseTagAttributesMap(attrsStr: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  const len = attrsStr.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(attrsStr[i])) {
      i++;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrsStr[i])) {
      i++;
    }
    const rawName = attrsStr.slice(nameStart, i);
    if (!rawName) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(attrsStr[i])) {
      i++;
    }
    if (i < len && attrsStr[i] === '=') {
      i++;
      while (i < len && /\s/.test(attrsStr[i])) {
        i++;
      }
      let val: string;
      if (i < len && (attrsStr[i] === '"' || attrsStr[i] === "'")) {
        const quote = attrsStr[i++];
        const valStart = i;
        while (i < len && attrsStr[i] !== quote) {
          i++;
        }
        val = attrsStr.slice(valStart, i);
        if (i < len) {
          i++;
        }
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrsStr[i])) {
          i++;
        }
        val = attrsStr.slice(valStart, i);
      }
      const key = rawName.toLowerCase();
      if (!attrs.has(key)) {
        attrs.set(key, decodeBasicHtmlEntities(val));
      }
    }
  }
  return attrs;
}

function parseHtmlImgToTipTapNode(html: string): TipTapNode | null {
  const match = /<img\b((?:"[^"]*"|'[^']*'|[^'">])*)>/i.exec(html);
  if (!match) {
    return null;
  }
  const attrsStr = match[1];
  const attrsMap = parseTagAttributesMap(attrsStr);
  const getAttr = (name: string): string | null => attrsMap.get(name.toLowerCase()) ?? null;

  const rawSrc = getAttr('src') ?? '';
  const src = isDangerousUri(rawSrc) ? '' : rawSrc;
  const alt = getAttr('alt') ?? '';
  const title = getAttr('title');

  let rawWidth = getAttr('width') ?? getAttr('data-width');
  if (!rawWidth) {
    const styleVal = getAttr('style');
    if (styleVal) {
      const wMatch = /width\s*:\s*([^;]+)/i.exec(styleVal);
      if (wMatch) {
        rawWidth = wMatch[1].trim();
      }
    }
  }

  let width: string | null = null;
  if (rawWidth) {
    const trimmedWidth = rawWidth.trim();
    const pxMatch = /^(\d+)(?:px)?$/i.exec(trimmedWidth);
    const pctMatch = /^(\d+)%$/i.exec(trimmedWidth);
    if (pxMatch && parseInt(pxMatch[1], 10) > 0) {
      width = pxMatch[1];
    } else if (pctMatch && parseInt(pctMatch[1], 10) > 0) {
      width = trimmedWidth;
    }
  }

  const align = extractAlignFromAttrString(attrsStr);

  return {
    type: 'image',
    attrs: {
      src,
      alt,
      title: title ?? null,
      width,
      align,
    },
  };
}

function phrasingToTipTap(nodes: PhrasingContent[]): TipTapNode[] {
  const result: TipTapNode[] = [];
  let htmlStrikeDepth = 0;

  const withHtmlStrike = (
    marks: Array<{ type: string; attrs?: Record<string, unknown> }>,
  ): Array<{ type: string; attrs?: Record<string, unknown> }> => {
    if (htmlStrikeDepth > 0 && !marks.some((m) => m.type === 'strike')) {
      return [...marks, { type: 'strike' }];
    }
    return marks;
  };

  const pushText = (
    text: string,
    marks: Array<{ type: string; attrs?: Record<string, unknown> }>,
  ): void => {
    if (!text) {
      return;
    }
    const resolved = withHtmlStrike(marks);
    result.push({
      type: 'text',
      text,
      ...(resolved.length > 0 ? { marks: resolved } : {}),
    });
  };

  const walk = (
    children: PhrasingContent[],
    marks: Array<{ type: string; attrs?: Record<string, unknown> }>,
  ): void => {
    for (const node of children) {
      switch (node.type) {
        case 'text':
          pushText(node.value, marks);
          break;
        case 'strong':
          walk(node.children, [...marks, { type: 'bold' }]);
          break;
        case 'emphasis':
          walk(node.children, [...marks, { type: 'italic' }]);
          break;
        case 'inlineCode':
          // code 優先 — strike と同時適用しない（AD-008）
          result.push({
            type: 'text',
            text: node.value,
            marks: [{ type: 'code' }],
          });
          break;
        case 'link':
          walk(node.children, [
            ...marks,
            { type: 'link', attrs: { href: node.url, target: '_blank' } },
          ]);
          break;
        case 'image':
          result.push({
            type: 'image',
            attrs: {
              src: node.url,
              alt: node.alt ?? '',
              title: node.title ?? null,
              width: null,
              align: null,
            },
            ...(marks.length > 0 ? { marks } : {}),
          });
          break;
        case 'break':
          result.push({ type: 'hardBreak' });
          break;
        case 'html': {
          const trimmed = node.value.trim();
          if (/^<(del|s|strike)(\s[^>]*)?>$/i.test(trimmed)) {
            htmlStrikeDepth += 1;
            break;
          }
          if (/^<\/(del|s|strike)\s*>$/i.test(trimmed)) {
            htmlStrikeDepth = Math.max(0, htmlStrikeDepth - 1);
            break;
          }
          // GFM セル内 <br /> を text にすると改行が落ち、htmlBlock にすると二重改行になる
          if (isGfmBreakHtml(trimmed)) {
            const last = result[result.length - 1];
            if (last?.type !== 'hardBreak') {
              result.push({ type: 'hardBreak' });
            }
            break;
          }
          if (/^<img\b(?:"[^"]*"|'[^']*'|[^'">])*\/?>$/i.test(trimmed)) {
            const imgNode = parseHtmlImgToTipTapNode(trimmed);
            if (imgNode) {
              if (marks.length > 0) {
                imgNode.marks = marks;
              }
              result.push(imgNode);
              break;
            }
          }
          pushText(node.value, marks);
          break;
        }
        default: {
          // GFM strikethrough (`delete`) は @types/mdast の PhrasingContent に含まれない
          if ((node as { type: string }).type === 'delete') {
            walk((node as unknown as DeleteNode).children, [...marks, { type: 'strike' }]);
          }
          break;
        }
      }
    }
  };

  walk(nodes, []);
  return result;
}

function gfmTableToHtmlTable(table: Table): TipTapNode {
  const rows = table.children.map((row: TableRow, rowIndex: number) => {
    const cells = row.children.map((cell: TableCell, colIndex: number) => {
      const colAlign = table.align?.[colIndex] ?? null;
      const textAlign =
        colAlign === 'left' || colAlign === 'center' || colAlign === 'right' ? colAlign : null;
      return {
        type: rowIndex === 0 ? 'tableHeader' : 'tableCell',
        ...(textAlign ? { attrs: { textAlign } } : {}),
        // phrasing として扱う。mdastToTipTap だと <br /> が htmlBlock になる
        content: [
          {
            type: 'paragraph',
            content: phrasingToTipTap(cell.children),
          },
        ],
      };
    });
    return { type: 'tableRow', content: cells };
  });
  return {
    type: 'table',
    attrs: { tableFormat: 'gfm' },
    content: rows,
  };
}

/** Index of the block that closes a table left open by the html block at `index`. */
function findSplitTableEnd(
  blocks: Content[],
  index: number,
  parseSource: string,
): number | undefined {
  if (blocks[index].type !== 'html') {
    return undefined;
  }
  let open = 0;
  for (let i = index; i < blocks.length; i++) {
    const { start, end } = blocks[i].position ?? {};
    open += openTableCount(parseSource.slice(start?.offset, end?.offset));
    if (open <= 0) {
      return i === index ? undefined : i;
    }
  }
  return undefined;
}

/** A table the model cannot hold: shown as a table, saved exactly as written. */
function preservedTableBlock(source: string): TipTapNode {
  return { type: 'htmlBlock', attrs: { html: sanitizeTableHtml(source), source } };
}

function htmlToTipTap(node: Html): TipTapNode {
  if (/<table[\s>]/i.test(node.value)) {
    const parsed = isEditableHtmlTable(node.value) ? parseHtmlTableToTipTap(node.value) : null;
    return parsed ?? preservedTableBlock(node.value);
  }
  if (/^\s*<img\b(?:"[^"]*"|'[^']*'|[^'">])*\/?>\s*$/i.test(node.value)) {
    const parsed = parseHtmlImgToTipTapNode(node.value);
    if (parsed) {
      return {
        type: 'paragraph',
        content: [parsed],
      };
    }
  }
  const sanitized = sanitizeHtml(node.value);
  // `html` is only for display; `source` is what gets saved.
  return {
    type: 'htmlBlock',
    attrs: { html: sanitized, source: node.value },
  };
}

/**
 * Parse HTML `<table>` into an editable TipTap table model (AD-005).
 * Prefer structured rows/cells over atom htmlBlock so WYSIWYG edits persist.
 */
function parseHtmlTableToTipTap(rawHtml: string): TipTapNode | null {
  const rowMatches = [...rawHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (rowMatches.length === 0) {
    return null;
  }
  const colAlignments: Array<'left' | 'center' | 'right' | null> = [];
  const rows: TipTapNode[] = [];
  for (let rowIndex = 0; rowIndex < rowMatches.length; rowIndex++) {
    const rowMatch = rowMatches[rowIndex];
    const cellsHtml = rowMatch[1] ?? '';
    const cellMatches = [...cellsHtml.matchAll(/<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
    if (cellMatches.length === 0) {
      continue;
    }
    const cells: TipTapNode[] = cellMatches.map((cellMatch, colIndex) => {
      const tag = (cellMatch[1] ?? 'td').toLowerCase();
      const attrStr = cellMatch[2] ?? '';
      const rawInner = cellMatch[3] ?? '';
      const sanitizedInner = sanitizeHtml(rawInner);
      const cellAlign = extractAlignFromAttrString(attrStr) ?? colAlignments[colIndex] ?? null;
      if (cellAlign && !colAlignments[colIndex]) {
        colAlignments[colIndex] = cellAlign;
      }
      const isHeader = tag === 'th';
      const cellType = isHeader ? 'tableHeader' : 'tableCell';
      return {
        type: cellType,
        ...(cellAlign ? { attrs: { textAlign: cellAlign } } : {}),
        content: htmlCellInnerToTipTap(sanitizedInner),
      };
    });
    rows.push({ type: 'tableRow', content: cells });
  }
  if (rows.length === 0) {
    return null;
  }
  // Propagate column alignments across all rows for column consistency (AD-002)
  if (colAlignments.some((a) => a !== null)) {
    for (const row of rows) {
      for (let cIdx = 0; cIdx < (row.content?.length ?? 0); cIdx++) {
        const cell = row.content![cIdx];
        const align =
          (cell.attrs?.textAlign as 'left' | 'center' | 'right' | null | undefined) ??
          colAlignments[cIdx] ??
          null;
        if (align) {
          cell.attrs = { ...cell.attrs, textAlign: align };
        }
      }
    }
  }
  return {
    type: 'table',
    attrs: {
      tableFormat: 'html',
    },
    content: rows,
  };
}

type TipTapMark = { type: string; attrs?: Record<string, unknown> };

function parseInlineHtmlToTipTap(html: string): TipTapNode[] {
  const tokenRe =
    /<(\/?)(strong|b|em|i|del|s|code|a|br)\b((?:"[^"]*"|'[^']*'|[^'">])*)>|(<[^>]+>)/gi;
  const markStack: TipTapMark[] = [];
  const out: TipTapNode[] = [];
  let cursor = 0;

  const pushText = (raw: string): void => {
    const text = decodeBasicHtmlEntities(raw.replace(/&nbsp;/g, ' '));
    if (!text) {
      return;
    }
    const node: TipTapNode = { type: 'text', text };
    if (markStack.length > 0) {
      node.marks = markStack.map((m) =>
        m.attrs ? { type: m.type, attrs: { ...m.attrs } } : { type: m.type },
      );
    }
    out.push(node);
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    if (match.index > cursor) {
      pushText(html.slice(cursor, match.index));
    }
    cursor = match.index + match[0].length;
    if (match[4]) {
      // Other HTML tag — strip markup while keeping surrounding text
      continue;
    }
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const rawAttrs = match[3] ?? '';
    if (tag === 'br') {
      out.push({ type: 'hardBreak' });
      continue;
    }
    const markType =
      tag === 'strong' || tag === 'b'
        ? 'bold'
        : tag === 'em' || tag === 'i'
          ? 'italic'
          : tag === 'del' || tag === 's'
            ? 'strike'
            : tag === 'code'
              ? 'code'
              : 'link';
    if (isClose) {
      for (let idx = markStack.length - 1; idx >= 0; idx--) {
        if (markStack[idx].type === markType) {
          markStack.splice(idx, 1);
          break;
        }
      }
    } else if (markType === 'link') {
      const href = parseTagAttributesMap(rawAttrs).get('href') ?? '';
      if (href && !isDangerousUri(href)) {
        markStack.push({ type: 'link', attrs: { href, target: '_blank' } });
      }
    } else {
      markStack.push({ type: markType });
    }
  }
  if (cursor < html.length) {
    pushText(html.slice(cursor));
  }
  return out;
}

function htmlInlineToTipTap(html: string): TipTapNode[] {
  const parts = html.split(/<br\s*\/?>/i);
  if (parts.length <= 1) {
    return [
      {
        type: 'paragraph',
        content: parseInlineHtmlToTipTap(html),
      },
    ];
  }
  return parts.map((part) => ({
    type: 'paragraph',
    content: parseInlineHtmlToTipTap(part),
  }));
}

function htmlCellInnerToTipTap(inner: string): TipTapNode[] {
  const listMatch = inner.match(/<(ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/i);
  if (listMatch) {
    const isOrdered = listMatch[1].toLowerCase() === 'ol';
    const beforeHtml = inner.slice(0, listMatch.index ?? 0).trim();
    const afterHtml = inner.slice((listMatch.index ?? 0) + listMatch[0].length).trim();
    const items = [...listMatch[2].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => {
      const isCheckbox = /type\s*=\s*["']?checkbox/i.test(m[1]);
      const content = parseInlineHtmlToTipTap(m[1]);
      if (isCheckbox && content[0]?.type === 'text' && content[0].text) {
        const trimmedStart = content[0].text.replace(/^\s+/, '');
        if (trimmedStart) {
          content[0] = { ...content[0], text: trimmedStart };
        } else {
          content.shift();
        }
      }
      if (isCheckbox) {
        return {
          type: 'taskItem',
          attrs: { checked: /\bchecked\b/i.test(m[1]) },
          content: [{ type: 'paragraph', content }],
        };
      }
      return {
        type: 'listItem',
        content: [{ type: 'paragraph', content }],
      };
    });
    const isTask = !isOrdered && items.some((i) => i.type === 'taskItem');
    const blocks: TipTapNode[] = [];
    if (beforeHtml) {
      const beforeText = stripHtmlTagsToText(beforeHtml.replace(/<br\s*\/?>/gi, '\n')).trim();
      if (beforeText) {
        blocks.push(...htmlInlineToTipTap(beforeHtml.replace(/(?:<br\s*\/?>\s*)+$/i, '')));
      }
    }
    blocks.push({
      type: isOrdered ? 'orderedList' : isTask ? 'taskList' : 'bulletList',
      content: items,
    });
    if (afterHtml) {
      const afterText = stripHtmlTagsToText(afterHtml.replace(/<br\s*\/?>/gi, '\n')).trim();
      if (afterText) {
        blocks.push(...htmlInlineToTipTap(afterHtml.replace(/^(?:\s*<br\s*\/?>)+/i, '')));
      }
    }
    return blocks;
  }
  return htmlInlineToTipTap(inner);
}

function extractRawText(node: Content): string {
  if ('value' in node && typeof node.value === 'string') {
    return node.value;
  }
  if ('children' in node && Array.isArray(node.children)) {
    return node.children.map((c) => extractRawText(c as Content)).join('');
  }
  return '';
}

function tipTapToMdast(doc: TipTapDoc): Root {
  return {
    type: 'root',
    children: doc.content.map(tipTapNodeToMdast).filter(Boolean) as Content[],
  };
}

function tipTapNodeToMdast(node: TipTapNode): Content | undefined {
  switch (node.type) {
    case 'heading':
      return {
        type: 'heading',
        depth: Math.min(6, Math.max(1, (node.attrs?.level as number) ?? 1)) as
          1 | 2 | 3 | 4 | 5 | 6,
        children: tipTapPhrasingToMdast(node.content ?? []),
      };
    case 'paragraph':
      return {
        type: 'paragraph',
        children: tipTapPhrasingToMdast(node.content ?? []),
      };
    case 'blockquote':
      return {
        type: 'blockquote',
        children: (node.content ?? [])
          .map(tipTapNodeToMdast)
          .filter((c): c is Content => c !== undefined) as BlockContent[],
      };
    case 'codeBlock': {
      const lang = (node.attrs?.language as string) ?? undefined;
      const text = (node.content ?? []).map((c) => c.text ?? '').join('');
      return { type: 'code', lang, value: text } as Code;
    }
    case 'bulletList':
    case 'orderedList':
      return {
        type: 'list',
        ordered: node.type === 'orderedList',
        spread: false,
        children: (node.content ?? []).map((item) => ({
          type: 'listItem' as const,
          spread: false,
          children: (item.content ?? [])
            .map(tipTapNodeToMdast)
            .filter((c): c is Content => c !== undefined) as BlockContent[],
        })),
      };
    case 'table':
      if (inferTableFormat(node.attrs) === 'gfm') {
        const fingerprint = tableContentFingerprint(node);
        const storedFingerprint = node.attrs?.gfmContentFingerprint as string | undefined;
        const sourceMarkdown = node.attrs?.gfmSourceMarkdown as string | undefined;
        if (
          typeof sourceMarkdown === 'string' &&
          typeof storedFingerprint === 'string' &&
          fingerprint === storedFingerprint
        ) {
          const value = sourceMarkdown.endsWith('\n') ? sourceMarkdown : `${sourceMarkdown}\n`;
          return { type: 'html', value };
        }
        return tipTapTableToMdast(node);
      }
      return tableToHtmlBlock(node);
    case 'htmlBlock':
      return { type: 'html', value: String(node.attrs?.source ?? node.attrs?.html ?? '') };
    case 'horizontalRule':
      return { type: 'thematicBreak' };
    case 'image': {
      const phrasing = tipTapImageToMdastPhrasing(node);
      if (phrasing.type === 'html') {
        return phrasing;
      }
      return {
        type: 'paragraph',
        children: [phrasing],
      };
    }
    case 'taskList':
      return {
        type: 'list',
        ordered: false,
        spread: false,
        children: (node.content ?? []).map((item) => ({
          type: 'listItem' as const,
          spread: false,
          checked: item.attrs?.checked === true,
          children: (item.content ?? [])
            .map(tipTapNodeToMdast)
            .filter((c): c is Content => c !== undefined) as BlockContent[],
        })),
      };
    default:
      return undefined;
  }
}

const GFM_CELL_BREAK_HTML = '<br />';

function isGfmBreakHtml(value: string): boolean {
  return /^<br\s*\/?>$/i.test(value.trim());
}

function pushGfmCellBreak(result: PhrasingContent[]): void {
  const last = result[result.length - 1];
  if (last?.type === 'html' && isGfmBreakHtml(last.value)) {
    return;
  }
  result.push({ type: 'html', value: GFM_CELL_BREAK_HTML });
}

function tipTapImageToMdastPhrasing(node: TipTapNode): PhrasingContent {
  const cleanSrc = cleanImageSrc(node.attrs?.src as string, node.attrs?.originalSrc as string);
  const width =
    typeof node.attrs?.width === 'string' && node.attrs.width.trim()
      ? node.attrs.width.trim()
      : null;
  const align =
    node.attrs?.align === 'left' || node.attrs?.align === 'center' || node.attrs?.align === 'right'
      ? node.attrs.align
      : null;
  if (width || align) {
    return {
      type: 'html',
      value: serializeHtmlImageTag(node.attrs, cleanSrc, width, align),
    };
  }
  return {
    type: 'image',
    url: cleanSrc,
    alt: (node.attrs?.alt as string) ?? '',
    title: (node.attrs?.title as string | null | undefined) ?? null,
  };
}

function tipTapPhrasingToMdast(nodes: TipTapNode[]): PhrasingContent[] {
  const result: PhrasingContent[] = [];
  for (const node of nodes) {
    if (node.type === 'image') {
      let imgContent: PhrasingContent = tipTapImageToMdastPhrasing(node);
      const linkMark = (node.marks ?? []).find(
        (m) => m.type === 'link' && typeof m.attrs?.href === 'string',
      );
      if (linkMark && typeof linkMark.attrs?.href === 'string') {
        imgContent = {
          type: 'link',
          url: linkMark.attrs.href,
          children: [imgContent],
        };
      }
      result.push(imgContent);
      continue;
    }
    if (node.type === 'hardBreak') {
      // mdast `break` はパイプ表で空白になるため HTML <br /> を使う
      pushGfmCellBreak(result);
      continue;
    }
    if (node.type !== 'text' || !node.text) {
      continue;
    }
    const marks = node.marks ?? [];
    // code 優先 — 他 mark と同時シリアライズしない（AD-008）
    if (marks.some((m) => m.type === 'code')) {
      result.push({ type: 'inlineCode', value: node.text });
      continue;
    }
    let content: PhrasingContent = { type: 'text', value: node.text };
    // 決定的ネスト: link → italic → bold → strike（外側へ）（AD-014）
    for (const markType of ['link', 'italic', 'bold', 'strike'] as const) {
      const mark = marks.find((m) => m.type === markType);
      if (!mark) {
        continue;
      }
      if (markType === 'bold') {
        content = { type: 'strong', children: [content] };
      } else if (markType === 'italic') {
        content = { type: 'emphasis', children: [content] };
      } else if (markType === 'strike') {
        content = { type: 'delete', children: [content] } as PhrasingContent;
      } else if (markType === 'link') {
        content = {
          type: 'link',
          url: (mark.attrs?.href as string) ?? '',
          children: [content],
        };
      }
    }
    // Merge directly adjacent `delete` nodes so mdast-util-to-markdown does not emit `~~~~`
    // (which re-parses as literal tildes and breaks round-trip idempotency).
    const prev = result[result.length - 1];
    if (
      (content as { type: string }).type === 'delete' &&
      prev &&
      (prev as { type: string }).type === 'delete'
    ) {
      (prev as unknown as DeleteNode).children.push(...(content as unknown as DeleteNode).children);
    } else {
      result.push(content);
    }
  }
  return result;
}

function extractTableColumnAlignments(node: TipTapNode): Array<'left' | 'center' | 'right' | null> {
  const rows = node.content ?? [];
  const colCount = Math.max(...rows.map((r) => r.content?.length ?? 0), 0);
  const aligns: Array<'left' | 'center' | 'right' | null> = new Array(colCount).fill(null);
  for (let c = 0; c < colCount; c++) {
    for (const row of rows) {
      const cell = row.content?.[c];
      const val = cell?.attrs?.textAlign;
      if (val === 'left' || val === 'center' || val === 'right') {
        aligns[c] = val;
        break;
      }
    }
  }
  return aligns;
}

function tipTapTableToMdast(node: TipTapNode): Table {
  const rows = (node.content ?? []).map((row) => ({
    type: 'tableRow' as const,
    children: (row.content ?? []).map((cell) => ({
      type: 'tableCell' as const,
      children: cellToPhrasing(cell.content ?? []),
    })),
  }));
  const aligns = extractTableColumnAlignments(node);
  return {
    type: 'table',
    align: aligns.length > 0 ? aligns : null,
    children: rows,
  };
}

function cellToPhrasing(nodes: TipTapNode[]): PhrasingContent[] {
  const result: PhrasingContent[] = [];
  for (const node of nodes) {
    if (node.type === 'paragraph') {
      const phrasing = tipTapPhrasingToMdast(node.content ?? []);
      if (phrasing.length === 0) {
        continue;
      }
      if (result.length > 0) {
        pushGfmCellBreak(result);
      }
      result.push(...phrasing);
      continue;
    }
    if (node.type === 'hardBreak') {
      if (result.length > 0) {
        pushGfmCellBreak(result);
      }
    }
  }
  if (result.length > 0) {
    return result;
  }
  const text = flattenTipTapNodesToText(nodes);
  return text ? [{ type: 'text', value: text }] : [];
}

function tableToHtmlBlock(node: TipTapNode): Html {
  const html = tipTapTableToHtml(node);
  return { type: 'html', value: '\n' + html + '\n' };
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function extractInlineNodesHtml(nodes: TipTapNode[] | undefined): string {
  return (nodes ?? [])
    .map((t) => {
      if (t.type === 'hardBreak') {
        return '<br/>';
      }
      let html = escapeHtmlText(t.text ?? '');
      // The first mark is the outermost one, so wrap from the last.
      for (const mark of [...(t.marks ?? [])].reverse()) {
        if (mark.type === 'bold') {
          html = `<strong>${html}</strong>`;
        } else if (mark.type === 'italic') {
          html = `<em>${html}</em>`;
        } else if (mark.type === 'strike') {
          html = `<del>${html}</del>`;
        } else if (mark.type === 'code') {
          html = `<code>${html}</code>`;
        } else if (mark.type === 'link') {
          const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
          if (href && !isDangerousUri(href)) {
            html = `<a href="${escapeHtml(href)}">${html}</a>`;
          }
        }
      }
      return html;
    })
    .join('');
}

function tipTapTableToHtml(node: TipTapNode): string {
  const rows = node.content ?? [];
  const colAligns = extractTableColumnAlignments(node);
  let html = '<table>\n';
  for (const row of rows) {
    html += '  <tr>\n';
    const cells = row.content ?? [];
    for (let cIdx = 0; cIdx < cells.length; cIdx++) {
      const cell = cells[cIdx];
      const tag = cell.type === 'tableHeader' ? 'th' : 'td';
      const rawAlign = cell.attrs?.textAlign ?? colAligns[cIdx] ?? null;
      const alignAttr =
        rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right'
          ? ` align="${rawAlign}"`
          : '';
      const inner = (cell.content ?? [])
        .map((c) => {
          if (c.type === 'paragraph') {
            return extractInlineNodesHtml(c.content);
          }
          if (c.type === 'bulletList' || c.type === 'orderedList') {
            const listTag = c.type === 'orderedList' ? 'ol' : 'ul';
            const items = (c.content ?? [])
              .map(
                (li) =>
                  `<li>${(li.content ?? []).map((p) => extractInlineNodesHtml(p.content)).join('')}</li>`,
              )
              .join('');
            return `<${listTag}>${items}</${listTag}>`;
          }
          if (c.type === 'taskList') {
            const items = (c.content ?? [])
              .map(
                (li) =>
                  `<li><input type="checkbox"${li.attrs?.checked ? ' checked' : ''} disabled /> ${(li.content ?? []).map((p) => extractInlineNodesHtml(p.content)).join('')}</li>`,
              )
              .join('');
            return `<ul>${items}</ul>`;
          }
          return '';
        })
        .join('<br/>');
      html += `    <${tag}${alignAttr}>${inner}</${tag}>\n`;
    }
    html += '  </tr>\n';
  }
  html += '</table>';
  return sanitizeHtml(html);
}

/** Serialize TipTap doc to JSON string for webview transport. */
export function docToJson(doc: TipTapDoc): string {
  return JSON.stringify(doc);
}

/** Parse JSON from webview into validated TipTap doc. */
export function jsonToDoc(json: string): TipTapDoc {
  const parsed = JSON.parse(json) as unknown;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as { type?: unknown }).type !== 'doc' ||
    !Array.isArray((parsed as { content?: unknown }).content)
  ) {
    throw new Error('Invalid TipTap doc JSON');
  }
  return parsed as TipTapDoc;
}

/** Large file threshold (RK-004). */
const LARGE_FILE_THRESHOLD_BYTES = 500 * 1024;

export function isLargeFile(content: string): boolean {
  return Buffer.byteLength(content, 'utf8') > LARGE_FILE_THRESHOLD_BYTES;
}
