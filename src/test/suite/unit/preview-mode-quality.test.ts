/**
 * TC-013 (themeUpdated extension), TC-143–151: preview-mode-quality contracts (TDD Red).
 * Production theme sync / Mermaid theme / Preview CSS may be absent until build-agent Green.
 */
import * as assert from 'assert';
import {
  docToJson,
  parseMarkdown,
  serializeMarkdown,
} from '../../../serializers/markdown-serializer';
import { getUtilExport, readRepoFile } from '../../helpers/test-utils';

/** Valid Mermaid frontmatter fixture (TC-143) — not temporary/test.md (RK-005). */
const MERMAID_FRONTMATTER_INNER = [
  '---',
  'title: Valid Flowchart',
  '---',
  'flowchart TD',
  '    Start[Start] --> End[End]',
].join('\n');

const MERMAID_FRONTMATTER_DOC = [
  '# Mermaid frontmatter sample',
  '',
  '```mermaid',
  MERMAID_FRONTMATTER_INNER,
  '```',
  '',
].join('\n');

suite('preview-mode-quality (TC-013, TC-143–151)', () => {
  // --- Mermaid frontmatter full render (TC-143) ---

  test('TC-143: buildMermaidRenderSource passes full fence text including YAML frontmatter to render', () => {
    const buildMermaidRenderSource = getUtilExport<(source: string) => string>(
      'mermaid-theme',
      'buildMermaidRenderSource',
    );
    assert.ok(buildMermaidRenderSource, 'buildMermaidRenderSource export required (TC-143 AD-003)');

    const renderSource = buildMermaidRenderSource!(MERMAID_FRONTMATTER_INNER);
    assert.ok(
      renderSource.startsWith('---'),
      'render source must start with YAML frontmatter delimiter',
    );
    assert.ok(
      renderSource.includes('title: Valid Flowchart'),
      'render source must include frontmatter title line',
    );
    assert.ok(renderSource.includes('flowchart TD'), 'render source must include diagram body');
    assert.strictEqual(
      renderSource,
      MERMAID_FRONTMATTER_INNER,
      'Webview must not strip frontmatter before mermaid.render',
    );
  });

  test('TC-143: serialize round-trip preserves mermaid fence with frontmatter for save', () => {
    const doc = parseMarkdown(MERMAID_FRONTMATTER_DOC);
    const serialized = serializeMarkdown(doc);
    assert.ok(
      serialized.includes('title: Valid Flowchart'),
      'saved markdown must keep frontmatter title',
    );
    assert.ok(serialized.includes('flowchart TD'), 'saved markdown must keep diagram body');
    assert.ok(serialized.includes('```mermaid'), 'saved markdown must keep mermaid fence');
  });

  // --- themeUpdated postMessage contract (TC-013 extension, TC-144) ---

  test('TC-013: Webview uses var(--vscode-*) tokens for theme-aware styling', () => {
    const css = readRepoFile('media/editor.css');
    assert.ok(
      css.includes('var(--vscode-editor-background)') || css.includes('var(--vscode-foreground)'),
      'editor.css must reference VS Code theme CSS variables',
    );
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'editor.css must not use hardcoded hex colors');
  });

  test('TC-013: Host sends themeUpdated on Webview init/ready and color theme change', () => {
    const providerSrc = readRepoFile('src/providers/markdown-editor-provider.ts');
    assert.ok(
      /onDidChangeActiveColorTheme/.test(providerSrc),
      'provider must listen for VS Code color theme changes',
    );
    assert.ok(/themeUpdated/.test(providerSrc), 'provider must post themeUpdated to Webview');

    const mapColorThemeKind = getUtilExport<(kind: number) => 'light' | 'dark' | 'highContrast'>(
      'mermaid-theme',
      'mapColorThemeKind',
    );
    assert.ok(mapColorThemeKind, 'mapColorThemeKind export required (TC-013)');

    const buildThemeUpdatedMessage = getUtilExport<
      (kind: 'light' | 'dark' | 'highContrast') => { type: 'themeUpdated'; kind: string }
    >('mermaid-theme', 'buildThemeUpdatedMessage');
    assert.ok(buildThemeUpdatedMessage, 'buildThemeUpdatedMessage export required (TC-013)');

    const message = buildThemeUpdatedMessage!('dark');
    assert.strictEqual(message.type, 'themeUpdated');
    assert.strictEqual(message.kind, 'dark');
    assert.strictEqual(Object.keys(message).length, 2, 'payload must contain type and kind only');
  });

  test('TC-144: WebviewOutboundMessage defines themeUpdated with kind enum only', () => {
    const messagesSrc = readRepoFile('src/webviews/messages.ts');
    assert.ok(
      /type:\s*['"]themeUpdated['"]/.test(messagesSrc),
      'WebviewOutboundMessage must include themeUpdated',
    );
    assert.ok(
      /kind:\s*['"]light['"]/.test(messagesSrc) &&
        /['"]dark['"]/.test(messagesSrc) &&
        /highContrast/.test(messagesSrc),
      'themeUpdated kind must be light | dark | highContrast',
    );
    assert.ok(
      !/themeUpdated[\s\S]*html:/.test(messagesSrc),
      'themeUpdated must not carry arbitrary HTML payload',
    );
  });

  // --- Mermaid re-render on theme change (TC-145) ---

  test('TC-145: themeUpdated handler refreshes mermaid.initialize and re-renders NodeViews', () => {
    const editorSrc = readRepoFile('media/editor.ts');
    assert.ok(
      /case\s+['"]themeUpdated['"]/.test(editorSrc),
      'Webview must handle themeUpdated postMessage',
    );
    assert.ok(
      /mermaid\.initialize/.test(editorSrc),
      'Webview must call mermaid.initialize for theme sync',
    );
    assert.ok(
      /rerenderAllMermaid|refreshAllMermaid|scheduleMermaidThemeRerender/.test(editorSrc),
      'Webview must re-render all Mermaid NodeViews after theme change',
    );

    const handleThemeUpdated = getUtilExport<(kind: 'light' | 'dark' | 'highContrast') => void>(
      'mermaid-theme',
      'handleThemeUpdated',
    );
    assert.ok(handleThemeUpdated, 'handleThemeUpdated export required (TC-145 AD-005)');
  });

  // --- Mermaid initialization and error isolation (TC-150) ---

  test('TC-150: Mermaid initialization and theme updates are wrapped in try-catch', () => {
    const mermaidThemeSrc = readRepoFile('src/utils/mermaid-theme.ts');
    assert.ok(
      /try\s*\{[\s\S]*runtime\.initialize[\s\S]*\}[\s\S]*catch/.test(mermaidThemeSrc) ||
        /try\s*\{[\s\S]*mermaid\.initialize[\s\S]*\}[\s\S]*catch/.test(mermaidThemeSrc),
      'Mermaid initialization must be wrapped in try-catch for error isolation (TC-150)',
    );
  });

  // --- Preview readability & Visual/Preview alignment CSS (TC-146–148) ---

  test('TC-146: #editor .ProseMirror sets unified line-height var(--md-wysiwyg-line-height, 1.6) for Visual and Preview', () => {
    const css = readRepoFile('media/editor.css');
    assert.ok(
      /#editor\s+\.ProseMirror\s*\{[^}]*line-height:\s*var\(--md-wysiwyg-line-height,\s*1\.6\)/s.test(
        css,
      ),
      '#editor .ProseMirror must set line-height: var(--md-wysiwyg-line-height, 1.6) for Visual & Preview',
    );
  });

  test('TC-147: Preview ProseMirror RO uses opacity 1 for contrast', () => {
    const css = readRepoFile('media/editor.css');
    assert.ok(
      /body\[data-mode=['"]preview['"]\][\s\S]*\.ProseMirror[\s\S]*opacity:\s*1\b/.test(css),
      'Preview-scoped ProseMirror must use opacity 1',
    );
  });

  test('TC-148: Preview RO opacity stays under preview scope and typography does not override Raw or UI chrome', () => {
    const css = readRepoFile('media/editor.css');
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(
      /#editor\s+\.ProseMirror\s*\{[^}]*line-height:\s*var\(--md-wysiwyg-line-height,\s*1\.6\)/s.test(
        withoutComments,
      ),
      'Unified line-height var(--md-wysiwyg-line-height, 1.6) must be scoped to #editor .ProseMirror',
    );
    assert.ok(
      !/(?:^|\})\s*(?::root|body|body\[data-mode=['"]preview['"]\])\s*\{[^}]*(?:^|;|\s)line-height\s*:/m.test(
        withoutComments,
      ),
      ':root / body / body[data-mode="preview"] must not set document-wide line-height (would leak to UI chrome)',
    );
    assert.ok(
      /#raw-editor\s*\{[^}]*line-height:\s*1\.5\b/s.test(withoutComments) &&
        !/#raw-editor[^{]*\{[^}]*line-height:\s*(?:1\.6|var\(--md-wysiwyg-line-height)/s.test(
          withoutComments,
        ) &&
        !/body\[data-mode=['"]raw['"]\][^{]*\{[^}]*line-height:\s*(?:1\.6|var\(--md-wysiwyg-line-height)/s.test(
          withoutComments,
        ),
      'Raw #raw-editor must keep line-height 1.5 and not inherit --md-wysiwyg-line-height or 1.6',
    );
    for (const chromeSelector of ['#mode-toolbar', '#toolbar', '#outline-panel', '#find-widget']) {
      const escaped = chromeSelector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const chromeRuleRe = new RegExp(
        `${escaped}[^{]*\\{[^}]*line-height:\\s*(?:1\\.6|var\\(--md-wysiwyg-line-height)`,
        's',
      );
      assert.ok(
        !chromeRuleRe.test(withoutComments),
        `UI chrome ${chromeSelector} must not use --md-wysiwyg-line-height or line-height 1.6`,
      );
    }
    assert.ok(
      /body\[data-mode=['"]preview['"]\]\s+#editor\s+\.ProseMirror\s*\{[^}]*opacity:\s*1\b/s.test(
        withoutComments,
      ),
      'Preview-only ProseMirror opacity: 1 must live under body[data-mode="preview"]',
    );
    assert.ok(
      !/body\[data-mode=['"]markdown['"]\][^{]*\.ProseMirror[^{]*\{[^}]*opacity:\s*1\b/s.test(
        withoutComments,
      ),
      'Markdown mode must not get preview-only ProseMirror opacity override',
    );
  });

  // --- Mermaid built-in theme mapping (TC-149) ---

  test('TC-149: buildMermaidThemeConfig maps VS Code kind to Mermaid redux themes and excludes var()', () => {
    const buildMermaidThemeConfig = getUtilExport<
      (kind: 'light' | 'dark' | 'highContrast') => {
        theme: string;
        themeVariables: Record<string, string>;
        securityLevel: string;
      }
    >('mermaid-theme', 'buildMermaidThemeConfig');
    assert.ok(buildMermaidThemeConfig, 'buildMermaidThemeConfig export required (TC-149 AD-004)');

    // redux kind マップ（mermaid-redux-elk-fidelity AD-004）: light→redux、dark/HC→redux-dark
    const darkConfig = buildMermaidThemeConfig!('dark');
    assert.strictEqual(
      darkConfig.theme,
      'redux-dark',
      "dark kind maps to Mermaid theme 'redux-dark'",
    );

    const highContrastConfig = buildMermaidThemeConfig!('highContrast');
    assert.strictEqual(
      highContrastConfig.theme,
      'redux-dark',
      "highContrast kind maps to Mermaid theme 'redux-dark'",
    );

    const lightConfig = buildMermaidThemeConfig!('light');
    assert.strictEqual(lightConfig.theme, 'redux', 'light kind should map to redux theme');

    [darkConfig, highContrastConfig, lightConfig].forEach((config) => {
      assert.strictEqual(
        config.themeVariables?.fontSize,
        '16px',
        "themeVariables.fontSize must be '16px' (mermaid-display-density)",
      );
      if (config.themeVariables) {
        Object.values(config.themeVariables).forEach((val) => {
          assert.ok(
            !val.includes('var(--vscode-'),
            `themeVariables must NOT contain var(): ${val}`,
          );
        });
      }
    });

    assert.strictEqual(darkConfig.securityLevel, 'strict');
  });

  // --- Display layer does not mutate Document (TC-151) ---

  test('TC-151: theme and preview display projection leaves Document fields unchanged', () => {
    const buildThemeUpdatedMessage = getUtilExport<
      (kind: 'light' | 'dark' | 'highContrast') => { type: string; kind: string }
    >('mermaid-theme', 'buildThemeUpdatedMessage');
    assert.ok(buildThemeUpdatedMessage, 'buildThemeUpdatedMessage export required');

    const doc = parseMarkdown(MERMAID_FRONTMATTER_DOC);
    const markdownText = serializeMarkdown(doc);
    const docJson = docToJson(doc);

    for (const kind of ['light', 'dark', 'highContrast'] as const) {
      const msg = buildThemeUpdatedMessage!(kind);
      assert.deepStrictEqual(msg, { type: 'themeUpdated', kind });
      assert.strictEqual(
        serializeMarkdown(doc),
        markdownText,
        `theme ${kind} must not alter markdownText`,
      );
      assert.strictEqual(docToJson(doc), docJson, `theme ${kind} must not alter docJson`);
    }

    const reserialized = serializeMarkdown(doc);
    assert.ok(
      reserialized.includes('title: Valid Flowchart'),
      'serialize after display-layer ops must keep mermaid frontmatter',
    );
  });

  // --- Preview UX & Mermaid display refinements ---

  test('TC-153: Preview mode allows text selection while maintaining readonly', () => {
    const css = readRepoFile('media/editor.css');
    assert.ok(
      /body\[data-mode=['"]preview['"]\]\s+#editor\s*\{[^}]*user-select:\s*text/m.test(css),
      'body[data-mode="preview"] #editor must allow user-select: text',
    );
    assert.ok(
      !/body\[data-mode=['"]preview['"]\]\s+#editor\s*\{[^}]*user-select:\s*none/m.test(css),
      'body[data-mode="preview"] #editor must not block selection with user-select: none',
    );
  });

  test('TC-154: Mermaid viewport has expanded vertical area (min-height >= 300px)', () => {
    const css = readRepoFile('media/editor.css');
    const match = css.match(/\.mermaid-viewport\s*\{([^}]+)\}/);
    assert.ok(match, '.mermaid-viewport rule must exist in editor.css');
    const minHeightMatch = match[1].match(/min-height:\s*(\d+)px/);
    assert.ok(minHeightMatch, '.mermaid-viewport must have min-height in px');
    const minHeightPx = parseInt(minHeightMatch[1], 10);
    assert.ok(
      minHeightPx >= 300,
      `.mermaid-viewport min-height must be >= 300px for comfortable viewing (got ${minHeightPx}px)`,
    );
  });

  test('TC-155: Code blocks hide ProseMirror-trailingBreak to avoid empty trailing newlines', () => {
    const css = readRepoFile('media/editor.css');
    assert.ok(
      /\.mermaid-source\s+\.ProseMirror-trailingBreak[\s\S]*?display:\s*none/m.test(css),
      '.mermaid-source .ProseMirror-trailingBreak must be display: none',
    );
  });

  test('TC-156: Mermaid node paragraph elements reset margin/padding in measure and display CSS', () => {
    const css = readRepoFile('media/editor.css');
    const editorSrc = readRepoFile('media/editor.ts');

    // Display CSS in media/editor.css
    assert.ok(
      /\.mermaid-preview\s+foreignObject\s+p/.test(css),
      'editor.css must include foreignObject p in label typography rule',
    );
    assert.ok(
      /\.mermaid-preview[^{]*foreignObject\s+p[^{]*\{[^}]*margin:\s*0\s*!important/s.test(css),
      'editor.css must reset margin to 0 !important for mermaid foreignObject p',
    );
    assert.ok(
      /\.mermaid-preview[^{]*foreignObject\s+p[^{]*\{[^}]*padding:\s*0\s*!important/s.test(css),
      'editor.css must reset padding to 0 !important for mermaid foreignObject p',
    );

    // Measure CSS in media/editor.ts
    assert.ok(
      /foreignObject\s+p/.test(editorSrc),
      'editor.ts ensureMermaidMeasureFontCss must target foreignObject p',
    );
    assert.ok(
      /margin:\s*0\s*!important/.test(editorSrc),
      'editor.ts ensureMermaidMeasureFontCss must set margin: 0 !important',
    );
  });

  test('TC-157: Mermaid viewport automatically fits on display/resize and guards against zero-dimensions', () => {
    const editorSrc = readRepoFile('media/editor.ts');

    // ResizeObserver observation on viewport
    assert.ok(
      /ResizeObserver/.test(editorSrc) &&
        /resizeObserver\?\.observe\(\s*viewport\s*\)/.test(editorSrc),
      'editor.ts must observe viewport using ResizeObserver for auto-fit on layout',
    );

    // Guard against zero / unlaidout dimensions in fitToViewport
    assert.ok(
      /if\s*\(\s*viewport\.clientWidth\s*<=\s*\d+/.test(editorSrc),
      'fitToViewport must guard against zero or unlaidout viewport clientWidth',
    );

    // Disconnect ResizeObserver on node destruction
    assert.ok(
      /resizeObserver\?\.disconnect\(\)/.test(editorSrc),
      'editor.ts must disconnect ResizeObserver when Mermaid node is destroyed',
    );
  });

  test('TC-158: Mode switch to markdown or preview triggers Mermaid viewport auto-fit', () => {
    const editorSrc = readRepoFile('media/editor.ts');

    // mermaidFitCallbacks set for tracking active viewports
    assert.ok(
      /mermaidFitCallbacks\s*=\s*new Set/.test(editorSrc),
      'editor.ts must declare mermaidFitCallbacks set',
    );

    // setModeUi dispatches fit callbacks on mode transition
    assert.ok(
      /setModeUi[\s\S]*?mermaidFitCallbacks/.test(editorSrc),
      'setModeUi must trigger mermaidFitCallbacks when entering markdown or preview',
    );
  });

  test('TC-159: External doc update and render completion trigger Mermaid viewport auto-fit', () => {
    const editorSrc = readRepoFile('media/editor.ts');

    // applyExternalDoc dispatches fit callbacks on doc update
    assert.ok(
      /applyExternalDoc[\s\S]*?mermaidFitCallbacks/.test(editorSrc),
      'applyExternalDoc must trigger mermaidFitCallbacks when document is re-projected',
    );

    // renderPreview dispatches fit upon successful SVG render
    assert.ok(
      /renderPreview[\s\S]*?fitToViewport\s*\([\s\S]*?requestAnimationFrame\(\s*\(\)\s*=>\s*\{\s*fit\(\);?\s*\}\s*\)/.test(
        editorSrc,
      ),
      'renderPreview must execute fit immediately and via requestAnimationFrame upon render success',
    );
  });

  test('TC-160: Mermaid live-edit uses unique render ID and binds code input event', () => {
    const editorSrc = readRepoFile('media/editor.ts');

    // Unique renderId with renderSeq to prevent Mermaid from removing existing SVG
    assert.ok(
      /let\s+renderSeq\s*=\s*0/.test(editorSrc),
      'NodeView must track renderSeq for unique render IDs',
    );
    assert.ok(
      /renderId\s*=\s*`\$\{viewId\}-svg-\$\{\+\+renderSeq\}`/.test(editorSrc),
      'mermaid.render must use unique renderId per render to avoid DOM collision and removal',
    );

    // Bind and unbind input event on code contentDOM for live editing
    assert.ok(
      /code\.addEventListener\(\s*['"]input['"]\s*,\s*onSourceInput\s*\)/.test(editorSrc),
      'NodeView must bind input event on code element for live preview updates',
    );
    assert.ok(
      /code\.removeEventListener\(\s*['"]input['"]\s*,\s*onSourceInput\s*\)/.test(editorSrc),
      'NodeView destroy must remove input event listener on code element',
    );

    // NodeView update dispatches renderPreview
    assert.ok(
      /update:\s*\(updatedNode\)\s*=>\s*\{[\s\S]*?renderPreview\(updatedNode\.textContent\)/.test(
        editorSrc,
      ),
      'NodeView update must render preview on node content change',
    );
  });

  test('TC-161: Mermaid NodeView isolates UI from ProseMirror mutations and selection', () => {
    const editorSrc = readRepoFile('media/editor.ts');

    // Toolbar and viewport are non-editable
    assert.ok(
      /toolbar\.setAttribute\(\s*['"]contenteditable['"]\s*,\s*['"]false['"]\s*\)/.test(editorSrc),
      'toolbar must set contenteditable false',
    );
    assert.ok(
      /viewport\.setAttribute\(\s*['"]contenteditable['"]\s*,\s*['"]false['"]\s*\)/.test(editorSrc),
      'viewport must set contenteditable false',
    );

    // ignoreMutation preserves preview SVG during rich editing
    assert.ok(
      /ignoreMutation:\s*\(mutation\)\s*=>\s*\{?[\s\S]*?!code\.contains\(mutation\.target\)/.test(
        editorSrc,
      ),
      'NodeView must ignore DOM mutations outside contentDOM',
    );

    // stopEvent isolates toolbar and viewport interactions from ProseMirror selection
    assert.ok(
      /stopEvent:\s*\(event\)\s*=>/.test(editorSrc) && /!code\.contains/.test(editorSrc),
      'NodeView must stop events outside contentDOM',
    );
  });
});
