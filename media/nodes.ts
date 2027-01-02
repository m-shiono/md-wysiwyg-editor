import { Extension, Node as TipTapNode } from '@tiptap/core';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import DOMPurify from 'dompurify';
import katex from 'katex';
import { common, createLowlight } from 'lowlight';
import { sanitizeMermaidSvg } from '../src/utils/mermaid-sanitize';
import { buildMermaidRenderSource } from '../src/utils/mermaid-theme';
import { escapeHtml } from '../src/utils/sanitize';
import { createHtmlTableView, type FindHighlight } from './html-table-view';
import {
  applyMermaidPresentationStyle,
  ensureElkLayoutRegistered,
  ensureMermaidMeasureFontCss,
  getMermaid,
  mermaidFitCallbacks,
  mermaidRerenderCallbacks,
  mermaidTimers,
  plantUmlTimers,
  queueMermaidRender,
} from './mermaid-runtime';
import { ensureTitleVisible, sanitizePlantUmlSvg } from './mermaid-title';
import {
  applyViewportZoom,
  attachMermaidViewportPan,
  clampMermaidViewportScale,
  createMermaidViewportToolbar,
  fitToViewport,
  getClampedPanOffsets,
  MERMAID_VIEWPORT_ZOOM_STEP,
} from './mermaid-viewport';
import { session, vscode } from './webview-context';

const MERMAID_DEBOUNCE_MS = 300;

export const plantUmlCallbacks = new Map<string, (svg: string, available: boolean) => void>();

const lowlight = createLowlight(common);

export interface TipTapDoc {
  type: string;
  content?: unknown[];
  attrs?: Record<string, unknown>;
  text?: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
}

export function encodeRawForHost(text: string): string {
  return session.rawLineEnding === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

export const HtmlTableExtension = Extension.create({
  name: 'htmlTable',
  addGlobalAttributes() {
    return [
      {
        types: ['table'],
        attributes: {
          tableFormat: { default: 'gfm' },
          html: { default: null },
          gfmSourceMarkdown: { default: null },
          gfmContentFingerprint: { default: null },
        },
      },
      {
        types: ['tableCell', 'tableHeader'],
        attributes: {
          textAlign: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const dataAlign = element.getAttribute('data-align') || element.getAttribute('align');
              if (dataAlign === 'left' || dataAlign === 'center' || dataAlign === 'right') {
                return dataAlign;
              }
              const styleAlign = element.style?.textAlign;
              if (styleAlign === 'left' || styleAlign === 'center' || styleAlign === 'right') {
                return styleAlign;
              }
              return null;
            },
            renderHTML: (attributes: Record<string, unknown>) => {
              const align = attributes.textAlign;
              if (align === 'left' || align === 'center' || align === 'right') {
                return { 'data-align': align, align };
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
      'Alt-ArrowUp': () => {
        if (
          session.readonly ||
          session.editorMode !== 'markdown' ||
          !this.editor.isActive('table')
        ) {
          return false;
        }
        session.runTableOperation('moveRowUp');
        return true;
      },
      'Alt-ArrowDown': () => {
        if (
          session.readonly ||
          session.editorMode !== 'markdown' ||
          !this.editor.isActive('table')
        ) {
          return false;
        }
        session.runTableOperation('moveRowDown');
        return true;
      },
      'Alt-ArrowLeft': () => {
        if (
          session.readonly ||
          session.editorMode !== 'markdown' ||
          !this.editor.isActive('table')
        ) {
          return false;
        }
        session.runTableOperation('moveColumnLeft');
        return true;
      },
      'Alt-ArrowRight': () => {
        if (
          session.readonly ||
          session.editorMode !== 'markdown' ||
          !this.editor.isActive('table')
        ) {
          return false;
        }
        session.runTableOperation('moveColumnRight');
        return true;
      },
      'Shift-Alt-ArrowDown': () => {
        if (
          session.readonly ||
          session.editorMode !== 'markdown' ||
          !this.editor.isActive('table')
        ) {
          return false;
        }
        session.runTableOperation('duplicateRow');
        return true;
      },
    };
  },
});

export function extractEditableText(el: HTMLElement): string {
  let result = '';
  el.childNodes.forEach((child, idx) => {
    if (child.nodeType === Node.TEXT_NODE) {
      result += child.textContent ?? '';
    } else if (child instanceof HTMLElement) {
      const tag = child.tagName.toUpperCase();
      if (tag === 'BR') {
        result += '\n';
      } else if (tag === 'DIV' || tag === 'P') {
        if (idx > 0 && !result.endsWith('\n')) {
          result += '\n';
        }
        result += extractEditableText(child);
      } else {
        result += extractEditableText(child);
      }
    }
  });
  return result;
}

export const FrontmatterNode = TipTapNode.create({
  name: 'frontmatter',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      text: { default: '' },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-frontmatter-block="true"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      {
        'data-frontmatter-block': 'true',
        class: 'frontmatter-block',
      },
      ['pre', {}, ['code', { class: 'frontmatter-yaml' }, HTMLAttributes.text as string]],
    ];
  },
  addNodeView() {
    return ({ node, getPos, editor: tiptapEditor }) => {
      const dom = document.createElement('div');
      dom.className = 'frontmatter-block';
      dom.setAttribute('data-frontmatter-block', 'true');

      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.className = 'frontmatter-yaml';
      code.setAttribute('spellcheck', 'false');
      code.textContent = (node.attrs.text as string) ?? '';
      pre.appendChild(code);
      dom.appendChild(pre);

      let isFmComposing = false;
      let fmInputTimer: ReturnType<typeof setTimeout> | undefined;
      let lastNodeText = (node.attrs.text as string) ?? '';

      const syncAttrs = () => {
        if (session.readonly || session.editorMode !== 'markdown') {
          return;
        }
        if (fmInputTimer) {
          clearTimeout(fmInputTimer);
          fmInputTimer = undefined;
        }
        const next = extractEditableText(code);
        const pos = getPos();
        if (typeof pos !== 'number') {
          return;
        }
        const currentText =
          (tiptapEditor.state.doc.nodeAt(pos)?.attrs?.text as string | undefined) ?? '';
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
        const editable = !session.readonly && session.editorMode === 'markdown';
        code.contentEditable = editable ? 'true' : 'false';
      };
      refreshEditable();

      code.addEventListener('keydown', (event: KeyboardEvent) => {
        if (session.readonly || session.editorMode !== 'markdown') {
          return;
        }
        if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            if (!code.contains(range.commonAncestorContainer)) {
              return;
            }
            range.deleteContents();
            const nl = document.createTextNode('\n');
            range.insertNode(nl);
            range.setStartAfter(nl);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          code.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });

      code.addEventListener('compositionstart', () => {
        isFmComposing = true;
        code.dataset.composing = '1';
      });
      code.addEventListener('compositionend', () => {
        isFmComposing = false;
        delete code.dataset.composing;
        session.nextVisualInputMeta = { kind: 'compositionConfirm', timestamp: Date.now() };
        syncAttrs();
      });
      code.addEventListener('input', () => {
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
      code.addEventListener('blur', syncAttrs);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'frontmatter') {
            return false;
          }
          const text = (updatedNode.attrs.text as string) ?? '';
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

export /** Syntax the editor cannot model, edited as text and saved exactly as written. */
const RawMarkdownNode = TipTapNode.create({
  name: 'rawMarkdown',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  parseHTML() {
    // Above CodeBlock, which also claims <pre>.
    return [{ tag: 'pre[data-raw-markdown]', preserveWhitespace: 'full', priority: 1000 }];
  },
  renderHTML() {
    return ['pre', { 'data-raw-markdown': 'true', class: 'raw-markdown-block' }, ['code', 0]];
  },
});

const HTML_BLOCK_SANITIZE_CONFIG = {
  FORBID_TAGS: ['form', 'input', 'textarea', 'button', 'select', 'option'],
};

export const HtmlBlockNode = TipTapNode.create({
  name: 'htmlBlock',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      html: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-html') ?? '',
      },
      /** Webview URIs of the images in a table's source, set by the Host. */
      imageUris: {
        default: null,
        rendered: false,
        parseHTML: (element: HTMLElement) =>
          parseImageUris(element.getAttribute('data-image-uris')),
      },
      source: {
        default: null,
        rendered: false,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-source'),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-html-block]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    // data-source keeps the saved text through copy and paste inside the editor.
    const source = node.attrs.source as string | null;
    return [
      'div',
      {
        'data-html-block': 'true',
        'data-html': HTMLAttributes.html as string,
        ...(source !== null ? { 'data-source': source } : {}),
        ...(node.attrs.imageUris
          ? { 'data-image-uris': JSON.stringify(node.attrs.imageUris) }
          : {}),
      },
    ];
  },
  addNodeView() {
    return ({ node, getPos, editor, decorations }) => {
      const dom = document.createElement('div');
      dom.setAttribute('data-html-block', 'true');
      const source = node.attrs.source as string | null;
      if (source === null || !/<table[\s/>]/i.test(source)) {
        dom.innerHTML = DOMPurify.sanitize(
          (node.attrs.html as string) ?? '',
          HTML_BLOCK_SANITIZE_CONFIG,
        );
        return {
          dom,
          ignoreMutation: () => true,
          stopEvent: () => false,
        };
      }

      const view = createHtmlTableView(
        dom,
        source,
        (node.attrs.imageUris as Record<string, string> | null) ?? {},
        {
          isEditable: () => !session.readonly && session.editorMode === 'markdown',
          commit: (next) => {
            const pos = getPos();
            const current = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null;
            if (typeof pos !== 'number' || !current) {
              return;
            }
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, source: next }),
            );
          },
        },
      );
      view.update(source, findHighlights(decorations));

      return {
        dom,
        update(updatedNode, updatedDecorations) {
          const next = updatedNode.attrs.source as string | null;
          if (updatedNode.type.name !== 'htmlBlock' || next === null) {
            return false;
          }
          view.update(next, findHighlights(updatedDecorations));
          return true;
        },
        // Keys and clicks in the text, part buttons and inputs belong to the view.
        stopEvent: (event: Event) =>
          event.target instanceof Element &&
          event.target.closest('.html-table-text, .html-table-part') !== null,
        ignoreMutation: () => true,
      };
    };
  },
});

/** Clipboard data is untrusted: keep string values only. */
function parseImageUris(json: string | null): Record<string, string> | null {
  try {
    const value: unknown = JSON.parse(json ?? 'null');
    if (typeof value !== 'object' || value === null) {
      return null;
    }
    return Object.fromEntries(
      Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
  } catch {
    return null;
  }
}

function findHighlights(decorations: readonly { spec: unknown }[]): FindHighlight[] {
  return decorations.flatMap(
    (decoration) =>
      (decoration.spec as { tableHighlights?: FindHighlight[] } | undefined)?.tableHighlights ?? [],
  );
}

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
  const dom = document.createElement('div');
  dom.classList.add(options.blockClass);
  dom.setAttribute(options.dataAttr, 'true');

  const preview = document.createElement('div');
  preview.classList.add(options.previewClass);
  preview.setAttribute('contenteditable', 'false');
  dom.appendChild(preview);

  const pre = document.createElement('pre');
  pre.classList.add(options.sourceClass);
  const code = document.createElement('code');
  code.classList.add(`language-${options.language}`);
  pre.appendChild(code);
  dom.appendChild(pre);

  let lastSource = options.initialSource;
  options.renderPreview(lastSource, preview);

  return {
    dom,
    contentDOM: code,
    update: (updatedNode: {
      type: { name: string };
      attrs: Record<string, unknown>;
      textContent: string;
    }) => {
      if (updatedNode.type.name !== 'codeBlock') {
        return false;
      }
      const lang = ((updatedNode.attrs.language as string) ?? '').toLowerCase();
      if (!options.matchesLanguage(lang)) {
        return false;
      }
      if (updatedNode.textContent !== lastSource) {
        lastSource = updatedNode.textContent;
        options.renderPreview(lastSource, preview);
      }
      return true;
    },
    ignoreMutation: (mutation: MutationRecord | { type: 'selection'; target: Node }) => {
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
    value.includes('\\') ||
    /(?:expression\s*\(|javascript\s*:|(?:-webkit-)?image-set\s*\(|src\s*\()/i.test(value)
  ) {
    return false;
  }
  const urlHeadRe = /url\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = urlHeadRe.exec(value)) !== null) {
    const start = m.index + m[0].length;
    const closeIdx = value.indexOf(')', start);
    if (closeIdx === -1) {
      return false;
    }
    const inner = value.slice(start, closeIdx);
    if (inner.includes('(')) {
      return false;
    }
    const cleaned = inner
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .trim();
    if (!cleaned.startsWith('#')) {
      return false;
    }
    urlHeadRe.lastIndex = closeIdx + 1;
  }
  return true;
}

function renderSanitizedWithCssomStyles(target: HTMLElement, sanitizedHtml: string): void {
  const template = document.createElement('template');
  template.innerHTML = sanitizedHtml;
  const pendingStyles: Array<{ el: HTMLElement | SVGElement; cssText: string }> = [];
  template.content.querySelectorAll('[style]').forEach((node) => {
    const cssText = node.getAttribute('style') ?? '';
    node.removeAttribute('style');
    if (cssText) {
      pendingStyles.push({ el: node as HTMLElement | SVGElement, cssText });
    }
  });
  target.textContent = '';
  target.appendChild(template.content);
  for (const { el, cssText } of pendingStyles) {
    for (const decl of cssText.split(';')) {
      const colonIdx = decl.indexOf(':');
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
        propLower === 'behavior' ||
        propLower === '-moz-binding'
      ) {
        continue;
      }
      const importantMatch = /!\s*important\s*$/i.exec(rawVal);
      const val = importantMatch ? rawVal.slice(0, importantMatch.index).trim() : rawVal;
      const priority = importantMatch ? 'important' : '';
      if (val && isSafeCssDeclarationValue(val)) {
        el.style?.setProperty(prop, val, priority);
      }
    }
  }
}

export /**
 * CodeBlock with Mermaid NodeView so fence source stays a TipTap node and
 * ordinary text edits do not wipe the diagram via lossy HTML round-trip.
 */
const MermaidAwareCodeBlock = CodeBlockLowlight.extend({
  addNodeView() {
    return ({ node }) => {
      const language = ((node.attrs.language as string) ?? '').toLowerCase();
      if (language === 'math' || language === 'latex') {
        return createCodeBlockPreviewNodeView({
          blockClass: 'math-block',
          dataAttr: 'data-math-node',
          previewClass: 'math-preview',
          sourceClass: 'math-source',
          language,
          matchesLanguage: (lang) => lang === 'math' || lang === 'latex',
          initialSource: node.textContent,
          renderPreview: (source, preview) => {
            if (!source.trim()) {
              preview.innerHTML = '';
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

      if (language === 'plantuml') {
        const viewId = `plantuml-nv-${Math.random().toString(36).slice(2, 10)}`;
        let plantUmlReqSeq = 0;
        let latestPlantUmlReqId = '';
        let previewRef: HTMLElement | null = null;

        plantUmlCallbacks.set(viewId, (svg, available) => {
          if (!previewRef) {
            return;
          }
          if (!available) {
            previewRef.style.display = 'none';
            previewRef.innerHTML = '';
            return;
          }
          previewRef.style.display = '';
          if (svg) {
            renderSanitizedWithCssomStyles(previewRef, sanitizePlantUmlSvg(svg));
          } else {
            previewRef.innerHTML = '<div class="plantuml-error">PlantUML render error</div>';
          }
        });

        return createCodeBlockPreviewNodeView({
          blockClass: 'plantuml-block',
          dataAttr: 'data-plantuml-node',
          previewClass: 'plantuml-preview',
          sourceClass: 'plantuml-source',
          language: 'plantuml',
          matchesLanguage: (lang) => lang === 'plantuml',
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
                  latestPlantUmlReqId = '';
                  preview.style.display = 'none';
                  preview.innerHTML = '';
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
                  type: 'renderPlantUml',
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
              latestPlantUmlReqId = '';
            }
            plantUmlCallbacks.delete(viewId);
          },
        });
      }

      if (language !== 'mermaid') {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        if (language) {
          code.classList.add(`language-${language}`);
        }
        pre.appendChild(code);
        return { dom: pre, contentDOM: code };
      }

      const dom = document.createElement('div');
      dom.classList.add('mermaid-block');
      dom.setAttribute('data-mermaid-node', 'true');

      const { toolbar, zoomInBtn, zoomOutBtn, fitBtn } = createMermaidViewportToolbar();
      dom.appendChild(toolbar);

      const viewport = document.createElement('div');
      viewport.classList.add('mermaid-viewport');
      viewport.setAttribute('contenteditable', 'false');

      const canvas = document.createElement('div');
      canvas.classList.add('mermaid-viewport-canvas');

      const preview = document.createElement('div');
      preview.classList.add('mermaid-preview');
      canvas.appendChild(preview);
      viewport.appendChild(canvas);
      dom.appendChild(viewport);

      const pre = document.createElement('pre');
      pre.classList.add('mermaid-source');
      const code = document.createElement('code');
      code.classList.add('language-mermaid');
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
        toolbar.setAttribute('aria-hidden', enabled ? 'false' : 'true');
        zoomInBtn.disabled = !enabled;
        zoomOutBtn.disabled = !enabled;
        fitBtn.disabled = !enabled;
        if (!enabled) {
          // mermaid-error path — hide/disable viewport chrome (TC-017)
          viewport.setAttribute('aria-hidden', 'true');
        } else {
          viewport.removeAttribute('aria-hidden');
        }
      };

      let destroyed = false;
      const fit = (): void => {
        if (destroyed) {
          return;
        }
        if (viewport.clientWidth > 16 && viewport.clientHeight > 16) {
          const svgEl = preview.querySelector('svg');
          if (svgEl) {
            ensureTitleVisible(svgEl as SVGSVGElement);
          }
          panX = 0;
          panY = 0;
          viewportScale = fitToViewport(viewport, canvas, preview);
        }
      };

      const resizeObserver =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver((entries) => {
              for (const entry of entries) {
                if (entry.contentRect.width > 16 && entry.contentRect.height > 16) {
                  if (!userInteracted) {
                    fit();
                  }
                }
              }
            })
          : undefined;
      resizeObserver?.observe(viewport);

      const applyScale = (next: number, isZoomAction: boolean = false): void => {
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

      zoomInBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        zoomIn();
      });
      zoomOutBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        zoomOut();
      });
      fitBtn.addEventListener('click', (event) => {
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
                preview.innerHTML = '';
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

              const { svg: renderedSvg } = await queueMermaidRender(async () => {
                if (destroyed || thisSeq !== renderSeq) {
                  throw new Error('__MERMAID_RENDER_SUPERSEDED__');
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
              });

              if (destroyed || thisSeq !== renderSeq) {
                return;
              }

              const svg = applyMermaidPresentationStyle(viewId, renderedSvg);
              preview.innerHTML = sanitizeMermaidSvg(svg);
              const svgEl = preview.querySelector('svg');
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
              if (destroyed || String(err).includes('__MERMAID_RENDER_SUPERSEDED__')) {
                return;
              }
              preview.innerHTML = `<div class="mermaid-error">${escapeHtml(String(err))}</div>`;
              // mermaid-error → mermaid-viewport UI disabled / aria-hidden (TC-017)
              setViewportUiEnabled(false);
              panX = 0;
              panY = 0;
              applyViewportZoom(canvas, 1);
              viewportScale = 1;
              vscode.postMessage({ type: 'mermaidError', error: String(err) });
            }
          }, MERMAID_DEBOUNCE_MS),
        );
      };

      let lastSource = node.textContent;
      const rerenderFromDom = (): void => {
        lastSource = code.textContent ?? '';
        renderPreview(lastSource);
      };
      const onSourceInput = rerenderFromDom;
      code.addEventListener('input', onSourceInput);

      mermaidRerenderCallbacks.add(rerenderFromDom);
      mermaidFitCallbacks.add(fit);
      renderPreview(node.textContent);

      return {
        dom,
        contentDOM: code,
        update: (updatedNode) => {
          if (updatedNode.type.name !== 'codeBlock') {
            return false;
          }
          if (((updatedNode.attrs.language as string) ?? '').toLowerCase() !== 'mermaid') {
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
          code.removeEventListener('input', onSourceInput);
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
