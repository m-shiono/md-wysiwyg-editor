/**
 * TC-DPSA-001..023: Default Preview typography alignment, markdown.preview.*
 * CSP-safe Host sanitization/sync, and hybrid table styling contracts.
 * Spec: doc/test/testspec-default-preview-style-alignment.md
 */
import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { MarkdownDocument } from '../../../providers/markdown-document';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import { MarpPreviewManager } from '../../../commands/marp-preview';
import {
  docToJson,
  parseMarkdown,
  serializeMarkdown,
} from '../../../serializers/markdown-serializer';
import { getWebviewCspContent } from '../../helpers/test-utils';
import { getUtilExport, readRepoFile } from '../../helpers/test-utils';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeTestShim = typeof vscode & typeof vscodeMockTypes;
const mockVscode = vscode as unknown as VscodeTestShim;

const EXPECTED_DEFAULT_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif';

interface PreviewTypographyConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

interface ParsedCssRule {
  selectors: string[];
  declarations: Map<string, string>;
  rawBody: string;
}

function expandPseudoListSelector(selector: string): string[] {
  const match = /:(?:is|where)\(([^()]+)\)/.exec(selector);
  if (!match) {
    return [selector.trim().replace(/\s+/g, ' ')];
  }
  const alts = match[1].split(',').map((s) => s.trim());
  const results: string[] = [];
  for (const alt of alts) {
    const replaced =
      selector.slice(0, match.index) + alt + selector.slice(match.index + match[0].length);
    results.push(...expandPseudoListSelector(replaced));
  }
  return results;
}

function parseCssRules(css: string): ParsedCssRule[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: ParsedCssRule[] = [];
  const blockRegex = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(withoutComments)) !== null) {
    const rawSelectorGroup = match[1].trim();
    const rawBody = match[2];
    if (!rawSelectorGroup || rawSelectorGroup.startsWith('@')) {
      continue;
    }
    const selectors = rawSelectorGroup
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap((s) => expandPseudoListSelector(s));

    const declarations = new Map<string, string>();
    for (const part of rawBody.split(';')) {
      const colonIdx = part.indexOf(':');
      if (colonIdx <= 0) {
        continue;
      }
      const prop = part.slice(0, colonIdx).trim().toLowerCase();
      const val = part.slice(colonIdx + 1).trim();
      if (prop && val) {
        declarations.set(prop, val);
      }
    }
    rules.push({ selectors, declarations, rawBody });
  }
  return rules;
}

function getCascadedDeclarations(
  rules: ParsedCssRule[],
  predicate: (selector: string) => boolean,
): Map<string, string> {
  const merged = new Map<string, string>();
  for (const rule of rules) {
    if (rule.selectors.some(predicate)) {
      for (const [k, v] of rule.declarations.entries()) {
        merged.set(k, v);
      }
    }
  }
  return merged;
}

function isProseMirrorElementSelector(selector: string, elementSuffix: string): boolean {
  const normalized = selector.replace(/['"]/g, '"').trim();
  return (
    normalized === `#editor .ProseMirror ${elementSuffix}` ||
    normalized === `.ProseMirror ${elementSuffix}`
  );
}

function makeCancellationToken(): vscode.CancellationToken {
  return new vscode.CancellationTokenSource().token;
}

async function openProviderEditor(
  uri: vscode.Uri,
  initialContent: string,
): Promise<{
  provider: MarkdownEditorProvider;
  doc: MarkdownDocument;
  panel: vscodeMockTypes.MockWebviewPanel;
}> {
  if (uri.scheme !== 'untitled') {
    mockVscode.setMockFile(uri, initialContent);
  }
  const ctx = mockVscode.createMockExtensionContext(process.cwd());
  const marpManager = new MarpPreviewManager(ctx as unknown as vscode.ExtensionContext);
  const provider = new MarkdownEditorProvider(
    ctx as unknown as vscode.ExtensionContext,
    marpManager,
  );
  const doc = await provider.openCustomDocument(
    uri,
    { backupId: undefined, untitledDocumentData: undefined },
    makeCancellationToken(),
  );
  const panel = mockVscode.createMockWebviewPanel(
    MarkdownEditorProvider.viewType,
    path.posix.basename(uri.path) || 'doc.md',
  );
  await provider.resolveCustomEditor(
    doc,
    panel as unknown as vscode.WebviewPanel,
    makeCancellationToken(),
  );
  panel.webview.simulateReceiveMessage({ type: 'ready' });
  return { provider, doc, panel };
}

suite('default-preview-style-alignment (TC-DPSA-001..023)', () => {
  teardown(() => {
    mockVscode.resetVscodeMock();
  });

  // ---------------------------------------------------------------------------
  // 1. Pure unit functions in src/utils/preview-typography.ts (TC-DPSA-001..007)
  // ---------------------------------------------------------------------------

  test('TC-DPSA-001: resolvePreviewTypography returns Default Preview fallback values when unset', () => {
    const resolvePreviewTypography = getUtilExport<
      (raw?: {
        fontFamily?: unknown;
        fontSize?: unknown;
        lineHeight?: unknown;
      }) => PreviewTypographyConfig
    >('preview-typography', 'resolvePreviewTypography');
    assert.ok(
      resolvePreviewTypography,
      'resolvePreviewTypography export required in src/utils/preview-typography.ts',
    );

    for (const input of [
      undefined,
      {},
      { fontFamily: undefined, fontSize: undefined, lineHeight: undefined },
    ]) {
      const result = resolvePreviewTypography!(input);
      assert.deepStrictEqual(result, {
        fontFamily: EXPECTED_DEFAULT_FONT_FAMILY,
        fontSize: 14,
        lineHeight: 1.6,
      });
    }
  });

  test('TC-DPSA-002: resolvePreviewTypography preserves and trims valid custom typography values', () => {
    const resolvePreviewTypography = getUtilExport<
      (raw?: {
        fontFamily?: unknown;
        fontSize?: unknown;
        lineHeight?: unknown;
      }) => PreviewTypographyConfig
    >('preview-typography', 'resolvePreviewTypography');
    assert.ok(resolvePreviewTypography, 'resolvePreviewTypography export required');

    const result = resolvePreviewTypography!({
      fontFamily: '  Inter, "Noto Sans JP", sans-serif  ',
      fontSize: 16,
      lineHeight: 1.8,
    });
    assert.deepStrictEqual(result, {
      fontFamily: 'Inter, "Noto Sans JP", sans-serif',
      fontSize: 16,
      lineHeight: 1.8,
    });
  });

  test('TC-DPSA-003: clampPreviewFontSize clamps to [8, 64] px and falls back to 14 on invalid values', () => {
    const clampPreviewFontSize = getUtilExport<(raw: unknown) => number>(
      'preview-typography',
      'clampPreviewFontSize',
    );
    assert.ok(clampPreviewFontSize, 'clampPreviewFontSize export required');

    // Below minimum (< 8) -> 8
    for (const low of [-5, 0, 7, 7.9]) {
      assert.strictEqual(clampPreviewFontSize!(low), 8, `expected ${low} to clamp to 8`);
    }
    // Inclusive boundaries and valid interior
    assert.strictEqual(clampPreviewFontSize!(8), 8);
    assert.strictEqual(clampPreviewFontSize!(14), 14);
    assert.strictEqual(clampPreviewFontSize!(64), 64);

    // Above maximum (> 64, including 128 and > 128) -> 64
    for (const high of [64.1, 65, 128, 200]) {
      assert.strictEqual(clampPreviewFontSize!(high), 64, `expected ${high} to clamp to 64`);
    }

    // Non-finite and non-number -> default 14
    for (const invalid of [NaN, Infinity, -Infinity, '14', null, undefined, {}]) {
      assert.strictEqual(
        clampPreviewFontSize!(invalid),
        14,
        `expected invalid value ${String(invalid)} to fall back to 14`,
      );
    }
  });

  test('TC-DPSA-004: clampPreviewLineHeight clamps to [1.0, 4.0] and falls back to 1.6 on invalid values', () => {
    const clampPreviewLineHeight = getUtilExport<(raw: unknown) => number>(
      'preview-typography',
      'clampPreviewLineHeight',
    );
    assert.ok(clampPreviewLineHeight, 'clampPreviewLineHeight export required');

    // Below minimum (< 1.0, including < 0.8 / 0.8) -> 1.0
    for (const low of [-1, 0, 0.5, 0.8, 0.99]) {
      assert.strictEqual(clampPreviewLineHeight!(low), 1.0, `expected ${low} to clamp to 1.0`);
    }
    // Inclusive boundaries and valid interior
    assert.strictEqual(clampPreviewLineHeight!(1.0), 1.0);
    assert.strictEqual(clampPreviewLineHeight!(1.6), 1.6);
    assert.strictEqual(clampPreviewLineHeight!(4.0), 4.0);

    // Above maximum (> 4.0, including 5 and > 5) -> 4.0
    for (const high of [4.01, 5, 10]) {
      assert.strictEqual(clampPreviewLineHeight!(high), 4.0, `expected ${high} to clamp to 4.0`);
    }

    // Non-finite and non-number -> default 1.6
    for (const invalid of [NaN, Infinity, -Infinity, '1.6', null, undefined]) {
      assert.strictEqual(
        clampPreviewLineHeight!(invalid),
        1.6,
        `expected invalid value ${String(invalid)} to fall back to 1.6`,
      );
    }
  });

  test('TC-DPSA-005: sanitizePreviewFontFamily rejects CSS injection, tag breakout, and external URL tokens', () => {
    const sanitizePreviewFontFamily = getUtilExport<(raw: unknown) => string>(
      'preview-typography',
      'sanitizePreviewFontFamily',
    );
    assert.ok(sanitizePreviewFontFamily, 'sanitizePreviewFontFamily export required');

    const maliciousInputs = [
      'Arial; color: red',
      'Arial } body { display: none',
      '{ font-size: 99px }',
      '</style><script>alert(1)</script>',
      'Arial <img src=x onerror=alert(1)>',
      'Arial \\22',
      '@import "https://evil.example/a.css"',
      'url(https://evil.example/font.woff2)',
      'URL ( //evil.example/track.png )',
      'expression(alert(1))',
      'EXPRESSION(alert(1))',
      'Arial /* comment */',
      'Arial */ body {',
      'Arial\nbody { color: red }',
      'Arial\r\nx',
      'Arial\u0000',
    ];

    for (const payload of maliciousInputs) {
      assert.strictEqual(
        sanitizePreviewFontFamily!(payload),
        EXPECTED_DEFAULT_FONT_FAMILY,
        `malicious fontFamily must be rejected: ${JSON.stringify(payload)}`,
      );
    }
  });

  test('TC-DPSA-006: sanitizePreviewFontFamily handles empty/whitespace/non-string and 512-char boundary', () => {
    const sanitizePreviewFontFamily = getUtilExport<(raw: unknown) => string>(
      'preview-typography',
      'sanitizePreviewFontFamily',
    );
    assert.ok(sanitizePreviewFontFamily, 'sanitizePreviewFontFamily export required');

    for (const emptyOrInvalid of ['', '   \t  ', null, undefined, 123, {}]) {
      assert.strictEqual(sanitizePreviewFontFamily!(emptyOrInvalid), EXPECTED_DEFAULT_FONT_FAMILY);
    }

    const exact512 = 'A'.repeat(512);
    assert.strictEqual(
      sanitizePreviewFontFamily!(exact512),
      exact512,
      '512-character valid fontFamily must be accepted',
    );

    const over513 = 'A'.repeat(513);
    assert.strictEqual(
      sanitizePreviewFontFamily!(over513),
      EXPECTED_DEFAULT_FONT_FAMILY,
      '513-character fontFamily must fall back to default',
    );
  });

  test('TC-DPSA-007: buildPreviewTypographyCssText and buildPreviewTypographyStyleTag emit nonce :root variables safely', () => {
    const buildPreviewTypographyCssText = getUtilExport<
      (config: PreviewTypographyConfig) => string
    >('preview-typography', 'buildPreviewTypographyCssText');
    const buildPreviewTypographyStyleTag = getUtilExport<
      (config: PreviewTypographyConfig, nonce: string) => string
    >('preview-typography', 'buildPreviewTypographyStyleTag');

    assert.ok(buildPreviewTypographyCssText, 'buildPreviewTypographyCssText export required');
    assert.ok(buildPreviewTypographyStyleTag, 'buildPreviewTypographyStyleTag export required');

    const cssText = buildPreviewTypographyCssText!({
      fontFamily: 'Inter, sans-serif',
      fontSize: 15,
      lineHeight: 1.75,
    });
    assert.match(cssText, /:root\s*\{[\s\S]*\}/);
    assert.match(cssText, /--md-wysiwyg-font-family:\s*Inter,\s*sans-serif\s*;/);
    assert.match(cssText, /--md-wysiwyg-font-size:\s*15px\s*;/);
    assert.match(cssText, /--md-wysiwyg-line-height:\s*1\.75\s*;/);

    const styleTag = buildPreviewTypographyStyleTag!(
      { fontFamily: 'Inter, sans-serif', fontSize: 15, lineHeight: 1.75 },
      'nonceAbc123',
    );
    assert.match(
      styleTag,
      /^<style\b(?=[^>]*\bid=["']md-preview-typography["'])(?=[^>]*\bnonce=["']nonceAbc123["'])[^>]*>[\s\S]*<\/style>$/,
    );
    assert.ok(styleTag.includes('--md-wysiwyg-font-size: 15px;'));

    // Defense-in-depth re-normalization on untrusted struct
    const defended = buildPreviewTypographyCssText!({
      fontFamily: 'Evil; } body { display: none',
      fontSize: 999,
      lineHeight: 0.2,
    });
    assert.ok(!defended.includes('display: none'), 'must re-sanitize fontFamily in CSS builder');
    assert.match(defended, /--md-wysiwyg-font-size:\s*64px\s*;/);
    assert.match(defended, /--md-wysiwyg-line-height:\s*1(?:\.0)?\s*;/);
  });

  // ---------------------------------------------------------------------------
  // 2. Host & Webview message and sync contracts (TC-DPSA-008..012)
  // ---------------------------------------------------------------------------

  test('TC-DPSA-008: WebviewOutboundMessage and buildPreviewTypographyUpdatedMessage expose minimal typed payload', () => {
    const messagesSrc = readRepoFile('src/webviews/messages.ts');
    assert.match(
      messagesSrc,
      /type:\s*['"]previewTypographyUpdated['"]/,
      'WebviewOutboundMessage must declare previewTypographyUpdated',
    );
    assert.ok(
      !/previewTypographyUpdated[\s\S]*?html:/.test(messagesSrc),
      'previewTypographyUpdated must not carry raw HTML',
    );

    const buildPreviewTypographyUpdatedMessage = getUtilExport<
      (config: PreviewTypographyConfig) => Record<string, unknown>
    >('preview-typography', 'buildPreviewTypographyUpdatedMessage');
    assert.ok(
      buildPreviewTypographyUpdatedMessage,
      'buildPreviewTypographyUpdatedMessage export required',
    );

    const msg = buildPreviewTypographyUpdatedMessage!({
      fontFamily: 'Meiryo, sans-serif',
      fontSize: 15,
      lineHeight: 1.7,
    });
    assert.deepStrictEqual(msg, {
      type: 'previewTypographyUpdated',
      fontFamily: 'Meiryo, sans-serif',
      fontSize: 15,
      lineHeight: 1.7,
    });
    assert.strictEqual(Object.keys(msg).length, 4, 'must contain only type + 3 typography fields');
  });

  test('TC-DPSA-009: Host getHtml injects nonce-matched #md-preview-typography without unsafe-inline or markdown.styles', async () => {
    const uri = vscode.Uri.file('/w/typography-init.md');
    mockVscode.setMockConfiguration('markdown.preview', {
      fontFamily: 'Georgia; /*evil*/',
      fontSize: 18,
      lineHeight: 2.0,
    });
    mockVscode.setMockConfiguration('markdown', {
      styles: ['https://evil.example/injected.css'],
    });

    const { doc, panel } = await openProviderEditor(uri, '# Heading\n\nBody\n');
    try {
      const html = panel.webview.html;
      const csp = getWebviewCspContent(html);
      assert.ok(csp, 'CSP meta tag must exist');
      assert.ok(!csp!.includes("'unsafe-inline'"), "CSP style-src must not add 'unsafe-inline'");

      const cspNonceMatch = /style-src\s+[^;]*'nonce-([A-Za-z0-9]+)'/.exec(csp!);
      assert.ok(cspNonceMatch, 'CSP style-src must include nonce');
      const expectedNonce = cspNonceMatch![1];

      const styleMatch =
        /<style\b(?=[^>]*\bid=(["'])md-preview-typography\1)(?=[^>]*\bnonce=(["'])([^"']+)\2)[^>]*>([\s\S]*?)<\/style>/i.exec(
          html,
        );
      assert.ok(
        styleMatch,
        'initial HTML must embed <style id="md-preview-typography" nonce="...">',
      );
      assert.strictEqual(
        styleMatch![3],
        expectedNonce,
        '#md-preview-typography nonce must match CSP nonce',
      );

      const styleContent = styleMatch![4];
      assert.ok(
        !styleContent.includes('evil'),
        'malicious fontFamily must be sanitized in getHtml',
      );
      assert.ok(styleContent.includes(EXPECTED_DEFAULT_FONT_FAMILY));
      assert.match(styleContent, /--md-wysiwyg-font-size:\s*18px/);
      assert.match(styleContent, /--md-wysiwyg-line-height:\s*2(?:\.0)?\b/);

      assert.ok(
        !html.includes('evil.example/injected.css'),
        'markdown.styles external stylesheets must never be injected',
      );
    } finally {
      panel.dispose();
      doc.dispose();
    }
  });

  test('TC-DPSA-010: Host onDidChangeConfiguration syncs markdown.preview live and stops after panel dispose', async () => {
    const uri = vscode.Uri.file('/w/typography-live.md');
    const { doc, panel } = await openProviderEditor(uri, '# Live\n');
    try {
      panel.webview.postedMessages.length = 0;

      // 1. Relevant markdown.preview change -> posts previewTypographyUpdated
      mockVscode.setMockConfiguration('markdown.preview', {
        fontFamily: 'Verdana, sans-serif',
        fontSize: 20,
        lineHeight: 1.9,
      });
      mockVscode.fireMockConfigurationChange(['markdown.preview.fontSize'], uri);

      const typographyMsgs = panel.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'previewTypographyUpdated',
      );
      assert.strictEqual(
        typographyMsgs.length,
        1,
        'must post previewTypographyUpdated when markdown.preview changes',
      );
      assert.deepStrictEqual(typographyMsgs[0], {
        type: 'previewTypographyUpdated',
        fontFamily: 'Verdana, sans-serif',
        fontSize: 20,
        lineHeight: 1.9,
      });

      // 2. Unrelated configuration change -> does not post previewTypographyUpdated
      panel.webview.postedMessages.length = 0;
      mockVscode.fireMockConfigurationChange(['editor.tabSize'], uri);
      const unrelatedMsgs = panel.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'previewTypographyUpdated',
      );
      assert.strictEqual(unrelatedMsgs.length, 0, 'unrelated config change must not post message');

      // 3. After panel dispose -> does not post previewTypographyUpdated
      panel.dispose();
      panel.webview.postedMessages.length = 0;
      mockVscode.setMockConfiguration('markdown.preview', { fontSize: 24 });
      mockVscode.fireMockConfigurationChange(['markdown.preview'], uri);
      const afterDisposeMsgs = panel.webview.postedMessages.filter(
        (m) => (m as { type?: string }).type === 'previewTypographyUpdated',
      );
      assert.strictEqual(
        afterDisposeMsgs.length,
        0,
        'disposed panel must not receive previewTypographyUpdated',
      );
    } finally {
      doc.dispose();
    }
  });

  test('TC-DPSA-011: Webview previewTypographyUpdated updates #md-preview-typography textContent without inline styles', async () => {
    const editorSrc = readRepoFile('media/editor.ts');
    assert.match(
      editorSrc,
      /case\s+['"]previewTypographyUpdated['"]/,
      'media/editor.ts must handle previewTypographyUpdated',
    );

    const uri = vscode.Uri.file('/w/webview-typography.md');
    const markdownText = '# Hello\n\nParagraph text.\n';
    const parsed = parseMarkdown(markdownText);
    const { doc, panel } = await openProviderEditor(uri, markdownText);
    const harness = bootEditorWebviewInJsdom({
      html: panel.webview.html,
      initMessage: {
        docJson: docToJson(parsed),
        markdownText,
        readonly: false,
        uri: uri.toString(),
        editorMode: 'markdown',
      },
    });

    try {
      harness.sendHostMessage({
        type: 'previewTypographyUpdated',
        fontFamily: 'Verdana, sans-serif',
        fontSize: 18,
        lineHeight: 1.8,
      });

      const styleEl = harness.document.getElementById('md-preview-typography');
      assert.ok(styleEl, '#md-preview-typography style element must exist in Webview DOM');
      const cssText = styleEl!.textContent ?? '';
      assert.match(cssText, /--md-wysiwyg-font-family:\s*Verdana,\s*sans-serif\s*;/);
      assert.match(cssText, /--md-wysiwyg-font-size:\s*18px\s*;/);
      assert.match(cssText, /--md-wysiwyg-line-height:\s*1\.8\s*;/);

      // Must never apply inline style attributes on body / #editor / .ProseMirror
      assert.strictEqual(
        harness.document.body.hasAttribute('style'),
        false,
        'body must not receive inline style attribute',
      );
      const editorEl = harness.document.getElementById('editor');
      assert.ok(editorEl);
      assert.strictEqual(
        editorEl!.hasAttribute('style'),
        false,
        '#editor must not receive inline style attribute',
      );
      const pmEl = harness.document.querySelector('#editor .ProseMirror');
      assert.ok(pmEl);
      assert.strictEqual(
        pmEl!.hasAttribute('style'),
        false,
        '.ProseMirror must not receive inline style attribute',
      );
    } finally {
      harness.dispose();
      panel.dispose();
      doc.dispose();
    }
  });

  test('TC-DPSA-012: Typography configuration sync leaves MarkdownDocument content, dirty state, and undo unchanged', async () => {
    const initial = '# Clean Doc\n\nSome content.\n';
    const uri = vscode.Uri.file('/w/clean-typography.md');
    const { doc, panel } = await openProviderEditor(uri, initial);
    try {
      const beforeMarkdown = doc.markdownText;
      const beforeDocJson = doc.docJson;
      const beforeSerialized = serializeMarkdown(doc.doc);
      assert.strictEqual(doc.isDirty, false);
      assert.strictEqual(doc.canUndo, false);

      mockVscode.setMockConfiguration('markdown.preview', {
        fontFamily: 'Tahoma, sans-serif',
        fontSize: 22,
        lineHeight: 2.1,
      });
      mockVscode.fireMockConfigurationChange(['markdown.preview'], uri);

      assert.strictEqual(doc.markdownText, beforeMarkdown);
      assert.strictEqual(doc.docJson, beforeDocJson);
      assert.strictEqual(serializeMarkdown(doc.doc), beforeSerialized);
      assert.strictEqual(doc.isDirty, false, 'typography sync must not mark document dirty');
      assert.strictEqual(doc.canUndo, false, 'typography sync must not push onto undo stack');
    } finally {
      panel.dispose();
      doc.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. CSS structural, scoping, typography & hybrid table contracts (TC-DPSA-013..023)
  // ---------------------------------------------------------------------------

  test('TC-DPSA-013: editor.css unifies #editor .ProseMirror base typography across Visual and Preview', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    const pmBase = getCascadedDeclarations(rules, (s) => s === '#editor .ProseMirror');
    assert.ok(
      pmBase.get('font-family')?.includes('var(--md-wysiwyg-font-family'),
      '#editor .ProseMirror must set font-family via var(--md-wysiwyg-font-family)',
    );
    assert.ok(
      pmBase.get('font-size')?.includes('var(--md-wysiwyg-font-size'),
      '#editor .ProseMirror must set font-size via var(--md-wysiwyg-font-size)',
    );
    assert.ok(
      pmBase.get('line-height')?.includes('var(--md-wysiwyg-line-height'),
      '#editor .ProseMirror must set line-height via var(--md-wysiwyg-line-height)',
    );

    // Must not set line-height directly on body[data-mode='preview'] (would leak to UI chrome)
    const previewBody = getCascadedDeclarations(
      rules,
      (s) => s.replace(/['"]/g, '"') === 'body[data-mode="preview"]',
    );
    assert.strictEqual(
      previewBody.has('line-height'),
      false,
      'body[data-mode="preview"] must not set body-wide line-height; scope to #editor .ProseMirror',
    );
  });

  test('TC-DPSA-014: editor.css isolates UI chrome, #raw-editor, and #preview-marp-root while keeping Preview RO rules', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    for (const rawSel of ['#raw-editor', '#raw-line-numbers', '#raw-search-backdrop']) {
      const decls = getCascadedDeclarations(rules, (s) => s === rawSel);
      assert.strictEqual(
        decls.get('font-family'),
        'var(--vscode-editor-font-family)',
        `${rawSel} must keep monospace editor font-family`,
      );
      assert.strictEqual(
        decls.get('font-size'),
        'var(--vscode-editor-font-size)',
        `${rawSel} must keep editor font-size`,
      );
      assert.strictEqual(decls.get('line-height'), '1.5', `${rawSel} must keep line-height 1.5`);
    }

    const isolatedPrefixes = [
      '#mode-toolbar',
      '#toolbar',
      '#outline-panel',
      '#find-widget',
      '#table-context-menu',
      '#link-input-bar',
      '.image-popover',
      '.link-popover',
      '.slash-menu',
      '#preview-marp-root',
      '#raw-editor',
    ];
    for (const rule of rules) {
      const touchesIsolated = rule.selectors.some((s) =>
        isolatedPrefixes.some((p) => s === p || s.startsWith(`${p} `) || s.startsWith(`${p}:`)),
      );
      if (touchesIsolated) {
        assert.ok(
          !/--md-wysiwyg-(?:font-family|font-size|line-height)/.test(rule.rawBody),
          `UI chrome / Raw / Marp selector [${rule.selectors.join(', ')}] must not use --md-wysiwyg typography vars`,
        );
      }
    }

    // Preview RO rules remain scoped to body[data-mode='preview']
    const previewPm = getCascadedDeclarations(
      rules,
      (s) => s.replace(/['"]/g, '"') === 'body[data-mode="preview"] #editor .ProseMirror',
    );
    assert.strictEqual(previewPm.get('opacity'), '1');

    for (const hiddenInPreview of [
      'body[data-mode="preview"] #toolbar',
      'body[data-mode="preview"] .mermaid-source',
      'body[data-mode="preview"] .plantuml-source',
      'body[data-mode="preview"] .math-source',
    ]) {
      const decls = getCascadedDeclarations(
        rules,
        (s) => s.replace(/['"]/g, '"') === hiddenInPreview,
      );
      assert.strictEqual(decls.get('display'), 'none', `${hiddenInPreview} must remain hidden`);
    }
  });

  test('TC-DPSA-015: editor.css and editor.ts preserve Mermaid, PlantUML, and KaTeX typography isolation', () => {
    const css = readRepoFile('media/editor.css');
    const editorSrc = readRepoFile('media/editor.ts');
    const rules = parseCssRules(css);

    const mermaidLabelDecls = getCascadedDeclarations(
      rules,
      (s) => s === '.mermaid-preview foreignObject p' || s === '.mermaid-preview .nodeLabel',
    );
    assert.ok(
      mermaidLabelDecls.get('font-family')?.toLowerCase().includes('trebuchet ms'),
      'Mermaid labels must preserve Mermaid default font-family',
    );
    assert.strictEqual(mermaidLabelDecls.get('line-height'), '1 !important');
    assert.strictEqual(mermaidLabelDecls.get('margin'), '0 !important');
    assert.strictEqual(mermaidLabelDecls.get('padding'), '0 !important');

    for (const diagramSel of ['.mermaid-preview', '.plantuml-preview', '.math-preview']) {
      for (const rule of rules) {
        if (rule.selectors.some((s) => s === diagramSel || s.startsWith(`${diagramSel} `))) {
          assert.ok(
            !/--md-wysiwyg-(?:font-family|font-size|line-height)/.test(rule.rawBody),
            `${diagramSel} rules must not reference --md-wysiwyg typography variables`,
          );
        }
      }
    }

    assert.match(editorSrc, /foreignObject\s+p/);
    assert.match(editorSrc, /line-height:\s*1\s*!important/);
    assert.match(editorSrc, /margin:\s*0\s*!important/);
  });

  test('TC-DPSA-016: editor.css defines Default Preview H1-H6 scale, line-height 1.25, first-child reset, and H1/H2 borders', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    const expectedSizes: Record<string, string> = {
      h1: '2em',
      h2: '1.5em',
      h3: '1.25em',
      h4: '1em',
      h5: '0.875em',
      h6: '0.85em',
    };

    for (const [tag, expectedSize] of Object.entries(expectedSizes)) {
      const decls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, tag));
      assert.strictEqual(
        decls.get('font-size'),
        expectedSize,
        `${tag} must have font-size: ${expectedSize}`,
      );
      assert.strictEqual(decls.get('font-weight'), '600', `${tag} must have font-weight: 600`);
      assert.strictEqual(decls.get('line-height'), '1.25', `${tag} must have line-height: 1.25`);
      assert.strictEqual(decls.get('margin-top'), '1.5em', `${tag} must have margin-top: 1.5em`);
      assert.ok(decls.has('margin-bottom'), `${tag} must define margin-bottom`);
    }

    for (const underlined of ['h1', 'h2']) {
      const decls = getCascadedDeclarations(rules, (s) =>
        isProseMirrorElementSelector(s, underlined),
      );
      assert.strictEqual(decls.get('padding-bottom'), '0.3em');
      const borderBottom = decls.get('border-bottom') ?? '';
      assert.ok(
        borderBottom.includes('1px solid') &&
          borderBottom.includes('var(--md-wysiwyg-border-subtle'),
        `${underlined} border-bottom must use 1px solid var(--md-wysiwyg-border-subtle), got: ${borderBottom}`,
      );
    }

    const h6Decls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, 'h6'));
    assert.ok(
      h6Decls.get('color')?.includes('var(--vscode-descriptionForeground'),
      'h6 must set muted color via var(--vscode-descriptionForeground)',
    );

    const firstChildDecls = getCascadedDeclarations(
      rules,
      (s) =>
        s === '#editor .ProseMirror > :first-child' ||
        s === '#editor .ProseMirror > *:first-child' ||
        s === '.ProseMirror > :first-child' ||
        s === '.ProseMirror > *:first-child' ||
        isProseMirrorElementSelector(s, 'h1:first-child'),
    );
    const firstMarginTop = firstChildDecls.get('margin-top') ?? '';
    assert.match(
      firstMarginTop,
      /^0(?:px)?(?:\s*!important)?$/,
      'first child in ProseMirror must reset margin-top to 0',
    );
  });

  test('TC-DPSA-017: editor.css defines paragraph spacing and resets tight list li > p vertical margins', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    const pDecls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, 'p'));
    const pMargin = pDecls.get('margin') ?? '';
    assert.match(
      pMargin,
      /^0(?:px)?\s+0(?:px)?\s+(?:1em|16px)(?:\s+0(?:px)?)?$/,
      `ProseMirror p margin should be 0 0 1em (or 16px), got: ${pMargin}`,
    );

    for (const listTag of ['ul', 'ol']) {
      const listDecls = getCascadedDeclarations(rules, (s) =>
        isProseMirrorElementSelector(s, listTag),
      );
      assert.strictEqual(
        listDecls.get('padding-left'),
        '2em',
        `${listTag} must have padding-left: 2em`,
      );
    }

    const nestedListDecls = getCascadedDeclarations(
      rules,
      (s) =>
        isProseMirrorElementSelector(s, 'li ul') ||
        isProseMirrorElementSelector(s, 'li ol') ||
        isProseMirrorElementSelector(s, 'ul ul') ||
        isProseMirrorElementSelector(s, 'li > ul'),
    );
    const nestedMb = nestedListDecls.get('margin-bottom') ?? nestedListDecls.get('margin') ?? '';
    assert.ok(
      /^0(?:px)?\b/.test(nestedMb),
      `nested lists must reset bottom margin to 0, got: ${nestedMb}`,
    );

    const liPDecls = getCascadedDeclarations(
      rules,
      (s) => isProseMirrorElementSelector(s, 'li > p') || isProseMirrorElementSelector(s, 'li p'),
    );
    assert.match(
      liPDecls.get('margin') ?? '',
      /^0(?:px)?$/,
      'li > p must reset vertical margin to 0',
    );

    const taskItemPDecls = getCascadedDeclarations(
      rules,
      (s) =>
        isProseMirrorElementSelector(s, 'li > p') ||
        isProseMirrorElementSelector(s, 'li p') ||
        (s.replace(/['"]/g, '"').includes('data-type="taskItem"') && s.endsWith(' p')),
    );
    assert.ok(taskItemPDecls.size > 0, 'taskItem paragraphs must also have margin 0');

    const liMultiPara = getCascadedDeclarations(
      rules,
      (s) =>
        isProseMirrorElementSelector(s, 'li > p + p') ||
        isProseMirrorElementSelector(s, 'li p + p'),
    );
    assert.strictEqual(liMultiPara.get('margin-top'), '0.5em');

    const liSibling = getCascadedDeclarations(rules, (s) =>
      isProseMirrorElementSelector(s, 'li + li'),
    );
    assert.strictEqual(liSibling.get('margin-top'), '0.25em');
  });

  test('TC-DPSA-018: editor.css preserves monospace code/pre and styles blockquote, link hover, and hr', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    const codeDecls = getCascadedDeclarations(rules, (s) =>
      isProseMirrorElementSelector(s, 'code'),
    );
    assert.ok(
      codeDecls.get('font-family')?.includes('var(--vscode-editor-font-family'),
      'inline code must explicitly set var(--vscode-editor-font-family)',
    );
    assert.strictEqual(codeDecls.get('font-size'), '0.875em');
    assert.strictEqual(codeDecls.get('padding'), '0.2em 0.4em');
    const codeBg = codeDecls.get('background') ?? codeDecls.get('background-color') ?? '';
    assert.ok(codeBg.includes('var(--vscode-textCodeBlock-background'));

    const preDecls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, 'pre'));
    assert.ok(
      preDecls.get('font-family')?.includes('var(--vscode-editor-font-family'),
      'pre must explicitly set var(--vscode-editor-font-family)',
    );
    assert.strictEqual(preDecls.get('padding'), '16px');
    assert.strictEqual(preDecls.get('line-height'), '1.45');
    assert.ok(preDecls.has('border'), 'pre must define subtle border');

    const preCodeDecls = getCascadedDeclarations(rules, (s) =>
      isProseMirrorElementSelector(s, 'pre code'),
    );
    assert.match(preCodeDecls.get('padding') ?? '', /^0(?:px)?$/);

    const bqDecls = getCascadedDeclarations(rules, (s) =>
      isProseMirrorElementSelector(s, 'blockquote'),
    );
    assert.ok(bqDecls.has('border-left'));
    assert.match(
      bqDecls.get('margin') ?? '',
      /^0(?:px)?\s+0(?:px)?\s+(?:1em|16px)(?:\s+0(?:px)?)?$/,
    );

    const linkDecls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, 'a'));
    assert.ok(linkDecls.get('color')?.includes('var(--vscode-textLink-foreground'));

    const linkHoverDecls = getCascadedDeclarations(rules, (s) =>
      isProseMirrorElementSelector(s, 'a:hover'),
    );
    assert.ok(
      linkHoverDecls.get('color')?.includes('var(--vscode-textLink-activeForeground'),
      'a:hover must use var(--vscode-textLink-activeForeground)',
    );
    assert.ok(
      linkHoverDecls.get('text-decoration')?.includes('underline'),
      'a:hover must set underline',
    );

    const hrDecls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, 'hr'));
    const hrBorderText = `${hrDecls.get('border-top') ?? ''} ${hrDecls.get('border') ?? ''} ${hrDecls.get('background-color') ?? ''}`;
    assert.ok(
      hrBorderText.includes('var(--md-wysiwyg-border-subtle') ||
        hrBorderText.includes('var(--md-wysiwyg-border-strong'),
      'hr must use --md-wysiwyg-border-* token',
    );
  });

  test('TC-DPSA-019: editor.css sets natural table width (display: table; width: auto; max-width: 100%) and .tableWrapper scroll', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    const tableDecls = getCascadedDeclarations(rules, (s) =>
      isProseMirrorElementSelector(s, 'table'),
    );
    assert.strictEqual(
      tableDecls.get('display'),
      'table',
      'table must keep display: table (not display: block) for ProseMirror cell selection compatibility',
    );
    assert.strictEqual(
      tableDecls.get('width'),
      'auto',
      'table must use width: auto instead of forced width: 100%',
    );
    assert.strictEqual(tableDecls.get('max-width'), '100%');
    assert.strictEqual(tableDecls.get('border-collapse'), 'collapse');
    assert.match(tableDecls.get('border-spacing') ?? '', /^0(?:px)?$/);

    const wrapperDecls = getCascadedDeclarations(
      rules,
      (s) => s === '.tableWrapper' || isProseMirrorElementSelector(s, '.tableWrapper'),
    );
    assert.strictEqual(
      wrapperDecls.get('overflow-x'),
      'auto',
      '.tableWrapper must handle horizontal scrolling via overflow-x: auto',
    );
  });

  test('TC-DPSA-020: editor.css resets table cell th > p / td > p margins and applies compact padding and line-height', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    for (const cellChild of ['th > p', 'td > p']) {
      const decls = getCascadedDeclarations(rules, (s) =>
        isProseMirrorElementSelector(s, cellChild),
      );
      assert.match(decls.get('margin') ?? '', /^0(?:px)?$/, `${cellChild} must reset margin to 0`);
    }

    for (const multiPara of ['th > p + p', 'td > p + p']) {
      const decls = getCascadedDeclarations(rules, (s) =>
        isProseMirrorElementSelector(s, multiPara),
      );
      assert.strictEqual(
        decls.get('margin-top'),
        '0.4em',
        `${multiPara} must set margin-top: 0.4em for multi-paragraph HTML cells`,
      );
    }

    for (const cellTag of ['th', 'td']) {
      const decls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, cellTag));
      assert.strictEqual(decls.get('padding'), '6px 13px', `${cellTag} must use padding: 6px 13px`);
      assert.strictEqual(
        decls.get('line-height'),
        '1.45',
        `${cellTag} must use compact line-height: 1.45`,
      );
    }
  });

  test('TC-DPSA-021: editor.css applies hybrid grid borders, stronger th header styling, and keeps column alignment rules', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);

    for (const cellTag of ['th', 'td']) {
      const decls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, cellTag));
      const border = decls.get('border') ?? '';
      assert.ok(
        border.includes('1px solid') && border.includes('var(--md-wysiwyg-border-subtle'),
        `${cellTag} must have full grid border 1px solid var(--md-wysiwyg-border-subtle), got: ${border}`,
      );
    }

    const thDecls = getCascadedDeclarations(rules, (s) => isProseMirrorElementSelector(s, 'th'));
    assert.strictEqual(thDecls.get('font-weight'), '600');
    const thBg = thDecls.get('background-color') ?? thDecls.get('background') ?? '';
    assert.ok(
      thBg.includes('var(--md-wysiwyg-table-header-bg'),
      `th background must use var(--md-wysiwyg-table-header-bg), got: ${thBg}`,
    );
    const thBorderBottom = thDecls.get('border-bottom') ?? '';
    assert.ok(
      thBorderBottom.includes('2px solid') &&
        thBorderBottom.includes('var(--md-wysiwyg-border-strong'),
      `th border-bottom must use 2px solid var(--md-wysiwyg-border-strong), got: ${thBorderBottom}`,
    );

    // Existing CSP-safe column alignment selectors preserved
    for (const align of ['left', 'center', 'right']) {
      const tdAlign = getCascadedDeclarations(rules, (s) =>
        isProseMirrorElementSelector(s, `td[data-align="${align}"]`),
      );
      assert.strictEqual(tdAlign.get('text-align'), align);
    }
  });

  test('TC-DPSA-022: editor.css defines theme-resilient border tokens for Light, Dark, and High Contrast without hex', () => {
    const css = readRepoFile('media/editor.css');
    const rules = parseCssRules(css);
    const requiredTokens = [
      '--md-wysiwyg-border-subtle',
      '--md-wysiwyg-border-strong',
      '--md-wysiwyg-table-header-bg',
    ];

    const lightDecls = getCascadedDeclarations(
      rules,
      (s) => s === ':root' || s === 'body.vscode-light' || s === '.vscode-light',
    );
    const darkDecls = getCascadedDeclarations(
      rules,
      (s) => s === ':root' || s === 'body.vscode-dark' || s === '.vscode-dark',
    );
    const hcDecls = getCascadedDeclarations(
      rules,
      (s) =>
        s === ':root' ||
        s === 'body.vscode-high-contrast' ||
        s === '.vscode-high-contrast' ||
        s === 'body.vscode-high-contrast-light' ||
        s === '.vscode-high-contrast-light',
    );

    const hasExplicitLight = rules.some((r) =>
      r.selectors.some((s) => s === 'body.vscode-light' || s === '.vscode-light'),
    );
    const hasExplicitDark = rules.some((r) =>
      r.selectors.some((s) => s === 'body.vscode-dark' || s === '.vscode-dark'),
    );
    const hasExplicitHc = rules.some((r) =>
      r.selectors.some((s) => s === 'body.vscode-high-contrast' || s === '.vscode-high-contrast'),
    );
    assert.ok(hasExplicitLight, 'must define explicit .vscode-light token rules');
    assert.ok(hasExplicitDark, 'must define explicit .vscode-dark token rules');
    assert.ok(hasExplicitHc, 'must define explicit .vscode-high-contrast token rules');

    for (const token of requiredTokens) {
      for (const [themeName, decls] of [
        ['light', lightDecls],
        ['dark', darkDecls],
        ['high-contrast', hcDecls],
      ] as const) {
        const val = decls.get(token);
        assert.ok(val, `${themeName} must define ${token}`);
        assert.ok(
          val!.includes('rgba(') || val!.includes('var(--vscode-'),
          `${themeName} ${token} must use rgba(...) or var(--vscode-*), got: ${val}`,
        );
      }
    }

    const hcCombined = `${hcDecls.get('--md-wysiwyg-border-subtle') ?? ''} ${hcDecls.get('--md-wysiwyg-border-strong') ?? ''}`;
    assert.ok(
      hcCombined.includes('var(--vscode-contrastBorder'),
      'High Contrast border tokens must prioritize var(--vscode-contrastBorder)',
    );
  });

  test('TC-DPSA-023: editor.css contains zero hardcoded #hex color literals (TC-013 preserved)', () => {
    const css = readRepoFile('media/editor.css');
    const hexMatches = css.match(/#[0-9a-fA-F]{3,8}\b/g);
    assert.strictEqual(
      hexMatches,
      null,
      `media/editor.css must not contain hardcoded #hex color literals, found: ${hexMatches?.join(', ') ?? ''}`,
    );
  });
});
