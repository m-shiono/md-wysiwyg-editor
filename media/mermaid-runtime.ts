import type mermaid from 'mermaid';
import {
  buildMermaidThemeConfig,
  MERMAID_DENSITY_FONT_SIZE,
  registerMermaidThemeRuntime,
  type MermaidThemeConfig,
} from '../src/utils/mermaid-theme';
import {
  buildPreviewTypographyCssText,
  PREVIEW_TYPOGRAPHY_STYLE_ID,
  resolvePreviewTypography,
  type PreviewTypographyConfig,
} from '../src/utils/preview-typography';
import { sanitizeCss } from '../src/utils/sanitize';

type MermaidApi = typeof mermaid;

const MERMAID_MEASURE_FONT_STYLE_ID = 'mermaid-density-measure-font';

const MERMAID_THEME_RERENDER_DEBOUNCE_MS = 300;

export const mermaidTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const mermaidRerenderCallbacks = new Set<() => void>();

export const mermaidFitCallbacks = new Set<() => void>();

let mermaidThemeRerenderTimer: ReturnType<typeof setTimeout> | undefined;

export const plantUmlTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** ELK ローダは初回 layout:elk 要求時のみ動的 import（AD-007）。 */
let elkLayoutRegisterPromise: Promise<void> | undefined;

export function getOrCreateNonceStyle(id: string): HTMLStyleElement {
  let styleEl = document.getElementById(id) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = id;
    const nonce = document.body?.getAttribute('data-csp-nonce') ?? '';
    if (nonce) {
      styleEl.setAttribute('nonce', nonce);
    }
    document.head.appendChild(styleEl);
  }
  return styleEl;
}

export /** Update `#md-preview-typography` textContent with CSP nonce; never set inline style attrs. */
function applyPreviewTypography(config: PreviewTypographyConfig): void {
  const safe = resolvePreviewTypography(config);
  const styleEl = getOrCreateNonceStyle(PREVIEW_TYPOGRAPHY_STYLE_ID);
  styleEl.textContent = buildPreviewTypographyCssText(safe);
}

export /**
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
  ].join('\n');
}

function sourceRequestsElkLayout(source: string): boolean {
  return /(?:^|[\s,{])layout\s*:\s*['"]?elk\b/i.test(source) || /flowchart-elk/i.test(source);
}

export let mermaidInstance: MermaidApi | undefined;

let mermaidLoadPromise: Promise<MermaidApi> | undefined;

export let latestMermaidThemeConfig: MermaidThemeConfig = buildMermaidThemeConfig('dark');

/**
 * Global sequential queue for mermaid.render calls.
 * Mermaid's render() is not concurrent-safe; concurrent calls mutate shared internal
 * DOM elements (#d...) and trigger race conditions / syntax errors.
 */
let mermaidRenderQueue: Promise<void> = Promise.resolve();

export function queueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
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

export function applyMermaidThemeToInstance(mermaid: MermaidApi, config: MermaidThemeConfig): void {
  try {
    mermaid.initialize({
      startOnLoad: false,
      theme: config.theme as any,
      themeVariables: config.themeVariables,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      // Default-like hug→wrap (stock Mermaid defaults; explicit for contract)
      flowchart: {
        wrappingWidth: config.flowchart.wrappingWidth,
        padding: config.flowchart.padding,
        htmlLabels: true,
      },
    });
  } catch (err) {
    console.error('Mermaid initialization failed:', err);
  }
}

export async function getMermaid(): Promise<MermaidApi> {
  if (mermaidInstance) {
    return mermaidInstance;
  }
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = (async () => {
      try {
        const chunkUri = document.body?.getAttribute('data-mermaid-chunk-uri');
        const mod = chunkUri
          ? await import(/* webpackIgnore: true */ chunkUri)
          : await import('mermaid');
        const m = (mod as { default?: MermaidApi }).default ?? (mod as MermaidApi);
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

export async function ensureElkLayoutRegistered(source: string): Promise<void> {
  if (!sourceRequestsElkLayout(source)) {
    return;
  }
  if (!elkLayoutRegisterPromise) {
    elkLayoutRegisterPromise = (async () => {
      try {
        // Host 注入 URI を優先（classic script の相対 import 解決を避ける）。
        // パッケージ名の dynamic import はソース契約（TC-014）と非 Webview フォールバック用。
        const chunkUri = document.body?.getAttribute('data-elk-chunk-uri');
        const elkModule = chunkUri
          ? await import(/* webpackIgnore: true */ chunkUri)
          : await import('@mermaid-js/layout-elk');
        const elkLayouts = (elkModule as { default?: unknown }).default ?? elkModule;
        const m = await getMermaid();
        m.registerLayoutLoaders(elkLayouts as Parameters<typeof m.registerLayoutLoaders>[0]);
      } catch (err) {
        // 再試行可能にするため失敗時は Promise を破棄（図単位エラーは呼び出し側）
        elkLayoutRegisterPromise = undefined;
        throw err;
      }
    })();
  }
  await elkLayoutRegisterPromise;
}

export /**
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
      return '';
    },
  );

  const styleEl = getOrCreateNonceStyle(`mermaid-presentation-${viewId}`);

  // Scope reinjected rules under .mermaid-preview; preserve @keyframes blocks verbatim
  const scopeMermaidCss = (css: string): string => {
    let out = '';
    let i = 0;
    const len = css.length;
    let depth = 0;
    let keyframesDepth = -1;
    let prelude = '';

    const splitCssSelectors = (selectorList: string): string[] => {
      const parts: string[] = [];
      let start = 0;
      let parenDepth = 0;
      let bracketDepth = 0;
      let quote: string | null = null;
      for (let k = 0; k < selectorList.length; k++) {
        const c = selectorList[k];
        if (quote !== null) {
          if (c === '\\') {
            k++;
          } else if (c === quote) {
            quote = null;
          }
          continue;
        }
        if (c === '"' || c === "'") {
          quote = c;
        } else if (c === '(') {
          parenDepth++;
        } else if (c === ')' && parenDepth > 0) {
          parenDepth--;
        } else if (c === '[') {
          bracketDepth++;
        } else if (c === ']' && bracketDepth > 0) {
          bracketDepth--;
        } else if (c === ',' && parenDepth === 0 && bracketDepth === 0) {
          parts.push(selectorList.slice(start, k));
          start = k + 1;
        }
      }
      parts.push(selectorList.slice(start));
      return parts;
    };

    const flushPrelude = (): void => {
      const trimmed = prelude.trim();
      if (!trimmed || trimmed.startsWith('@') || keyframesDepth >= 0) {
        out += prelude;
      } else {
        const leadingWs = /^\s*/.exec(prelude)?.[0] ?? '';
        const trailingWs = /\s*$/.exec(prelude)?.[0] ?? '';
        const scoped = splitCssSelectors(trimmed)
          .map((sel) => {
            const s = sel.trim();
            if (!s || s.startsWith('.mermaid-preview')) {
              return s;
            }
            return `.mermaid-preview ${s}`;
          })
          .join(', ');
        out += `${leadingWs}${scoped}${trailingWs}`;
      }
      prelude = '';
    };

    while (i < len) {
      const ch = css[i];
      // Preserve CSS comments verbatim
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        const slice = end >= 0 ? css.slice(i, end + 2) : css.slice(i);
        if (keyframesDepth >= 0 || (depth > 0 && prelude.length === 0)) {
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
          if (css[j] === '\\') {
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
      if (ch === '{') {
        const trimmedPrelude = prelude.trim();
        const isKeyframes = /^@(?:-webkit-)?keyframes\b/i.test(trimmedPrelude);
        flushPrelude();
        out += '{';
        if (isKeyframes && keyframesDepth < 0) {
          keyframesDepth = depth;
        }
        depth++;
        i++;
        continue;
      }
      if (ch === '}') {
        out += prelude + '}';
        prelude = '';
        if (depth > 0) {
          depth--;
        }
        if (keyframesDepth >= 0 && depth <= keyframesDepth) {
          keyframesDepth = -1;
        }
        i++;
        continue;
      }
      if (ch === ';' && keyframesDepth < 0) {
        // Flush declarations (or @import/@charset) verbatim without selector scoping
        out += prelude + ';';
        prelude = '';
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
    '.mermaid-preview .edgePath .path, .mermaid-preview .edgePaths .path, .mermaid-preview .flowchart-link, .mermaid-preview path.flowchart-link { fill: none; }';
  styleEl.textContent = [...scopedChunks, safetyNet].join('\n');

  return svgWithoutStyles;
}

ensureMermaidMeasureFontCss();

export function scheduleMermaidThemeRerender(): void {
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
