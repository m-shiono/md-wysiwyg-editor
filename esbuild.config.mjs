import * as esbuild from 'esbuild';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes('--watch');
const sourcemap = process.env.SOURCEMAP !== '0';

const extensionConfig = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  sourcemap,
  minify: true,
  target: 'node22',
  logLevel: 'info',
};

/** Rewrite dynamic import('mermaid') → relative ESM chunk. */
const mermaidExternalPlugin = {
  name: 'mermaid-external-chunk',
  setup(build) {
    build.onResolve({ filter: /^@mermaid-js\/layout-elk$/ }, () => ({
      path: './mermaid-layout-elk.js',
      external: true,
    }));
    build.onResolve({ filter: /^mermaid$/ }, () => ({
      path: './mermaid-chunk.js',
      external: true,
    }));
  },
};

const mediaConfig = {
  entryPoints: ['media/editor.ts'],
  bundle: true,
  outfile: 'media/editor.js',
  format: 'iife',
  platform: 'browser',
  sourcemap,
  minify: true,
  target: 'es2020',
  logLevel: 'info',
  plugins: [mermaidExternalPlugin],
};

/** Lazy-loaded ELK layout chunk — kept out of initial editor.js (AD-007). */
const mermaidElkChunkConfig = {
  entryPoints: ['media/mermaid-layout-elk-entry.ts'],
  bundle: true,
  outfile: 'media/mermaid-layout-elk.js',
  format: 'esm',
  platform: 'browser',
  sourcemap,
  minify: true,
  target: 'es2020',
  logLevel: 'info',
};

/**
 * Redirect mermaid's internally bundled ELK chunk to the lazy-loaded
 * ./mermaid-layout-elk.js chunk instead of bundling elkjs twice inside
 * mermaid-chunk.js (~1.49 MB saved; AD-007). Mermaid 12 defaults to layout: "elk"
 * globally (and for state diagrams), so delegating on demand preserves rendering
 * for plain flowcharts as well as explicit opt-in diagrams.
 */
const mermaidStripDuplicateElkPlugin = {
  name: 'mermaid-strip-duplicate-elk',
  setup(build) {
    build.onResolve({ filter: /^\.\/elk-[A-Z0-9]+\.mjs$/ }, (args) => {
      if (args.importer.includes('mermaid')) {
        return { path: 'mermaid-elk-stub', namespace: 'mermaid-elk-stub' };
      }
      return undefined;
    });
    build.onResolve({ filter: /^\.\/mermaid-layout-elk\.js$/ }, (args) => {
      if (args.namespace === 'mermaid-elk-stub') {
        return { path: './mermaid-layout-elk.js', external: true };
      }
      return undefined;
    });
    build.onLoad({ filter: /.*/, namespace: 'mermaid-elk-stub' }, () => ({
      contents: [
        'let cachedRendererPromise;',
        'const loadElkRenderer = () => {',
        '  if (!cachedRendererPromise) {',
        '    cachedRendererPromise = (async () => {',
        '      const mod = await import("./mermaid-layout-elk.js");',
        '      const layouts = mod.default ?? mod;',
        '      const elkEntry = Array.isArray(layouts)',
        '        ? layouts.find((entry) => entry && entry.name === "elk")',
        '        : undefined;',
        '      if (!elkEntry || typeof elkEntry.loader !== "function") {',
        '        throw new Error("ELK layout chunk must export an elk layout loader");',
        '      }',
        '      return elkEntry.loader();',
        '    })().catch((err) => {',
        '      cachedRendererPromise = undefined;',
        '      throw err;',
        '    });',
        '  }',
        '  return cachedRendererPromise;',
        '};',
        'export const render = async (...args) => {',
        '  const renderer = await loadElkRenderer();',
        '  return renderer.render(...args);',
        '};',
        'export default { render };',
      ].join('\n'),
      loader: 'js',
    }));
  },
};

/** Lazy-loaded Mermaid core chunk — kept out of initial editor.js. */
const mermaidChunkConfig = {
  entryPoints: ['media/mermaid-entry.ts'],
  bundle: true,
  outfile: 'media/mermaid-chunk.js',
  format: 'esm',
  platform: 'browser',
  sourcemap,
  minify: true,
  target: 'es2020',
  logLevel: 'info',
  plugins: [mermaidStripDuplicateElkPlugin],
};

const unitTestConfig = {
  entryPoints: ['src/test/unit-entry.ts'],
  bundle: true,
  outfile: 'out/test/unit-bundle.js',
  // vscode is external + resolved to the unit mock in runUnit so dynamic
  // require('out/commands/*.js') shares the same vscode instance tests patch.
  // jsdom / dompurify: Node 上で Mermaid SVG sanitize 実行検証（mermaid-contrast-readable）
  external: ['mocha', 'vscode', 'jsdom', 'dompurify'],
  format: 'cjs',
  platform: 'node',
  sourcemap: true,
  target: 'node22',
  logLevel: 'info',
};

async function build() {
  if (watch) {
    const extCtx = await esbuild.context(extensionConfig);
    const mediaCtx = await esbuild.context(mediaConfig);
    const elkCtx = await esbuild.context(mermaidElkChunkConfig);
    const mermaidCtx = await esbuild.context(mermaidChunkConfig);
    await extCtx.watch();
    await mediaCtx.watch();
    await elkCtx.watch();
    await mermaidCtx.watch();
    console.log('Watching for changes...');
  } else {
    await esbuild.build(extensionConfig);
    await esbuild.build(mediaConfig);
    await esbuild.build(mermaidElkChunkConfig);
    await esbuild.build(mermaidChunkConfig);
    await esbuild.build(unitTestConfig);
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
