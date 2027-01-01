import { Editor, Extension, Node as TipTapNode, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import { Table } from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Strike from "@tiptap/extension-strike";
import Blockquote from "@tiptap/extension-blockquote";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import Image from "@tiptap/extension-image";
import {
  UndoGroupTracker,
  type UndoInputEvent,
} from "../src/utils/undo-grouping";
import {
  computeLineColumnFromOffset,
  estimateVisualLineNumber,
} from "../src/utils/document-stats";
import {
  extractOutlineHeadings,
  findLineStartOffset,
  handleListAutoContinue,
  handleListIndent,
  isOffsetInsideCodeFence,
  shiftHeadingLevels,
  toggleTaskList,
  toggleFormatting,
  handleSmartUrlPaste,
  type OutlineHeadingItem,
} from "../src/utils/editor-assist";
import { escapeHtml, sanitizeCss } from "../src/utils/sanitize";
import { classifyLinkHref } from "../src/utils/link-navigation";
import {
  detectSlashTrigger,
  filterSlashCommands,
  type SlashCommandItem,
} from "../src/utils/slash-commands";
import type { EditorMode, EditorSelectionSnapshot, WebviewOutboundMessage } from "../src/webviews/messages";
import {
  applyImageSizePreset,
  toggleImageAlign,
  isImageFileDrag,
  shouldOpenLightbox,
  shouldCloseLightbox,
  type Align as ImageAlign,
} from "../src/utils/image-operations";
import { common, createLowlight } from "lowlight";
import type mermaid from "mermaid";
type MermaidApi = typeof mermaid;
import DOMPurify from "dompurify";
import katex from "katex";
import { sanitizeMermaidSvg } from "../src/utils/mermaid-sanitize";
import {
  buildMermaidRenderSource,
  buildMermaidThemeConfig,
  handleThemeUpdated,
  MERMAID_DENSITY_FONT_SIZE,
  registerMermaidThemeRuntime,
  type MermaidThemeConfig,
} from "../src/utils/mermaid-theme";
import {
  buildPreviewTypographyCssText,
  PREVIEW_TYPOGRAPHY_STYLE_ID,
  resolvePreviewTypography,
  type PreviewTypographyConfig,
} from "../src/utils/preview-typography";
import { SearchAndReplace } from "./extensions/search-and-replace";
import {
  ListKeymap,
  shouldDelegateToTextPaste,
} from "../src/utils/list-keymap";
import {
  FindWidget,
  RawSearchAdapter,
  TipTapSearchAdapter,
  MarpSearchAdapter,
} from "./find-widget";
import {
  navigateTable,
  normalizeTablePipeAlignment,
  type TablePipeAlignment,
} from "../src/utils/table-formatter";
import { TextSelection } from "@tiptap/pm/state";
import { fixTables } from "@tiptap/pm/tables";
import {
  setColumnAlignment,
  moveTableRow,
  moveTableColumn,
  duplicateTableRow,
  inferTableFormat,
  type ColumnAlignment,
  type TipTapNodeLike,
} from "../src/utils/table-convert";
import {
  shouldTriggerSmartTablePaste,
  convertSmartPasteToMarkdown,
  convertSmartPasteToTipTapTable,
} from "../src/utils/csv-converter";

const MERMAID_MEASURE_FONT_STYLE_ID = "mermaid-density-measure-font";

/** AD-004: Strike 既定 Mod-Shift-s は Save All と衝突するため無効化。 */
const StrikeWithoutShortcut = Strike.extend({
  addKeyboardShortcuts() {
    return {};
  },
});

/** AD-004: Blockquote 既定 Mod-Shift-b は Run Build Task と衝突するため無効化。 */
const BlockquoteWithoutShortcut = Blockquote.extend({
  addKeyboardShortcuts() {
    return {};
  },
});

/** Rich image extension with CSP-safe data-width and data-align attributes (AD-001). */
const RichImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      originalSrc: {
        default: null,
      },
      width: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("width") ||
          element.getAttribute("data-width") ||
          null,
        renderHTML: (attributes: Record<string, unknown>) => {
          if (!attributes.width) {
            return {};
          }
          return {
            width: attributes.width,
            "data-width": attributes.width,
          };
        },
      },
      align: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("align") ||
          element.getAttribute("data-align") ||
          null,
        renderHTML: (attributes: Record<string, unknown>) => {
          if (!attributes.align) {
            return {};
          }
          return {
            align: attributes.align,
            "data-align": attributes.align,
          };
        },
      },
    };
  },
});

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

type TableFormat = "gfm" | "html";

type TableContext = {
  inTable: boolean;
  tableIndex: number;
  tableFormat: TableFormat | null;
};

const vscode = acquireVsCodeApi();
const lowlight = createLowlight(common);

const MERMAID_DEBOUNCE_MS = 300;
const MERMAID_THEME_RERENDER_DEBOUNCE_MS = 300;
const RAW_SYNC_DEBOUNCE_MS = 200;
const RAW_UPDATE_DEBOUNCE_MS = 250;
/** Viewport zoom step / bounds — separate from density fontSize (AD-005). */
const MERMAID_VIEWPORT_ZOOM_STEP = 1.25;
const MERMAID_VIEWPORT_MIN_SCALE = 0.2;
const MERMAID_VIEWPORT_MAX_SCALE = 8;
/** Extra viewBox padding so Mermaid titleText is not clipped (AD-003). */
const MERMAID_TITLE_VIEWBOX_PAD = 24;
/** Extra horizontal pad — long centered titles need more than vertical (leading glyph clip). */
const MERMAID_TITLE_VIEWBOX_PAD_X = 48;
const mermaidTimers = new Map<string, ReturnType<typeof setTimeout>>();
const mermaidRerenderCallbacks = new Set<() => void>();
const mermaidFitCallbacks = new Set<() => void>();
let mermaidThemeRerenderTimer: ReturnType<typeof setTimeout> | undefined;
const plantUmlTimers = new Map<string, ReturnType<typeof setTimeout>>();
const plantUmlCallbacks = new Map<
  string,
  (svg: string, available: boolean) => void
>();
/** ELK ローダは初回 layout:elk 要求時のみ動的 import（AD-007）。 */
let elkLayoutRegisterPromise: Promise<void> | undefined;

function getOrCreateNonceStyle(id: string): HTMLStyleElement {
  let styleEl = document.getElementById(id) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = id;
    const nonce = document.body?.getAttribute("data-csp-nonce") ?? "";
    if (nonce) {
      styleEl.setAttribute("nonce", nonce);
    }
    document.head.appendChild(styleEl);
  }
  return styleEl;
}

/** Update `#md-preview-typography` textContent with CSP nonce; never set inline style attrs. */
function applyPreviewTypography(config: PreviewTypographyConfig): void {
  const safe = resolvePreviewTypography(config);
  const styleEl = getOrCreateNonceStyle(PREVIEW_TYPOGRAPHY_STYLE_ID);
  styleEl.textContent = buildPreviewTypographyCssText(safe);
}

/**
 * Host-nonce CSS so mermaid.render measures labels at density typography (CSP).
 * Without this, HTML labels inherit editor line-height 1.6 / wrong font during measure.
 * Prefer Host nonce stylesheet; never loosen CSP for inline styles.
 */
function ensureMermaidMeasureFontCss(): void {
  const styleEl = getOrCreateNonceStyle(MERMAID_MEASURE_FONT_STYLE_ID);
  styleEl.textContent = [
    `.nodeLabel, .edgeLabel, .label, .labelBkg, foreignObject div, foreignObject span, foreignObject p, .nodeLabel p {`,
    `  font-size: ${MERMAID_DENSITY_FONT_SIZE};`,
    // Literals required for measure contract (TC-MRV-026); keep in sync with MERMAID_DENSITY_*
    `  font-family: "trebuchet ms", verdana, arial, sans-serif;`,
    // !important beats Mermaid createText inline line-height: 1.5 during measure
    `  line-height: 1 !important;`,
    `  margin: 0 !important;`,
    `  padding: 0 !important;`,
    `}`,
  ].join("\n");
}

function sourceRequestsElkLayout(source: string): boolean {
  return (
    /(?:^|[\s,{])layout\s*:\s*['"]?elk\b/i.test(source) ||
    /flowchart-elk/i.test(source)
  );
}

let mermaidInstance: MermaidApi | undefined;
let mermaidLoadPromise: Promise<MermaidApi> | undefined;
let latestMermaidThemeConfig: MermaidThemeConfig = buildMermaidThemeConfig("dark");

/**
 * Global sequential queue for mermaid.render calls.
 * Mermaid's render() is not concurrent-safe; concurrent calls mutate shared internal
 * DOM elements (#d...) and trigger race conditions / syntax errors.
 */
let mermaidRenderQueue: Promise<void> = Promise.resolve();

function queueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    mermaidRenderQueue = mermaidRenderQueue
      .then(async () => {
        try {
          const res = await task();
          resolve(res);
        } catch (err) {
          reject(err);
        }
      })
      .catch(() => {
        // Guarantee queue continuity even if previous render threw
      });
  });
}

function applyMermaidThemeToInstance(
  mermaid: MermaidApi,
  config: MermaidThemeConfig,
): void {
  try {
    mermaid.initialize({
      startOnLoad: false,
      theme: config.theme as any,
      themeVariables: config.themeVariables,
      securityLevel: "strict",
      suppressErrorRendering: true,
      // Default-like hug→wrap (stock Mermaid defaults; explicit for contract)
      flowchart: {
        wrappingWidth: config.flowchart.wrappingWidth,
        padding: config.flowchart.padding,
        htmlLabels: true,
      },
    });
  } catch (err) {
    console.error("Mermaid initialization failed:", err);
  }
}

async function getMermaid(): Promise<MermaidApi> {
  if (mermaidInstance) {
    return mermaidInstance;
  }
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = (async () => {
      try {
        const chunkUri = document.body?.getAttribute("data-mermaid-chunk-uri");
        const mod = chunkUri
          ? await import(/* webpackIgnore: true */ chunkUri)
          : await import("mermaid");
        const m =
          (mod as { default?: MermaidApi }).default ?? (mod as MermaidApi);
        mermaidInstance = m;
        applyMermaidThemeToInstance(m, latestMermaidThemeConfig);
        return m;
      } catch (err) {
        mermaidLoadPromise = undefined;
        throw err;
      }
    })();
  }
  return mermaidLoadPromise;
}

async function ensureElkLayoutRegistered(source: string): Promise<void> {
  if (!sourceRequestsElkLayout(source)) {
    return;
  }
  if (!elkLayoutRegisterPromise) {
    elkLayoutRegisterPromise = (async () => {
      try {
        // Host 注入 URI を優先（classic script の相対 import 解決を避ける）。
        // パッケージ名の dynamic import はソース契約（TC-014）と非 Webview フォールバック用。
        const chunkUri = document.body?.getAttribute("data-elk-chunk-uri");
        const elkModule = chunkUri
          ? await import(/* webpackIgnore: true */ chunkUri)
          : await import("@mermaid-js/layout-elk");
        const elkLayouts =
          (elkModule as { default?: unknown }).default ?? elkModule;
        const m = await getMermaid();
        m.registerLayoutLoaders(
          elkLayouts as Parameters<typeof m.registerLayoutLoaders>[0],
        );
      } catch (err) {
        // 再試行可能にするため失敗時は Promise を破棄（図単位エラーは呼び出し側）
        elkLayoutRegisterPromise = undefined;
        throw err;
      }
    })();
  }
  await elkLayoutRegisterPromise;
}

/**
 * Extract Mermaid presentation <style> from render SVG; reinject under .mermaid-preview
 * with Host-identical CSP nonce (AD-002). SVG inline styles are CSP-blocked without nonce.
 */
function applyMermaidPresentationStyle(viewId: string, svg: string): string {
  const styleChunks: string[] = [];
  const svgWithoutStyles = svg.replace(
    /<style[^>]*>([\s\S]*?)<\/style>/gi,
    (_match, css: string) => {
      const cleaned = sanitizeCss(css);
      if (cleaned.trim()) {
        styleChunks.push(cleaned);
      }
      return "";
    },
  );

  const styleEl = getOrCreateNonceStyle(`mermaid-presentation-${viewId}`);

  // Scope reinjected rules under .mermaid-preview; preserve @keyframes blocks verbatim
  const scopeMermaidCss = (css: string): string => {
    let out = "";
    let i = 0;
    const len = css.length;
    let depth = 0;
    let keyframesDepth = -1;
    let prelude = "";

    const splitCssSelectors = (selectorList: string): string[] => {
      const parts: string[] = [];
      let start = 0;
      let parenDepth = 0;
      let bracketDepth = 0;
      let quote: string | null = null;
      for (let k = 0; k < selectorList.length; k++) {
        const c = selectorList[k];
        if (quote !== null) {
          if (c === "\\") {
            k++;
          } else if (c === quote) {
            quote = null;
          }
          continue;
        }
        if (c === '"' || c === "'") {
          quote = c;
        } else if (c === "(") {
          parenDepth++;
        } else if (c === ")" && parenDepth > 0) {
          parenDepth--;
        } else if (c === "[") {
          bracketDepth++;
        } else if (c === "]" && bracketDepth > 0) {
          bracketDepth--;
        } else if (c === "," && parenDepth === 0 && bracketDepth === 0) {
          parts.push(selectorList.slice(start, k));
          start = k + 1;
        }
      }
      parts.push(selectorList.slice(start));
      return parts;
    };

    const flushPrelude = (): void => {
      const trimmed = prelude.trim();
      if (!trimmed || trimmed.startsWith("@") || keyframesDepth >= 0) {
        out += prelude;
      } else {
        const leadingWs = /^\s*/.exec(prelude)?.[0] ?? "";
        const trailingWs = /\s*$/.exec(prelude)?.[0] ?? "";
        const scoped = splitCssSelectors(trimmed)
          .map((sel) => {
            const s = sel.trim();
            if (!s || s.startsWith(".mermaid-preview")) {
              return s;
            }
            return `.mermaid-preview ${s}`;
          })
          .join(", ");
        out += `${leadingWs}${scoped}${trailingWs}`;
      }
      prelude = "";
    };

    while (i < len) {
      const ch = css[i];
      // Preserve CSS comments verbatim
      if (ch === "/" && css[i + 1] === "*") {
        const end = css.indexOf("*/", i + 2);
        const slice = end >= 0 ? css.slice(i, end + 2) : css.slice(i);
        if (keyframesDepth >= 0 || depth > 0 && prelude.length === 0) {
          out += slice;
        } else {
          prelude += slice;
        }
        i = end >= 0 ? end + 2 : len;
        continue;
      }
      // Preserve string literals verbatim
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < len) {
          if (css[j] === "\\") {
            j += 2;
            continue;
          }
          if (css[j] === ch) {
            j++;
            break;
          }
          j++;
        }
        const slice = css.slice(i, j);
        if (keyframesDepth >= 0) {
          out += slice;
        } else {
          prelude += slice;
        }
        i = j;
        continue;
      }
      if (ch === "{") {
        const trimmedPrelude = prelude.trim();
        const isKeyframes = /^@(?:-webkit-)?keyframes\b/i.test(trimmedPrelude);
        flushPrelude();
        out += "{";
        if (isKeyframes && keyframesDepth < 0) {
          keyframesDepth = depth;
        }
        depth++;
        i++;
        continue;
      }
      if (ch === "}") {
        out += prelude + "}";
        prelude = "";
        if (depth > 0) {
          depth--;
        }
        if (keyframesDepth >= 0 && depth <= keyframesDepth) {
          keyframesDepth = -1;
        }
        i++;
        continue;
      }
      if (ch === ";" && keyframesDepth < 0) {
        // Flush declarations (or @import/@charset) verbatim without selector scoping
        out += prelude + ";";
        prelude = "";
        i++;
        continue;
      }
      if (keyframesDepth >= 0) {
        out += ch;
      } else {
        prelude += ch;
      }
      i++;
    }
    return out + prelude;
  };
  const scopedChunks = styleChunks.map(scopeMermaidCss);
  const safetyNet =
    ".mermaid-preview .edgePath .path, .mermaid-preview .edgePaths .path, .mermaid-preview .flowchart-link, .mermaid-preview path.flowchart-link { fill: none; }";
  styleEl.textContent = [...scopedChunks, safetyNet].join("\n");

  return svgWithoutStyles;
}

ensureMermaidMeasureFontCss();

function scheduleMermaidThemeRerender(): void {
  if (mermaidThemeRerenderTimer) {
    clearTimeout(mermaidThemeRerenderTimer);
  }
  mermaidThemeRerenderTimer = setTimeout(() => {
    mermaidThemeRerenderTimer = undefined;
    for (const rerender of mermaidRerenderCallbacks) {
      rerender();
    }
  }, MERMAID_THEME_RERENDER_DEBOUNCE_MS);
}

registerMermaidThemeRuntime({
  initialize: (config: MermaidThemeConfig) => {
    latestMermaidThemeConfig = config;
    if (mermaidInstance) {
      applyMermaidThemeToInstance(mermaidInstance, config);
    }
  },
  scheduleRerender: scheduleMermaidThemeRerender,
});

interface TipTapDoc {
  type: string;
  content?: unknown[];
  attrs?: Record<string, unknown>;
  text?: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
}

let editor: Editor | undefined;
let insertTableFormat: TableFormat = "gfm";
let tablePipeAlignment: TablePipeAlignment = normalizeTablePipeAlignment(
  document.body?.dataset?.tablePipeAlignment,
);
let readonly = false;
/** Must match Host DEFAULT_EDITOR_MODE / initial HTML body[data-mode] (AD-016). */
let editorMode: EditorMode = "markdown";
let previewSurface: "tiptap" | "marp" = "tiptap";
let suppressUpdate = false;
let suppressRawUpdate = false;
/** True after the first successful initEditor — ready must not force a second full init. */
let isEditorInitialized = false;
let latestMarkdownText = "";
let rawSyncTimer: ReturnType<typeof setTimeout> | undefined;
let rawOutlineTimer: ReturnType<typeof setTimeout> | undefined;
let rawUpdateTimer: ReturnType<typeof setTimeout> | undefined;
const VISUAL_UPDATE_DEBOUNCE_MS = 120;
let visualUpdateTimer: ReturnType<typeof setTimeout> | undefined;
let lastSyncedDocJsonStr = "";
/** Bumped on HTML→GFM convert and Undo/Redo so Host can drop stale `update` messages. */
let updateEpoch = 0;
let gfmConvertPending = false;

const visualUndoTracker = new UndoGroupTracker({ prefix: "vug" });
const rawUndoTracker = new UndoGroupTracker({ prefix: "rug" });
let isVisualComposing = false;
let nextVisualInputMeta: UndoInputEvent | null = null;
let pendingVisualGroupId: string | undefined;
let pendingVisualSelectionBefore: EditorSelectionSnapshot | undefined;
let lastCommittedVisualSelection: EditorSelectionSnapshot | undefined;
let isRawComposing = false;
let pendingRawGroupId: string | undefined;
let pendingRawSelectionBefore: EditorSelectionSnapshot | undefined;
let lastCommittedRawSelection: EditorSelectionSnapshot | undefined;
let lastSyncedRawText = "";
let rawLineEnding: "\r\n" | "\n" = "\n";
let awaitingRawModeSync = false;
let rawEditedSinceModeSwitch = false;

function encodeRawForHost(text: string): string {
  return rawLineEnding === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

const HtmlTableExtension = Extension.create({
  name: "htmlTable",
  addGlobalAttributes() {
    return [
      {
        types: ["table"],
        attributes: {
          tableFormat: { default: "gfm" },
          html: { default: null },
          gfmSourceMarkdown: { default: null },
          gfmContentFingerprint: { default: null },
        },
      },
      {
        types: ["tableCell", "tableHeader"],
        attributes: {
          textAlign: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const dataAlign =
                element.getAttribute("data-align") ||
                element.getAttribute("align");
              if (
                dataAlign === "left" ||
                dataAlign === "center" ||
                dataAlign === "right"
              ) {
                return dataAlign;
              }
              const styleAlign = element.style?.textAlign;
              if (
                styleAlign === "left" ||
                styleAlign === "center" ||
                styleAlign === "right"
              ) {
                return styleAlign;
              }
              return null;
            },
            renderHTML: (attributes: Record<string, unknown>) => {
              const align = attributes.textAlign;
              if (align === "left" || align === "center" || align === "right") {
                return { "data-align": align, align };
              }
              return {};
            },
          },
        },
      },
    ];
  },
  addKeyboardShortcuts() {
    return {
      "Alt-ArrowUp": () => {
        if (readonly || editorMode !== "markdown" || !this.editor.isActive("table")) {
          return false;
        }
        handleTableOperation("moveRowUp");
        return true;
      },
      "Alt-ArrowDown": () => {
        if (readonly || editorMode !== "markdown" || !this.editor.isActive("table")) {
          return false;
        }
        handleTableOperation("moveRowDown");
        return true;
      },
      "Alt-ArrowLeft": () => {
        if (readonly || editorMode !== "markdown" || !this.editor.isActive("table")) {
          return false;
        }
        handleTableOperation("moveColumnLeft");
        return true;
      },
      "Alt-ArrowRight": () => {
        if (readonly || editorMode !== "markdown" || !this.editor.isActive("table")) {
          return false;
        }
        handleTableOperation("moveColumnRight");
        return true;
      },
      "Shift-Alt-ArrowDown": () => {
        if (readonly || editorMode !== "markdown" || !this.editor.isActive("table")) {
          return false;
        }
        handleTableOperation("duplicateRow");
        return true;
      },
    };
  },
});

function extractEditableText(el: HTMLElement): string {
  let result = "";
  el.childNodes.forEach((child, idx) => {
    if (child.nodeType === Node.TEXT_NODE) {
      result += child.textContent ?? "";
    } else if (child instanceof HTMLElement) {
      const tag = child.tagName.toUpperCase();
      if (tag === "BR") {
        result += "\n";
      } else if (tag === "DIV" || tag === "P") {
        if (idx > 0 && !result.endsWith("\n")) {
          result += "\n";
        }
        result += extractEditableText(child);
      } else {
        result += extractEditableText(child);
      }
    }
  });
  return result;
}

const FrontmatterNode = TipTapNode.create({
  name: "frontmatter",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      text: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-frontmatter-block="true"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      {
        "data-frontmatter-block": "true",
        class: "frontmatter-block",
      },
      ["pre", {}, ["code", { class: "frontmatter-yaml" }, HTMLAttributes.text as string]],
    ];
  },
  addNodeView() {
    return ({ node, getPos, editor: tiptapEditor }) => {
      const dom = document.createElement("div");
      dom.className = "frontmatter-block";
      dom.setAttribute("data-frontmatter-block", "true");

      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.className = "frontmatter-yaml";
      code.setAttribute("spellcheck", "false");
      code.textContent = (node.attrs.text as string) ?? "";
      pre.appendChild(code);
      dom.appendChild(pre);

      let isFmComposing = false;
      let fmInputTimer: ReturnType<typeof setTimeout> | undefined;
      let lastNodeText = (node.attrs.text as string) ?? "";

      const syncAttrs = () => {
        if (readonly || editorMode !== "markdown") {
          return;
        }
        if (fmInputTimer) {
          clearTimeout(fmInputTimer);
          fmInputTimer = undefined;
        }
        const next = extractEditableText(code);
        const pos = getPos();
        if (typeof pos !== "number") {
          return;
        }
        const currentText =
          (tiptapEditor.state.doc.nodeAt(pos)?.attrs?.text as string | undefined) ?? "";
        if (next === currentText) {
          lastNodeText = next;
          return;
        }
        lastNodeText = next;
        tiptapEditor.commands.command(({ tr }) => {
          tr.setNodeMarkup(pos, undefined, { text: next });
          return true;
        });
      };

      const refreshEditable = () => {
        const editable =
          !readonly && editorMode === "markdown";
        code.contentEditable = editable ? "true" : "false";
      };
      refreshEditable();

      code.addEventListener("keydown", (event: KeyboardEvent) => {
        if (readonly || editorMode !== "markdown") {
          return;
        }
        if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            if (!code.contains(range.commonAncestorContainer)) {
              return;
            }
            range.deleteContents();
            const nl = document.createTextNode("\n");
            range.insertNode(nl);
            range.setStartAfter(nl);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          code.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });

      code.addEventListener("compositionstart", () => {
        isFmComposing = true;
        code.dataset.composing = "1";
      });
      code.addEventListener("compositionend", () => {
        isFmComposing = false;
        delete code.dataset.composing;
        nextVisualInputMeta = { kind: "compositionConfirm", timestamp: Date.now() };
        syncAttrs();
      });
      code.addEventListener("input", () => {
        if (isFmComposing) {
          return;
        }
        if (fmInputTimer) {
          clearTimeout(fmInputTimer);
        }
        fmInputTimer = setTimeout(() => {
          fmInputTimer = undefined;
          syncAttrs();
        }, 250);
      });
      code.addEventListener("blur", syncAttrs);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "frontmatter") {
            return false;
          }
          const text = (updatedNode.attrs.text as string) ?? "";
          if (text !== lastNodeText) {
            if (fmInputTimer) {
              clearTimeout(fmInputTimer);
              fmInputTimer = undefined;
            }
            lastNodeText = text;
            if (extractEditableText(code) !== text) {
              code.textContent = text;
            }
          }
          refreshEditable();
          return true;
        },
        stopEvent(event: Event) {
          const target = event.target as Node | null;
          return !!target && code.contains(target);
        },
        ignoreMutation() {
          return true;
        },
        destroy() {
          if (fmInputTimer) {
            clearTimeout(fmInputTimer);
            fmInputTimer = undefined;
          }
        },
      };
    };
  },
});

/** Syntax the editor cannot model, edited as text and saved exactly as written. */
const RawMarkdownNode = TipTapNode.create({
  name: "rawMarkdown",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  parseHTML() {
    // Above CodeBlock, which also claims <pre>.
    return [{ tag: "pre[data-raw-markdown]", preserveWhitespace: "full", priority: 1000 }];
  },
  renderHTML() {
    return ["pre", { "data-raw-markdown": "true", class: "raw-markdown-block" }, ["code", 0]];
  },
});

const HTML_BLOCK_SANITIZE_CONFIG = {
  FORBID_TAGS: ["form", "input", "textarea", "button", "select", "option"],
};

const HtmlBlockNode = TipTapNode.create({
  name: "htmlBlock",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      html: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-html") ?? "",
      },
      source: {
        default: null,
        rendered: false,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-source"),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-html-block]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    // data-source keeps the saved text through copy and paste inside the editor.
    const source = node.attrs.source as string | null;
    return [
      "div",
      {
        "data-html-block": "true",
        "data-html": HTMLAttributes.html as string,
        ...(source !== null ? { "data-source": source } : {}),
      },
    ];
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("div");
      dom.setAttribute("data-html-block", "true");
      dom.innerHTML = DOMPurify.sanitize(
        (node.attrs.html as string) ?? "",
        HTML_BLOCK_SANITIZE_CONFIG,
      );
      return {
        dom,
        ignoreMutation: () => true,
        stopEvent: () => false,
      };
    };
  },
});

function createCodeBlockPreviewNodeView(options: {
  blockClass: string;
  dataAttr: string;
  previewClass: string;
  sourceClass: string;
  language: string;
  matchesLanguage: (lang: string) => boolean;
  initialSource: string;
  renderPreview: (source: string, preview: HTMLElement) => void;
  onDestroy?: () => void;
}) {
  const dom = document.createElement("div");
  dom.classList.add(options.blockClass);
  dom.setAttribute(options.dataAttr, "true");

  const preview = document.createElement("div");
  preview.classList.add(options.previewClass);
  preview.setAttribute("contenteditable", "false");
  dom.appendChild(preview);

  const pre = document.createElement("pre");
  pre.classList.add(options.sourceClass);
  const code = document.createElement("code");
  code.classList.add(`language-${options.language}`);
  pre.appendChild(code);
  dom.appendChild(pre);

  let lastSource = options.initialSource;
  options.renderPreview(lastSource, preview);

  return {
    dom,
    contentDOM: code,
    update: (updatedNode: { type: { name: string }; attrs: Record<string, unknown>; textContent: string }) => {
      if (updatedNode.type.name !== "codeBlock") {
        return false;
      }
      const lang = ((updatedNode.attrs.language as string) ?? "").toLowerCase();
      if (!options.matchesLanguage(lang)) {
        return false;
      }
      if (updatedNode.textContent !== lastSource) {
        lastSource = updatedNode.textContent;
        options.renderPreview(lastSource, preview);
      }
      return true;
    },
    ignoreMutation: (mutation: MutationRecord | { type: "selection"; target: Node }) => {
      return !code.contains(mutation.target);
    },
    stopEvent: (event: Event) => {
      const target = event.target as Node | null;
      return !target || !code.contains(target);
    },
    ...(options.onDestroy ? { destroy: options.onDestroy } : {}),
  };
}

function isSafeCssDeclarationValue(value: string): boolean {
  if (
    value.includes("\\") ||
    /(?:expression\s*\(|javascript\s*:|(?:-webkit-)?image-set\s*\(|src\s*\()/i.test(
      value,
    )
  ) {
    return false;
  }
  const urlHeadRe = /url\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = urlHeadRe.exec(value)) !== null) {
    const start = m.index + m[0].length;
    const closeIdx = value.indexOf(")", start);
    if (closeIdx === -1) {
      return false;
    }
    const inner = value.slice(start, closeIdx);
    if (inner.includes("(")) {
      return false;
    }
    const cleaned = inner.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
    if (!cleaned.startsWith("#")) {
      return false;
    }
    urlHeadRe.lastIndex = closeIdx + 1;
  }
  return true;
}

function renderSanitizedWithCssomStyles(
  target: HTMLElement,
  sanitizedHtml: string,
): void {
  const template = document.createElement("template");
  template.innerHTML = sanitizedHtml;
  const pendingStyles: Array<{ el: HTMLElement | SVGElement; cssText: string }> = [];
  template.content.querySelectorAll("[style]").forEach((node) => {
    const cssText = node.getAttribute("style") ?? "";
    node.removeAttribute("style");
    if (cssText) {
      pendingStyles.push({ el: node as HTMLElement | SVGElement, cssText });
    }
  });
  target.textContent = "";
  target.appendChild(template.content);
  for (const { el, cssText } of pendingStyles) {
    for (const decl of cssText.split(";")) {
      const colonIdx = decl.indexOf(":");
      if (colonIdx <= 0) {
        continue;
      }
      const prop = decl.slice(0, colonIdx).trim();
      const rawVal = decl.slice(colonIdx + 1).trim();
      const propLower = prop.toLowerCase();
      if (
        !prop ||
        !rawVal ||
        !/^[a-z-]+$/i.test(prop) ||
        propLower === "behavior" ||
        propLower === "-moz-binding"
      ) {
        continue;
      }
      const importantMatch = /!\s*important\s*$/i.exec(rawVal);
      const val = importantMatch
        ? rawVal.slice(0, importantMatch.index).trim()
        : rawVal;
      const priority = importantMatch ? "important" : "";
      if (val && isSafeCssDeclarationValue(val)) {
        el.style?.setProperty(prop, val, priority);
      }
    }
  }
}

/**
 * CodeBlock with Mermaid NodeView so fence source stays a TipTap node and
 * ordinary text edits do not wipe the diagram via lossy HTML round-trip.
 */
const MermaidAwareCodeBlock = CodeBlockLowlight.extend({
  addNodeView() {
    return ({ node }) => {
      const language = ((node.attrs.language as string) ?? "").toLowerCase();
      if (language === "math" || language === "latex") {
        return createCodeBlockPreviewNodeView({
          blockClass: "math-block",
          dataAttr: "data-math-node",
          previewClass: "math-preview",
          sourceClass: "math-source",
          language,
          matchesLanguage: (lang) => lang === "math" || lang === "latex",
          initialSource: node.textContent,
          renderPreview: (source, preview) => {
            if (!source.trim()) {
              preview.innerHTML = "";
              return;
            }
            try {
              const html = katex.renderToString(source.trim(), {
                displayMode: true,
                throwOnError: false,
              });
              renderSanitizedWithCssomStyles(
                preview,
                DOMPurify.sanitize(html, {
                  USE_PROFILES: { svg: true, html: true },
                }),
              );
            } catch (err) {
              preview.innerHTML = `<div class="katex-error">${escapeHtml(String(err))}</div>`;
            }
          },
        });
      }

      if (language === "plantuml") {
        const viewId = `plantuml-nv-${Math.random().toString(36).slice(2, 10)}`;
        let plantUmlReqSeq = 0;
        let latestPlantUmlReqId = "";
        let previewRef: HTMLElement | null = null;

        plantUmlCallbacks.set(viewId, (svg, available) => {
          if (!previewRef) {
            return;
          }
          if (!available) {
            previewRef.style.display = "none";
            previewRef.innerHTML = "";
            return;
          }
          previewRef.style.display = "";
          if (svg) {
            renderSanitizedWithCssomStyles(previewRef, sanitizePlantUmlSvg(svg));
          } else {
            previewRef.innerHTML =
              '<div class="plantuml-error">PlantUML render error</div>';
          }
        });

        return createCodeBlockPreviewNodeView({
          blockClass: "plantuml-block",
          dataAttr: "data-plantuml-node",
          previewClass: "plantuml-preview",
          sourceClass: "plantuml-source",
          language: "plantuml",
          matchesLanguage: (lang) => lang === "plantuml",
          initialSource: node.textContent,
          renderPreview: (source, preview) => {
            previewRef = preview;
            const existing = plantUmlTimers.get(viewId);
            if (existing) {
              clearTimeout(existing);
            }
            plantUmlTimers.set(
              viewId,
              setTimeout(() => {
                plantUmlTimers.delete(viewId);
                if (!source.trim()) {
                  if (latestPlantUmlReqId) {
                    plantUmlCallbacks.delete(latestPlantUmlReqId);
                  }
                  latestPlantUmlReqId = "";
                  preview.style.display = "none";
                  preview.innerHTML = "";
                  return;
                }
                if (latestPlantUmlReqId) {
                  plantUmlCallbacks.delete(latestPlantUmlReqId);
                }
                const reqId = `${viewId}:${++plantUmlReqSeq}`;
                latestPlantUmlReqId = reqId;
                plantUmlCallbacks.set(reqId, (svg, available) => {
                  plantUmlCallbacks.delete(reqId);
                  if (reqId !== latestPlantUmlReqId) {
                    return;
                  }
                  const cb = plantUmlCallbacks.get(viewId);
                  cb?.(svg, available);
                });
                vscode.postMessage({
                  type: "renderPlantUml",
                  id: reqId,
                  source,
                });
              }, 400),
            );
          },
          onDestroy: () => {
            const timer = plantUmlTimers.get(viewId);
            if (timer) {
              clearTimeout(timer);
              plantUmlTimers.delete(viewId);
            }
            if (latestPlantUmlReqId) {
              plantUmlCallbacks.delete(latestPlantUmlReqId);
              latestPlantUmlReqId = "";
            }
            plantUmlCallbacks.delete(viewId);
          },
        });
      }

      if (language !== "mermaid") {
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        if (language) {
          code.classList.add(`language-${language}`);
        }
        pre.appendChild(code);
        return { dom: pre, contentDOM: code };
      }

      const dom = document.createElement("div");
      dom.classList.add("mermaid-block");
      dom.setAttribute("data-mermaid-node", "true");

      const { toolbar, zoomInBtn, zoomOutBtn, fitBtn } =
        createMermaidViewportToolbar();
      dom.appendChild(toolbar);

      const viewport = document.createElement("div");
      viewport.classList.add("mermaid-viewport");
      viewport.setAttribute("contenteditable", "false");

      const canvas = document.createElement("div");
      canvas.classList.add("mermaid-viewport-canvas");

      const preview = document.createElement("div");
      preview.classList.add("mermaid-preview");
      canvas.appendChild(preview);
      viewport.appendChild(canvas);
      dom.appendChild(viewport);

      const pre = document.createElement("pre");
      pre.classList.add("mermaid-source");
      const code = document.createElement("code");
      code.classList.add("language-mermaid");
      pre.appendChild(code);
      dom.appendChild(pre);

      const viewId = `mermaid-nv-${Math.random().toString(36).slice(2, 10)}`;
      let renderSeq = 0;
      let viewportScale = 1;
      let panX = 0;
      let panY = 0;
      let userInteracted = false;
      const detachPan = attachMermaidViewportPan(viewport, (dx, dy) => {
        userInteracted = true;
        const clamped = getClampedPanOffsets(
          viewport,
          preview,
          viewportScale,
          panX + dx,
          panY + dy,
          false,
        );
        panX = clamped.x;
        panY = clamped.y;
        applyViewportZoom(canvas, viewportScale, panX, panY);
      });

      const setViewportUiEnabled = (enabled: boolean): void => {
        toolbar.hidden = !enabled;
        toolbar.setAttribute("aria-hidden", enabled ? "false" : "true");
        zoomInBtn.disabled = !enabled;
        zoomOutBtn.disabled = !enabled;
        fitBtn.disabled = !enabled;
        if (!enabled) {
          // mermaid-error path — hide/disable viewport chrome (TC-017)
          viewport.setAttribute("aria-hidden", "true");
        } else {
          viewport.removeAttribute("aria-hidden");
        }
      };

      let destroyed = false;
      const fit = (): void => {
        if (destroyed) {
          return;
        }
        if (viewport.clientWidth > 16 && viewport.clientHeight > 16) {
          const svgEl = preview.querySelector("svg");
          if (svgEl) {
            ensureTitleVisible(svgEl as SVGSVGElement);
          }
          panX = 0;
          panY = 0;
          viewportScale = fitToViewport(viewport, canvas, preview);
        }
      };

      const resizeObserver =
        typeof ResizeObserver !== "undefined"
          ? new ResizeObserver((entries) => {
              for (const entry of entries) {
                if (
                  entry.contentRect.width > 16 &&
                  entry.contentRect.height > 16
                ) {
                  if (!userInteracted) {
                    fit();
                  }
                }
              }
            })
          : undefined;
      resizeObserver?.observe(viewport);

      const applyScale = (
        next: number,
        isZoomAction: boolean = false,
      ): void => {
        userInteracted = true;
        viewportScale = clampMermaidViewportScale(next);
        const clamped = getClampedPanOffsets(
          viewport,
          preview,
          viewportScale,
          panX,
          panY,
          isZoomAction,
        );
        panX = clamped.x;
        panY = clamped.y;
        applyViewportZoom(canvas, viewportScale, panX, panY);
      };

      const zoomIn = (): void => {
        applyScale(viewportScale * MERMAID_VIEWPORT_ZOOM_STEP, true);
      };

      const zoomOut = (): void => {
        applyScale(viewportScale / MERMAID_VIEWPORT_ZOOM_STEP, true);
      };

      zoomInBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        zoomIn();
      });
      zoomOutBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        zoomOut();
      });
      fitBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        userInteracted = false;
        panX = 0;
        panY = 0;
        fit();
      });

      const renderPreview = (source: string): void => {
        const existing = mermaidTimers.get(viewId);
        if (existing) {
          clearTimeout(existing);
        }
        mermaidTimers.set(
          viewId,
          setTimeout(async () => {
            mermaidTimers.delete(viewId);
            if (destroyed) {
              return;
            }
            try {
              const renderSource = buildMermaidRenderSource(source);
              if (!renderSource.trim()) {
                preview.innerHTML = "";
                setViewportUiEnabled(false);
                return;
              }
              await ensureElkLayoutRegistered(renderSource);
              if (destroyed) {
                return;
              }
              const mermaid = await getMermaid();
              if (destroyed) {
                return;
              }
              const renderId = `${viewId}-svg-${++renderSeq}`;
              const thisSeq = renderSeq;

              const { svg: renderedSvg } = await queueMermaidRender(
                async () => {
                  if (destroyed || thisSeq !== renderSeq) {
                    throw new Error("__MERMAID_RENDER_SUPERSEDED__");
                  }
                  try {
                    // Measure at density typography before render (CSP Host-nonce CSS)
                    ensureMermaidMeasureFontCss();
                    return await mermaid.render(renderId, renderSource);
                  } finally {
                    // Clean up dangling temporary DOM element if created by mermaid
                    const tempEl = document.getElementById(`d${renderId}`);
                    if (tempEl && tempEl.parentNode) {
                      tempEl.parentNode.removeChild(tempEl);
                    }
                  }
                },
              );

              if (destroyed || thisSeq !== renderSeq) {
                return;
              }

              const svg = applyMermaidPresentationStyle(viewId, renderedSvg);
              preview.innerHTML = sanitizeMermaidSvg(svg);
              const svgEl = preview.querySelector("svg");
              if (svgEl) {
                ensureTitleVisible(svgEl as SVGSVGElement);
              }
              setViewportUiEnabled(true);
              panX = 0;
              panY = 0;
              // Contain into the frame, including scale > 1 so a small diagram fills the viewport.
              viewportScale = fitToViewport(viewport, canvas, preview);
              if (viewport.clientWidth === 0 || viewport.clientHeight === 0) {
                requestAnimationFrame(() => {
                  fit();
                });
              }
            } catch (err) {
              if (destroyed || String(err).includes("__MERMAID_RENDER_SUPERSEDED__")) {
                return;
              }
              preview.innerHTML = `<div class="mermaid-error">${escapeHtml(String(err))}</div>`;
              // mermaid-error → mermaid-viewport UI disabled / aria-hidden (TC-017)
              setViewportUiEnabled(false);
              panX = 0;
              panY = 0;
              applyViewportZoom(canvas, 1);
              viewportScale = 1;
              vscode.postMessage({ type: "mermaidError", error: String(err) });
            }
          }, MERMAID_DEBOUNCE_MS),
        );
      };

      let lastSource = node.textContent;
      const rerenderFromDom = (): void => {
        lastSource = code.textContent ?? "";
        renderPreview(lastSource);
      };
      const onSourceInput = rerenderFromDom;
      code.addEventListener("input", onSourceInput);

      mermaidRerenderCallbacks.add(rerenderFromDom);
      mermaidFitCallbacks.add(fit);
      renderPreview(node.textContent);

      return {
        dom,
        contentDOM: code,
        update: (updatedNode) => {
          if (updatedNode.type.name !== "codeBlock") {
            return false;
          }
          if (((updatedNode.attrs.language as string) ?? "").toLowerCase() !== "mermaid") {
            return false;
          }
          if (updatedNode.textContent !== lastSource) {
            lastSource = updatedNode.textContent;
            renderPreview(updatedNode.textContent);
          }
          return true;
        },
        ignoreMutation: (mutation) => {
          return !code.contains(mutation.target);
        },
        stopEvent: (event) => {
          const target = event.target as Node | null;
          return !target || !code.contains(target);
        },
        destroy: () => {
          destroyed = true;
          renderSeq++;
          code.removeEventListener("input", onSourceInput);
          resizeObserver?.disconnect();
          mermaidFitCallbacks.delete(fit);
          mermaidRerenderCallbacks.delete(rerenderFromDom);
          detachPan();
          const existing = mermaidTimers.get(viewId);
          if (existing) {
            clearTimeout(existing);
          }
          mermaidTimers.delete(viewId);
          document.getElementById(`mermaid-presentation-${viewId}`)?.remove();
        },
      };
    };
  },
}).configure({ lowlight });

/**
 * TipTap table schema requires rows. Host usually parses HTML tables into structure;
 * unparseable html-only tables keep attrs.html — map to htmlBlock so real HTML is not
 * replaced by a "(table)" placeholder.
 */
function prepareDocForEditor(doc: TipTapDoc): JSONContent {
  const content = (doc.content ?? []).map((raw) => {
    const node = raw as TipTapDoc;
    if (
      node.type === "table" &&
      typeof node.attrs?.html === "string" &&
      node.attrs.html.length > 0 &&
      (!node.content || node.content.length === 0)
    ) {
      return {
        type: "htmlBlock",
        attrs: { html: node.attrs.html },
      };
    }
    return raw;
  });
  return { type: "doc", content: content as JSONContent[] };
}

function sanitizePlantUmlSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ["foreignObject"],
    ADD_ATTR: ["xmlns"],
    FORBID_TAGS: ["form", "input", "textarea", "button", "select", "option"],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
  });
}

type SvgBounds = { minX: number; minY: number; maxX: number; maxY: number };

/**
 * Text horizontal/vertical extent — getBBox plus getComputedTextLength.
 * text-anchor middle/end can under-report left extent via getBBox alone (AD-003).
 */
function getSvgTextExtent(
  el: SVGGraphicsElement,
): { left: number; right: number; top: number; bottom: number } | null {
  if (typeof el.getBBox !== "function") {
    return null;
  }
  try {
    const tb = el.getBBox();
    let left = tb.x;
    let right = tb.x + tb.width;
    const top = tb.y;
    const bottom = tb.y + tb.height;

    const textEl = el as SVGTextContentElement;
    if (typeof textEl.getComputedTextLength === "function") {
      const textLen = textEl.getComputedTextLength();
      if (Number.isFinite(textLen) && textLen > 0) {
        let anchor =
          el.getAttribute("text-anchor") ||
          (typeof getComputedStyle === "function"
            ? getComputedStyle(el).getPropertyValue("text-anchor")
            : "") ||
          "start";
        anchor = anchor.trim() || "start";

        let anchorX: number;
        const xAttr = el.getAttribute("x");
        const xNum = xAttr !== null && xAttr !== "" ? Number(xAttr) : NaN;
        if (Number.isFinite(xNum)) {
          anchorX = xNum;
        } else if (anchor === "middle") {
          anchorX = tb.x + tb.width / 2;
        } else if (anchor === "end") {
          anchorX = tb.x + tb.width;
        } else {
          anchorX = tb.x;
        }

        if (anchor === "middle") {
          left = Math.min(left, anchorX - textLen / 2);
          right = Math.max(right, anchorX + textLen / 2);
        } else if (anchor === "end") {
          left = Math.min(left, anchorX - textLen);
          right = Math.max(right, anchorX);
        } else {
          left = Math.min(left, anchorX);
          right = Math.max(right, anchorX + textLen);
        }
      }
    }

    return { left, right, top, bottom };
  } catch {
    // getBBox / getComputedTextLength can throw for detached / display:none nodes
    return null;
  }
}

function expandBoundsForSvgText(
  el: SVGGraphicsElement,
  bounds: SvgBounds,
): void {
  const extent = getSvgTextExtent(el);
  if (extent) {
    bounds.minX = Math.min(bounds.minX, extent.left);
    bounds.minY = Math.min(bounds.minY, extent.top);
    bounds.maxX = Math.max(bounds.maxX, extent.right);
    bounds.maxY = Math.max(bounds.maxY, extent.bottom);
  }
  el.querySelectorAll("tspan").forEach((tspan) => {
    const tExtent = getSvgTextExtent(tspan as SVGGraphicsElement);
    if (tExtent) {
      bounds.minX = Math.min(bounds.minX, tExtent.left);
      bounds.minY = Math.min(bounds.minY, tExtent.top);
      bounds.maxX = Math.max(bounds.maxX, tExtent.right);
      bounds.maxY = Math.max(bounds.maxY, tExtent.bottom);
    }
  });
}

function expandBoundsFromBBox(
  el: SVGGraphicsElement,
  bounds: SvgBounds,
): boolean {
  if (typeof el.getBBox !== "function") {
    return false;
  }
  try {
    const b = el.getBBox();
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) {
      return false;
    }
    if (!(b.width > 0 || b.height > 0)) {
      return false;
    }
    bounds.minX = Math.min(bounds.minX, b.x);
    bounds.minY = Math.min(bounds.minY, b.y);
    bounds.maxX = Math.max(bounds.maxX, b.x + b.width);
    bounds.maxY = Math.max(bounds.maxY, b.y + b.height);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prefer Mermaid `.titleText`; else title-like text above diagram content (not node labels).
 */
function findMermaidTitleElements(
  svgRoot: SVGSVGElement,
): SVGGraphicsElement[] {
  const byClass = Array.from(
    svgRoot.querySelectorAll(
      ".titleText, g.title > text, text.title, .diagramTitle, g.diagramTitle > text, text.diagramTitle",
    ),
  ) as SVGGraphicsElement[];
  if (byClass.length > 0) {
    return byClass;
  }

  const shapeBounds: SvgBounds = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  let hasShapes = false;
  svgRoot
    .querySelectorAll(
      "path, rect, circle, ellipse, polygon, polyline, line, foreignObject",
    )
    .forEach((node) => {
      if (expandBoundsFromBBox(node as SVGGraphicsElement, shapeBounds)) {
        hasShapes = true;
      }
    });
  if (!hasShapes) {
    return [];
  }

  const above: { el: SVGGraphicsElement; top: number }[] = [];
  svgRoot.querySelectorAll("text").forEach((node) => {
    const el = node as SVGGraphicsElement;
    const extent = getSvgTextExtent(el);
    if (!extent) {
      return;
    }
    // Title sits above diagram content; node labels overlap the shape band
    if (extent.bottom <= shapeBounds.minY + 2) {
      above.push({ el, top: extent.top });
    }
  });
  if (above.length === 0) {
    return [];
  }
  above.sort((a, b) => a.top - b.top);
  const topY = above[0].top;
  // Only the topmost band (diagram title), not every label above a subgraph
  return above.filter((item) => item.top <= topY + 4).map((item) => item.el);
}

function computeDiagramContentBounds(
  svgRoot: SVGSVGElement,
  titleEls: SVGGraphicsElement[],
): SvgBounds | null {
  const titleSet = new Set<Element>(titleEls);
  const bounds: SvgBounds = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  let found = false;

  const isUnderTitle = (node: Element): boolean => {
    for (const title of titleEls) {
      if (title === node || title.contains(node)) {
        return true;
      }
    }
    return false;
  };

  svgRoot
    .querySelectorAll(
      "path, rect, circle, ellipse, polygon, polyline, line, foreignObject, text, .label, .node",
    )
    .forEach((node) => {
      if (titleSet.has(node) || isUnderTitle(node)) {
        return;
      }
      const el = node as SVGGraphicsElement;
      if (el.tagName.toLowerCase() === "text") {
        const extent = getSvgTextExtent(el);
        if (!extent) {
          return;
        }
        bounds.minX = Math.min(bounds.minX, extent.left);
        bounds.minY = Math.min(bounds.minY, extent.top);
        bounds.maxX = Math.max(bounds.maxX, extent.right);
        bounds.maxY = Math.max(bounds.maxY, extent.bottom);
        found = true;
        return;
      }
      if (expandBoundsFromBBox(el, bounds)) {
        found = true;
      }
    });

  return found ? bounds : null;
}

/** Shift title right via x (respects text-anchor) or transform translate. */
function shiftSvgTextByX(el: SVGGraphicsElement, deltaX: number): void {
  if (!(deltaX > 0) || !Number.isFinite(deltaX)) {
    return;
  }
  if (el.getAttribute("data-title-aligned") === "true") {
    return;
  }
  el.setAttribute("data-title-aligned", "true");

  const xAttr = el.getAttribute("x");
  const xNum = xAttr !== null && xAttr !== "" ? Number(xAttr) : NaN;
  if (Number.isFinite(xNum)) {
    el.setAttribute("x", String(xNum + deltaX));
  } else {
    const existing = el.getAttribute("transform")?.trim() ?? "";
    el.setAttribute(
      "transform",
      existing
        ? `translate(${deltaX},0) ${existing}`
        : `translate(${deltaX},0)`,
    );
  }

  el.querySelectorAll("tspan").forEach((tspan) => {
    const tx = tspan.getAttribute("x");
    if (tx === null || tx === "") {
      return;
    }
    const n = Number(tx);
    if (Number.isFinite(n)) {
      tspan.setAttribute("x", String(n + deltaX));
    }
  });
}

/**
 * If title hangs left of diagram content, shift it right so title left >= diagram left.
 * Prefer position shift over only growing left viewBox pad (zoom clip of leading glyphs).
 */
function alignMermaidTitleToDiagram(svgRoot: SVGSVGElement): SVGGraphicsElement[] {
  const titles = findMermaidTitleElements(svgRoot);
  if (titles.length === 0) {
    return titles;
  }
  const content = computeDiagramContentBounds(svgRoot, titles);
  if (!content || !Number.isFinite(content.minX)) {
    return titles;
  }

  for (const title of titles) {
    const extent = getSvgTextExtent(title);
    if (!extent) {
      continue;
    }
    const deltaX = content.minX - extent.left;
    if (deltaX > 0.5) {
      shiftSvgTextByX(title, deltaX);
    }
  }
  return titles;
}

/**
 * Expand SVG viewBox / overflow so Mermaid title text is fully visible (AD-003).
 * Aligns title so it does not hang left of diagram content, then pads viewBox.
 * Display-layer only — does not touch Document / serialize.
 */
function ensureTitleVisible(svgRoot: SVGSVGElement): void {
  if (svgRoot.getAttribute("data-viewbox-adjusted") === "true") {
    return;
  }
  try {
    svgRoot.style.overflow = "visible";
    const titles = alignMermaidTitleToDiagram(svgRoot);

    const bbox = svgRoot.getBBox();
    if (
      !Number.isFinite(bbox.width) ||
      !Number.isFinite(bbox.height) ||
      bbox.width <= 0
    ) {
      return;
    }
    const bounds: SvgBounds = {
      minX: bbox.x,
      minY: bbox.y,
      maxX: bbox.x + bbox.width,
      maxY: bbox.y + bbox.height,
    };
    // Include title / titleText nodes that may sit above the diagram bbox
    if (titles.length > 0) {
      titles.forEach((node) => expandBoundsForSvgText(node, bounds));
    } else {
      svgRoot.querySelectorAll("text, .titleText").forEach((node) => {
        expandBoundsForSvgText(node as SVGGraphicsElement, bounds);
      });
    }
    // Also union transformed <g>, <foreignObject>, and shape elements into svgRoot coordinates
    // so Mermaid diagrams with translated/scaled labels or edges are never clipped.
    const rootCtm =
      typeof svgRoot.getScreenCTM === "function" ? svgRoot.getScreenCTM() : null;
    if (rootCtm) {
      try {
        const invRootCtm = rootCtm.inverse();
        svgRoot
          .querySelectorAll("g, foreignObject, path, rect, circle, ellipse, polygon")
          .forEach((node) => {
            const el = node as SVGGraphicsElement;
            if (typeof el.getBBox !== "function" || typeof el.getScreenCTM !== "function") {
              return;
            }
            const elCtm = el.getScreenCTM();
            if (!elCtm) {
              return;
            }
            const b = el.getBBox();
            if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !(b.width > 0 || b.height > 0)) {
              return;
            }
            const m = invRootCtm.multiply(elCtm);
            const corners = [
              [b.x, b.y],
              [b.x + b.width, b.y],
              [b.x, b.y + b.height],
              [b.x + b.width, b.y + b.height],
            ];
            for (const [cx, cy] of corners) {
              const rx = m.a * cx + m.c * cy + m.e;
              const ry = m.b * cx + m.d * cy + m.f;
              if (Number.isFinite(rx) && Number.isFinite(ry)) {
                bounds.minX = Math.min(bounds.minX, rx);
                bounds.minY = Math.min(bounds.minY, ry);
                bounds.maxX = Math.max(bounds.maxX, rx);
                bounds.maxY = Math.max(bounds.maxY, ry);
              }
            }
          });
      } catch {
        // Ignore if matrix is non-invertible (e.g. hidden element)
      }
    }
    const padY = MERMAID_TITLE_VIEWBOX_PAD;
    const padX = MERMAID_TITLE_VIEWBOX_PAD_X;
    const vbX = bounds.minX - padX;
    const vbY = bounds.minY - padY;
    const vbW = Math.max(1, bounds.maxX - bounds.minX + padX * 2);
    const vbH = Math.max(1, bounds.maxY - bounds.minY + padY * 2);
    svgRoot.setAttribute("viewBox", `${vbX} ${vbY} ${vbW} ${vbH}`);
    svgRoot.setAttribute("data-viewbox-adjusted", "true");
    // Keep width/height consistent with padded viewBox so fit math stays correct
    if (
      !svgRoot.getAttribute("width") ||
      svgRoot.getAttribute("width") === "100%"
    ) {
      svgRoot.setAttribute("width", String(vbW));
    }
    if (
      !svgRoot.getAttribute("height") ||
      svgRoot.getAttribute("height") === "100%"
    ) {
      svgRoot.setAttribute("height", String(vbH));
    }
  } catch {
    // SVG not in DOM yet or getBBox unavailable — overflow:visible CSS still helps
    svgRoot.style.overflow = "visible";
  }
}

function clampMermaidViewportScale(scale: number): number {
  return Math.min(
    MERMAID_VIEWPORT_MAX_SCALE,
    Math.max(MERMAID_VIEWPORT_MIN_SCALE, scale),
  );
}

function applyViewportZoom(
  canvas: HTMLElement,
  scale: number,
  panX: number = 0,
  panY: number = 0,
): void {
  if (panX !== 0 || panY !== 0) {
    canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
  } else {
    canvas.style.transform = `scale(${scale})`;
  }
}

function getDiagramNaturalDimensions(preview: HTMLElement): {
  naturalW: number;
  naturalH: number;
} {
  const svg = preview.querySelector("svg");
  if (!svg) {
    return { naturalW: 1, naturalH: 1 };
  }
  const vb = (svg as SVGSVGElement).viewBox?.baseVal;
  const naturalW =
    (vb && vb.width > 0 ? vb.width : 0) ||
    (svg as SVGSVGElement).width?.baseVal?.value ||
    svg.getBoundingClientRect().width ||
    1;
  const naturalH =
    (vb && vb.height > 0 ? vb.height : 0) ||
    (svg as SVGSVGElement).height?.baseVal?.value ||
    svg.getBoundingClientRect().height ||
    1;
  return { naturalW, naturalH };
}

/**
 * Keep scaled diagram inside the viewport frame bounds, preventing left/top clipping on zoom.
 */
function getClampedPanOffsets(
  viewport: HTMLElement,
  preview: HTMLElement,
  scale: number,
  currentPanX: number,
  currentPanY: number,
  alignToStart: boolean = false,
): { x: number; y: number } {
  const { naturalW, naturalH } = getDiagramNaturalDimensions(preview);
  const frameW = Math.max(1, viewport.clientWidth - 24);
  const frameH = Math.max(1, viewport.clientHeight - 16);
  const scaledW = naturalW * scale;
  const scaledH = naturalH * scale;

  let x = currentPanX;
  let y = currentPanY;

  if (scaledW > frameW) {
    const overflowX = (scaledW - frameW) / 2;
    if (alignToStart) {
      x = overflowX;
    } else {
      x = Math.max(-overflowX, Math.min(overflowX, x));
    }
  } else {
    x = 0;
  }

  if (scaledH > frameH) {
    const overflowY = (scaledH - frameH) / 2;
    if (alignToStart) {
      y = overflowY;
    } else {
      y = Math.max(-overflowY, Math.min(overflowY, y));
    }
  } else {
    y = 0;
  }

  return { x, y };
}

/**
 * After natural scale 1 / Fit contain: center axes where the diagram is smaller
 * than the frame (flex CSS); when layout overflows, scroll to mid so
 * transform-origin center aligns with the viewport. Clears pan offsets.
 */
function centerOnSmallerAxes(viewport: HTMLElement): void {
  const frameW = Math.max(1, viewport.clientWidth);
  const frameH = Math.max(1, viewport.clientHeight);
  viewport.scrollLeft = Math.max(0, (viewport.scrollWidth - frameW) / 2);
  viewport.scrollTop = Math.max(0, (viewport.scrollHeight - frameH) / 2);
}

/**
 * Fit diagram SVG into the mermaid-viewport frame (contain).
 * Scale may be greater than 1 so a diagram smaller than the frame grows to touch
 * the limiting edges. The other axis stays centered; all four edges meet only
 * when the diagram and frame share an aspect ratio.
 */
function fitToViewport(
  viewport: HTMLElement,
  canvas: HTMLElement,
  preview: HTMLElement,
): number {
  const svg = preview.querySelector("svg");
  if (!svg) {
    applyViewportZoom(canvas, 1);
    centerOnSmallerAxes(viewport);
    return 1;
  }
  if (viewport.clientWidth <= 16 || viewport.clientHeight <= 16) {
    return 1;
  }
  // Reset transform to measure natural size
  applyViewportZoom(canvas, 1);
  const frameW = Math.max(1, viewport.clientWidth - 8);
  const frameH = Math.max(1, viewport.clientHeight - 8);
  const { naturalW, naturalH } = getDiagramNaturalDimensions(preview);
  const scale = clampMermaidViewportScale(
    Math.min(frameW / Math.max(1, naturalW), frameH / Math.max(1, naturalH)),
  );
  applyViewportZoom(canvas, scale);
  centerOnSmallerAxes(viewport);
  return scale;
}

function createMermaidViewportToolbar(): {
  toolbar: HTMLElement;
  zoomInBtn: HTMLButtonElement;
  zoomOutBtn: HTMLButtonElement;
  fitBtn: HTMLButtonElement;
} {
  const toolbar = document.createElement("div");
  toolbar.classList.add("mermaid-viewport-toolbar");
  toolbar.setAttribute("contenteditable", "false");
  // Native <button aria-label="…"> for keyboard reachability (AD-011 / TC-007)
  toolbar.innerHTML = [
    '<button type="button" aria-label="Zoom out">−</button>',
    '<button type="button" aria-label="Zoom in">+</button>',
    '<button type="button" aria-label="Fit">Fit</button>',
  ].join("");

  const buttons = toolbar.querySelectorAll("button");
  const zoomOutBtn = buttons[0] as HTMLButtonElement;
  const zoomInBtn = buttons[1] as HTMLButtonElement;
  const fitBtn = buttons[2] as HTMLButtonElement;
  return { toolbar, zoomInBtn, zoomOutBtn, fitBtn };
}

/**
 * Spec Gap RK-004 resolution: pan starts with primary-button drag inside
 * `.mermaid-viewport`, adjusting native scrollLeft/scrollTop or callback delta. No modifier key
 * or middle-button is required. Source text lives outside the frame so Preview
 * RO selection conflicts are avoided. Viewport ops never post Document edits.
 */
function attachMermaidViewportPan(
  viewport: HTMLElement,
  onPan: (dx: number, dy: number) => void,
): () => void {
  let isPanning = false;
  let lastX = 0;
  let lastY = 0;
  let activePointerId: number | null = null;

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest("button")) {
      return;
    }
    isPanning = true;
    activePointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    viewport.classList.add("is-panning");
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable (e.g. synthetic events)
    }
    event.preventDefault();
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!isPanning || activePointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    onPan(dx, dy);
  };

  const endPan = (event: PointerEvent): void => {
    if (!isPanning || activePointerId !== event.pointerId) {
      return;
    }
    isPanning = false;
    activePointerId = null;
    viewport.classList.remove("is-panning");
    try {
      viewport.releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }
  };

  viewport.addEventListener("pointerdown", onPointerDown);
  viewport.addEventListener("pointermove", onPointerMove);
  viewport.addEventListener("pointerup", endPan);
  viewport.addEventListener("pointercancel", endPan);

  return () => {
    viewport.removeEventListener("pointerdown", onPointerDown);
    viewport.removeEventListener("pointermove", onPointerMove);
    viewport.removeEventListener("pointerup", endPan);
    viewport.removeEventListener("pointercancel", endPan);
  };
}

function getEditorExtensions() {
  return [
    StarterKit.configure({
      codeBlock: false,
      // StarterKit 同梱の Strike / Blockquote はショートカット付きのため差し替え（AD-004）
      strike: false,
      blockquote: false,
      link: false,
      // 単一正本 MarkdownDocument 履歴に一本化するため TipTap 内蔵履歴を無効化（AD-022）
      undoRedo: false,
    }),
    StrikeWithoutShortcut,
    BlockquoteWithoutShortcut,
    Link.configure({ openOnClick: false }),
    Table.configure({ resizable: true }),
    TableRow,
    TableCell,
    TableHeader,
    TaskList,
    TaskItem.configure({ nested: true }),
    ListKeymap,
    MermaidAwareCodeBlock,
    RichImage.configure({ inline: true, allowBase64: false }),
    HtmlTableExtension,
    FrontmatterNode,
    HtmlBlockNode,
    RawMarkdownNode,
    SearchAndReplace,
  ];
}

function getRawEditor(): HTMLTextAreaElement | null {
  return document.getElementById("raw-editor") as HTMLTextAreaElement | null;
}

function getRawLineNumbers(): HTMLElement | null {
  return document.getElementById("raw-line-numbers");
}

let lastRawLineCount = 0;
let lastRawActiveLine = -1;
let cursorStatusTimer: ReturnType<typeof setTimeout> | undefined;
const CURSOR_STATUS_DEBOUNCE_MS = 120;

function updateRawLineNumbers(activeLine?: number): void {
  const raw = getRawEditor();
  const gutter = getRawLineNumbers();
  if (!raw || !gutter) {
    return;
  }
  const text = raw.value;
  const lineCount = text.length === 0 ? 1 : text.split(/\r?\n/).length;
  const currentLine =
    activeLine ?? computeLineColumnFromOffset(text, raw.selectionStart).line;

  if (lineCount !== lastRawLineCount) {
    if (lineCount > lastRawLineCount) {
      const frag = document.createDocumentFragment();
      for (let i = lastRawLineCount + 1; i <= lineCount; i++) {
        const div = document.createElement("div");
        div.className = "line-num";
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
      gutter.children[lastRawActiveLine - 1]?.classList.remove("active-line");
    }
    if (currentLine >= 1 && currentLine <= gutter.children.length) {
      gutter.children[currentLine - 1]?.classList.add("active-line");
    }
    lastRawLineCount = lineCount;
    lastRawActiveLine = currentLine;
  } else if (currentLine !== lastRawActiveLine) {
    const children = gutter.children;
    if (lastRawActiveLine >= 1 && lastRawActiveLine <= children.length) {
      children[lastRawActiveLine - 1]?.classList.remove("active-line");
    }
    if (currentLine >= 1 && currentLine <= children.length) {
      children[currentLine - 1]?.classList.add("active-line");
    }
    lastRawActiveLine = currentLine;
  }
  gutter.scrollTop = raw.scrollTop;
}

function computeVisualCursorContext(): { line: number; selectedText: string } {
  if (!editor) {
    return { line: 1, selectedText: "" };
  }
  const { from, to } = editor.state.selection;
  const selectedText =
    from !== to ? editor.state.doc.textBetween(from, to, "\n") : "";
  const $from = editor.state.selection.$from;
  const topIndex = $from.depth >= 1 ? $from.index(0) : 0;
  const totalBlocks = editor.state.doc.childCount;
  const topNode =
    topIndex >= 0 && topIndex < totalBlocks
      ? editor.state.doc.child(topIndex)
      : null;
  const anchorText = topNode ? topNode.textContent : "";
  const line = estimateVisualLineNumber(
    latestMarkdownText,
    anchorText,
    topIndex,
    totalBlocks,
  );
  return { line, selectedText };
}

function sendCursorStatusNow(): void {
  if (editorMode === "raw") {
    const raw = getRawEditor();
    if (!raw) {
      return;
    }
    const { line, column } = computeLineColumnFromOffset(
      raw.value,
      raw.selectionStart,
    );
    updateRawLineNumbers(line);
    const start = Math.min(raw.selectionStart, raw.selectionEnd);
    const end = Math.max(raw.selectionStart, raw.selectionEnd);
    const selectedText = start !== end ? raw.value.slice(start, end) : "";
    vscode.postMessage({
      type: "cursorStatus",
      mode: "raw",
      line,
      column,
      selectedText,
    });
    return;
  }
  if (editorMode === "markdown") {
    const { line, selectedText } = computeVisualCursorContext();
    vscode.postMessage({
      type: "cursorStatus",
      mode: "markdown",
      line,
      selectedText,
    });
    return;
  }
  vscode.postMessage({
    type: "cursorStatus",
    mode: "preview",
    line: 1,
    selectedText: "",
  });
}

function scheduleCursorStatusUpdate(immediate = false): void {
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

let isOutlineOpen = false;
let currentOutlineHeadings: OutlineHeadingItem[] = [];
let lastOutlineSignature = "";
let activeOutlineIndex = -1;

function setActiveOutlineItem(index: number): void {
  if (index === activeOutlineIndex) {
    return;
  }
  activeOutlineIndex = index;
  const list = document.getElementById("outline-list");
  if (!list) {
    return;
  }
  const items = list.querySelectorAll(".outline-item");
  items.forEach((el) => {
    const itemIdx = Number(el.getAttribute("data-heading-index"));
    el.classList.toggle("active", itemIdx === index);
  });
}

function renderOutline(force = false): void {
  if (rawOutlineTimer) {
    clearTimeout(rawOutlineTimer);
    rawOutlineTimer = undefined;
  }
  if (!isOutlineOpen && !force) {
    return;
  }
  const list = document.getElementById("outline-list");
  if (!list) {
    return;
  }
  const sourceText =
    editorMode === "raw" ? (getRawEditor()?.value ?? latestMarkdownText) : latestMarkdownText;
  const headings = extractOutlineHeadings(sourceText);
  const sig = JSON.stringify(headings);
  if (!force && sig === lastOutlineSignature) {
    return;
  }
  lastOutlineSignature = sig;
  currentOutlineHeadings = headings;
  list.textContent = "";

  if (headings.length === 0) {
    const empty = document.createElement("div");
    empty.className = "outline-empty";
    empty.textContent = "No headings";
    list.appendChild(empty);
    activeOutlineIndex = -1;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const h of headings) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = h.index === activeOutlineIndex ? "outline-item active" : "outline-item";
    btn.setAttribute("role", "listitem");
    btn.setAttribute("data-level", String(h.level));
    btn.setAttribute("data-heading-index", String(h.index));
    btn.setAttribute("data-line", String(h.line));
    btn.setAttribute("data-slug", h.slug);
    btn.title = h.text;
    btn.textContent = h.text;
    frag.appendChild(btn);
  }
  list.appendChild(frag);
  updateActiveOutlineFromPosition();
}

function updateActiveOutlineFromPosition(): void {
  if (!isOutlineOpen || currentOutlineHeadings.length === 0) {
    return;
  }
  if (editorMode === "raw") {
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
    editorMode === "preview" && previewSurface === "marp"
      ? document.getElementById("preview-marp-root")
      : document.getElementById("editor");
  if (!container) {
    return;
  }
  const containerRect = container.getBoundingClientRect();
  const headingEls = Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"));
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
  const panel = document.getElementById("outline-panel");
  const toggleBtn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-outline"]',
  ) as HTMLElement | null;
  const nextOpen = forceOpen !== undefined ? forceOpen : !isOutlineOpen;
  isOutlineOpen = nextOpen;
  if (panel) {
    panel.classList.toggle("hidden", !nextOpen);
  }
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-pressed", String(nextOpen));
    toggleBtn.classList.toggle("active", nextOpen);
  }
  if (nextOpen) {
    renderOutline(true);
  }
}

function jumpToOutlineHeading(item: OutlineHeadingItem): void {
  if (editorMode === "raw") {
    const raw = getRawEditor();
    if (!raw) {
      return;
    }
    const offset = findLineStartOffset(raw.value, item.line);
    raw.setSelectionRange(offset, offset);
    raw.focus();
    const computedLineHeight =
      typeof getComputedStyle === "function"
        ? parseFloat(getComputedStyle(raw).lineHeight) || 21
        : 21;
    raw.scrollTop = Math.max(0, (item.line - 2) * computedLineHeight);
    updateRawLineNumbers(item.line);
    scheduleCursorStatusUpdate(true);
    setActiveOutlineItem(item.index);
    return;
  }

  const container =
    editorMode === "preview" && previewSurface === "marp"
      ? document.getElementById("preview-marp-root")
      : document.getElementById("editor");
  if (!container) {
    return;
  }
  const headingEls = Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"));
  const target =
    headingEls[item.index] ??
    headingEls.find((el) => (el.textContent ?? "").trim() === item.text);
  if (target && typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  setActiveOutlineItem(item.index);
}

function attachOutlineHandlers(): void {
  const toggleBtn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-outline"]',
  ) as HTMLElement | null;
  if (toggleBtn && toggleBtn.dataset.bound !== "1") {
    toggleBtn.dataset.bound = "1";
    toggleBtn.addEventListener("click", () => {
      toggleOutlinePanel();
    });
  }

  const closeBtn = document.getElementById("outline-close-btn");
  if (closeBtn && closeBtn.dataset.bound !== "1") {
    closeBtn.dataset.bound = "1";
    closeBtn.addEventListener("click", () => {
      toggleOutlinePanel(false);
    });
  }

  const list = document.getElementById("outline-list");
  if (list && list.dataset.bound !== "1") {
    list.dataset.bound = "1";
    list.addEventListener("click", (event) => {
      const target = (event.target as HTMLElement | null)?.closest(
        ".outline-item",
      ) as HTMLElement | null;
      if (!target) {
        return;
      }
      const idx = Number(target.getAttribute("data-heading-index"));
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
  for (const scrollId of ["editor", "preview-marp-root"]) {
    const el = document.getElementById(scrollId);
    if (el && el.dataset.outlineScrollBound !== "1") {
      el.dataset.outlineScrollBound = "1";
      el.addEventListener("scroll", onOutlineScroll);
    }
  }
}

let activeLinkHref = "";
let activeLinkElement: HTMLElement | null = null;

function getLinkPopover(): HTMLElement | null {
  return document.getElementById("link-popover");
}

function hideLinkPopover(): void {
  getLinkPopover()?.classList.add("hidden");
  activeLinkHref = "";
  activeLinkElement = null;
}

function showLinkPopover(anchorEl: HTMLElement, href: string): void {
  const popover = getLinkPopover();
  const urlEl = document.getElementById("link-popover-url");
  if (!popover || !urlEl) {
    return;
  }
  activeLinkHref = href;
  activeLinkElement = anchorEl;
  urlEl.textContent = href;
  urlEl.title = href;
  popover.classList.remove("hidden");
  const rect = anchorEl.getBoundingClientRect();
  const top = Math.max(8, Math.min((window.innerHeight || 600) - 40, rect.bottom + 6));
  const left = Math.max(8, Math.min((window.innerWidth || 800) - 280, rect.left));
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
}

function selectActiveLinkInEditor(): boolean {
  if (!editor || !activeLinkElement || !activeLinkElement.isConnected) {
    return false;
  }
  try {
    const startPos = editor.view.posAtDOM(activeLinkElement, 0);
    const endPos = editor.view.posAtDOM(
      activeLinkElement,
      activeLinkElement.childNodes.length,
    );
    const maxPos = editor.state.doc.content.size;
    if (startPos >= 0 && startPos <= maxPos) {
      if (endPos > startPos && endPos <= maxPos) {
        editor.chain().focus().setTextSelection({ from: startPos, to: endPos }).run();
      } else {
        editor.chain().focus().setTextSelection(startPos).extendMarkRange("link").run();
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
  if (classified.kind === "anchor") {
    const headings = extractOutlineHeadings(latestMarkdownText);
    const targetSlug = classified.slug.toLowerCase();
    const found =
      headings.find((h) => h.slug === classified.slug) ??
      headings.find((h) => h.slug.toLowerCase() === targetSlug);
    if (found) {
      jumpToOutlineHeading(found);
    }
    return;
  }
  if (classified.kind === "external" || classified.kind === "relative") {
    vscode.postMessage({ type: "openLink", href });
  }
}

function attachLinkNavigationHandlers(): void {
  const handleLinkContainerClick = (event: MouseEvent): void => {
    const linkEl = (event.target as HTMLElement | null)?.closest(
      "a[href]",
    ) as HTMLAnchorElement | null;
    if (!linkEl) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const href = linkEl.getAttribute("href") ?? "";
    if (!href) {
      return;
    }
    if (editorMode === "preview" || readonly) {
      hideLinkPopover();
      navigateToLinkHref(href);
      return;
    }
    if (editorMode === "markdown") {
      if (event.metaKey || event.ctrlKey) {
        hideLinkPopover();
        navigateToLinkHref(href);
      } else {
        showLinkPopover(linkEl, href);
      }
    }
  };

  for (const rootId of ["editor", "preview-marp-root"]) {
    const rootEl = document.getElementById(rootId);
    if (rootEl && rootEl.dataset.linkNavBound !== "1") {
      rootEl.dataset.linkNavBound = "1";
      rootEl.addEventListener("click", handleLinkContainerClick, true);
    }
  }

  const popover = getLinkPopover();
  if (popover && popover.dataset.bound !== "1") {
    popover.dataset.bound = "1";
    popover.addEventListener("click", (event) => {
      const btn = (event.target as HTMLElement | null)?.closest(
        "button[data-link-action]",
      ) as HTMLElement | null;
      if (!btn) {
        return;
      }
      const action = btn.getAttribute("data-link-action");
      if (action === "open") {
        const href = activeLinkHref;
        hideLinkPopover();
        if (href) {
          navigateToLinkHref(href);
        }
      } else if (action === "edit") {
        selectActiveLinkInEditor();
        hideLinkPopover();
        showLinkInputBar();
      } else if (action === "unlink") {
        if (!readonly && editorMode === "markdown" && editor && selectActiveLinkInEditor()) {
          flushPendingVisualUpdate();
          nextVisualInputMeta = { kind: "command", timestamp: Date.now() };
          editor.chain().focus().extendMarkRange("link").unsetLink().run();
        }
        hideLinkPopover();
      }
    });
  }

  if (document.body.dataset.linkDismissBound !== "1") {
    document.body.dataset.linkDismissBound = "1";
    document.addEventListener("mousedown", (event) => {
      const target = event.target as HTMLElement | null;
      if (
        !target?.closest("#link-popover") &&
        !target?.closest("a[href]")
      ) {
        hideLinkPopover();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        hideLinkPopover();
      }
    });
  }
}

let slashMenuOpen = false;
let slashMenuItems: SlashCommandItem[] = [];
let slashMenuSelectedIndex = 0;
let slashTriggerRange: { from: number; to: number } | null = null;

function getSlashMenuEl(): HTMLElement | null {
  return document.getElementById("slash-menu");
}

function hideSlashMenu(): void {
  slashMenuOpen = false;
  slashMenuItems = [];
  slashMenuSelectedIndex = 0;
  slashTriggerRange = null;
  getSlashMenuEl()?.classList.add("hidden");
}

function renderSlashMenuItems(): void {
  const menu = getSlashMenuEl();
  if (!menu) {
    return;
  }
  menu.textContent = "";
  const frag = document.createDocumentFragment();
  slashMenuItems.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = idx === slashMenuSelectedIndex ? "slash-menu-item active" : "slash-menu-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(idx === slashMenuSelectedIndex));
    btn.setAttribute("data-slash-index", String(idx));
    btn.setAttribute("data-slash-id", item.id);

    const label = document.createElement("span");
    label.className = "slash-menu-label";
    label.textContent = item.label;

    const desc = document.createElement("span");
    desc.className = "slash-menu-desc";
    desc.textContent = item.description;

    btn.appendChild(label);
    btn.appendChild(desc);
    frag.appendChild(btn);
  });
  menu.appendChild(frag);
  const activeEl = menu.querySelector(".slash-menu-item.active") as HTMLElement | null;
  if (activeEl && typeof activeEl.scrollIntoView === "function") {
    activeEl.scrollIntoView({ block: "nearest" });
  }
}

function positionSlashMenu(pos: number): void {
  const menu = getSlashMenuEl();
  if (!menu || !editor) {
    return;
  }
  let left = 24;
  let top = 120;
  try {
    const coords = editor.view.coordsAtPos(pos);
    left = Math.max(8, Math.min((window.innerWidth || 800) - 290, coords.left));
    top = Math.max(8, Math.min((window.innerHeight || 600) - 270, coords.bottom + 6));
  } catch {
    const editorEl = document.getElementById("editor");
    if (editorEl) {
      const rect = editorEl.getBoundingClientRect();
      left = rect.left + 24;
      top = rect.top + 32;
    }
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.remove("hidden");
}

function updateSlashMenuFromSelection(): void {
  if (!editor || suppressUpdate || readonly || editorMode !== "markdown" || isVisualComposing) {
    hideSlashMenu();
    return;
  }
  const { from, to, $from } = editor.state.selection;
  if (from !== to) {
    hideSlashMenu();
    return;
  }
  if ($from.parent.type.name === "codeBlock" || editor.isActive("code")) {
    hideSlashMenu();
    return;
  }
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
  const match = detectSlashTrigger(textBefore);
  if (!match) {
    hideSlashMenu();
    return;
  }
  const filtered = filterSlashCommands(match.query);
  if (filtered.length === 0) {
    hideSlashMenu();
    return;
  }
  slashMenuItems = filtered;
  slashMenuSelectedIndex = 0;
  slashTriggerRange = { from: from - match.matchLength, to: from };
  slashMenuOpen = true;
  renderSlashMenuItems();
  positionSlashMenu(from);
}

function executeSlashCommand(item: SlashCommandItem): void {
  if (!editor || readonly || editorMode !== "markdown" || !slashTriggerRange) {
    hideSlashMenu();
    return;
  }
  const range = slashTriggerRange;
  hideSlashMenu();
  flushPendingVisualUpdate();
  nextVisualInputMeta = { kind: "command", timestamp: Date.now() };

  switch (item.id) {
    case "h1":
      editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
      break;
    case "h2":
      editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
      break;
    case "h3":
      editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
      break;
    case "bulletList":
      editor.chain().focus().deleteRange(range).toggleBulletList().run();
      break;
    case "orderedList":
      editor.chain().focus().deleteRange(range).toggleOrderedList().run();
      break;
    case "taskList":
      editor.chain().focus().deleteRange(range).toggleTaskList().run();
      break;
    case "table":
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .updateAttributes("table", { tableFormat: insertTableFormat })
        .run();
      break;
    case "codeBlock":
      editor.chain().focus().deleteRange(range).setCodeBlock().run();
      break;
    case "mermaid":
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: "mermaid" })
        .insertContent("flowchart TD\n  A[Start] --> B[End]")
        .run();
      break;
    case "plantuml":
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: "plantuml" })
        .insertContent("@startuml\nAlice -> Bob: Hello\n@enduml")
        .run();
      break;
    case "math":
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: "math" })
        .insertContent("E = mc^2")
        .run();
      break;
    case "blockquote":
      editor.chain().focus().deleteRange(range).toggleBlockquote().run();
      break;
    case "horizontalRule":
      editor.chain().focus().deleteRange(range).setHorizontalRule().run();
      break;
    case "toc": {
      const beforeSel = getCurrentVisualSelectionSnapshot();
      const groupId = visualUndoTracker.nextGroupId({
        kind: "command",
        timestamp: Date.now(),
      });
      pendingVisualGroupId = groupId;
      pendingVisualSelectionBefore = beforeSel;
      editor.chain().focus().deleteRange(range).run();
      flushPendingVisualUpdate(true);
      vscode.postMessage({
        type: "insertToc",
        undoGroupId: groupId,
        selectionBefore: beforeSel,
      });
      return;
    }
  }
  flushPendingVisualUpdate();
}

function attachSlashMenuHandlers(): void {
  const menu = getSlashMenuEl();
  if (menu && menu.dataset.bound !== "1") {
    menu.dataset.bound = "1";
    menu.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    menu.addEventListener("click", (event) => {
      const btn = (event.target as HTMLElement | null)?.closest(
        ".slash-menu-item",
      ) as HTMLElement | null;
      if (!btn) {
        return;
      }
      const idx = Number(btn.getAttribute("data-slash-index"));
      const item = slashMenuItems[idx];
      if (item) {
        executeSlashCommand(item);
      }
    });
  }

  const editorEl = document.getElementById("editor");
  if (editorEl && editorEl.dataset.slashKeyBound !== "1") {
    editorEl.dataset.slashKeyBound = "1";
    editorEl.addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        if (!slashMenuOpen || isVisualComposing || event.isComposing) {
          return;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          slashMenuSelectedIndex =
            (slashMenuSelectedIndex + 1) % slashMenuItems.length;
          renderSlashMenuItems();
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          slashMenuSelectedIndex =
            (slashMenuSelectedIndex - 1 + slashMenuItems.length) %
            slashMenuItems.length;
          renderSlashMenuItems();
        } else if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          event.stopPropagation();
          const item = slashMenuItems[slashMenuSelectedIndex];
          if (item) {
            executeSlashCommand(item);
          }
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          hideSlashMenu();
        }
      },
      true,
    );
  }

  if (document.body.dataset.slashDismissBound !== "1") {
    document.body.dataset.slashDismissBound = "1";
    document.addEventListener("mousedown", (event) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest("#slash-menu")) {
        hideSlashMenu();
      }
    });
  }
}

function getLinkInputBar(): HTMLElement | null {
  return document.getElementById("link-input-bar");
}

function getLinkUrlInput(): HTMLInputElement | null {
  return document.getElementById("link-url-input") as HTMLInputElement | null;
}

function hideLinkInputBar(): void {
  getLinkInputBar()?.classList.add("hidden");
}

function showLinkInputBar(): void {
  if (!editor || readonly || editorMode !== "markdown") {
    return;
  }
  editor.chain().focus().extendMarkRange("link").run();
  const href = (editor.getAttributes("link").href as string) ?? "";
  const bar = getLinkInputBar();
  const input = getLinkUrlInput();
  if (!bar || !input) {
    return;
  }
  input.value = href;
  bar.classList.remove("hidden");
  input.focus();
  input.select();
}

function applyLinkFromInput(): void {
  if (!editor || readonly || editorMode !== "markdown") {
    hideLinkInputBar();
    return;
  }
  const input = getLinkUrlInput();
  if (!input) {
    return;
  }
  flushPendingVisualUpdate();
  nextVisualInputMeta = { kind: "command", timestamp: Date.now() };
  const url = input.value.trim();
  if (url) {
    editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
  } else {
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
  }
  hideLinkInputBar();
  editor.commands.focus();
}

function attachLinkInputHandlers(): void {
  const input = getLinkUrlInput();
  if (!input || input.dataset.bound === "1") {
    return;
  }
  input.dataset.bound = "1";
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applyLinkFromInput();
    } else if (event.key === "Escape") {
      event.preventDefault();
      hideLinkInputBar();
      editor?.commands.focus();
    }
  });
}

function isRawFocused(): boolean {
  const raw = getRawEditor();
  return !!raw && document.activeElement === raw;
}

function syncRawTextFromHost(
  text: string,
  immediate = false,
  rawSelection?: { start: number; end: number },
): void {
  latestMarkdownText = text;
  rawLineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = text.replace(/\r\n/g, "\n");
  // Host 正本の full sync（変換・undo 等）は Raw フォーカス中でも反映する。
  if (isRawFocused() && !immediate) {
    return;
  }
  const apply = (): void => {
    const raw = getRawEditor();
    if (!raw || (!immediate && isRawFocused())) {
      return;
    }
    const targetStart = rawSelection
      ? Math.max(0, Math.min(rawSelection.start, normalized.length))
      : Math.min(raw.selectionStart, normalized.length);
    const targetEnd = rawSelection
      ? Math.max(0, Math.min(rawSelection.end, normalized.length))
      : Math.min(raw.selectionEnd, normalized.length);
    if (raw.value !== normalized || rawSelection) {
      suppressRawUpdate = true;
      raw.value = normalized;
      raw.setSelectionRange(targetStart, targetEnd);
      suppressRawUpdate = false;
    }
    lastSyncedRawText = normalized;
    lastCommittedRawSelection = {
      raw: { start: targetStart, end: targetEnd },
    };
    if (editorMode === "raw") {
      updateRawLineNumbers();
      if (findWidget?.isOpen()) {
        updateFindWidgetAdapter("raw");
      }
    }
  };
  if (immediate) {
    if (rawSyncTimer) {
      clearTimeout(rawSyncTimer);
      rawSyncTimer = undefined;
    }
    apply();
    return;
  }
  if (rawSyncTimer) {
    clearTimeout(rawSyncTimer);
  }
  rawSyncTimer = setTimeout(apply, RAW_SYNC_DEBOUNCE_MS);
}

function getEditorRoot(): HTMLElement | null {
  return document.getElementById("editor");
}

function applyPreviewMarpHtml(html: string): void {
  const marpRoot = document.getElementById("preview-marp-root");
  const editorEl = getEditorRoot();
  previewSurface = "marp";
  if (marpRoot) {
    const styleChunks: string[] = [];
    const htmlWithoutStyles = html.replace(
      /<style\b[^>]*>([\s\S]*?)<\/style>/gi,
      (_m, css: string) => {
        styleChunks.push(css);
        return "";
      },
    );
    const marpStyleEl = getOrCreateNonceStyle("preview-marp-style");
    marpStyleEl.textContent = styleChunks.join("\n");
    marpRoot.innerHTML = htmlWithoutStyles;
    marpRoot.classList.remove("hidden");
  }
  if (editorEl) {
    editorEl.classList.add("hidden");
  }
  updateFindWidgetAdapter(editorMode);
  updateActiveOutlineFromPosition();
}

function applyPreviewTipTap(): void {
  const marpRoot = document.getElementById("preview-marp-root");
  const editorEl = getEditorRoot();
  previewSurface = "tiptap";
  document.getElementById("preview-marp-style")?.remove();
  if (marpRoot) {
    marpRoot.innerHTML = "";
    marpRoot.classList.add("hidden");
  }
  if (editorEl) {
    editorEl.classList.remove("hidden");
  }
  updateFindWidgetAdapter(editorMode);
}

/** Persist in-progress YAML front matter edits before leaving Visual (blur may not fire). */
function flushFrontmatterEditsBeforeModeLeave(): void {
  if (!editor?.view) {
    return;
  }
  editor.view.dom
    .querySelectorAll<HTMLElement>(".frontmatter-yaml")
    .forEach((code) => {
      if (code.dataset.composing === "1") {
        return;
      }
      if (document.activeElement === code) {
        code.blur();
      }
    });
  const tr = editor.state.tr;
  let dirty = false;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== "frontmatter") {
      return;
    }
    const nodeDom = editor!.view.nodeDOM(pos);
    if (!(nodeDom instanceof HTMLElement)) {
      return;
    }
    const code = nodeDom.querySelector<HTMLElement>(".frontmatter-yaml");
    if (!code || code.dataset.composing === "1") {
      return;
    }
    const next = extractEditableText(code);
    const current = (node.attrs.text as string) ?? "";
    if (next !== current) {
      tr.setNodeMarkup(pos, undefined, { text: next });
      dirty = true;
    }
  });
  if (dirty) {
    editor.view.dispatch(tr);
  }
}

function resetUndoTrackingState(): void {
  visualUndoTracker.reset();
  rawUndoTracker.reset();
  nextVisualInputMeta = null;
  pendingVisualGroupId = undefined;
  pendingVisualSelectionBefore = undefined;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
}

function setModeUi(mode: EditorMode): void {
  const previousMode = editorMode;
  if (previousMode === "markdown" && mode !== "markdown") {
    isVisualComposing = false;
    flushFrontmatterEditsBeforeModeLeave();
    flushPendingVisualUpdate(true);
  }
  if (previousMode !== mode) {
    resetUndoTrackingState();
  }
  editorMode = mode;
  document.body.setAttribute("data-mode", mode);

  document
    .querySelectorAll("#mode-toolbar button[data-mode]")
    .forEach((btn) => {
      const el = btn as HTMLElement;
      el.classList.toggle("active", el.getAttribute("data-mode") === mode);
    });

  const editorEl = getEditorRoot();
  const rawEl = getRawEditor();
  const formatToolbar = document.getElementById("toolbar");
  const marpRoot = document.getElementById("preview-marp-root");

  if (mode !== "preview") {
    document.getElementById("preview-marp-style")?.remove();
    if (marpRoot) {
      marpRoot.innerHTML = "";
      marpRoot.classList.add("hidden");
    }
    previewSurface = "tiptap";
  } else if (previewSurface === "marp") {
    if (marpRoot) {
      marpRoot.classList.remove("hidden");
    }
  } else if (marpRoot) {
    marpRoot.innerHTML = "";
    marpRoot.classList.add("hidden");
  }

  if (editorEl) {
    const hideEditor =
      mode === "raw" || (mode === "preview" && previewSurface === "marp");
    editorEl.classList.toggle("hidden", hideEditor);
    editorEl.setAttribute("aria-readonly", String(mode === "preview"));
  }
  if (rawEl) {
    rawEl.classList.toggle("hidden", mode !== "raw");
  }
  const rawContainer = document.getElementById("raw-editor-container");
  if (rawContainer) {
    rawContainer.classList.toggle("hidden", mode !== "raw");
  }
  if (formatToolbar) {
    // Format toolbar only for Markdown WYSIWYG (and hidden when file RO).
    formatToolbar.classList.toggle("hidden", mode !== "markdown");
  }
  if (mode !== "markdown" || readonly) {
    hideLinkInputBar();
    closeTableContextMenu();
    hideLinkPopover();
    hideSlashMenu();
    hideImagePopover();
    closeTableMenuPanel();
    closeSelectionContextMenu();
  }

  const canEdit = !readonly && (mode === "markdown" || mode === "raw");
  // emitUpdate=false — UI-only; must not post Host update / dirty on open or mode switch.
  editor?.setEditable(mode === "markdown" && canEdit, false);
  if (mode === "preview") {
    editor?.commands.blur();
  }
  editor?.view?.dom
    .querySelectorAll<HTMLElement>(".frontmatter-yaml")
    .forEach((code) => {
      code.contentEditable =
        !readonly && mode === "markdown" ? "true" : "false";
    });
  if (rawEl) {
    rawEl.readOnly = !canEdit || mode !== "raw";
  }

  if (
    mode === "markdown" ||
    (mode === "preview" && previewSurface === "tiptap")
  ) {
    requestAnimationFrame(() => {
      for (const fit of mermaidFitCallbacks) {
        fit();
      }
    });
  }

  updateFindWidgetAdapter(mode);
  updateTablePipeAlignmentUi();
}

let findWidget: FindWidget | undefined;
let rawSearchAdapter: RawSearchAdapter | null = null;
let tipTapSearchAdapter: TipTapSearchAdapter | null = null;
let marpSearchAdapter: MarpSearchAdapter | null = null;

function getFindWidget(): FindWidget {
  if (!findWidget) {
    findWidget = new FindWidget();
    findWidget.onClose = () => {
      if (editorMode === "markdown") {
        editor?.commands.focus();
      } else if (editorMode === "raw") {
        getRawEditor()?.focus();
      }
    };
    findWidget.onMutate = () => {
      if (editorMode === "markdown") {
        postDocUpdate();
      } else if (editorMode === "raw") {
        pendingRawGroupId = rawUndoTracker.nextGroupId({
          kind: "command",
          timestamp: Date.now(),
        });
        flushPendingRawUpdate(true);
      }
    };
  }
  return findWidget;
}

function updateFindWidgetAdapter(mode: EditorMode): void {
  const fw = getFindWidget();
  fw.setContext(mode, readonly);
  if (mode === "raw") {
    const raw = getRawEditor();
    if (raw) {
      if (!rawSearchAdapter) {
        rawSearchAdapter = new RawSearchAdapter(raw);
      }
      fw.setAdapter(rawSearchAdapter);
    } else {
      fw.setAdapter(null);
    }
  } else if (mode === "preview" && previewSurface === "marp") {
    const marpRoot = document.getElementById("preview-marp-root");
    if (marpRoot) {
      if (!marpSearchAdapter) {
        marpSearchAdapter = new MarpSearchAdapter(marpRoot);
      }
      fw.setAdapter(marpSearchAdapter);
    } else {
      fw.setAdapter(null);
    }
  } else {
    if (editor) {
      if (!tipTapSearchAdapter) {
        tipTapSearchAdapter = new TipTapSearchAdapter(editor);
      }
      fw.setAdapter(tipTapSearchAdapter);
    } else {
      fw.setAdapter(null);
    }
  }
}

function getSelectedText(): string {
  if (editorMode === "markdown" && editor) {
    const { from, to } = editor.state.selection;
    if (from !== to) {
      return editor.state.doc.textBetween(from, to, " ");
    }
  } else if (editorMode === "raw") {
    const raw = getRawEditor();
    if (raw && raw.selectionStart !== raw.selectionEnd) {
      return raw.value.substring(raw.selectionStart, raw.selectionEnd);
    }
  } else {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      return sel.toString();
    }
  }
  return "";
}

const FIND_SHORTCUT_EXCLUDE_SELECTOR =
  "#link-input-bar input, #image-popover input";

function isImageLightboxOpen(): boolean {
  const lb = getImageLightbox();
  return !!lb && !lb.classList.contains("hidden");
}

function isShortcutInEditorScope(event: KeyboardEvent): boolean {
  if (isImageLightboxOpen()) {
    return false;
  }
  const targetEl =
    event.target instanceof Element
      ? event.target
      : event.target instanceof Node
        ? event.target.parentElement
        : null;
  if (targetEl?.closest(FIND_SHORTCUT_EXCLUDE_SELECTOR)) {
    return false;
  }
  return true;
}

function serializePlainTextWithCompactLists(
  root: Element,
  startsInList = false,
): string {
  const parts: string[] = [];

  const appendNewline = (count = 1): void => {
    if (parts.length === 0) {
      return;
    }
    let trailingCount = 0;
    for (let i = parts.length - 1; i >= 0 && trailingCount < count; i--) {
      const part = parts[i];
      for (let j = part.length - 1; j >= 0 && trailingCount < count; j--) {
        if (part[j] === "\n") {
          trailingCount++;
        } else {
          i = -1;
          break;
        }
      }
    }
    if (trailingCount < count) {
      parts.push("\n".repeat(count - trailingCount));
    }
  };

  const walk = (node: Node, inListItem: boolean): void => {
    // Use numeric constants (3=TEXT_NODE, 1=ELEMENT_NODE) so Webview/JSDOM sandboxes without global Node work reliably.
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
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

    if (tag === "br") {
      parts.push("\n");
      return;
    }
    if (tag === "pre") {
      appendNewline(inListItem ? 1 : 2);
      parts.push(el.textContent ?? "");
      appendNewline(inListItem ? 1 : 2);
      return;
    }
    if (tag === "li") {
      appendNewline(1);
      for (const child of Array.from(el.childNodes)) {
        walk(child, true);
      }
      appendNewline(1);
      return;
    }
    if (tag === "ul" || tag === "ol") {
      appendNewline(inListItem ? 1 : 2);
      for (const child of Array.from(el.childNodes)) {
        walk(child, inListItem);
      }
      appendNewline(inListItem ? 1 : 2);
      return;
    }
    if (tag === "p" || tag === "div" || tag === "blockquote" || /^h[1-6]$/.test(tag) || tag === "tr") {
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
    const tag =
      child.nodeType === 1 ? (child as HTMLElement).tagName.toLowerCase() : "";
    if (tag === "li" || tag === "ul" || tag === "ol") {
      walk(child, inLeadingListItem);
      inLeadingListItem = false;
    } else {
      walk(child, inLeadingListItem);
    }
  }
  return parts.join("").replace(/\n+$/, "");
}

const RICH_COPY_WRAPPER_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "blockquote",
  "pre",
  "ul",
  "ol",
  "li",
  "strong",
  "b",
  "em",
  "i",
  "s",
  "del",
  "u",
  "code",
  "a",
  "mark",
]);

function buildRichClipboardHtml(container: HTMLElement, range: Range): string {
  const inner = container.innerHTML;
  if (inner.length === 0) {
    return "";
  }

  let current: Element | null =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;

  const wrapperChain: Element[] = [];
  while (current) {
    if (
      current.id === "editor" ||
      current.id === "preview-marp-root" ||
      current.classList?.contains("ProseMirror") ||
      current.tagName.toLowerCase() === "body" ||
      current.tagName.toLowerCase() === "html"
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
    wrapped.children.length === 1
      ? wrapped.children[0].tagName.toLowerCase()
      : "";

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
    const holder = document.createElement("div");
    holder.appendChild(clone);
    wrapped = holder;
  }

  return wrapped.innerHTML;
}

function getSelectedClipboardPayload(): { plainText: string; html?: string } | null {
  const active = document.activeElement;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && start !== end) {
      const selected = active.value.substring(start, end);
      if (selected.length > 0) {
        return { plainText: selected };
      }
    }
    return null;
  }

  if (editorMode === "raw") {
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
        const container = document.createElement("div");
        container.appendChild(range.cloneContents());
        const serialized = buildRichClipboardHtml(container, range);
        if (serialized.length > 0) {
          html = serialized;
        }
        if (container.querySelector("li")) {
          const startNode = range.startContainer;
          const startEl =
            startNode.nodeType === 1
              ? (startNode as Element)
              : startNode.parentElement;
          const startsInList = !!startEl?.closest?.("li");
          const compact = serializePlainTextWithCompactLists(
            container,
            startsInList,
          );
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

  if (editorMode === "markdown" && editor) {
    const { from, to } = editor.state.selection;
    if (from !== to) {
      const plainText = editor.state.doc.textBetween(from, to, " ");
      if (plainText.length > 0) {
        return { plainText };
      }
    }
  }

  return null;
}

async function copySelectionToClipboard(
  plainTextOnly: boolean,
  explicitPayload?: { plainText: string; html?: string } | null,
): Promise<boolean> {
  const payload =
    explicitPayload !== undefined
      ? explicitPayload
      : getSelectedClipboardPayload();
  if (!payload || payload.plainText.length === 0) {
    return false;
  }

  if (
    !plainTextOnly &&
    payload.html &&
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === "function" &&
    typeof ClipboardItem === "function"
  ) {
    try {
      const item = new ClipboardItem({
        "text/plain": new Blob([payload.plainText], { type: "text/plain" }),
        "text/html": new Blob([payload.html], { type: "text/html" }),
      });
      await navigator.clipboard.write([item]);
      return true;
    } catch {
      // Fallback to Host plain-text clipboard write when Webview async rich write is blocked.
    }
  }

  vscode.postMessage({ type: "copyText", text: payload.plainText });
  return true;
}

let pendingContextMenuPayload: { plainText: string; html?: string } | null = null;

function closeSelectionContextMenu(): void {
  document.getElementById("selection-context-menu")?.classList.add("hidden");
  pendingContextMenuPayload = null;
}

function positionContextMenu(
  menu: HTMLElement,
  clientX: number,
  clientY: number,
  fallbackHeight: number,
): void {
  menu.classList.remove("hidden");

  const menuWidth = menu.offsetWidth || 180;
  const menuHeight = menu.offsetHeight || fallbackHeight;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  let left = clientX;
  let top = clientY;

  if (left + menuWidth > viewportWidth) {
    left = Math.max(0, viewportWidth - menuWidth - 8);
  }
  if (top + menuHeight > viewportHeight) {
    top = Math.max(0, viewportHeight - menuHeight - 8);
  }

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function updateContextMenuCopyButtons(menu: HTMLElement, hasSelection: boolean): void {
  menu.querySelectorAll<HTMLButtonElement>("[data-copy-op]").forEach((btn) => {
    btn.disabled = !hasSelection;
  });
}

function bindCopyOpMenuItems(menuEl: HTMLElement, closeMenu: () => void): void {
  menuEl.querySelectorAll("[data-copy-op]").forEach((item) => {
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute("data-copy-op");
      const snapshot = pendingContextMenuPayload;
      closeMenu();
      if (op === "plain") {
        void copySelectionToClipboard(true, snapshot);
      } else if (op === "rich") {
        void copySelectionToClipboard(false, snapshot);
      }
    });
  });
}

function attachClipboardShortcuts(): void {
  if (document.body.dataset.clipboardShortcutsBound === "1") {
    return;
  }
  document.body.dataset.clipboardShortcutsBound = "1";

  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.repeat) {
      return;
    }
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    const isMod = event.ctrlKey || event.metaKey;
    const isKeyC = event.key.toLowerCase() === "c" || event.code === "KeyC";
    if (!isMod || event.altKey || event.shiftKey || !isKeyC) {
      return;
    }
    const payload = getSelectedClipboardPayload();
    if (!payload) {
      return;
    }
    event.preventDefault();
    void copySelectionToClipboard(false, payload);
  });

  const selectionMenu = document.getElementById("selection-context-menu");
  if (selectionMenu && selectionMenu.dataset.bound !== "1") {
    selectionMenu.dataset.bound = "1";
    selectionMenu.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    bindCopyOpMenuItems(selectionMenu, closeSelectionContextMenu);
  }

  document.addEventListener("contextmenu", (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (!readonly && editorMode === "markdown" && editor && target?.closest("td, th")) {
      return;
    }
    const payload = getSelectedClipboardPayload();
    if (!payload) {
      closeSelectionContextMenu();
      return;
    }
    if (!selectionMenu) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    closeTableContextMenu();
    pendingContextMenuPayload = payload;
    updateContextMenuCopyButtons(selectionMenu, true);
    positionContextMenu(selectionMenu, event.clientX, event.clientY, 72);
  });

  document.addEventListener("click", () => closeSelectionContextMenu());
  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      closeSelectionContextMenu();
    }
  });
  window.addEventListener("resize", () => closeSelectionContextMenu());
  window.addEventListener("scroll", () => closeSelectionContextMenu(), true);
}

function attachFindWidgetShortcuts(): void {
  if (document.body.dataset.findShortcutsBound === "1") {
    return;
  }
  document.body.dataset.findShortcutsBound = "1";

  document.addEventListener("keydown", (event: KeyboardEvent) => {
    const isMod = event.ctrlKey || event.metaKey;
    const isKeyF = event.key.toLowerCase() === "f" || event.code === "KeyF";
    const isOptCmdF =
      event.metaKey &&
      event.altKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      isKeyF;
    const isFind = isMod && !event.altKey && !event.shiftKey && isKeyF;
    const isReplace =
      (isMod &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "h") ||
      isOptCmdF;

    if (isReplace) {
      if (!isShortcutInEditorScope(event)) {
        return;
      }
      event.preventDefault();
      updateFindWidgetAdapter(editorMode);
      const initialQuery = getSelectedText();
      getFindWidget().open({ showReplace: true, initialQuery });
    } else if (isFind) {
      if (!isShortcutInEditorScope(event)) {
        return;
      }
      event.preventDefault();
      updateFindWidgetAdapter(editorMode);
      const initialQuery = getSelectedText();
      getFindWidget().open({ initialQuery });
    } else if (event.key === "Escape") {
      if (isImageLightboxOpen()) {
        return;
      }
      if (findWidget?.isOpen()) {
        event.preventDefault();
        findWidget.close();
        if (editorMode === "markdown") {
          editor?.commands.focus();
        } else if (editorMode === "raw") {
          getRawEditor()?.focus();
        }
      }
    }
  });
}

const FIND_WIDGET_FIELD_SELECTOR = "#find-widget input, #find-widget textarea";
const OUTLINE_PANEL_FIELD_SELECTOR =
  "#outline-panel input, #outline-panel textarea";
const UNDO_REDO_EXCLUDE_SELECTOR = `#find-widget input, ${FIND_SHORTCUT_EXCLUDE_SELECTOR}`;

function isUndoRedoInEditorScope(event: KeyboardEvent): boolean {
  const targetEl = event.target instanceof Element ? event.target : null;
  if (targetEl?.closest(UNDO_REDO_EXCLUDE_SELECTOR)) {
    return false;
  }
  if (targetEl?.closest("#editor, #raw-editor")) {
    return true;
  }
  const activeEl =
    document.activeElement instanceof Element ? document.activeElement : null;
  if (activeEl?.closest(UNDO_REDO_EXCLUDE_SELECTOR)) {
    return false;
  }
  if (activeEl?.closest("#editor, #raw-editor")) {
    return true;
  }
  return (
    !targetEl ||
    targetEl === document.body ||
    targetEl === document.documentElement
  );
}

function attachUndoRedoShortcuts(): void {
  if (document.body.dataset.undoRedoShortcutsBound === "1") {
    return;
  }
  document.body.dataset.undoRedoShortcutsBound = "1";

  document.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (readonly || editorMode === "preview" || event.altKey) {
        return;
      }
      const isMod = event.ctrlKey || event.metaKey;
      if (!isMod) {
        return;
      }
      const lower = event.key.toLowerCase();
      const isRedo =
        (lower === "z" && event.shiftKey) || (lower === "y" && !event.shiftKey);
      const isUndo = lower === "z" && !event.shiftKey;
      if (!isUndo && !isRedo) {
        return;
      }
      if (!isUndoRedoInEditorScope(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (editorMode === "markdown") {
        isVisualComposing = false;
        flushFrontmatterEditsBeforeModeLeave();
        flushPendingVisualUpdate(true);
      } else if (editorMode === "raw") {
        isRawComposing = false;
        flushPendingRawUpdate(true);
      }
      resetUndoTrackingState();
      vscode.postMessage({ type: isRedo ? "requestRedo" : "requestUndo" });
    },
    true,
  );
}

/** Flush pending Raw debounce before leaving Raw, saving, or performing undo/redo. */
function flushPendingRawUpdate(forceCheckUnsynced = false): void {
  const hadTimer = !!rawUpdateTimer;
  if (rawUpdateTimer) {
    clearTimeout(rawUpdateTimer);
    rawUpdateTimer = undefined;
  }
  if (!hadTimer && !forceCheckUnsynced) {
    return;
  }
  if (readonly) {
    pendingRawGroupId = undefined;
    pendingRawSelectionBefore = undefined;
    return;
  }
  const raw = getRawEditor();
  if (!raw) {
    pendingRawGroupId = undefined;
    pendingRawSelectionBefore = undefined;
    return;
  }
  if (raw.value === lastSyncedRawText) {
    pendingRawGroupId = undefined;
    pendingRawSelectionBefore = undefined;
    return;
  }
  const undoGroupId =
    pendingRawGroupId ??
    rawUndoTracker.nextGroupId({ kind: "command", timestamp: Date.now() });
  const selectionBefore = pendingRawSelectionBefore ?? lastCommittedRawSelection;
  const selectionAfter: EditorSelectionSnapshot = {
    raw: { start: raw.selectionStart, end: raw.selectionEnd },
  };
  lastSyncedRawText = raw.value;
  lastCommittedRawSelection = selectionAfter;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
  // Host accepts late updateRaw when !readonly (even if UI already left Raw).
  vscode.postMessage({
    type: "updateRaw",
    markdown: encodeRawForHost(raw.value),
    epoch: updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
}

function getCurrentVisualSelectionSnapshot(): EditorSelectionSnapshot | undefined {
  if (!editor) {
    return undefined;
  }
  const { anchor, head } = editor.state.selection;
  return { visual: { anchor, head } };
}

function emitVisualUpdatePayload(
  docJson: string,
  forceCommandGroup = false,
): void {
  const undoGroupId = forceCommandGroup
    ? visualUndoTracker.nextGroupId({ kind: "command", timestamp: Date.now() })
    : pendingVisualGroupId ??
      visualUndoTracker.nextGroupId(
        nextVisualInputMeta ?? { kind: "command", timestamp: Date.now() },
      );
  const selectionBefore =
    pendingVisualSelectionBefore ?? lastCommittedVisualSelection;
  const selectionAfter = getCurrentVisualSelectionSnapshot();
  lastSyncedDocJsonStr = docJson;
  lastCommittedVisualSelection = selectionAfter;
  pendingVisualGroupId = undefined;
  pendingVisualSelectionBefore = undefined;
  nextVisualInputMeta = null;
  vscode.postMessage({
    type: "update",
    docJson,
    epoch: updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
}

/** Flush pending Visual debounce before mode switch or explicit actions. */
function sendPendingVisualUpdate(forceCommandGroup = false): void {
  if (
    !editor ||
    suppressUpdate ||
    gfmConvertPending ||
    readonly ||
    editorMode !== "markdown"
  ) {
    pendingVisualGroupId = undefined;
    pendingVisualSelectionBefore = undefined;
    nextVisualInputMeta = null;
    return;
  }
  const json = editor.getJSON();
  const docJson = serializeDocForHost(json);
  if (docJson === lastSyncedDocJsonStr) {
    pendingVisualGroupId = undefined;
    pendingVisualSelectionBefore = undefined;
    nextVisualInputMeta = null;
    return;
  }
  emitVisualUpdatePayload(docJson, forceCommandGroup);
  checkTableLimitsFromEditor(editor, json);
}

function flushPendingVisualUpdate(forceCheckUnsynced = false): void {
  const hadTimer = !!visualUpdateTimer;
  if (visualUpdateTimer) {
    clearTimeout(visualUpdateTimer);
    visualUpdateTimer = undefined;
  }
  if (!hadTimer && !forceCheckUnsynced) {
    return;
  }
  sendPendingVisualUpdate(false);
}

/** Flush active editor edits (Raw or Visual) before save/blur/visibility change. */
function flushActiveEditorEdits(resetComposing = false): void {
  if (readonly) {
    return;
  }
  if (editorMode === "raw") {
    if (resetComposing) {
      isRawComposing = false;
    }
    if (!isRawComposing) {
      flushPendingRawUpdate(true);
    }
  } else if (editorMode === "markdown") {
    if (resetComposing) {
      isVisualComposing = false;
    }
    if (!isVisualComposing) {
      flushFrontmatterEditsBeforeModeLeave();
      flushPendingVisualUpdate(true);
    }
  }
}

function resolveUndoInputMeta(
  event: InputEvent,
  selectionReplaced: boolean,
  ignoreHistory: boolean,
): UndoInputEvent | null {
  const timestamp = Date.now();
  const inputType = event.inputType || "";
  if (
    inputType === "deleteContentBackward" ||
    inputType === "deleteWordBackward" ||
    inputType === "deleteSoftLineBackward" ||
    inputType === "deleteHardLineBackward"
  ) {
    return { kind: "deleteBackward", timestamp, selectionReplaced };
  }
  if (
    inputType === "deleteContentForward" ||
    inputType === "deleteWordForward" ||
    inputType === "deleteSoftLineForward" ||
    inputType === "deleteHardLineForward"
  ) {
    return { kind: "deleteForward", timestamp, selectionReplaced };
  }
  if (inputType === "insertParagraph" || inputType === "insertLineBreak") {
    return { kind: "insertLineBreak", timestamp, selectionReplaced };
  }
  if (inputType === "insertText") {
    return {
      kind: "insertText",
      insertedText: typeof event.data === "string" ? event.data : "",
      timestamp,
      selectionReplaced,
    };
  }
  if (ignoreHistory && inputType.startsWith("history")) {
    return null;
  }
  return { kind: "command", timestamp, selectionReplaced };
}

function inferRawInputMetaFromDiff(prev: string, next: string): UndoInputEvent {
  const timestamp = Date.now();
  if (next.length === prev.length + 1) {
    let prefix = 0;
    while (prefix < prev.length && prev[prefix] === next[prefix]) {
      prefix += 1;
    }
    const inserted = next[prefix] ?? "";
    if (prev.slice(prefix) === next.slice(prefix + 1)) {
      if (inserted === "\n" || inserted === "\r") {
        return { kind: "insertLineBreak", timestamp };
      }
      return { kind: "insertText", insertedText: inserted, timestamp };
    }
  }
  if (next.length + 1 === prev.length) {
    let prefix = 0;
    while (prefix < next.length && prev[prefix] === next[prefix]) {
      prefix += 1;
    }
    if (prev.slice(prefix + 1) === next.slice(prefix)) {
      return { kind: "deleteBackward", timestamp };
    }
  }
  return { kind: "command", timestamp };
}

function attachVisualInputHandlers(): void {
  const editorEl = getEditorRoot();
  if (!editorEl || editorEl.dataset.undoInputBound === "1") {
    return;
  }
  editorEl.dataset.undoInputBound = "1";

  editorEl.addEventListener(
    "compositionstart",
    () => {
      if (readonly || editorMode !== "markdown") {
        return;
      }
      flushPendingVisualUpdate();
      isVisualComposing = true;
      hideSlashMenu();
      pendingVisualSelectionBefore =
        getCurrentVisualSelectionSnapshot() ?? lastCommittedVisualSelection;
    },
    true,
  );

  editorEl.addEventListener(
    "compositionend",
    () => {
      if (readonly || editorMode !== "markdown") {
        isVisualComposing = false;
        return;
      }
      isVisualComposing = false;
      const meta: UndoInputEvent = {
        kind: "compositionConfirm",
        timestamp: Date.now(),
      };
      nextVisualInputMeta = meta;
      pendingVisualGroupId = visualUndoTracker.nextGroupId(meta);
      // ProseMirror schedules endComposition after 20ms; flush after it settles.
      setTimeout(() => {
        if (
          !isVisualComposing &&
          editor &&
          !readonly &&
          editorMode === "markdown"
        ) {
          if (visualUpdateTimer) {
            clearTimeout(visualUpdateTimer);
            visualUpdateTimer = undefined;
          }
          sendPendingVisualUpdate(false);
        }
      }, 30);
    },
    true,
  );

  editorEl.addEventListener("focusout", (event: FocusEvent) => {
    if (readonly || editorMode !== "markdown") {
      return;
    }
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && editorEl.contains(nextTarget)) {
      return;
    }
    isVisualComposing = false;
    flushFrontmatterEditsBeforeModeLeave();
    flushPendingVisualUpdate(true);
  });

  editorEl.addEventListener(
    "beforeinput",
    (event: Event) => {
      if (!editor || readonly || editorMode !== "markdown" || isVisualComposing) {
        return;
      }
      const ie = event as InputEvent;
      if (ie.isComposing) {
        return;
      }
      const meta = resolveUndoInputMeta(ie, !editor.state.selection.empty, true);
      if (!meta) {
        return;
      }
      const nextGroupId = visualUndoTracker.nextGroupId(meta);
      if (
        visualUpdateTimer &&
        pendingVisualGroupId &&
        nextGroupId !== pendingVisualGroupId
      ) {
        flushPendingVisualUpdate();
      }
      if (!pendingVisualGroupId) {
        pendingVisualSelectionBefore =
          getCurrentVisualSelectionSnapshot() ?? lastCommittedVisualSelection;
      }
      pendingVisualGroupId = nextGroupId;
      nextVisualInputMeta = meta;
    },
    true,
  );
}

// --- Image Rich Editing (Popover, Lightbox, Drag & Drop) ---

let activeImageElement: HTMLImageElement | null = null;
let imagePopoverReopenTimer: ReturnType<typeof setTimeout> | undefined;
let imageEditingHandlersAttached = false;

function getImagePopover(): HTMLElement | null {
  return document.getElementById("image-popover");
}

function getImageLightbox(): HTMLElement | null {
  return document.getElementById("image-lightbox");
}

function openLightbox(src: string, alt: string): void {
  const lightbox = getImageLightbox();
  if (!lightbox) {
    return;
  }
  const img = lightbox.querySelector(".lightbox-image") as HTMLImageElement | null;
  const caption = lightbox.querySelector(".lightbox-caption") as HTMLElement | null;
  if (img) {
    img.setAttribute("src", src);
    img.setAttribute("alt", alt || "");
  }
  if (caption) {
    caption.textContent = alt || "";
  }
  lightbox.classList.remove("hidden");
}

function closeLightbox(): void {
  const lightbox = getImageLightbox();
  if (!lightbox) {
    return;
  }
  lightbox.classList.add("hidden");
}

function hideImagePopover(): void {
  if (imagePopoverReopenTimer !== undefined) {
    clearTimeout(imagePopoverReopenTimer);
    imagePopoverReopenTimer = undefined;
  }
  const popover = getImagePopover();
  if (popover) {
    popover.classList.add("hidden");
  }
  activeImageElement = null;
}

function positionImagePopover(img: HTMLImageElement): void {
  const popover = getImagePopover();
  if (!popover) {
    return;
  }
  const rect = img.getBoundingClientRect();
  popover.style.left = "";
  popover.style.top = "";
  popover.classList.remove("hidden");
  const popRect = popover.getBoundingClientRect();
  const margin = 8;
  let top = window.scrollY + rect.bottom + 6;
  if (popRect.height > 0 && rect.bottom + 6 + popRect.height > window.innerHeight - margin) {
    top = Math.max(window.scrollY + margin, window.scrollY + rect.top - popRect.height - 6);
  }
  const clampedLeft = Math.max(margin, rect.left);
  let left = window.scrollX + clampedLeft;
  if (popRect.width > 0 && clampedLeft + popRect.width > window.innerWidth - margin) {
    left = Math.max(window.scrollX + margin, window.scrollX + window.innerWidth - popRect.width - margin);
  }
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
}

function showImagePopover(img: HTMLImageElement): void {
  if (readonly || editorMode !== "markdown") {
    hideImagePopover();
    return;
  }
  activeImageElement = img;
  const popover = getImagePopover();
  if (!popover) {
    return;
  }

  const altInput = popover.querySelector("#image-alt-input") as HTMLInputElement | null;
  if (altInput) {
    altInput.value = img.getAttribute("alt") || "";
  }

  const currentWidth = img.getAttribute("width") || img.getAttribute("data-width") || "";
  for (const btn of popover.querySelectorAll<HTMLButtonElement>("button[data-preset]")) {
    const preset = btn.getAttribute("data-preset");
    const isActive = preset === currentWidth || (preset === "100%" && !currentWidth);
    btn.classList.toggle("active", isActive);
  }

  const currentAlign = img.getAttribute("align") || img.getAttribute("data-align") || "";
  for (const btn of popover.querySelectorAll<HTMLButtonElement>("button[data-align]")) {
    const a = btn.getAttribute("data-align");
    btn.classList.toggle("active", a === currentAlign);
  }

  positionImagePopover(img);
}

function updateActiveImageAttributes(attrs: { width?: string | null; align?: ImageAlign; alt?: string }): void {
  if (!editor || !activeImageElement) {
    return;
  }
  try {
    flushPendingVisualUpdate();
    const rawPos = editor.view.posAtDOM(activeImageElement, 0);
    if (typeof rawPos !== "number" || rawPos < 0) {
      return;
    }
    let targetPos = rawPos;
    let node = editor.state.doc.nodeAt(targetPos);
    if (!node || node.type.name !== "image") {
      const resolved = editor.state.doc.resolve(rawPos);
      if (resolved.nodeBefore && resolved.nodeBefore.type.name === "image") {
        targetPos = rawPos - resolved.nodeBefore.nodeSize;
        node = resolved.nodeBefore;
      } else if (resolved.nodeAfter && resolved.nodeAfter.type.name === "image") {
        node = resolved.nodeAfter;
      } else {
        return;
      }
    }
    const updatedAttrs: Record<string, unknown> = {
      ...node.attrs,
    };
    if (attrs.width !== undefined) {
      updatedAttrs.width = attrs.width;
    }
    if (attrs.align !== undefined) {
      updatedAttrs.align = attrs.align;
    }
    if (attrs.alt !== undefined) {
      updatedAttrs.alt = attrs.alt;
    }

    const tr = editor.state.tr.setNodeMarkup(targetPos, undefined, updatedAttrs);
    editor.view.dispatch(tr);
    postDocUpdate();

    if (imagePopoverReopenTimer !== undefined) {
      clearTimeout(imagePopoverReopenTimer);
    }
    imagePopoverReopenTimer = setTimeout(() => {
      imagePopoverReopenTimer = undefined;
      const domNode = editor?.view.nodeDOM(targetPos);
      const newImg =
        domNode instanceof HTMLImageElement
          ? domNode
          : domNode instanceof HTMLElement
            ? domNode.querySelector("img")
            : null;
      if (newImg) {
        showImagePopover(newImg);
      }
    }, 10);
  } catch {
    // DOM to node lookup failed
  }
}

function attachImageEditingHandlers(): void {
  if (imageEditingHandlersAttached) {
    return;
  }
  imageEditingHandlersAttached = true;
  const popover = getImagePopover();
  if (popover) {
    for (const btn of popover.querySelectorAll<HTMLButtonElement>("button[data-preset]")) {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const preset = btn.getAttribute("data-preset") || "";
        const newWidth = applyImageSizePreset(preset);
        updateActiveImageAttributes({ width: newWidth });
      });
    }

    for (const btn of popover.querySelectorAll<HTMLButtonElement>("button[data-align]")) {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const clicked = btn.getAttribute("data-align") as "left" | "center" | "right";
        const curAlign = (activeImageElement?.getAttribute("data-align") || activeImageElement?.getAttribute("align") || null) as ImageAlign;
        const newAlign = toggleImageAlign(curAlign, clicked);
        updateActiveImageAttributes({ align: newAlign });
      });
    }

    const altInput = popover.querySelector("#image-alt-input") as HTMLInputElement | null;
    if (altInput) {
      let altCommittedByEnter = false;
      altInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const currentAlt = activeImageElement?.getAttribute("alt") ?? "";
          if (altInput.value !== currentAlt) {
            altCommittedByEnter = true;
            updateActiveImageAttributes({ alt: altInput.value });
          }
          try {
            altInput.blur();
          } finally {
            altCommittedByEnter = false;
          }
        } else if (e.key === "Escape") {
          e.preventDefault();
          hideImagePopover();
        }
      });
      altInput.addEventListener("change", () => {
        if (altCommittedByEnter) {
          altCommittedByEnter = false;
          return;
        }
        const currentAlt = activeImageElement?.getAttribute("alt") ?? "";
        if (altInput.value !== currentAlt) {
          updateActiveImageAttributes({ alt: altInput.value });
        }
      });
    }

    const zoomBtn = popover.querySelector("button[data-action='zoom']") as HTMLButtonElement | null;
    if (zoomBtn) {
      zoomBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (activeImageElement) {
          openLightbox(activeImageElement.src, activeImageElement.alt);
        }
      });
    }
  }

  const lightbox = getImageLightbox();
  if (lightbox) {
    lightbox.querySelector(".lightbox-backdrop")?.addEventListener("click", () => {
      if (shouldCloseLightbox({ target: "backdrop" })) {
        closeLightbox();
      }
    });
    lightbox.querySelector(".lightbox-close")?.addEventListener("click", () => {
      closeLightbox();
    });
    lightbox.querySelector(".lightbox-image")?.addEventListener("click", (e) => {
      e.stopPropagation();
    });
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        if (isImageLightboxOpen()) {
          if (shouldCloseLightbox({ key: "Escape", target: "none" })) {
            e.preventDefault();
            e.stopPropagation();
            closeLightbox();
            return;
          }
        }
        hideImagePopover();
      }
    },
    true,
  );

  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === "IMG" && !target.classList.contains("lightbox-image")) {
      const img = target as HTMLImageElement;
      const mode = editorMode === "preview" ? "preview" : "visual";
      if (shouldOpenLightbox({ mode, readonly, trigger: "click" })) {
        openLightbox(img.src, img.alt);
      } else if (!readonly && editorMode === "markdown") {
        showImagePopover(img);
      }
      return;
    }
    if (popover && !popover.contains(target) && target !== activeImageElement) {
      hideImagePopover();
    }
  });

  document.addEventListener("dblclick", (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === "IMG" && !target.classList.contains("lightbox-image")) {
      const img = target as HTMLImageElement;
      const mode = editorMode === "preview" ? "preview" : "visual";
      if (shouldOpenLightbox({ mode, readonly, trigger: "dblclick" })) {
        openLightbox(img.src, img.alt);
      }
    }
  });
}

function inferImageMimeFromName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/png";
}

function attachImageDragDropHandlers(): void {
  if (document.body.dataset.imageDropBound === "1") {
    return;
  }
  document.body.dataset.imageDropBound = "1";

  window.addEventListener("dragover", (event) => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (isImageFileDrag(types)) {
      event.preventDefault();
    }
  });

  window.addEventListener("drop", (event) => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (isImageFileDrag(types)) {
      event.preventDefault();
      if (readonly || editorMode === "preview") {
        return;
      }
      const files = Array.from(event.dataTransfer?.files ?? []).filter(
        (file) =>
          file.type.startsWith("image/") ||
          /\.(png|jpe?g|gif|svg|webp)$/i.test(file.name),
      );
      if (files.length === 0) {
        return;
      }
      void (async () => {
        for (const file of files) {
          const base64 = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => {
              const result = typeof reader.result === "string" ? reader.result : "";
              resolve(result.split(",")[1] ?? "");
            };
            reader.onerror = () => resolve("");
            reader.readAsDataURL(file);
          });
          if (base64) {
            vscode.postMessage({
              type: "pasteImage",
              mime: file.type || inferImageMimeFromName(file.name),
              dataBase64: base64,
              fileName: file.name,
              isMultiDrop: files.length > 1,
            });
          }
        }
      })();
    }
  });
}

let pendingInitialDoc: TipTapDoc | undefined;
let commonHandlersAttached = false;

function attachCommonHandlers(): void {
  if (commonHandlersAttached) {
    return;
  }
  commonHandlersAttached = true;
  attachModeToolbarHandlers();
  attachRawEditorHandlers();
  attachPreviewGuard();
  attachImageEditingHandlers();
  attachImageDragDropHandlers();
  document.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "s"
      ) {
        // Do not preventDefault — VS Code must still perform Save.
        flushActiveEditorEdits(true);
      }
    },
    true,
  );
  window.addEventListener("blur", () => {
    flushActiveEditorEdits(true);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      flushActiveEditorEdits(true);
    }
  });
  window.addEventListener("resize", () => {
    hideImagePopover();
    hideLinkPopover();
    hideSlashMenu();
  });
  document.getElementById("editor")?.addEventListener(
    "scroll",
    () => {
      hideImagePopover();
      hideLinkPopover();
      hideSlashMenu();
    },
    { passive: true },
  );
  attachPasteHandler();
}

function ensureTipTapInitialized(): void {
  if (isEditorInitialized && editor) {
    return;
  }
  if (!pendingInitialDoc) {
    return;
  }
  initEditor(pendingInitialDoc);
}

function applyMode(mode: EditorMode, notifyHost: boolean): void {
  const previousMode = editorMode;
  if (previousMode === "raw" && mode !== "raw") {
    isRawComposing = false;
    awaitingRawModeSync = false;
    rawEditedSinceModeSwitch = false;
    flushPendingRawUpdate(true);
  }
  if (
    (mode === "markdown" || mode === "preview") &&
    (!isEditorInitialized || !editor)
  ) {
    ensureTipTapInitialized();
  }
  setModeUi(mode);
  if (mode === "raw") {
    const enteringRawFromOtherMode = notifyHost && previousMode !== "raw";
    if (enteringRawFromOtherMode) {
      awaitingRawModeSync = true;
      rawEditedSinceModeSwitch = false;
    }
    const skipOverwrite =
      !notifyHost && previousMode === "raw" && rawEditedSinceModeSwitch;
    if (!skipOverwrite) {
      syncRawTextFromHost(latestMarkdownText, true);
    }
  }
  if (notifyHost) {
    vscode.postMessage({ type: "setMode", editorMode: mode });
  }
  scheduleCursorStatusUpdate(true);
  renderOutline();
}

function initEditor(initialDoc: TipTapDoc): void {
  // Guard against double init without destroy (ready + duplicate init).
  tipTapSearchAdapter?.destroy();
  tipTapSearchAdapter = null;
  if (editor) {
    editor.destroy();
    editor = undefined;
  }

  suppressUpdate = true;
  try {
    const content = prepareDocForEditor(initialDoc);

    editor = new Editor({
      element: document.getElementById("editor")!,
      extensions: getEditorExtensions(),
      content,
      editable: !readonly && editorMode === "markdown",
      onUpdate: ({ editor: ed }) => {
        if (
          suppressUpdate ||
          gfmConvertPending ||
          readonly ||
          editorMode !== "markdown" ||
          isVisualComposing
        ) {
          return;
        }
        updateSlashMenuFromSelection();
        if (!pendingVisualGroupId) {
          const meta = nextVisualInputMeta ?? {
            kind: "command",
            timestamp: Date.now(),
          };
          nextVisualInputMeta = null;
          pendingVisualSelectionBefore = lastCommittedVisualSelection;
          pendingVisualGroupId = visualUndoTracker.nextGroupId(meta);
        }
        if (visualUpdateTimer) {
          clearTimeout(visualUpdateTimer);
        }
        visualUpdateTimer = setTimeout(() => {
          visualUpdateTimer = undefined;
          if (
            suppressUpdate ||
            gfmConvertPending ||
            readonly ||
            editorMode !== "markdown"
          ) {
            pendingVisualGroupId = undefined;
            pendingVisualSelectionBefore = undefined;
            nextVisualInputMeta = null;
            return;
          }
          const json = ed.getJSON();
          const docJson = serializeDocForHost(json);
          if (docJson === lastSyncedDocJsonStr) {
            pendingVisualGroupId = undefined;
            pendingVisualSelectionBefore = undefined;
            nextVisualInputMeta = null;
            return;
          }
          emitVisualUpdatePayload(docJson, false);
          checkTableLimitsFromEditor(ed, json);
        }, VISUAL_UPDATE_DEBOUNCE_MS);
      },
    });

    const fixTr = fixTables(editor.state);
    if (fixTr) {
      editor.view.dispatch(fixTr);
    }

    lastSyncedDocJsonStr = serializeDocForHost(editor.getJSON());
    lastCommittedVisualSelection = getCurrentVisualSelectionSnapshot();
    isEditorInitialized = true;
    (window as unknown as Record<string, unknown>).__mdWysiwygEditor = editor;
    attachToolbarHandlers();
    attachLinkInputHandlers();
    attachVisualInputHandlers();
    attachTableMenuHandlers();
    attachTableContextMenuHandlers();
    updateFormatToolbarPressedState();
    editor.on("selectionUpdate", ({ transaction }) => {
      scheduleCursorStatusUpdate();
      updateSlashMenuFromSelection();
      const tablePanel = document.getElementById("table-menu-panel");
      if (tablePanel && !tablePanel.classList.contains("hidden")) {
        updateTableMenuState();
      }
      if (
        !transaction.docChanged &&
        !suppressUpdate &&
        !isVisualComposing &&
        !pendingVisualGroupId &&
        editorMode === "markdown"
      ) {
        const cur = getCurrentVisualSelectionSnapshot();
        if (
          cur?.visual &&
          lastCommittedVisualSelection?.visual &&
          (cur.visual.anchor !== lastCommittedVisualSelection.visual.anchor ||
            cur.visual.head !== lastCommittedVisualSelection.visual.head)
        ) {
          visualUndoTracker.notifyCursorMove();
          lastCommittedVisualSelection = cur;
        }
      }
    });
    editor.on("transaction", ({ transaction }) => {
      if (
        transaction.selectionSet ||
        transaction.docChanged ||
        transaction.storedMarksSet
      ) {
        updateFormatToolbarPressedState();
      }
    });
    attachPasteHandler();
    updateTableMenuButtonStyle();
    setModeUi(editorMode);
  } finally {
    suppressUpdate = false;
  }
}

function applyExternalDoc(
  doc: TipTapDoc,
  options?: {
    force?: boolean;
    selection?: EditorSelectionSnapshot;
    isUndoRedo?: boolean;
  },
): void {
  if (!editor) {
    return;
  }
  // TC-067: skip re-apply during active Markdown typing unless Host pushes full docJson.
  if (editorMode === "markdown" && editor.isFocused && !options?.force) {
    return;
  }
  if (visualUpdateTimer) {
    clearTimeout(visualUpdateTimer);
    visualUpdateTimer = undefined;
  }
  hideSlashMenu();
  pendingVisualGroupId = undefined;
  pendingVisualSelectionBefore = undefined;
  nextVisualInputMeta = null;
  visualUndoTracker.reset();

  suppressUpdate = true;
  try {
    const prepared = prepareDocForEditor(doc);
    let appliedDiff = false;
    const applyClampedSelection = (
      tr: NonNullable<typeof editor>["state"]["tr"],
      visSel: { anchor: number; head: number },
    ): NonNullable<typeof editor>["state"]["tr"] => {
      const maxPos = tr.doc.content.size;
      const anchor = Math.max(0, Math.min(visSel.anchor, maxPos));
      const head = Math.max(0, Math.min(visSel.head, maxPos));
      try {
        return tr.setSelection(TextSelection.create(tr.doc, anchor, head));
      } catch {
        try {
          return tr.setSelection(TextSelection.near(tr.doc.resolve(head)));
        } catch {
          return tr;
        }
      }
    };

    try {
      const newPmDoc = editor.schema.nodeFromJSON(prepared);
      const oldDoc = editor.state.doc;
      const diffStart = oldDoc.content.findDiffStart(newPmDoc.content);
      let tr = editor.state.tr;
      if (diffStart !== null) {
        const diffEnd = oldDoc.content.findDiffEnd(newPmDoc.content);
        if (diffEnd) {
          const endA = Math.max(diffStart, diffEnd.a);
          const endB = Math.max(diffStart, diffEnd.b);
          tr = tr.replace(diffStart, endA, newPmDoc.slice(diffStart, endB));
        } else {
          tr = tr.replaceWith(0, oldDoc.content.size, newPmDoc.content);
        }
      }
      const visSel = options?.selection?.visual;
      if (visSel) {
        tr = applyClampedSelection(tr, visSel);
      }
      if (tr.docChanged || tr.selectionSet) {
        editor.view.dispatch(tr.scrollIntoView());
      }
      appliedDiff = true;
    } catch {
      appliedDiff = false;
    }

    if (!appliedDiff) {
      editor.commands.setContent(prepared);
      const visSel = options?.selection?.visual;
      if (visSel) {
        const tr = applyClampedSelection(editor.state.tr, visSel);
        if (tr.selectionSet) {
          editor.view.dispatch(tr.scrollIntoView());
        }
      }
    }

    const fixTr = fixTables(editor.state);
    if (fixTr) {
      editor.view.dispatch(fixTr);
    }

    lastSyncedDocJsonStr = serializeDocForHost(editor.getJSON());
    lastCommittedVisualSelection = getCurrentVisualSelectionSnapshot();
    updateTableMenuState();
    if (options?.isUndoRedo && editorMode === "markdown") {
      try {
        editor.view.focus();
      } catch {
        // Ignore focus error in non-interactive DOM environments
      }
    }
  } finally {
    suppressUpdate = false;
  }

  if (
    editorMode === "markdown" ||
    (editorMode === "preview" && previewSurface === "tiptap")
  ) {
    requestAnimationFrame(() => {
      for (const fit of mermaidFitCallbacks) {
        fit();
      }
    });
  }
}

const NON_MUTATING_PREVIEW_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "Tab",
  "Escape",
  "Shift",
  "Control",
  "Alt",
  "Meta",
]);

/** Block keyboard/paste/drop edits while Preview is active (strict RO). Scroll, selection copy, and navigation are allowed. */
function attachPreviewGuard(): void {
  const editorEl = getEditorRoot();
  if (!editorEl || editorEl.dataset.previewGuard === "1") {
    return;
  }
  editorEl.dataset.previewGuard = "1";

  const blockWhenPreview = (event: Event): void => {
    if (editorMode !== "preview") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  editorEl.addEventListener(
    "keydown",
    (event) => {
      if (editorMode !== "preview") {
        return;
      }
      if (NON_MUTATING_PREVIEW_KEYS.has(event.key)) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (
          lower === "c" ||
          event.code === "KeyC" ||
          lower === "a" ||
          event.code === "KeyA" ||
          lower === "f" ||
          event.code === "KeyF"
        ) {
          return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  editorEl.addEventListener("beforeinput", blockWhenPreview, true);
  editorEl.addEventListener("paste", blockWhenPreview, true);
  editorEl.addEventListener("drop", blockWhenPreview, true);
}

function attachModeToolbarHandlers(): void {
  document
    .querySelectorAll("#mode-toolbar button[data-mode]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-mode") as EditorMode | null;
        if (!mode || mode === editorMode) {
          return;
        }
        // Mode switch alone — no content mutation; Host does not write disk.
        applyMode(mode, true);
      });
    });
  attachNativePreviewHandler();
  attachOutlineHandlers();
  attachTablePipeAlignmentToggleHandler();
  attachLinkNavigationHandlers();
  attachSlashMenuHandlers();
}

function updateTablePipeAlignmentUi(): void {
  if (document.body) {
    document.body.dataset.tablePipeAlignment = tablePipeAlignment;
  }
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
  ) as HTMLButtonElement | null;
  if (btn) {
    btn.dataset.alignment = tablePipeAlignment;
    btn.textContent =
      tablePipeAlignment === "compact" ? "Table: Compact" : "Table: Aligned";
    btn.setAttribute("aria-pressed", String(tablePipeAlignment === "aligned"));
    btn.classList.toggle("hidden", editorMode !== "raw");
    btn.disabled = readonly;
  }
  updateTableMenuState();
}

function setLocalTablePipeAlignment(
  alignment: TablePipeAlignment,
  options?: { notifyHost?: boolean; persist?: boolean },
): void {
  tablePipeAlignment = alignment;
  updateTablePipeAlignmentUi();
  if (options?.notifyHost) {
    vscode.postMessage({
      type: "setTablePipeAlignment",
      alignment,
      persist: options.persist ?? false,
    });
  }
}

function toggleSessionTablePipeAlignment(): void {
  if (readonly) {
    return;
  }
  const next: TablePipeAlignment =
    tablePipeAlignment === "aligned" ? "compact" : "aligned";
  setLocalTablePipeAlignment(next, { notifyHost: true, persist: false });
}

function attachTablePipeAlignmentToggleHandler(): void {
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="toggle-table-pipe-alignment"]',
  ) as HTMLButtonElement | null;
  if (!btn || btn.dataset.bound === "1") {
    return;
  }
  btn.dataset.bound = "1";
  btn.addEventListener("click", () => {
    if (readonly || editorMode !== "raw") {
      return;
    }
    toggleSessionTablePipeAlignment();
    getRawEditor()?.focus();
  });
}

function attachTablePipeAlignmentShortcut(): void {
  if (document.body.dataset.tablePipeAlignmentShortcutBound === "1") {
    return;
  }
  document.body.dataset.tablePipeAlignmentShortcutBound = "1";

  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.repeat) {
      return;
    }
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    if (readonly || editorMode !== "raw") {
      return;
    }
    const isKeyT =
      event.code === "KeyT" || event.key === "t" || event.key === "T";
    if (
      !event.altKey ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      !isKeyT
    ) {
      return;
    }
    if (!isShortcutInEditorScope(event)) {
      return;
    }
    const targetEl =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null;
    if (targetEl?.closest(FIND_WIDGET_FIELD_SELECTOR)) {
      return;
    }
    event.preventDefault();
    toggleSessionTablePipeAlignment();
  });
}

function shiftVisualHeadings(delta: -1 | 1): void {
  if (!editor || readonly || editorMode !== "markdown") {
    return;
  }
  const { state } = editor;
  const { from, to } = state.selection;
  const tr = state.tr;
  let changed = false;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === "heading") {
      const current = Number(node.attrs.level ?? 1);
      const next = Math.min(6, Math.max(1, current + delta));
      if (next !== current) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, level: next });
        changed = true;
      }
      return false;
    }
    return true;
  });
  if (changed) {
    flushPendingVisualUpdate();
    nextVisualInputMeta = { kind: "command", timestamp: Date.now() };
    editor.view.dispatch(tr);
    updateFormatToolbarPressedState();
  }
}

function attachHeadingShiftShortcuts(): void {
  if (document.body.dataset.headingShiftShortcutBound === "1") {
    return;
  }
  document.body.dataset.headingShiftShortcutBound = "1";

  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.repeat || event.isComposing || event.keyCode === 229) {
      return;
    }
    if (readonly || editorMode === "preview") {
      return;
    }
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) {
      return;
    }
    if (event.code !== "BracketLeft" && event.code !== "BracketRight") {
      return;
    }
    if (!isShortcutInEditorScope(event)) {
      return;
    }
    const targetEl =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null;
    if (
      targetEl?.closest(
        `${FIND_WIDGET_FIELD_SELECTOR}, ${OUTLINE_PANEL_FIELD_SELECTOR}`,
      )
    ) {
      return;
    }
    const delta: -1 | 1 = event.code === "BracketLeft" ? -1 : 1;
    event.preventDefault();
    if (editorMode === "raw") {
      const raw = getRawEditor();
      if (!raw) {
        return;
      }
      const res = shiftHeadingLevels(raw.value, raw.selectionStart, raw.selectionEnd, delta);
      if (res.changed) {
        applyRawTextChange(res.updatedText, res.newSelectionStart, res.newSelectionEnd);
      }
      return;
    }
    shiftVisualHeadings(delta);
  });
}

/** Non-mode Default Preview — must not call applyMode / change editorMode. */
function attachNativePreviewHandler(): void {
  const btn = document.querySelector(
    '#mode-toolbar button[data-action="native-preview"]',
  ) as HTMLElement | null;
  if (!btn || btn.dataset.bound === "1") {
    return;
  }
  btn.dataset.bound = "1";
  btn.addEventListener("click", () => {
    vscode.postMessage({ type: "openNativePreview" });
  });
}

function applyRawTextChange(
  updatedText: string,
  newCursorStart: number,
  newCursorEnd: number,
): void {
  const raw = getRawEditor();
  if (!raw) {
    return;
  }
  flushPendingRawUpdate();
  const selectionBefore: EditorSelectionSnapshot = {
    raw: { start: raw.selectionStart, end: raw.selectionEnd },
  };
  const selectionAfter: EditorSelectionSnapshot = {
    raw: { start: newCursorStart, end: newCursorEnd },
  };
  const undoGroupId = rawUndoTracker.nextGroupId({
    kind: "command",
    timestamp: Date.now(),
  });
  suppressRawUpdate = true;
  raw.value = updatedText;
  raw.setSelectionRange(newCursorStart, newCursorEnd);
  // Notify RawSearchAdapter listener without triggering another updateRaw echo.
  raw.dispatchEvent(new Event("input"));
  suppressRawUpdate = false;
  rawEditedSinceModeSwitch = true;
  awaitingRawModeSync = false;
  lastSyncedRawText = updatedText;
  lastCommittedRawSelection = selectionAfter;
  pendingRawGroupId = undefined;
  pendingRawSelectionBefore = undefined;
  vscode.postMessage({
    type: "updateRaw",
    markdown: encodeRawForHost(updatedText),
    epoch: updateEpoch,
    undoGroupId,
    selectionBefore,
    selectionAfter,
  });
  updateRawLineNumbers();
  scheduleCursorStatusUpdate();
  renderOutline();
}

function attachRawEditorHandlers(): void {
  const raw = getRawEditor();
  if (!raw || raw.dataset.bound === "1") {
    return;
  }
  raw.dataset.bound = "1";

  const sendRawUpdateNow = (): void => {
    if (suppressRawUpdate || readonly || editorMode !== "raw" || isRawComposing) {
      return;
    }
    flushPendingRawUpdate(true);
  };

  const triggerRawUpdate = (immediate = false): void => {
    if (suppressRawUpdate || readonly || editorMode !== "raw" || isRawComposing) {
      return;
    }
    if (rawUpdateTimer) {
      clearTimeout(rawUpdateTimer);
      rawUpdateTimer = undefined;
    }
    if (immediate) {
      sendRawUpdateNow();
    } else {
      rawUpdateTimer = setTimeout(() => {
        rawUpdateTimer = undefined;
        sendRawUpdateNow();
      }, RAW_UPDATE_DEBOUNCE_MS);
    }
  };

  const trackRawCursorMove = (): void => {
    if (readonly || editorMode !== "raw" || isRawComposing || rawUpdateTimer) {
      return;
    }
    const curStart = raw.selectionStart;
    const curEnd = raw.selectionEnd;
    const prev = lastCommittedRawSelection?.raw;
    if (!prev || prev.start !== curStart || prev.end !== curEnd) {
      rawUndoTracker.notifyCursorMove();
      lastCommittedRawSelection = { raw: { start: curStart, end: curEnd } };
    }
  };

  raw.addEventListener("mouseup", trackRawCursorMove);
  raw.addEventListener("select", trackRawCursorMove);
  raw.addEventListener("focus", () => {
    if (!rawUpdateTimer) {
      lastCommittedRawSelection = {
        raw: { start: raw.selectionStart, end: raw.selectionEnd },
      };
    }
  });
  raw.addEventListener("keyup", (e: KeyboardEvent) => {
    if (
      e.key === "ArrowLeft" ||
      e.key === "ArrowRight" ||
      e.key === "ArrowUp" ||
      e.key === "ArrowDown" ||
      e.key === "Home" ||
      e.key === "End" ||
      e.key === "PageUp" ||
      e.key === "PageDown"
    ) {
      trackRawCursorMove();
    }
  });

  raw.addEventListener("blur", () => {
    if (readonly || editorMode !== "raw") {
      isRawComposing = false;
      return;
    }
    isRawComposing = false;
    flushPendingRawUpdate(true);
  });

  raw.addEventListener("compositionstart", () => {
    if (readonly || editorMode !== "raw") {
      return;
    }
    flushPendingRawUpdate();
    isRawComposing = true;
    pendingRawSelectionBefore = {
      raw: { start: raw.selectionStart, end: raw.selectionEnd },
    };
  });

  raw.addEventListener("compositionend", () => {
    if (readonly || editorMode !== "raw") {
      isRawComposing = false;
      return;
    }
    isRawComposing = false;
    pendingRawGroupId = rawUndoTracker.nextGroupId({
      kind: "compositionConfirm",
      timestamp: Date.now(),
    });
    setTimeout(() => {
      if (
        !isRawComposing &&
        !readonly &&
        editorMode === "raw" &&
        raw.value !== lastSyncedRawText
      ) {
        triggerRawUpdate(true);
      }
    }, 0);
  });

  raw.addEventListener("beforeinput", (e: Event) => {
    if (readonly || editorMode !== "raw" || isRawComposing) {
      return;
    }
    const ie = e as InputEvent;
    if (ie.isComposing) {
      return;
    }
    if (ie.inputType === "historyUndo" || ie.inputType === "historyRedo") {
      ie.preventDefault();
      flushPendingRawUpdate(true);
      resetUndoTrackingState();
      vscode.postMessage({
        type: ie.inputType === "historyRedo" ? "requestRedo" : "requestUndo",
      });
      return;
    }
    const meta = resolveUndoInputMeta(ie, raw.selectionStart !== raw.selectionEnd, false)!;
    const nextGroupId = rawUndoTracker.nextGroupId(meta);
    if (
      rawUpdateTimer &&
      pendingRawGroupId &&
      nextGroupId !== pendingRawGroupId
    ) {
      flushPendingRawUpdate();
    }
    if (!pendingRawGroupId) {
      pendingRawSelectionBefore = {
        raw: { start: raw.selectionStart, end: raw.selectionEnd },
      };
    }
    pendingRawGroupId = nextGroupId;
  });

  raw.addEventListener("input", () => {
    if (
      suppressRawUpdate ||
      readonly ||
      editorMode !== "raw" ||
      isRawComposing
    ) {
      return;
    }
    rawEditedSinceModeSwitch = true;
    awaitingRawModeSync = false;
    if (!pendingRawGroupId) {
      const inferred = inferRawInputMetaFromDiff(lastSyncedRawText, raw.value);
      pendingRawGroupId = rawUndoTracker.nextGroupId(inferred);
      if (!pendingRawSelectionBefore) {
        pendingRawSelectionBefore = lastCommittedRawSelection ?? {
          raw: { start: raw.selectionStart, end: raw.selectionEnd },
        };
      }
    }
    triggerRawUpdate(false);
    updateRawLineNumbers();
    scheduleCursorStatusUpdate();
    if (rawOutlineTimer) {
      clearTimeout(rawOutlineTimer);
    }
    rawOutlineTimer = setTimeout(() => {
      rawOutlineTimer = undefined;
      renderOutline();
    }, 150);
  });

  raw.addEventListener("scroll", () => {
    const gutter = getRawLineNumbers();
    if (gutter) {
      gutter.scrollTop = raw.scrollTop;
    }
  });

  const syncRawCursorAndStatus = (event?: Event): void => {
    if (editorMode === "raw") {
      const isNavKey =
        event?.type === "keyup" &&
        /^(?:ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/.test(
          (event as KeyboardEvent).key,
        );
      if (event?.type !== "keyup" || isNavKey) {
        updateRawLineNumbers();
      }
      scheduleCursorStatusUpdate();
      updateActiveOutlineFromPosition();
    }
  };
  raw.addEventListener("keyup", syncRawCursorAndStatus);
  raw.addEventListener("click", syncRawCursorAndStatus);
  raw.addEventListener("select", syncRawCursorAndStatus);
  raw.addEventListener("focus", syncRawCursorAndStatus);

  raw.addEventListener("keydown", (e: KeyboardEvent) => {
    if (readonly || editorMode !== "raw") {
      return;
    }
    if (e.isComposing || e.keyCode === 229) {
      return;
    }

    const isMod = e.metaKey || e.ctrlKey;

    // 1. Tab / Shift+Tab: Table alignment (cursor stays in place) or List indent
    if (e.key === "Tab") {
      // Table formatting (cursor position change is forbidden: direction 'stay')
      const navResult = navigateTable(
        raw.value,
        raw.selectionStart,
        "stay",
        tablePipeAlignment,
      );
      if (navResult) {
        e.preventDefault();
        if (navResult.updatedText === raw.value) {
          raw.setSelectionRange(
            navResult.newCursorOffset,
            navResult.newCursorOffset,
          );
          scheduleCursorStatusUpdate();
          return;
        }
        applyRawTextChange(
          navResult.updatedText,
          navResult.newCursorOffset,
          navResult.newCursorOffset,
        );
        return;
      }

      // List indentation
      const listIndentResult = handleListIndent(
        raw.value,
        raw.selectionStart,
        e.shiftKey ? "outdent" : "indent",
      );
      if (listIndentResult) {
        e.preventDefault();
        applyRawTextChange(
          listIndentResult.updatedText,
          listIndentResult.newSelectionStart,
          listIndentResult.newSelectionEnd,
        );
        return;
      }

      // Default indent with 2 spaces
      if (!e.shiftKey && raw.selectionStart === raw.selectionEnd) {
        e.preventDefault();
        const start = raw.selectionStart;
        applyRawTextChange(
          raw.value.slice(0, start) + "  " + raw.value.slice(start),
          start + 2,
          start + 2,
        );
        return;
      }
    }

    // 2. Enter: List auto-continue
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      raw.selectionStart === raw.selectionEnd
    ) {
      const continueResult = handleListAutoContinue(
        raw.value,
        raw.selectionStart,
      );
      if (continueResult) {
        e.preventDefault();
        applyRawTextChange(
          continueResult.updatedText,
          continueResult.newSelectionStart,
          continueResult.newSelectionEnd,
        );
        return;
      }
    }

    // 3. Alt+C: Toggle task list
    if (e.altKey && !isMod && !e.shiftKey && (e.key === "c" || e.key === "C")) {
      const taskResult = toggleTaskList(raw.value, raw.selectionStart);
      if (taskResult) {
        e.preventDefault();
        applyRawTextChange(
          taskResult.updatedText,
          taskResult.newSelectionStart,
          taskResult.newSelectionEnd,
        );
        return;
      }
    }

    // 4. Formatting shortcuts (guard modifiers so VS Code system shortcuts pass through)
    if (!e.shiftKey) {
      const lowerKey = e.key.toLowerCase();
      const rawWrapper: "**" | "*" | "~~" | "$" | null =
        isMod && !e.altKey && lowerKey === "b"
          ? "**"
          : isMod && !e.altKey && lowerKey === "i"
            ? "*"
            : e.altKey && !isMod && lowerKey === "s"
              ? "~~"
              : isMod && !e.altKey && lowerKey === "m"
                ? "$"
                : null;
      if (rawWrapper) {
        e.preventDefault();
        const res = toggleFormatting(
          raw.value,
          raw.selectionStart,
          raw.selectionEnd,
          rawWrapper,
        );
        applyRawTextChange(
          res.updatedText,
          res.newSelectionStart,
          res.newSelectionEnd,
        );
        return;
      }
    }
    if (isMod && !e.altKey && !e.shiftKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      const start = raw.selectionStart;
      const end = raw.selectionEnd;
      const selected = raw.value.slice(start, end);
      const wrapped = `[${selected}]()`;
      const cursorPos = start + wrapped.length - 1;
      applyRawTextChange(
        raw.value.slice(0, start) + wrapped + raw.value.slice(end),
        cursorPos,
        cursorPos,
      );
      return;
    }
  });

  raw.addEventListener("paste", (e: ClipboardEvent) => {
    if (readonly || editorMode !== "raw") {
      return;
    }
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    const htmlPasted = e.clipboardData?.getData("text/html") ?? "";
    if (!pasted && !htmlPasted) {
      return;
    }
    if (pasted && raw.selectionStart !== raw.selectionEnd) {
      const selected = raw.value.slice(raw.selectionStart, raw.selectionEnd);
      const smartLink = handleSmartUrlPaste(selected, pasted);
      if (smartLink) {
        e.preventDefault();
        const start = raw.selectionStart;
        applyRawTextChange(
          raw.value.slice(0, start) +
            smartLink +
            raw.value.slice(raw.selectionEnd),
          start + smartLink.length,
          start + smartLink.length,
        );
        return;
      }
    }

    const inCodeBlock = isOffsetInsideCodeFence(
      raw.value,
      raw.selectionStart,
    );
    if (
      shouldTriggerSmartTablePaste({
        plainText: pasted,
        htmlText: htmlPasted,
        inCodeBlock,
        readonly,
        editorMode,
      })
    ) {
      const mdTable = convertSmartPasteToMarkdown(
        { plainText: pasted, htmlText: htmlPasted },
        tablePipeAlignment,
      );
      if (mdTable) {
        e.preventDefault();
        const start = raw.selectionStart;
        const end = raw.selectionEnd;
        applyRawTextChange(
          raw.value.slice(0, start) + mdTable + raw.value.slice(end),
          start + mdTable.length,
          start + mdTable.length,
        );
        return;
      }
    }
  });
}

function getActiveTableCellPosition(ed: Editor): {
  tablePos: number;
  tableNode: TipTapNodeLike;
  rowIndex: number;
  colIndex: number;
} | null {
  const { $from } = ed.state.selection;
  let tableDepth = -1;
  let rowDepth = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) {
      cellDepth = d;
    } else if (rowDepth < 0 && name === "tableRow") {
      rowDepth = d;
    } else if (tableDepth < 0 && name === "table") {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth < 0 || rowDepth < 0 || cellDepth < 0) {
    return null;
  }
  const tablePos = $from.before(tableDepth);
  const tableNode = $from.node(tableDepth).toJSON() as TipTapNodeLike;
  const rowIndex = $from.index(tableDepth);
  const colIndex = $from.index(rowDepth);
  return { tablePos, tableNode, rowIndex, colIndex };
}

function applyModifiedTableNode(
  ed: Editor,
  tablePos: number,
  updatedTableJson: TipTapNodeLike,
  targetRowIndex: number,
  targetColIndex: number,
): void {
  const { state, view } = ed;
  const oldTableNode = state.doc.nodeAt(tablePos);
  if (!oldTableNode) {
    return;
  }
  const newTablePmNode = state.schema.nodeFromJSON(updatedTableJson);
  if (newTablePmNode.childCount === 0) {
    return;
  }
  const tr = state.tr.replaceWith(
    tablePos,
    tablePos + oldTableNode.nodeSize,
    newTablePmNode,
  );

  // Compute position inside target cell to keep caret following the moved/duplicated cell
  let offsetInTable = 1; // inside table
  const safeRow = Math.max(
    0,
    Math.min(targetRowIndex, newTablePmNode.childCount - 1),
  );
  for (let r = 0; r < safeRow; r++) {
    offsetInTable += newTablePmNode.child(r).nodeSize;
  }
  const rowNode = newTablePmNode.child(safeRow);
  offsetInTable += 1; // inside tableRow
  const safeCol = Math.max(0, Math.min(targetColIndex, Math.max(0, rowNode.childCount - 1)));
  for (let c = 0; c < safeCol; c++) {
    offsetInTable += rowNode.child(c).nodeSize;
  }
  const targetPos = Math.min(
    tr.doc.content.size,
    tablePos + offsetInTable + 2,
  );
  try {
    tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos)));
  } catch {
    // Fallback if position resolution fails
  }
  view.dispatch(tr.scrollIntoView());
  ed.view.focus();
}

function attachToolbarHandlers(): void {
  const toolbar = document.getElementById("toolbar");
  if (!toolbar || toolbar.dataset.bound === "1") {
    return;
  }
  toolbar.dataset.bound = "1";
  toolbar.querySelectorAll("button[data-cmd]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!editor || readonly || editorMode !== "markdown") {
        return;
      }
      const cmd = btn.getAttribute("data-cmd");
      if (cmd !== "insertToc") {
        flushPendingVisualUpdate();
        nextVisualInputMeta = { kind: "command", timestamp: Date.now() };
      }
      switch (cmd) {
        case "bold":
          editor.chain().focus().toggleBold().run();
          break;
        case "italic":
          editor.chain().focus().toggleItalic().run();
          break;
        case "strike":
          editor.chain().focus().toggleStrike().run();
          break;
        case "inlineCode":
          editor.chain().focus().toggleCode().run();
          break;
        case "heading": {
          const level = parseInt(
            btn.getAttribute("data-level") ?? "1",
            10,
          ) as 1 | 2 | 3 | 4 | 5 | 6;
          editor.chain().focus().toggleHeading({ level }).run();
          break;
        }
        case "bulletList":
          editor.chain().focus().toggleBulletList().run();
          break;
        case "orderedList":
          editor.chain().focus().toggleOrderedList().run();
          break;
        case "taskList":
          editor.chain().focus().toggleTaskList().run();
          break;
        case "blockquote":
          editor.chain().focus().toggleBlockquote().run();
          break;
        case "link":
          showLinkInputBar();
          break;
        case "codeBlock":
          editor.chain().focus().toggleCodeBlock().run();
          break;
        case "horizontalRule":
          editor.chain().focus().setHorizontalRule().run();
          break;
        case "insertToc": {
          flushPendingVisualUpdate(true);
          vscode.postMessage({
            type: "insertToc",
            undoGroupId: visualUndoTracker.nextGroupId({
              kind: "command",
              timestamp: Date.now(),
            }),
            selectionBefore: getCurrentVisualSelectionSnapshot(),
          });
          break;
        }
      }
      updateFormatToolbarPressedState();
    });
  });
}

function setToolbarPressed(btn: Element, pressed: boolean): void {
  btn.setAttribute("aria-pressed", pressed ? "true" : "false");
  btn.classList.toggle("pressed", pressed);
}

/** Sync aria-pressed / pressed class with TipTap selection (AD-012). HR is insert-only. */
function updateFormatToolbarPressedState(): void {
  const currentEditor = editor;
  if (!currentEditor || editorMode !== "markdown") {
    return;
  }
  const activeMap: Record<string, boolean> = {
    bold: currentEditor.isActive("bold"),
    italic: currentEditor.isActive("italic"),
    strike: currentEditor.isActive("strike"),
    inlineCode: currentEditor.isActive("code"),
    bulletList: currentEditor.isActive("bulletList"),
    orderedList: currentEditor.isActive("orderedList"),
    taskList: currentEditor.isActive("taskList"),
    blockquote: currentEditor.isActive("blockquote"),
    link: currentEditor.isActive("link"),
    codeBlock: currentEditor.isActive("codeBlock"),
  };
  document.querySelectorAll("#toolbar button[data-cmd]").forEach((btn) => {
    const cmd = btn.getAttribute("data-cmd");
    if (!cmd) {
      return;
    }
    if (cmd === "heading") {
      const level = parseInt(btn.getAttribute("data-level") ?? "0", 10);
      setToolbarPressed(btn, currentEditor.isActive("heading", { level }));
      return;
    }
    if (cmd in activeMap) {
      setToolbarPressed(btn, activeMap[cmd] ?? false);
    }
  });
}

function getTableContext(ed: Editor): TableContext {
  if (!ed.isActive("table")) {
    return { inTable: false, tableIndex: -1, tableFormat: null };
  }

  const $from = ed.state.selection.$from;
  let tableDepth = -1;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === "table") {
      tableDepth = depth;
      break;
    }
  }
  if (tableDepth < 0) {
    return { inTable: false, tableIndex: -1, tableFormat: null };
  }

  const tableAttrs = ed.getAttributes("table") as Record<string, unknown>;
  const tableFormat = inferTableFormat(tableAttrs);

  // Index among top-level doc blocks only — must match convertTableToGfmAtIndex(doc.content).
  const currentPos = $from.before(tableDepth);
  let tableIndex = 0;
  let matched = false;
  ed.state.doc.forEach((node, offset) => {
    if (matched || node.type.name !== "table") {
      return;
    }
    if (offset === currentPos) {
      matched = true;
      return;
    }
    tableIndex += 1;
  });

  if (!matched) {
    return { inTable: false, tableIndex: -1, tableFormat: null };
  }

  return { inTable: true, tableIndex, tableFormat };
}

function updateTableMenuButtonStyle(): void {
  const btn = document.getElementById("table-menu-btn");
  if (!btn) {
    return;
  }
  btn.classList.toggle("table-format-html", insertTableFormat === "html");
}

function closeTableMenuPanel(): void {
  document.getElementById("table-menu-panel")?.classList.add("hidden");
}

function openTableMenuPanel(): void {
  updateTableMenuState();
  document.getElementById("table-menu-panel")?.classList.remove("hidden");
}

function closeTableContextMenu(): void {
  document.getElementById("table-context-menu")?.classList.add("hidden");
  pendingContextMenuPayload = null;
}

function openTableContextMenu(
  clientX: number,
  clientY: number,
  precomputedPayload?: { plainText: string; html?: string } | null,
): void {
  const menu = document.getElementById("table-context-menu");
  if (!menu) {
    return;
  }
  closeSelectionContextMenu();
  const payload =
    precomputedPayload !== undefined
      ? precomputedPayload
      : getSelectedClipboardPayload();
  pendingContextMenuPayload = payload;
  updateContextMenuCopyButtons(menu, !!payload);
  positionContextMenu(menu, clientX, clientY, 220);
}

function updateTableMenuState(): void {
  const panel = document.getElementById("table-menu-panel");
  if (!panel) {
    return;
  }

  const disabled = readonly || editorMode !== "markdown";
  const ctx = editor
    ? getTableContext(editor)
    : { inTable: false, tableIndex: -1, tableFormat: null };

  panel.querySelectorAll("[data-table-op]").forEach((item) => {
    const el = item as HTMLButtonElement;
    const op = el.getAttribute("data-table-op");
    let isDisabled = disabled;

    if (
      op === "addRowBefore" ||
      op === "addRowAfter" ||
      op === "moveRowUp" ||
      op === "moveRowDown" ||
      op === "duplicateRow" ||
      op === "deleteRow" ||
      op === "addColumnBefore" ||
      op === "addColumnAfter" ||
      op === "moveColumnLeft" ||
      op === "moveColumnRight" ||
      op === "deleteColumn" ||
      op === "alignLeft" ||
      op === "alignCenter" ||
      op === "alignRight" ||
      op === "deleteTable" ||
      op === "convertToGfm" ||
      op === "convertToHtml" ||
      op === "formatTable"
    ) {
      isDisabled = disabled || !ctx.inTable;
      if (!isDisabled && op === "convertToGfm" && ctx.tableFormat === "gfm") {
        isDisabled = true;
      }
      if (!isDisabled && op === "convertToHtml" && ctx.tableFormat === "html") {
        isDisabled = true;
      }
    }

    el.disabled = isDisabled;
    el.classList.toggle("menu-checked", false);

    if (op === "convertToGfm" && ctx.inTable && ctx.tableFormat === "gfm") {
      el.classList.add("menu-checked");
    }
    if (op === "convertToHtml" && ctx.inTable && ctx.tableFormat === "html") {
      el.classList.add("menu-checked");
    }
    if (op === "setDefaultGfm" && insertTableFormat === "gfm") {
      el.classList.add("menu-checked");
    }
    if (op === "setDefaultHtml" && insertTableFormat === "html") {
      el.classList.add("menu-checked");
    }
    if (op === "setPipeAligned" && tablePipeAlignment === "aligned") {
      el.classList.add("menu-checked");
    }
    if (op === "setPipeCompact" && tablePipeAlignment === "compact") {
      el.classList.add("menu-checked");
    }
  });
}

function restoreOriginalImageSrcs(node: JSONContent): JSONContent {
  let nextAttrs = node.attrs;
  if (
    node.type === "image" &&
    node.attrs &&
    typeof node.attrs.originalSrc === "string" &&
    node.attrs.originalSrc.length > 0 &&
    node.attrs.src !== node.attrs.originalSrc
  ) {
    nextAttrs = {
      ...node.attrs,
      src: node.attrs.originalSrc,
    };
  }
  const nextContent = Array.isArray(node.content)
    ? node.content.map(restoreOriginalImageSrcs)
    : undefined;
  if (nextAttrs === node.attrs && nextContent === undefined) {
    return node;
  }
  return {
    ...node,
    ...(nextAttrs !== undefined ? { attrs: nextAttrs } : {}),
    ...(nextContent !== undefined ? { content: nextContent } : {}),
  };
}

function serializeDocForHost(json: JSONContent): string {
  return JSON.stringify(restoreOriginalImageSrcs(json));
}

function postDocUpdate(): void {
  if (!editor || readonly || editorMode !== "markdown" || gfmConvertPending) {
    return;
  }
  if (visualUpdateTimer) {
    clearTimeout(visualUpdateTimer);
    visualUpdateTimer = undefined;
  }
  sendPendingVisualUpdate(true);
}

function handleTableOperation(op: string): void {
  closeTableMenuPanel();
  closeTableContextMenu();

  if (readonly) {
    return;
  }

  if (op === "setPipeAligned") {
    setLocalTablePipeAlignment("aligned", { notifyHost: true, persist: true });
    return;
  }
  if (op === "setPipeCompact") {
    setLocalTablePipeAlignment("compact", { notifyHost: true, persist: true });
    return;
  }
  if (op === "formatTable") {
    if (editorMode === "markdown" && editor && !gfmConvertPending) {
      flushPendingVisualUpdate();
      const cellPos = getActiveTableCellPosition(editor);
      if (cellPos) {
        const oldTableNode = editor.state.doc.nodeAt(cellPos.tablePos);
        if (oldTableNode) {
          const tr = editor.state.tr.setNodeMarkup(
            cellPos.tablePos,
            undefined,
            {
              ...oldTableNode.attrs,
              gfmSourceMarkdown: null,
              gfmContentFingerprint: null,
            },
          );
          editor.view.dispatch(tr);
        }
      }
      if (visualUpdateTimer) {
        clearTimeout(visualUpdateTimer);
        visualUpdateTimer = undefined;
      }
      emitVisualUpdatePayload(serializeDocForHost(editor.getJSON()), true);
    }
    return;
  }

  if (!editor || editorMode !== "markdown") {
    return;
  }

  if (op !== "convertToGfm" && op !== "setDefaultGfm" && op !== "setDefaultHtml") {
    flushPendingVisualUpdate();
  }

  switch (op) {
    case "insert":
      editor
        .chain()
        .focus()
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .updateAttributes("table", { tableFormat: insertTableFormat })
        .run();
      postDocUpdate();
      break;
    case "addRowBefore":
      editor.chain().focus().addRowBefore().run();
      postDocUpdate();
      break;
    case "addRowAfter":
      editor.chain().focus().addRowAfter().run();
      postDocUpdate();
      break;
    case "deleteRow":
      editor.chain().focus().deleteRow().run();
      postDocUpdate();
      break;
    case "addColumnBefore":
      editor.chain().focus().addColumnBefore().run();
      postDocUpdate();
      break;
    case "addColumnAfter":
      editor.chain().focus().addColumnAfter().run();
      postDocUpdate();
      break;
    case "deleteColumn":
      editor.chain().focus().deleteColumn().run();
      postDocUpdate();
      break;
    case "moveRowUp":
    case "moveRowDown": {
      const cellPos = getActiveTableCellPosition(editor);
      if (!cellPos) {
        return;
      }
      const res = moveTableRow(
        cellPos.tableNode,
        cellPos.rowIndex,
        op === "moveRowUp" ? "up" : "down",
      );
      if (!res.moved) {
        return;
      }
      applyModifiedTableNode(
        editor,
        cellPos.tablePos,
        res.table,
        res.targetRowIndex,
        cellPos.colIndex,
      );
      postDocUpdate();
      break;
    }
    case "duplicateRow": {
      const cellPos = getActiveTableCellPosition(editor);
      if (!cellPos) {
        return;
      }
      const res = duplicateTableRow(cellPos.tableNode, cellPos.rowIndex);
      applyModifiedTableNode(
        editor,
        cellPos.tablePos,
        res.table,
        res.targetRowIndex,
        cellPos.colIndex,
      );
      postDocUpdate();
      break;
    }
    case "moveColumnLeft":
    case "moveColumnRight": {
      const cellPos = getActiveTableCellPosition(editor);
      if (!cellPos) {
        return;
      }
      const res = moveTableColumn(
        cellPos.tableNode,
        cellPos.colIndex,
        op === "moveColumnLeft" ? "left" : "right",
      );
      if (!res.moved) {
        return;
      }
      applyModifiedTableNode(
        editor,
        cellPos.tablePos,
        res.table,
        cellPos.rowIndex,
        res.targetColIndex,
      );
      postDocUpdate();
      break;
    }
    case "alignLeft":
    case "alignCenter":
    case "alignRight": {
      const cellPos = getActiveTableCellPosition(editor);
      if (!cellPos) {
        return;
      }
      const alignMap: Record<string, ColumnAlignment> = {
        alignLeft: "left",
        alignCenter: "center",
        alignRight: "right",
      };
      const updatedTable = setColumnAlignment(
        cellPos.tableNode,
        cellPos.colIndex,
        alignMap[op] ?? null,
      );
      applyModifiedTableNode(
        editor,
        cellPos.tablePos,
        updatedTable,
        cellPos.rowIndex,
        cellPos.colIndex,
      );
      postDocUpdate();
      break;
    }
    case "deleteTable":
      editor.chain().focus().deleteTable().run();
      postDocUpdate();
      break;
    case "convertToHtml": {
      const ctx = getTableContext(editor);
      if (!ctx.inTable || ctx.tableFormat === "html") {
        return;
      }
      editor
        .chain()
        .focus()
        .updateAttributes("table", { tableFormat: "html" })
        .run();
      postDocUpdate();
      break;
    }
    case "convertToGfm": {
      const ctx = getTableContext(editor);
      if (!ctx.inTable || ctx.tableFormat === "gfm") {
        return;
      }
      // Confirm on Host. Do not postDocUpdate first — that HTML snapshot races the convert.
      if (visualUpdateTimer) {
        clearTimeout(visualUpdateTimer);
        visualUpdateTimer = undefined;
      }
      gfmConvertPending = true;
      updateEpoch += 1;
      editor.setEditable(false, false);
      vscode.postMessage({
        type: "requestConvertToGfm",
        tableIndex: ctx.tableIndex,
        docJson: serializeDocForHost(editor.getJSON()),
        epoch: updateEpoch,
      });
      break;
    }
    case "setDefaultGfm":
      insertTableFormat = "gfm";
      updateTableMenuButtonStyle();
      updateTableMenuState();
      break;
    case "setDefaultHtml":
      insertTableFormat = "html";
      updateTableMenuButtonStyle();
      updateTableMenuState();
      break;
    default:
      break;
  }
}

function attachTableMenuHandlers(): void {
  const btn = document.getElementById("table-menu-btn");
  const panel = document.getElementById("table-menu-panel");
  if (!btn || !panel || btn.dataset.bound === "1") {
    return;
  }
  btn.dataset.bound = "1";

  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (readonly || editorMode !== "markdown") {
      return;
    }
    if (panel.classList.contains("hidden")) {
      openTableMenuPanel();
    } else {
      closeTableMenuPanel();
    }
  });

  panel.querySelectorAll("[data-table-op]").forEach((item) => {
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute("data-table-op");
      if (op) {
        handleTableOperation(op);
      }
    });
  });

  if (!document.body.dataset.tableMenuBound) {
    document.body.dataset.tableMenuBound = "1";
    document.addEventListener("click", () => closeTableMenuPanel());
  }
}

function attachTableContextMenuHandlers(): void {
  const menu = document.getElementById("table-context-menu");
  if (!menu || menu.dataset.bound === "1") {
    return;
  }
  menu.dataset.bound = "1";

  menu.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });

  bindCopyOpMenuItems(menu, closeTableContextMenu);

  menu.querySelectorAll("[data-table-op]").forEach((item) => {
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute("data-table-op");
      closeTableContextMenu();
      if (op) {
        handleTableOperation(op);
      }
    });
  });

  document.addEventListener("contextmenu", (event: MouseEvent) => {
    if (readonly || editorMode !== "markdown" || !editor) {
      return;
    }
    const target = event.target as HTMLElement | null;
    const cell = target?.closest("td, th");
    const isEditableTableCell =
      !!cell &&
      !!cell.closest("#editor .ProseMirror table") &&
      !cell.closest("[data-html-block], .mermaid-preview, .plantuml-preview");
    if (!isEditableTableCell) {
      closeTableContextMenu();
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    let payload = getSelectedClipboardPayload();
    if (!payload) {
      const pos = editor.view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      if (pos) {
        editor.chain().focus().setTextSelection(pos.pos).run();
      } else {
        editor.chain().focus().run();
      }
    } else if (!editor.isActive("table")) {
      const pos = editor.view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      if (pos) {
        editor.chain().focus().setTextSelection(pos.pos).run();
        payload = null;
      }
    }

    openTableContextMenu(event.clientX, event.clientY, payload);
  });

  if (!document.body.dataset.tableContextMenuBound) {
    document.body.dataset.tableContextMenuBound = "1";
    document.addEventListener("click", () => closeTableContextMenu());
    document.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeTableContextMenu();
      }
    });
    window.addEventListener("resize", () => closeTableContextMenu());
    window.addEventListener("scroll", () => closeTableContextMenu(), true);
  }
}

let pasteHandlerAttached = false;
function attachPasteHandler(): void {
  if (pasteHandlerAttached) {
    return;
  }
  pasteHandlerAttached = true;
  document.addEventListener("paste", (event) => {
    if (
      event.defaultPrevented ||
      readonly ||
      (editorMode !== "markdown" && editorMode !== "raw") ||
      !event.clipboardData
    ) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest?.(UNDO_REDO_EXCLUDE_SELECTOR)) {
      return;
    }

    // クリップボードにテキスト（text/plain や text/html）が含まれている場合、
    // ユーザーは文字を貼り付けようとしている。WebやOffice等からコピーした際、
    // 同時にプレビュー用 image/png が含まれることがあるが、テキストがある場合は通常ペーストへ委譲する。
    const clipboardData = event.clipboardData;
    if (shouldDelegateToTextPaste(clipboardData)) {
      if (editorMode === "markdown" && editor) {
        const plainText = clipboardData.getData("text/plain") ?? "";
        const htmlText = clipboardData.getData("text/html") ?? "";
        const inCodeBlock = editor.isActive("codeBlock");
        const inInlineCode = editor.isActive("code");
        if (
          shouldTriggerSmartTablePaste({
            plainText,
            htmlText,
            inCodeBlock,
            inInlineCode,
            readonly,
            editorMode,
          })
        ) {
          const tableNode = convertSmartPasteToTipTapTable(
            { plainText, htmlText },
            insertTableFormat,
          );
          if (tableNode) {
            event.preventDefault();
            flushPendingVisualUpdate();
            editor.chain().focus().insertContent(tableNode as JSONContent).run();
            postDocUpdate();
            return;
          }
        }
      }
      return;
    }

    const items = clipboardData.items;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) {
          continue;
        }
        event.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result as string;
          const base64 = result.split(",")[1] ?? "";
          vscode.postMessage({
            type: "pasteImage",
            mime: item.type,
            dataBase64: base64,
          });
        };
        reader.readAsDataURL(file);
        return;
      }
    }
  });
}

function checkTableLimitsFromEditor(
  ed: Editor,
  precomputedJson?: JSONContent,
): void {
  const json = precomputedJson ?? ed.getJSON();
  let maxRows = 0;
  let maxCols = 0;
  const visit = (nodes: JSONContent[] | undefined): void => {
    for (const node of nodes ?? []) {
      if (node.type === "table") {
        const rows = node.content?.length ?? 0;
        const firstRow = node.content?.[0];
        const cols =
          firstRow && typeof firstRow === "object" && "content" in firstRow && Array.isArray(firstRow.content)
            ? firstRow.content.length
            : 0;
        maxRows = Math.max(maxRows, rows);
        maxCols = Math.max(maxCols, cols);
      } else if (Array.isArray(node.content)) {
        visit(node.content);
      }
    }
  };
  visit(json.content);
  if (maxRows > 0 || maxCols > 0) {
    vscode.postMessage({
      type: "checkTableLimits",
      rows: maxRows,
      cols: maxCols,
    });
  } else {
    const warningEl = document.getElementById("table-warning");
    if (warningEl && !warningEl.classList.contains("hidden")) {
      warningEl.textContent = "";
      warningEl.classList.add("hidden");
    }
  }
}

function setRawParseBanner(failed: boolean, message?: string): void {
  const el = document.getElementById("raw-parse-banner");
  if (!el) {
    return;
  }
  if (failed) {
    el.textContent =
      message ?? "Raw Markdown parse failed. Save is blocked until fixed.";
    el.classList.remove("hidden");
  } else {
    el.classList.add("hidden");
    el.textContent = "";
  }
}

window.addEventListener("message", (event) => {
  const raw = event.data as unknown;
  if (!raw || typeof raw !== "object" || typeof (raw as { type?: unknown }).type !== "string") {
    return;
  }
  const message = raw as WebviewOutboundMessage;
  switch (message.type) {
    case "init": {
      readonly = message.readonly;
      gfmConvertPending = false;
      document.body.setAttribute("data-readonly", String(readonly));
      if (
        message.tablePipeAlignment === "aligned" ||
        message.tablePipeAlignment === "compact"
      ) {
        tablePipeAlignment = message.tablePipeAlignment;
      }
      latestMarkdownText = message.markdownText ?? "";
      editorMode = message.editorMode ?? "markdown";
      if (typeof message.updateEpoch === "number") {
        updateEpoch = Math.max(updateEpoch, message.updateEpoch);
      }
      if (typeof message.docJson !== "string") {
        break;
      }
      let parsedDoc: TipTapDoc;
      try {
        parsedDoc = JSON.parse(message.docJson) as TipTapDoc;
      } catch {
        break;
      }
      pendingInitialDoc = parsedDoc;

      // ready must not force a second full init if already initialized —
      // apply content refresh instead of destroying a live editing session.
      if (isEditorInitialized && editor) {
        applyExternalDoc(parsedDoc);
        syncRawTextFromHost(latestMarkdownText, false);
        setModeUi(editorMode);
        break;
      }
      if (editorMode === "markdown" || editorMode === "preview") {
        initEditor(parsedDoc);
      }
      syncRawTextFromHost(latestMarkdownText, true);
      // Ensure UI matches Host mode after init (DEFAULT may be raw before first paint).
      if (!isEditorInitialized || editorMode === "raw") {
        setModeUi(editorMode);
      }
      scheduleCursorStatusUpdate(true);
      renderOutline(true);
      break;
    }
    case "docUpdated": {
      latestMarkdownText = message.markdownText ?? latestMarkdownText;
      if (typeof message.updateEpoch === "number") {
        updateEpoch = Math.max(updateEpoch, message.updateEpoch);
      }
      if (typeof message.docJson !== "string") {
        // Markdown-originated sync (TC-067): markdownText only.
        if (
          editorMode === "raw" &&
          awaitingRawModeSync &&
          !rawEditedSinceModeSwitch
        ) {
          syncRawTextFromHost(latestMarkdownText, true);
          awaitingRawModeSync = false;
        } else {
          syncRawTextFromHost(latestMarkdownText, false);
        }
        scheduleCursorStatusUpdate();
        renderOutline();
        break;
      }
      let nextDoc: TipTapDoc;
      try {
        nextDoc = JSON.parse(message.docJson) as TipTapDoc;
      } catch {
        break;
      }
      pendingInitialDoc = nextDoc;
      awaitingRawModeSync = false;
      if (message.isUndoRedo) {
        resetUndoTrackingState();
      }
      const skipRawEcho =
        message.origin === "raw" && editorMode === "raw" && !message.isUndoRedo;
      if (isEditorInitialized && editor) {
        if (editorMode === "preview") {
          applyPreviewTipTap();
        }
        // Host-initiated full doc (table convert, Raw parse, revert, undo/redo).
        gfmConvertPending = false;
        if (!skipRawEcho) {
          syncRawTextFromHost(latestMarkdownText, true, message.selection?.raw);
        }
        applyExternalDoc(nextDoc, {
          force: true,
          selection: message.selection,
          isUndoRedo: !!message.isUndoRedo,
        });
      } else {
        gfmConvertPending = false;
        if (!skipRawEcho) {
          syncRawTextFromHost(latestMarkdownText, true, message.selection?.raw);
        }
        if (editorMode === "preview") {
          ensureTipTapInitialized();
          applyPreviewTipTap();
        }
      }
      scheduleCursorStatusUpdate();
      renderOutline();
      break;
    }
    case "previewMarpHtml":
      if (editorMode === "preview" && typeof message.html === "string") {
        applyPreviewMarpHtml(message.html);
      }
      break;
    case "convertToGfmCancelled":
      gfmConvertPending = false;
      if (editor) {
        editor.setEditable(!readonly && editorMode === "markdown", false);
      }
      break;
    case "modeChanged":
      if (typeof message.updateEpoch === "number") {
        updateEpoch = Math.max(updateEpoch, message.updateEpoch);
      }
      if (
        message.editorMode === "preview" ||
        message.editorMode === "markdown" ||
        message.editorMode === "raw"
      ) {
        applyMode(message.editorMode, false);
      }
      break;
    case "rawParseFailed":
      if (message.failed) {
        lastSyncedRawText = "";
      }
      setRawParseBanner(!!message.failed, message.message);
      break;
    case "readonlyChanged":
      readonly = message.readonly;
      if (readonly) {
        gfmConvertPending = false;
      }
      document.body.setAttribute("data-readonly", String(readonly));
      setModeUi(editorMode);
      break;
    case "openFind":
      updateFindWidgetAdapter(editorMode);
      getFindWidget().open({
        showReplace: !!message.showReplace,
        initialQuery: getSelectedText(),
      });
      break;
    case "requestCopy":
      void copySelectionToClipboard(!!message.plainTextOnly);
      break;
    case "flushBeforeSave":
      flushActiveEditorEdits(true);
      if (typeof message.requestId === "string") {
        vscode.postMessage({
          type: "flushComplete",
          requestId: message.requestId,
        });
      }
      break;
    case "tableLimitWarning": {
      const el = document.getElementById("table-warning");
      if (el) {
        if (message.exceeded) {
          el.textContent = message.message ?? "Table size warning";
          el.classList.remove("hidden");
        } else {
          el.classList.add("hidden");
        }
      }
      break;
    }
    case "imageInserted":
      if (!readonly && editorMode === "markdown") {
        ensureTipTapInitialized();
        if (editor) {
          flushPendingVisualUpdate();
          const displaySrc =
            typeof message.displaySrc === "string" && message.displaySrc.length > 0
              ? message.displaySrc
              : message.relativePath;
          editor
            .chain()
            .focus()
            .setImage({
              src: displaySrc,
              alt: message.relativePath,
              originalSrc: message.relativePath,
            } as Parameters<typeof editor.commands.setImage>[0] & {
              originalSrc?: string;
            })
            .run();
          postDocUpdate();
        }
      } else if (!readonly && editorMode === "raw") {
        const raw = getRawEditor();
        if (
          raw &&
          typeof message.relativePath === "string" &&
          message.relativePath.length > 0
        ) {
          const val = raw.value;
          const start =
            typeof raw.selectionStart === "number" ? raw.selectionStart : val.length;
          const end =
            typeof raw.selectionEnd === "number" ? raw.selectionEnd : start;
          const snippet = `![](${message.relativePath})`;
          const updatedText = val.slice(0, start) + snippet + val.slice(end);
          const nextCursor = start + snippet.length;
          applyRawTextChange(updatedText, nextCursor, nextCursor);
          raw.focus();
        }
      }
      break;
    case "themeUpdated":
      if (
        message.kind === "light" ||
        message.kind === "dark" ||
        message.kind === "highContrast"
      ) {
        handleThemeUpdated(message.kind);
      }
      break;
    case "previewTypographyUpdated":
      applyPreviewTypography({
        fontFamily: message.fontFamily,
        fontSize: message.fontSize,
        lineHeight: message.lineHeight,
      });
      break;
    case "tablePipeAlignmentUpdated":
      if (message.alignment === "aligned" || message.alignment === "compact") {
        setLocalTablePipeAlignment(message.alignment, { notifyHost: false });
      }
      break;
    case "plantUmlRendered": {
      if (typeof message.id === "string") {
        const cb = plantUmlCallbacks.get(message.id);
        if (cb) {
          cb(message.svg ?? "", !!message.available);
        }
      }
      break;
    }
    case "testDiagnosticRequest": {
      const requestId = typeof message.requestId === "string" ? message.requestId : "";
      const deadline = Date.now() + 6000;
      const sendSnapshot = (): void => {
        const blocks = Array.from(document.querySelectorAll("#editor .mermaid-block"));
        const allBlocksSettled = blocks.every(
          (block) =>
            !!block.querySelector(".mermaid-preview svg") ||
            !!block.querySelector(".mermaid-error"),
        );
        const readyToReply =
          (isEditorInitialized || editorMode === "raw") &&
          (blocks.length === 0 || allBlocksSettled);
        if (!readyToReply && Date.now() < deadline) {
          setTimeout(sendSnapshot, 50);
          return;
        }
        const cspMeta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
        vscode.postMessage({
          type: "testDiagnosticResponse",
          requestId,
          readyReceived: true,
          hasProseMirror: !!document.querySelector("#editor .ProseMirror"),
          editorText: document.getElementById("editor")?.textContent ?? "",
          mermaidSvgCount: document.querySelectorAll(".mermaid-preview svg").length,
          mermaidErrors: Array.from(document.querySelectorAll(".mermaid-error")).map(
            (el) => el.textContent ?? "",
          ),
          csp: cspMeta?.getAttribute("content") ?? "",
        });
      };
      sendSnapshot();
      break;
    }
  }
});

attachCommonHandlers();
attachClipboardShortcuts();
attachFindWidgetShortcuts();
attachTablePipeAlignmentShortcut();
attachHeadingShiftShortcuts();
attachUndoRedoShortcuts();

vscode.postMessage({ type: "ready" });
