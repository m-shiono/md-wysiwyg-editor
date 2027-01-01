import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import * as vscode from 'vscode';
import { arb, assertProperty } from '../../helpers/pbt';
import { bootEditorWebviewInJsdom } from '../../helpers/webview-jsdom-harness';
import * as serializerMod from '../../../serializers/markdown-serializer';
import * as imageNumberingMod from '../../../utils/image-numbering';
import * as imageUriRewriteMod from '../../../utils/image-uri-rewrite';
import * as editorAssistMod from '../../../utils/editor-assist';
import { applyDisplayUriRewrite } from '../../../utils/preview-projection';
import { convertMarkdownToStandaloneHtml } from '../../../commands/export-document';
import { MarkdownDocument } from '../../../providers/markdown-document';
import { MarkdownEditorProvider } from '../../../providers/markdown-editor-provider';
import type * as vscodeMockTypes from '../../mocks/vscode';

type VscodeTestShim = typeof vscode &
  typeof vscodeMockTypes & {
    setMockInputBoxHandler: (
      handler:
        ((options?: unknown) => string | undefined | Promise<string | undefined>) | undefined,
    ) => void;
  };

const mockVscode = vscode as unknown as VscodeTestShim;

type ResolvedSerializeOptions = {
  tablePipeAlignment: 'aligned' | 'compact';
  bullet: '-' | '*' | '+';
  emphasis: '*' | '_';
  strong: '**' | '__';
  rule: '-' | '*' | '_';
  listItemIndent: 'one' | 'tab' | 'mixed';
};

type SaveDirResult = {
  relativeDir: string;
  resolvedDir: string;
  fellBack: boolean;
  reason?: string;
};

type TemplateResult = {
  template: string;
  fellBack: boolean;
  reason?: string;
};

type RealPathResult =
  { ok: true; realRoot: string; realTarget: string } | { ok: false; reason: string };

type ShiftHeadingResult = {
  updatedText: string;
  newSelectionStart: number;
  newSelectionEnd: number;
  changed: boolean;
};

type TocResolvedOptions = {
  minLevel: number;
  maxLevel: number;
  slugStyle: 'github' | 'gitlab';
  respectOmitComment: boolean;
};

type PathSecurityModule = {
  isSameRealPath?: (a: string, b: string) => boolean;
  isRealPathWithinRoot?: (realTarget: string, realRoot: string) => boolean;
  resolveRealPathWithinRoot?: (
    allowedRoot: string,
    targetPath: string,
    cachedRealRoot?: string,
  ) => RealPathResult;
  resolveRealPathWithinRootAsync?: (
    allowedRoot: string,
    targetPath: string,
    options?: { allowMissingLeaf?: boolean; cachedRealRoot?: string },
  ) => Promise<RealPathResult>;
};

function requireExport<T extends (...args: never[]) => unknown>(
  mod: Record<string, unknown>,
  exportName: string,
  label: string,
): T {
  const candidate = mod[exportName];
  assert.strictEqual(
    typeof candidate,
    'function',
    `Planned export "${exportName}" missing on ${label}`,
  );
  return candidate as T;
}

function loadPathSecurityModule(): PathSecurityModule {
  const jsPath = path.resolve(process.cwd(), 'out/utils/path-security.js');
  assert.ok(
    fs.existsSync(jsPath),
    'Planned module "src/utils/path-security.ts" (out/utils/path-security.js) missing',
  );
  return require(jsPath) as PathSecurityModule;
}

function readPackageJson(): {
  dependencies?: Record<string, string>;
  contributes?: {
    commands?: Array<{ command: string; title: string }>;
    keybindings?: Array<{ command: string; key: string; mac?: string }>;
    configuration?: {
      properties?: Record<
        string,
        {
          type?: string;
          scope?: string;
          enum?: string[];
          default?: unknown;
          minimum?: number;
          maximum?: number;
        }
      >;
    };
  };
} {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8');
  return JSON.parse(raw) as ReturnType<typeof readPackageJson>;
}

const getResolveSerializeOptions = () =>
  requireExport<(raw?: unknown) => ResolvedSerializeOptions>(
    serializerMod as unknown as Record<string, unknown>,
    'resolveSerializeOptions',
    'src/serializers/markdown-serializer.ts',
  );

const getBuildSerializeOptionsCacheKey = () =>
  requireExport<(options?: unknown) => string>(
    serializerMod as unknown as Record<string, unknown>,
    'buildSerializeOptionsCacheKey',
    'src/serializers/markdown-serializer.ts',
  );

const getCleanImageSrc = () =>
  requireExport<(src?: string | null, originalSrc?: string | null) => string>(
    serializerMod as unknown as Record<string, unknown>,
    'cleanImageSrc',
    'src/serializers/markdown-serializer.ts',
  );

const getResolveImageSaveDirectory = () =>
  requireExport<
    (
      rawTemplate: unknown,
      ctx: { docUri: string; workspaceRootUri?: string; date?: Date },
    ) => SaveDirResult
  >(
    imageNumberingMod as unknown as Record<string, unknown>,
    'resolveImageSaveDirectory',
    'src/utils/image-numbering.ts',
  );

const getResolveImageFileNameTemplate = () =>
  requireExport<(rawTemplate: unknown) => TemplateResult>(
    imageNumberingMod as unknown as Record<string, unknown>,
    'resolveImageFileNameTemplate',
    'src/utils/image-numbering.ts',
  );

const getFormatImageFilenameFromTemplate = () =>
  requireExport<
    (
      template: string,
      sequence: number,
      extension: string,
      ctx?: { docname?: string; name?: string; date?: Date },
    ) => string
  >(
    imageNumberingMod as unknown as Record<string, unknown>,
    'formatImageFilenameFromTemplate',
    'src/utils/image-numbering.ts',
  );

const getValidateImageRenameInput = () =>
  requireExport<(input: string) => string | undefined>(
    imageNumberingMod as unknown as Record<string, unknown>,
    'validateImageRenameInput',
    'src/utils/image-numbering.ts',
  );

const getSanitizeImageSegment = () =>
  requireExport<(raw: unknown, fallback?: string, maxLength?: number) => string>(
    imageNumberingMod as unknown as Record<string, unknown>,
    'sanitizeImageSegment',
    'src/utils/image-numbering.ts',
  );

const getResolveUniqueImageFilename = () =>
  requireExport<(baseName: string, extension: string, existingNames: readonly string[]) => string>(
    imageNumberingMod as unknown as Record<string, unknown>,
    'resolveUniqueImageFilename',
    'src/utils/image-numbering.ts',
  );

const getBuildDocumentRelativeImagePath = () =>
  requireExport<(docDirPath: string, targetFilePath: string) => string>(
    imageNumberingMod as unknown as Record<string, unknown>,
    'buildDocumentRelativeImagePath',
    'src/utils/image-numbering.ts',
  );

const getResolveTocOptions = () =>
  requireExport<(raw?: Record<string, unknown>) => TocResolvedOptions>(
    editorAssistMod as unknown as Record<string, unknown>,
    'resolveTocOptions',
    'src/utils/editor-assist.ts',
  );

const getShiftHeadingLevels = () =>
  requireExport<
    (markdown: string, startOffset: number, endOffset: number, delta: -1 | 1) => ShiftHeadingResult
  >(
    editorAssistMod as unknown as Record<string, unknown>,
    'shiftHeadingLevels',
    'src/utils/editor-assist.ts',
  );

const isSafeImagePathExt = imageNumberingMod.isSafeImagePath as unknown as (
  mdUri: string,
  imageRelativePath: string,
  options?: { allowedRootPath?: string; docDirPath?: string },
) => boolean;

const getNextImageSequenceExt = imageNumberingMod.getNextImageSequence as unknown as (
  filenames: string[],
  template?: string,
) => number;

const extractOutlineHeadingsExt = editorAssistMod.extractOutlineHeadings as unknown as (
  markdown: string,
  options?: Partial<TocResolvedOptions>,
) => editorAssistMod.OutlineHeadingItem[];

const generateTableOfContentsExt = editorAssistMod.generateTableOfContents as unknown as (
  markdown: string,
  options?: Partial<Omit<TocResolvedOptions, 'respectOmitComment'>>,
) => string;

const updateOrInsertTableOfContentsExt =
  editorAssistMod.updateOrInsertTableOfContents as unknown as (
    markdown: string,
    options?: Partial<Omit<TocResolvedOptions, 'respectOmitComment'>>,
  ) => string;

const serializeMarkdownExt = serializerMod.serializeMarkdown as unknown as (
  doc: serializerMod.TipTapDoc,
  options?: Record<string, unknown>,
) => string;

async function openProviderEditor(
  uri: vscode.Uri,
  markdownText: string,
  options?: { readonly?: boolean },
): Promise<{
  doc: MarkdownDocument;
  panel: vscodeMockTypes.MockWebviewPanel;
  provider: MarkdownEditorProvider;
}> {
  mockVscode.setMockFile(uri, markdownText);
  const created = await MarkdownDocument.create(uri, undefined);
  assert.ok(created, 'MarkdownDocument.create must return document');
  const doc: MarkdownDocument = created;
  const panel = mockVscode.createMockWebviewPanel('md-wysiwyg-editor.wysiwyg', 'test.md');
  const context = mockVscode.createMockExtensionContext('/ext');
  if (options?.readonly) {
    await context.workspaceState.update('readonly', true);
  }
  const marpManager = {
    updatePreview: () => undefined,
  } as unknown as ConstructorParameters<typeof MarkdownEditorProvider>[1];
  const provider = new MarkdownEditorProvider(
    context as unknown as vscode.ExtensionContext,
    marpManager,
  );
  await provider.resolveCustomEditor(
    doc,
    panel as unknown as vscode.WebviewPanel,
    new vscode.CancellationTokenSource().token,
  );
  return { doc, panel, provider };
}

function tinyPngBase64(): string {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
}

function makeFixedDate(): Date {
  return new Date(2027, 0, 5, 9, 4, 7);
}

suite('tier1-enhancements (#8 format / #4 image / #6 toc & headings)', () => {
  setup(() => {
    mockVscode.resetVscodeMock();
  });

  // =========================================================================
  // A. #8 Output Markdown formatting options, cache key, live sync (TC-T1-001..012)
  // =========================================================================
  suite('A. #8 output format options & cache key', () => {
    const sampleMd = [
      '- item a',
      '- item b',
      '  - nested c',
      '',
      '*em* and **bold**',
      '',
      '---',
      '',
      '| A | Long Header |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
    ].join('\n');

    test('TC-T1-001: resolveSerializeOptions defaults are byte-identical with omitted options', () => {
      const resolveSerializeOptions = getResolveSerializeOptions();
      const defaults = resolveSerializeOptions({});
      assert.deepStrictEqual(defaults, {
        tablePipeAlignment: 'aligned',
        bullet: '-',
        emphasis: '*',
        strong: '**',
        rule: '-',
        listItemIndent: 'one',
      });
      const parsed = serializerMod.parseMarkdown(sampleMd);
      assert.strictEqual(
        serializeMarkdownExt(parsed, defaults),
        serializerMod.serializeMarkdown(parsed),
      );
    });

    test('TC-T1-002: bullet option supports "-", "*", "+" and preserves bulletList AST', () => {
      const doc = serializerMod.parseMarkdown('- a\n- b\n  - c\n');
      for (const bullet of ['-', '*', '+'] as const) {
        const out = serializeMarkdownExt(doc, { bullet });
        assert.ok(out.startsWith(`${bullet} a`), `expected bullet ${bullet} in ${out}`);
        assert.ok(out.includes(`${bullet} b`), `expected bullet ${bullet} in ${out}`);
        assert.ok(out.includes(`${bullet} c`), `expected nested bullet ${bullet} in ${out}`);
        assert.strictEqual(serializerMod.parseMarkdown(out).content[0].type, 'bulletList');
      }
    });

    test('TC-T1-003: emphasis/strong map "**"/"__" cleanly to mdast-util-to-markdown', () => {
      const doc = serializerMod.parseMarkdown('*em* and **bold**\n');
      const cases: Array<{ emphasis: '*' | '_'; strong: '**' | '__'; expected: string }> = [
        { emphasis: '_', strong: '__', expected: '_em_ and __bold__\n' },
        { emphasis: '*', strong: '**', expected: '*em* and **bold**\n' },
        { emphasis: '_', strong: '**', expected: '_em_ and **bold**\n' },
        { emphasis: '*', strong: '__', expected: '*em* and __bold__\n' },
      ];
      for (const c of cases) {
        assert.strictEqual(
          serializeMarkdownExt(doc, { emphasis: c.emphasis, strong: c.strong }),
          c.expected,
        );
      }
    });

    test('TC-T1-004: rule option emits "---", "***", "___"', () => {
      const doc = serializerMod.parseMarkdown('a\n\n---\n\nb\n');
      assert.ok(serializeMarkdownExt(doc, { rule: '-' }).includes('\n---\n'));
      assert.ok(serializeMarkdownExt(doc, { rule: '*' }).includes('\n***\n'));
      assert.ok(serializeMarkdownExt(doc, { rule: '_' }).includes('\n___\n'));
    });

    test('TC-T1-005: listItemIndent supports "one", "tab", "mixed" with 2-round convergence', () => {
      const doc = serializerMod.parseMarkdown('- first\n\n  second para\n');
      const outputs: Record<string, string> = {};
      for (const listItemIndent of ['one', 'tab', 'mixed'] as const) {
        const s1 = serializeMarkdownExt(doc, { listItemIndent });
        const s2 = serializeMarkdownExt(serializerMod.parseMarkdown(s1), { listItemIndent });
        assert.strictEqual(s2, s1);
        assert.strictEqual(serializerMod.parseMarkdown(s1).content[0].type, 'bulletList');
        outputs[listItemIndent] = s1;
      }
      assert.notStrictEqual(
        outputs.tab,
        outputs.one,
        'listItemIndent "tab" must differ from "one"',
      );
      assert.ok(
        outputs.one.startsWith('- first\n'),
        `expected single-space indent for "one", got ${JSON.stringify(outputs.one)}`,
      );
      assert.ok(
        outputs.tab.startsWith('-   first\n'),
        `expected 4-column tab-stop indent for "tab", got ${JSON.stringify(outputs.tab)}`,
      );
    });

    test('TC-T1-006: resolveSerializeOptions safely falls back on hostile untrusted settings', () => {
      const resolveSerializeOptions = getResolveSerializeOptions();
      const expected = {
        tablePipeAlignment: 'aligned',
        bullet: '-',
        emphasis: '*',
        strong: '**',
        rule: '-',
        listItemIndent: 'one',
      };
      const hostileInputs: unknown[] = [
        {
          bullet: 'x',
          emphasis: '**',
          strong: '***',
          rule: '=',
          listItemIndent: 'four',
          tablePipeAlignment: 123,
          fence: '~',
          bulletOrdered: ')',
        },
        JSON.parse('{"__proto__":{"bullet":"+"}}'),
        null,
        undefined,
        [],
        42,
      ];
      for (const input of hostileInputs) {
        const resolved = resolveSerializeOptions(input);
        assert.deepStrictEqual(resolved, expected);
        assert.strictEqual('fence' in resolved, false);
        assert.strictEqual('bulletOrdered' in resolved, false);
      }
    });

    test('TC-T1-007: MarkdownDocument _lastSerializedCache key covers all 6 SerializeOptions fields', async () => {
      const buildKey = getBuildSerializeOptionsCacheKey();
      const base = {
        tablePipeAlignment: 'aligned',
        bullet: '-',
        emphasis: '*',
        strong: '**',
        rule: '-',
        listItemIndent: 'one',
      };
      const mutations = [
        { ...base, tablePipeAlignment: 'compact' },
        { ...base, bullet: '*' },
        { ...base, emphasis: '_' },
        { ...base, strong: '__' },
        { ...base, rule: '*' },
        { ...base, listItemIndent: 'tab' },
      ];
      const baseKey = buildKey(base);
      for (const mutated of mutations) {
        assert.notStrictEqual(buildKey(mutated), baseKey);
      }

      const uri = vscode.Uri.file('/ws/cache-key.md');
      mockVscode.setMockFile(uri, sampleMd);
      const doc = (await MarkdownDocument.create(uri, undefined))!;
      try {
        const invalidate = (doc as unknown as { invalidateSerializeCache?: () => void })
          .invalidateSerializeCache;
        assert.strictEqual(
          typeof invalidate,
          'function',
          'MarkdownDocument.invalidateSerializeCache missing',
        );
        const parsed = serializerMod.parseMarkdown(sampleMd);
        doc.updateDoc(parsed, 'seed', { syncWebview: false });

        mockVscode.setMockConfiguration('md-wysiwyg-editor', { 'format.bullet': '*' }, uri);
        invalidate!();
        doc.updateDoc(serializerMod.parseMarkdown('- changed\n'), 'edit-bullet', {
          syncWebview: false,
        });
        assert.ok(
          doc.markdownText.startsWith('* '),
          `expected * bullet after invalidation, got ${doc.markdownText}`,
        );
      } finally {
        doc.dispose();
      }
    });

    test('TC-T1-008: format.* config change invalidates cache without dirtying clean document', async () => {
      const uri = vscode.Uri.file('/ws/format-nodirty.md');
      const { doc, panel } = await openProviderEditor(uri, '- a\n');
      try {
        assert.strictEqual(doc.isDirty, false);
        assert.strictEqual(doc.undoDepth, 0);
        mockVscode.setMockConfiguration('md-wysiwyg-editor', { 'format.bullet': '*' }, uri);
        mockVscode.fireMockConfigurationChange(['md-wysiwyg-editor.format.bullet'], uri);

        assert.strictEqual(doc.markdownText, '- a\n');
        assert.strictEqual(doc.isDirty, false);
        assert.strictEqual(doc.undoDepth, 0);

        doc.updateDoc(serializerMod.parseMarkdown('- a\n- b\n'), 'edit', { syncWebview: false });
        assert.ok(
          doc.markdownText.includes('* b'),
          `expected new bullet '*' on next edit, got ${JSON.stringify(doc.markdownText)}`,
        );
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-009: unrelated config changes and post-dispose events do not trigger errors or leaks', async () => {
      const uri = vscode.Uri.file('/ws/format-scope.md');
      const otherUri = vscode.Uri.file('/ws/other.md');
      const { doc, panel } = await openProviderEditor(uri, '- a\n');
      try {
        panel.webview.postedMessages.length = 0;
        mockVscode.fireMockConfigurationChange(['editor.fontSize'], uri);
        mockVscode.fireMockConfigurationChange(['md-wysiwyg-editor.format.bullet'], otherUri);
        assert.strictEqual(panel.webview.postedMessages.length, 0);
        assert.strictEqual(doc.isDirty, false);

        panel.dispose();
        mockVscode.fireMockConfigurationChange(['md-wysiwyg-editor.format.bullet'], uri);
        assert.strictEqual(panel.webview.postedMessages.length, 0);
      } finally {
        doc.dispose();
      }
    });

    test('TC-T1-010: serializeMarkdown is byte-identical across 10 repeated calls', () => {
      const doc = serializerMod.parseMarkdown(sampleMd);
      const first = serializerMod.serializeMarkdown(doc);
      for (let i = 0; i < 9; i++) {
        assert.strictEqual(serializerMod.serializeMarkdown(doc), first);
      }
    });

    test('TC-T1-011: package.json defines the 5 format.* resource settings without fence/bulletOrdered/incrementListMarker', () => {
      const props = readPackageJson().contributes?.configuration?.properties ?? {};
      const expectedDefs: Record<string, { enum: string[]; default: string }> = {
        'md-wysiwyg-editor.format.bullet': { enum: ['-', '*', '+'], default: '-' },
        'md-wysiwyg-editor.format.emphasis': { enum: ['*', '_'], default: '*' },
        'md-wysiwyg-editor.format.strong': { enum: ['**', '__'], default: '**' },
        'md-wysiwyg-editor.format.rule': { enum: ['-', '*', '_'], default: '-' },
        'md-wysiwyg-editor.format.listItemIndent': {
          enum: ['one', 'tab', 'mixed'],
          default: 'one',
        },
      };
      for (const [key, def] of Object.entries(expectedDefs)) {
        const entry = props[key];
        assert.ok(entry, `missing configuration key: ${key}`);
        assert.strictEqual(entry.scope, 'resource');
        assert.deepStrictEqual(entry.enum, def.enum);
        assert.strictEqual(entry.default, def.default);
      }
      assert.strictEqual('md-wysiwyg-editor.format.fence' in props, false);
      assert.strictEqual('md-wysiwyg-editor.format.bulletOrdered' in props, false);
      assert.strictEqual('md-wysiwyg-editor.format.incrementListMarker' in props, false);
    });

    test('TC-T1-012: bullet "*" + rule "*" + emphasis "*" + strong "**" converges cleanly', () => {
      const opts = { bullet: '*', rule: '*', emphasis: '*', strong: '**' };
      const s1 = serializeMarkdownExt(serializerMod.parseMarkdown('* a\n\n***\n'), opts);
      const s2 = serializeMarkdownExt(serializerMod.parseMarkdown(s1), opts);
      assert.strictEqual(s2, s1);
      const parsed = serializerMod.parseMarkdown(s1);
      assert.ok(parsed.content.some((n) => n.type === 'horizontalRule'));
    });
  });

  // =========================================================================
  // B. #4 Image saveDirectory, fileNameTemplate, rename prompt, cleanImageSrc (TC-T1-013..031)
  // =========================================================================
  suite('B. #4 image storage, naming templates, rename, and cleanImageSrc', () => {
    test('TC-T1-013: resolveImageSaveDirectory expands default and allowed tokens', () => {
      const resolveSaveDir = getResolveImageSaveDirectory();
      const ctx = {
        docUri: 'file:///ws/docs/my-guide.md',
        workspaceRootUri: 'file:///ws',
        date: makeFixedDate(),
      };
      assert.strictEqual(resolveSaveDir('img', ctx).relativeDir, 'img');
      assert.strictEqual(resolveSaveDir('assets/${filename}', ctx).relativeDir, 'assets/my-guide');
      assert.strictEqual(
        resolveSaveDir('${workspaceFolder}/assets/${year}/${month}/${day}', ctx).relativeDir,
        '../assets/2027/01/05',
      );
      assert.strictEqual(
        resolveSaveDir('media/${year}-${month}', ctx).relativeDir,
        'media/2027-01',
      );
    });

    test('TC-T1-014: ${workspaceFolder} falls back to document parent dir for standalone files', () => {
      const resolveSaveDir = getResolveImageSaveDirectory();
      const res = resolveSaveDir('${workspaceFolder}/assets', {
        docUri: 'file:///standalone/note.md',
        workspaceRootUri: undefined,
        date: makeFixedDate(),
      });
      assert.strictEqual(res.fellBack, false);
      assert.strictEqual(res.relativeDir, 'assets');
      assert.ok(res.resolvedDir.endsWith('/standalone/assets'));
    });

    test('TC-T1-015: hostile saveDirectory values fall back to "img" safely', () => {
      const resolveSaveDir = getResolveImageSaveDirectory();
      const hostile = [
        '/etc/passwd',
        'C:\\Windows\\Temp',
        '../../../../tmp',
        '${workspaceFolder}/../outside',
        'img\\sub',
        'img\0evil',
        'https://evil.example/img',
        'file:///tmp',
        '//evil/share',
        '.git/hooks',
        'assets/.GIT/objects',
        'CON/img',
        'assets/PRN',
        'assets.',
        'assets ',
        '',
        '   ',
        123,
        '${unknown}/img',
      ];
      for (const raw of hostile) {
        const res = resolveSaveDir(raw, {
          docUri: 'file:///ws/docs/page.md',
          workspaceRootUri: 'file:///ws',
          date: makeFixedDate(),
        });
        assert.strictEqual(
          res.relativeDir,
          'img',
          `hostile saveDirectory not blocked: ${String(raw)}`,
        );
        assert.strictEqual(res.fellBack, true);
      }
    });

    test('TC-T1-016: sanitizeImageSegment cleans hostile .md docnames safely', () => {
      const sanitize = getSanitizeImageSegment();
      assert.ok(!/[\\/]|\.\.|\0/.test(sanitize('../evil', 'doc')));
      assert.strictEqual(sanitize('CON', 'doc'), 'doc');
      assert.strictEqual(sanitize('...', 'doc'), 'doc');
      assert.ok(sanitize('a'.repeat(150), 'doc').length <= 120);
      assert.ok(sanitize('my report (v2) 日本語', 'doc').length > 0);
    });

    test('TC-T1-017: formatImageFilenameFromTemplate expands all tokens with ${timestamp}=YYYYMMDD-HHmmss pinned', () => {
      const formatFromTemplate = getFormatImageFilenameFromTemplate();
      const date = makeFixedDate();
      assert.strictEqual(
        formatFromTemplate('image-${seq:4}', 1, 'png', { docname: 'spec', date }),
        'image-0001.png',
      );
      assert.strictEqual(
        formatFromTemplate('${docname}-${date}-${time}-${timestamp}-${name}-${seq:2}', 1, 'png', {
          docname: 'spec',
          name: 'hero banner.JPG',
          date,
        }),
        'spec-20270105-090407-20270105-090407-hero-banner-01.png',
      );
      assert.strictEqual(
        formatFromTemplate('${name}-${timestamp}', 1, 'png', { docname: 'spec', date }),
        'image-20270105-090407.png',
      );
    });

    test('TC-T1-018: ${seq:N} clamps width to [1, 8] and never truncates overflow digits', () => {
      const formatFromTemplate = getFormatImageFilenameFromTemplate();
      const cases: Array<[string, number, string]> = [
        ['img-${seq}', 5, 'img-0005.png'],
        ['img-${seq:0}', 5, 'img-5.png'],
        ['img-${seq:-3}', 5, 'img-5.png'],
        ['img-${seq:1}', 5, 'img-5.png'],
        ['img-${seq:4}', 5, 'img-0005.png'],
        ['img-${seq:8}', 5, 'img-00000005.png'],
        ['img-${seq:9}', 5, 'img-00000005.png'],
        ['img-${seq:999}', 5, 'img-00000005.png'],
        ['img-${seq:abc}', 5, 'img-0005.png'],
        ['img-${seq:3}', 12345, 'img-12345.png'],
      ];
      for (const [tmpl, seq, expected] of cases) {
        assert.strictEqual(formatFromTemplate(tmpl, seq, 'png'), expected, `template=${tmpl}`);
      }
    });

    test('TC-T1-019: resolveUniqueImageFilename appends -2, -3, ... without overwriting existing/symlinks', () => {
      const unique = getResolveUniqueImageFilename();
      assert.strictEqual(
        unique('spec-diagram', 'png', [
          'spec-diagram.png',
          'spec-diagram-2.png',
          'spec-diagram-3.png',
        ]),
        'spec-diagram-4.png',
      );
    });

    test('TC-T1-020: getNextImageSequence escapes regex metacharacters and avoids ReDoS', () => {
      const tmpl = 'img.(a+)+[v1]$^{foo}?*-${seq:3}';
      const files = [
        'img.(a+)+[v1]$^{foo}?*-007.png',
        ...Array.from({ length: 500 }, (_, i) => `${'a'.repeat(5000)}!${i}.png`),
      ];
      const t0 = performance.now();
      const next = getNextImageSequenceExt(files, tmpl);
      const elapsed = performance.now() - t0;
      assert.strictEqual(next, 8);
      assert.ok(elapsed < 50, `getNextImageSequence took ${elapsed.toFixed(1)}ms`);
    });

    test('TC-T1-020: regression — template whitespace matches sanitized filenames and adjacent wildcards avoid backtracking', () => {
      const formatFromTemplate = getFormatImageFilenameFromTemplate();
      assert.strictEqual(formatFromTemplate('my photo-${seq}', 1, 'png'), 'my-photo-0001.png');
      assert.strictEqual(getNextImageSequenceExt(['my-photo-0001.png'], 'my photo-${seq}'), 2);

      const adjacentTemplate = '${docname}${name}-${seq}';
      assert.strictEqual(getNextImageSequenceExt(['spec-hero-0003.png'], adjacentTemplate), 4);
      const longNonMatching = [
        `${'a'.repeat(50000)}-x.png`,
        `${'a1'.repeat(20000)}-!.png`,
        `${'1'.repeat(50000)}!`,
      ];
      const t0 = performance.now();
      const next = getNextImageSequenceExt(longNonMatching, adjacentTemplate);
      const elapsed = performance.now() - t0;
      assert.strictEqual(next, 1);
      assert.ok(elapsed < 100, `adjacent wildcard template took ${elapsed.toFixed(1)}ms`);
    });

    test('TC-T1-021: promptForFilename default false never calls showInputBox', async () => {
      const uri = vscode.Uri.file('/ws/prompt-off.md');
      mockVscode.workspace.workspaceFolders = [
        { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 },
      ];
      let promptCalls = 0;
      mockVscode.setMockInputBoxHandler(() => {
        promptCalls += 1;
        return 'custom';
      });
      const { doc, panel } = await openProviderEditor(uri, '# Hello\n');
      try {
        panel.webview.simulateReceiveMessage({
          type: 'pasteImage',
          mime: 'image/png',
          dataBase64: tinyPngBase64(),
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(promptCalls, 0);
        assert.strictEqual(
          panel.webview.postedMessages.filter(
            (m) => (m as { type?: string }).type === 'imageInserted',
          ).length,
          1,
        );
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-022: promptForFilename true calls showInputBox once for single paste and saves custom name', async () => {
      const uri = vscode.Uri.file('/ws/prompt-on.md');
      mockVscode.workspace.workspaceFolders = [
        { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 },
      ];
      mockVscode.setMockConfiguration(
        'md-wysiwyg-editor',
        { 'image.promptForFilename': true },
        uri,
      );
      const seenValues: Array<string | undefined> = [];
      mockVscode.setMockInputBoxHandler((opts) => {
        seenValues.push((opts as { value?: string } | undefined)?.value);
        return 'arch-diagram';
      });
      const { doc, panel } = await openProviderEditor(uri, '# Hello\n');
      try {
        panel.webview.simulateReceiveMessage({
          type: 'pasteImage',
          mime: 'image/png',
          dataBase64: tinyPngBase64(),
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(seenValues.length, 1);
        assert.strictEqual(seenValues[0], 'image-0001');
        const inserted = panel.webview.postedMessages.find(
          (m) => (m as { type?: string }).type === 'imageInserted',
        ) as { relativePath?: string } | undefined;
        assert.strictEqual(inserted?.relativePath, 'img/arch-diagram.png');
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-023: promptForFilename cancel aborts silently without write or dirty change', async () => {
      const uri = vscode.Uri.file('/ws/prompt-cancel.md');
      mockVscode.workspace.workspaceFolders = [
        { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 },
      ];
      mockVscode.setMockConfiguration(
        'md-wysiwyg-editor',
        { 'image.promptForFilename': true },
        uri,
      );
      mockVscode.setMockInputBoxHandler(() => undefined);
      const { doc, panel } = await openProviderEditor(uri, '# Hello\n');
      try {
        panel.webview.simulateReceiveMessage({
          type: 'pasteImage',
          mime: 'image/png',
          dataBase64: tinyPngBase64(),
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(
          panel.webview.postedMessages.filter(
            (m) => (m as { type?: string }).type === 'imageInserted',
          ).length,
          0,
        );
        assert.strictEqual(doc.isDirty, false);
        assert.strictEqual(mockVscode.getRecordedMessages().length, 0);
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-024: validateImageRenameInput rejects unsafe names and accepts 120-char valid names', () => {
      const validate = getValidateImageRenameInput();
      const rejected = [
        '',
        '   ',
        'a/b',
        'a\\b',
        '..',
        'a\0b',
        'a<b>c',
        'a:b',
        'a"b',
        'a|b',
        'a?b',
        'a*b',
        'a\x07b',
        'CON',
        'con.png',
        'PRN',
        'AUX',
        'NUL',
        'COM1',
        'COM9',
        'LPT1',
        'LPT9',
        'trailing.',
        'trailing ',
        'a'.repeat(121),
      ];
      for (const bad of rejected) {
        const res = validate(bad);
        assert.ok(
          typeof res === 'string' && res.length > 0,
          `expected rejection for ${JSON.stringify(bad)}`,
        );
      }
      assert.strictEqual(validate('a'.repeat(120)), undefined);
      assert.strictEqual(validate('diagram_01.v2'), undefined);
    });

    test('TC-T1-024: regression — validateImageRenameInput rejects dotfiles and leading/trailing whitespace', () => {
      const validate = getValidateImageRenameInput();
      const rejected = [
        '.env',
        '.git',
        '.hidden',
        '.gitignore',
        '.png',
        '  CON',
        'CON  ',
        '  .git',
        ' .env',
        '  valid',
        'valid  ',
        '\tdiagram',
        'diagram\t',
      ];
      for (const bad of rejected) {
        const res = validate(bad);
        assert.ok(
          typeof res === 'string' && res.length > 0,
          `expected rejection for ${JSON.stringify(bad)}`,
        );
      }
    });

    test('TC-T1-025: rename keeps validated MIME extension locked against .html/.svg spoofing', async () => {
      const uri = vscode.Uri.file('/ws/prompt-ext.md');
      mockVscode.workspace.workspaceFolders = [
        { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 },
      ];
      mockVscode.setMockConfiguration(
        'md-wysiwyg-editor',
        { 'image.promptForFilename': true },
        uri,
      );
      mockVscode.setMockInputBoxHandler(() => 'photo.html');
      const { doc, panel } = await openProviderEditor(uri, '# Hello\n');
      try {
        panel.webview.simulateReceiveMessage({
          type: 'pasteImage',
          mime: 'image/png',
          dataBase64: tinyPngBase64(),
        });
        await new Promise((r) => setTimeout(r, 20));
        const inserted = panel.webview.postedMessages.find(
          (m) => (m as { type?: string }).type === 'imageInserted',
        ) as { relativePath?: string } | undefined;
        assert.ok(
          inserted?.relativePath?.endsWith('.png'),
          `extension spoofed: ${inserted?.relativePath}`,
        );
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-026: buildDocumentRelativeImagePath always produces document-relative links (UD-002=A)', () => {
      const buildRel = getBuildDocumentRelativeImagePath();
      assert.strictEqual(
        buildRel('/ws/docs/guide', '/ws/assets/img/diagram-01.png'),
        '../../assets/img/diagram-01.png',
      );
    });

    test('TC-T1-027: package.json defines 3 image.* resource settings and no image.pathStyle', () => {
      const props = readPackageJson().contributes?.configuration?.properties ?? {};
      assert.strictEqual(props['md-wysiwyg-editor.image.saveDirectory']?.scope, 'resource');
      assert.strictEqual(props['md-wysiwyg-editor.image.saveDirectory']?.default, 'img');
      assert.strictEqual(props['md-wysiwyg-editor.image.fileNameTemplate']?.scope, 'resource');
      assert.strictEqual(
        props['md-wysiwyg-editor.image.fileNameTemplate']?.default,
        'image-${seq:4}',
      );
      assert.strictEqual(props['md-wysiwyg-editor.image.promptForFilename']?.scope, 'resource');
      assert.strictEqual(props['md-wysiwyg-editor.image.promptForFilename']?.default, false);
      assert.strictEqual('md-wysiwyg-editor.image.pathStyle' in props, false);
    });

    test('TC-T1-028: imageInserted displaySrc separates display URI from document-relative path', () => {
      mockVscode.workspace.workspaceFolders = [
        { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 },
      ];
      const mdUri = vscode.Uri.file('/ws/docs/guide/page.md');
      const resolver = imageUriRewriteMod.createWebviewUriResolver({
        asWebviewUri: (u) => vscode.Uri.parse(`vscode-webview://test${u.path}`),
      });
      const out = applyDisplayUriRewrite(
        { type: 'imageInserted', relativePath: '../../shared/diagram.png' },
        mdUri,
        resolver,
      ) as { type: 'imageInserted'; relativePath: string; displaySrc?: string };
      assert.strictEqual(out.relativePath, '../../shared/diagram.png');
      assert.strictEqual(out.displaySrc, 'vscode-webview://test/ws/shared/diagram.png');
    });

    test('TC-T1-029: serializeMarkdown prioritizes originalSrc for custom folders (both MD and HTML img)', () => {
      const mdDoc = {
        type: 'doc' as const,
        content: [
          {
            type: 'image',
            attrs: {
              src: 'vscode-webview://abc/ws/assets/図 1.png',
              originalSrc: '../../shared/assets/図 1.png',
              alt: 'x',
            },
          },
          {
            type: 'image',
            attrs: {
              src: 'vscode-webview://abc/ws/assets/図 1.png',
              originalSrc: '../../shared/assets/図 1.png',
              alt: 'x',
              width: '320',
            },
          },
        ],
      };
      const out = serializerMod.serializeMarkdown(mdDoc);
      assert.ok(
        out.includes('![x](../../shared/assets/図 1.png)') ||
          out.includes('![x](<../../shared/assets/図 1.png>)'),
        `expected relative markdown image in ${out}`,
      );
      assert.ok(out.includes('<img src="../../shared/assets/図 1.png" alt="x" width="320" />'));
      assert.ok(!out.includes('vscode-webview://'));
    });

    test('TC-T1-030: cleanImageSrc never leaks absolute OS paths or webview origins', () => {
      const cleanImageSrc = getCleanImageSrc();
      assert.strictEqual(
        cleanImageSrc('https://file+.vscode-resource.vscode-cdn.net/ws/img/a.png', null),
        'img/a.png',
      );
      assert.strictEqual(
        cleanImageSrc(
          'https://file+.vscode-resource.vscode-cdn.net/Users/alice/project/assets/a.png',
          null,
        ),
        '',
      );
      assert.strictEqual(cleanImageSrc('vscode-webview://abc/Users/alice/secret/a.png', null), '');
      assert.strictEqual(
        cleanImageSrc('vscode-webview-resource://abc/C:/Users/alice/a.png', null),
        '',
      );
      assert.strictEqual(cleanImageSrc('vscode-webview://abc/../../etc/passwd.png', null), '');
      assert.strictEqual(cleanImageSrc('vscode-webview://abc/foo%E0%A4%A.png', null), '');
      assert.strictEqual(cleanImageSrc('assets/ok.png', null), 'assets/ok.png');
    });

    test('TC-T1-031: resolveImageFileNameTemplate falls back on invalid templates', () => {
      const resolveTmpl = getResolveImageFileNameTemplate();
      for (const bad of ['', '   ', '../escape-${seq}', 'a/b-${seq}', 'a\\b', 'CON', null, 42]) {
        const res = resolveTmpl(bad);
        assert.strictEqual(res.template, 'image-${seq:4}');
        assert.strictEqual(res.fellBack, true);
      }
    });
  });

  // =========================================================================
  // C. #4 Security, isSafeImagePath generalized, symlinks, schemes, CSP (TC-T1-032..044)
  // =========================================================================
  suite('C. #4 image security, symlinks, and schemes', () => {
    test('TC-T1-032: isSafeImagePath without options preserves img/-only backward compatibility', () => {
      assert.strictEqual(isSafeImagePathExt('file:///ws/doc.md', 'img/image-0001.png'), true);
      assert.strictEqual(isSafeImagePathExt('file:///ws/doc.md', 'assets/a.png'), false);
      assert.strictEqual(isSafeImagePathExt('file:///ws/doc.md', '../evil.png'), false);
    });

    test('TC-T1-033: isSafeImagePath with options accepts strict descendants of allowedRoot only', () => {
      const opts = { allowedRootPath: '/ws', docDirPath: '/ws/docs/guide' };
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/docs/guide/p.md', 'assets/img/foo.png', opts),
        true,
      );
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/docs/guide/p.md', '../../assets/img/foo.png', opts),
        true,
      );
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/docs/guide/p.md', '../../shared/図 1.png', opts),
        true,
      );
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/docs/guide/p.md', '../../../outside.png', opts),
        false,
      );
      assert.strictEqual(isSafeImagePathExt('file:///ws/docs/guide/p.md', '/ws', opts), false);
      assert.strictEqual(isSafeImagePathExt('file:///ws/docs/guide/p.md', '.', opts), false);
    });

    test('TC-T1-034: isSafeImagePath rejects traversal, single/double percent-encoding, and malformed %', () => {
      const opts = { allowedRootPath: '/ws', docDirPath: '/ws/docs' };
      for (const bad of [
        '../../etc/passwd.png',
        'assets/%2e%2e/%2e%2e/secret.png',
        'assets/%252e%252e/%252e%252e/secret.png',
        'assets/%252e%252e%252fsecret.png',
        'assets/..%2f..%2fsecret.png',
        'assets/%E0%A4%A.png',
        'assets/%ZZ.png',
      ]) {
        assert.strictEqual(isSafeImagePathExt('file:///ws/docs/p.md', bad, opts), false, bad);
      }
    });

    test('TC-T1-034: regression — multi-pass percent-encoding blocks 6x+ encoded .. and double-encoded .git while allowing valid %2520', () => {
      const opts = { allowedRootPath: '/ws', docDirPath: '/ws/docs' };
      for (let layers = 0; layers <= 12; layers++) {
        const encDotDot = `${'%25'.repeat(layers)}%2e${'%25'.repeat(layers)}%2e`;
        const p = `assets/${encDotDot}/secret.png`;
        assert.strictEqual(
          isSafeImagePathExt('file:///ws/docs/p.md', p, opts),
          false,
          `layer=${layers} should be rejected: ${p}`,
        );
      }
      const sixLayerRaw = `assets/${'%25'.repeat(6)}2e${'%25'.repeat(6)}2e/secret.png`;
      assert.strictEqual(isSafeImagePathExt('file:///ws/docs/p.md', sixLayerRaw, opts), false);
      for (const bad of [
        'assets/%252egit/a.png',
        'assets/%252e%2567it/a.png',
        'assets/%252EGIT/hooks/a.png',
      ]) {
        assert.strictEqual(isSafeImagePathExt('file:///ws/docs/p.md', bad, opts), false, bad);
      }
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/docs/p.md', '../assets/%2520ok.png', opts),
        true,
      );
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/p.md', '../assets/%2520ok.png', {
          allowedRootPath: '/ws',
          docDirPath: '/ws',
        }),
        false,
      );
    });

    test('TC-T1-035: isSafeImagePath rejects schemes, protocol-relative, NUL, backslash, absolute paths', () => {
      for (const bad of [
        '',
        'assets/a\0.png',
        'assets/a%00.png',
        'assets\\a.png',
        'http://evil/a.png',
        'https://evil/a.png',
        'data:image/png;base64,AA',
        'javascript:alert(1).png',
        'file:///etc/a.png',
        'C:/a.png',
        'C:\\a.png',
        '//evil/a.png',
        '/abs/a.png',
      ]) {
        assert.strictEqual(
          isSafeImagePathExt('file:///ws/docs/p.md', bad, {
            allowedRootPath: '/ws',
            docDirPath: '/ws/docs',
          }),
          false,
          bad,
        );
      }
    });

    test('TC-T1-036: isSafeImagePath rejects dotfiles, .git segments, and disallowed extensions', () => {
      const opts = { allowedRootPath: '/ws', docDirPath: '/ws/docs' };
      for (const bad of [
        '.png',
        'img/.png',
        'assets/.env.png',
        '.git/a.png',
        'assets/.git/hooks/post-commit.png',
        'assets/.GIT/a.png',
        'assets/file.html',
        'assets/file.env',
        'assets/noext',
      ]) {
        assert.strictEqual(isSafeImagePathExt('file:///ws/docs/p.md', bad, opts), false, bad);
      }
    });

    test('TC-T1-037: isSafeImagePath rejects Windows reserved device names across segments', () => {
      const opts = { allowedRootPath: '/ws', docDirPath: '/ws/docs' };
      for (const bad of [
        'assets/CON.png',
        'assets/con.jpg',
        'assets/PRN.svg',
        'assets/AUX.webp',
        'assets/NUL.png',
        'assets/COM1.png',
        'assets/COM9.png',
        'assets/LPT1.png',
        'assets/LPT9.png',
        'assets/CON/a.png',
        'assets/aux.tar.png',
      ]) {
        assert.strictEqual(isSafeImagePathExt('file:///ws/docs/p.md', bad, opts), false, bad);
      }
    });

    test('TC-T1-038: isSafeImagePath rejects trailing dot/space segments while allowing internal spaces', () => {
      const opts = { allowedRootPath: '/ws', docDirPath: '/ws/docs' };
      for (const bad of [
        'assets/a.png.',
        'assets/a.png ',
        'assets./a.png',
        'assets /a.png',
        'assets/dir.. /a.png',
      ]) {
        assert.strictEqual(isSafeImagePathExt('file:///ws/docs/p.md', bad, opts), false, bad);
      }
      assert.strictEqual(
        isSafeImagePathExt('file:///ws/docs/p.md', 'assets/my image.png', opts),
        true,
      );
    });

    test('TC-T1-039: resolveRealPathWithinRootAsync blocks symlink write escapes including missing nested dirs', async () => {
      const pathSec = loadPathSecurityModule();
      assert.strictEqual(typeof pathSec.resolveRealPathWithinRootAsync, 'function');
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't1-sym-write-'));
      const wsRoot = path.join(tmpRoot, 'ws');
      const outside = path.join(tmpRoot, 'outside');
      fs.mkdirSync(wsRoot, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      try {
        fs.symlinkSync(outside, path.join(wsRoot, 'link-out'));
        const res1 = await pathSec.resolveRealPathWithinRootAsync!(
          wsRoot,
          path.join(wsRoot, 'link-out'),
          { allowMissingLeaf: true },
        );
        assert.strictEqual(res1.ok, false);
        const res2 = await pathSec.resolveRealPathWithinRootAsync!(
          wsRoot,
          path.join(wsRoot, 'link-out', 'nested', 'img.png'),
          { allowMissingLeaf: true },
        );
        assert.strictEqual(res2.ok, false);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    test('TC-T1-040: resolveRealPathWithinRoot blocks symlink read escape and accepts in-root symlink image', () => {
      const pathSec = loadPathSecurityModule();
      assert.strictEqual(typeof pathSec.resolveRealPathWithinRoot, 'function');
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't1-sym-read-'));
      const wsRoot = path.join(tmpRoot, 'ws');
      const outside = path.join(tmpRoot, 'outside');
      const imgDir = path.join(wsRoot, 'img');
      const assetsDir = path.join(wsRoot, 'assets');
      fs.mkdirSync(imgDir, { recursive: true });
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.env'), 'SECRET=1');
      fs.writeFileSync(path.join(outside, 'pic.png'), 'PNG');
      fs.writeFileSync(path.join(assetsDir, 'real.png'), 'PNG');
      try {
        fs.symlinkSync(path.join(outside, 'secret.env'), path.join(imgDir, 'evil.png'));
        fs.symlinkSync(path.join(outside, 'pic.png'), path.join(imgDir, 'escape.png'));
        fs.symlinkSync(path.join(assetsDir, 'real.png'), path.join(imgDir, 'ok.png'));

        assert.strictEqual(
          pathSec.resolveRealPathWithinRoot!(wsRoot, path.join(imgDir, 'evil.png')).ok,
          false,
        );
        assert.strictEqual(
          pathSec.resolveRealPathWithinRoot!(wsRoot, path.join(imgDir, 'escape.png')).ok,
          false,
        );
        const okRes = pathSec.resolveRealPathWithinRoot!(wsRoot, path.join(imgDir, 'ok.png'));
        assert.strictEqual(okRes.ok, true);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    test('TC-T1-040: regression — file: display projection and export-document enforce symlink, dangling, missing-leaf, and extension checks', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't1-sym-proj-'));
      const wsRoot = path.join(tmpRoot, 'ws');
      const outside = path.join(tmpRoot, 'outside');
      const imgDir = path.join(wsRoot, 'img');
      const assetsDir = path.join(wsRoot, 'assets');
      fs.mkdirSync(imgDir, { recursive: true });
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      fs.writeFileSync(path.join(outside, 'secret.env'), 'SECRET=1');
      fs.writeFileSync(path.join(outside, 'pic.png'), png);
      fs.writeFileSync(path.join(assetsDir, 'secret.env'), 'LOCAL_SECRET=1');
      fs.writeFileSync(path.join(assetsDir, 'real.png'), png);

      try {
        fs.symlinkSync(path.join(outside, 'pic.png'), path.join(imgDir, 'escape.png'));
        fs.symlinkSync(path.join(assetsDir, 'missing.png'), path.join(imgDir, 'dangling.png'));
        fs.symlinkSync(outside, path.join(wsRoot, 'link-out'));
        fs.symlinkSync(path.join(assetsDir, 'secret.env'), path.join(imgDir, 'bad-ext.png'));
        fs.symlinkSync(path.join(outside, 'secret.env'), path.join(imgDir, 'outside-ext.png'));
        fs.symlinkSync(path.join(assetsDir, 'real.png'), path.join(imgDir, 'ok.png'));

        const rootUri = vscode.Uri.file(wsRoot);
        const mdUri = vscode.Uri.file(path.join(wsRoot, 'doc.md'));
        const resolver = imageUriRewriteMod.createWebviewUriResolver({
          asWebviewUri: (u) => vscode.Uri.parse(`vscode-webview://proj${u.path}`),
        });

        assert.strictEqual(
          imageUriRewriteMod.rewriteImageSrcForDisplay('img/escape.png', mdUri, resolver, rootUri),
          'img/escape.png',
        );
        assert.strictEqual(
          imageUriRewriteMod.rewriteImageSrcForDisplay(
            'img/dangling.png',
            mdUri,
            resolver,
            rootUri,
          ),
          'img/dangling.png',
        );
        assert.strictEqual(
          imageUriRewriteMod.rewriteImageSrcForDisplay(
            'link-out/nested/missing.png',
            mdUri,
            resolver,
            rootUri,
          ),
          'link-out/nested/missing.png',
        );
        assert.strictEqual(
          imageUriRewriteMod.rewriteImageSrcForDisplay('img/bad-ext.png', mdUri, resolver, rootUri),
          'img/bad-ext.png',
        );
        assert.strictEqual(
          imageUriRewriteMod.rewriteImageSrcForDisplay(
            'img/outside-ext.png',
            mdUri,
            resolver,
            rootUri,
          ),
          'img/outside-ext.png',
        );
        const okRewritten = imageUriRewriteMod.rewriteImageSrcForDisplay(
          'img/ok.png',
          mdUri,
          resolver,
          rootUri,
        );
        assert.ok(
          okRewritten.startsWith('vscode-webview://proj/') && okRewritten.endsWith('/img/ok.png'),
          `expected valid in-root symlink to rewrite, got ${okRewritten}`,
        );

        // export-document.ts symlink & isRealPathWithinRoot checks
        const exportMd = [
          '![escape](img/escape.png)',
          '![badext](img/bad-ext.png)',
          '![outsideext](img/outside-ext.png)',
          '![relout](../outside/pic.png)',
          '![ok](img/ok.png)',
        ].join('\n\n');
        const html = await convertMarkdownToStandaloneHtml(exportMd, wsRoot);
        assert.ok(/src="img\/escape\.png"/.test(html));
        assert.ok(/src="img\/bad-ext\.png"/.test(html));
        assert.ok(/src="img\/outside-ext\.png"/.test(html));
        assert.ok(/src="\.\.\/outside\/pic\.png"/.test(html));
        assert.ok(!html.includes(Buffer.from('LOCAL_SECRET=1').toString('base64')));
        assert.ok(!html.includes(Buffer.from('SECRET=1').toString('base64')));
        assert.ok(html.includes(`data:image/png;base64,${png.toString('base64')}`));
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    test('TC-T1-040: regression — path-security compares roots case-insensitively on win32', async () => {
      const pathSec = loadPathSecurityModule();
      assert.strictEqual(typeof pathSec.isSameRealPath, 'function');
      assert.strictEqual(typeof pathSec.isRealPathWithinRoot, 'function');
      assert.strictEqual(typeof pathSec.resolveRealPathWithinRoot, 'function');
      assert.strictEqual(typeof pathSec.resolveRealPathWithinRootAsync, 'function');

      const origPlatform = process.platform;
      const origDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't1-win32-'));
      const wsRoot = path.join(tmpRoot, 'WsRoot');
      const imgDir = path.join(wsRoot, 'img');
      fs.mkdirSync(imgDir, { recursive: true });
      fs.writeFileSync(path.join(imgDir, 'ok.png'), 'PNG');
      const realWsRoot = fs.realpathSync(wsRoot);

      try {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        assert.strictEqual(pathSec.isSameRealPath!('/WS/Root', '/ws/root'), true);
        assert.strictEqual(pathSec.isRealPathWithinRoot!('/WS/Root', '/ws/root'), false);
        assert.strictEqual(pathSec.isRealPathWithinRoot!('/WS/Root/img/a.png', '/ws/root'), true);
        assert.strictEqual(pathSec.isRealPathWithinRoot!('/WS/Root-evil/a.png', '/ws/root'), false);

        const okSync = pathSec.resolveRealPathWithinRoot!(
          wsRoot,
          path.join(imgDir, 'ok.png'),
          realWsRoot.toUpperCase(),
        );
        assert.strictEqual(okSync.ok, true);
        const selfSync = pathSec.resolveRealPathWithinRoot!(
          wsRoot,
          wsRoot,
          realWsRoot.toUpperCase(),
        );
        assert.strictEqual(selfSync.ok, false);
        const asyncMissing = await pathSec.resolveRealPathWithinRootAsync!(
          wsRoot,
          path.join(wsRoot, 'missing-dir', 'a.png'),
          { allowMissingLeaf: true, cachedRealRoot: realWsRoot.toUpperCase() },
        );
        assert.strictEqual(asyncMissing.ok, true);

        if (origPlatform !== 'win32') {
          Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
          assert.strictEqual(pathSec.isSameRealPath!('/WS/Root', '/ws/root'), false);
          assert.strictEqual(
            pathSec.isRealPathWithinRoot!('/WS/Root/img/a.png', '/ws/root'),
            false,
          );
        }
      } finally {
        if (origDescriptor) {
          Object.defineProperty(process, 'platform', origDescriptor);
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    test('TC-T1-041: vscode-remote URIs preserve scheme/authority and skip Node fs.realpath', () => {
      const mdUri = vscode.Uri.parse('vscode-remote://ssh-remote+host/ws/docs/page.md');
      const wsUri = vscode.Uri.parse('vscode-remote://ssh-remote+host/ws');
      mockVscode.workspace.workspaceFolders = [{ uri: wsUri, name: 'ws', index: 0 }];

      const roots = imageUriRewriteMod.getAllowedImageRoots(mdUri);
      assert.strictEqual(roots.length, 1);
      assert.strictEqual(roots[0].scheme, 'vscode-remote');
      assert.strictEqual(roots[0].authority, 'ssh-remote+host');

      const resolver = imageUriRewriteMod.createWebviewUriResolver({
        asWebviewUri: (u) =>
          vscode.Uri.parse(
            `https://mock.vscode-resource.vscode-cdn.net/${u.scheme}/${u.authority}${u.path}`,
          ),
      });
      const rewritten = imageUriRewriteMod.rewriteImageSrcForDisplay(
        '../assets/img/a.png',
        mdUri,
        resolver,
        wsUri,
      );
      assert.ok(
        rewritten.includes('/vscode-remote/ssh-remote+host/ws/assets/img/a.png'),
        `expected scheme/authority preserved in ${rewritten}`,
      );
      assert.strictEqual(
        imageUriRewriteMod.rewriteImageSrcForDisplay('../../outside.png', mdUri, resolver, wsUri),
        '../../outside.png',
      );
    });

    test('TC-T1-042: untitled documents return empty allowed roots, skip rewrite, and block paste', async () => {
      const untitled = vscode.Uri.parse('untitled:Untitled-1.md');
      assert.deepStrictEqual(imageUriRewriteMod.getAllowedImageRoots(untitled), []);
      const resolver = imageUriRewriteMod.createWebviewUriResolver({
        asWebviewUri: (u) => vscode.Uri.parse(`vscode-webview://x${u.path}`),
      });
      assert.strictEqual(
        imageUriRewriteMod.rewriteImageSrcForDisplay('img/a.png', untitled, resolver),
        'img/a.png',
      );
      const { doc, panel } = await openProviderEditor(untitled, '# Untitled\n');
      try {
        panel.webview.simulateReceiveMessage({
          type: 'pasteImage',
          mime: 'image/png',
          dataBase64: tinyPngBase64(),
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.ok(
          mockVscode.getRecordedMessages().some((m) => /Save document first/i.test(m.message)),
        );
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-043: Webview CSP forbids unsafe-inline and keeps localResourceRoots bounded', async () => {
      const wsUri = vscode.Uri.file('/ws');
      const mdUri = vscode.Uri.file('/ws/docs/page.md');
      mockVscode.workspace.workspaceFolders = [{ uri: wsUri, name: 'ws', index: 0 }];
      mockVscode.setMockConfiguration(
        'md-wysiwyg-editor',
        { 'image.saveDirectory': 'assets/sub' },
        mdUri,
      );
      const { doc, panel } = await openProviderEditor(mdUri, '# Hello\n');
      try {
        const cspMatch = panel.webview.html.match(/Content-Security-Policy"\s+content="([^"]+)"/i);
        assert.ok(cspMatch, 'CSP meta tag must exist');
        const styleSrc = cspMatch[1].match(/style-src\s+([^;]+)/i)?.[1] ?? '';
        assert.ok(
          !styleSrc.includes('unsafe-inline'),
          `unsafe-inline found in style-src: ${styleSrc}`,
        );
        assert.ok(/'nonce-[^']+'/.test(styleSrc), `nonce missing in style-src: ${styleSrc}`);

        const roots = (panel.webview.options.localResourceRoots as vscode.Uri[] | undefined) ?? [];
        assert.ok(
          roots.every((r) => r.path.startsWith('/ext/media') || r.path === '/ws'),
          `unexpected localResourceRoots: ${roots.map((r) => r.path).join(', ')}`,
        );
      } finally {
        panel.dispose();
        doc.dispose();
      }
    });

    test('TC-T1-044: OutputChannel logs omit full user home paths on hostile saveDirectory fallback', () => {
      const resolveSaveDir = getResolveImageSaveDirectory();
      const res = resolveSaveDir('../../../../Users/alice/.ssh', {
        docUri: 'file:///Users/alice/docs/secret.md',
        workspaceRootUri: 'file:///Users/alice/docs',
        date: makeFixedDate(),
      });
      assert.strictEqual(res.fellBack, true);
      for (const line of mockVscode.getRecordedOutputLines()) {
        assert.ok(
          !line.includes('/Users/alice/.ssh'),
          `sensitive path leaked to OutputChannel: ${line}`,
        );
      }
    });
  });

  // =========================================================================
  // D. #6 TOC options, omit comment, slugs, usedSlugs, 1-pass (TC-T1-045..058)
  // =========================================================================
  suite('D. #6 TOC options, omit comment, slugs & usedSlugs', () => {
    test('TC-T1-045: resolveTocOptions and TOC extraction clamp levels and fix inverted min/max', () => {
      const resolveToc = getResolveTocOptions();
      assert.deepStrictEqual(resolveToc({ minLevel: 2, maxLevel: 4 }), {
        minLevel: 2,
        maxLevel: 4,
        slugStyle: 'github',
        respectOmitComment: false,
      });
      assert.strictEqual(resolveToc({ minLevel: 0, maxLevel: 7 }).minLevel, 1);
      assert.strictEqual(resolveToc({ minLevel: 0, maxLevel: 7 }).maxLevel, 6);
      assert.strictEqual(resolveToc({ minLevel: -5, maxLevel: 99 }).minLevel, 1);
      assert.strictEqual(resolveToc({ minLevel: -5, maxLevel: 99 }).maxLevel, 6);
      assert.deepStrictEqual(resolveToc({ minLevel: 5, maxLevel: 2 }), {
        minLevel: 5,
        maxLevel: 5,
        slugStyle: 'github',
        respectOmitComment: false,
      });
      assert.strictEqual(
        resolveToc({ minLevel: Number.NaN, maxLevel: Number.POSITIVE_INFINITY }).minLevel,
        1,
      );
      assert.strictEqual(
        resolveToc({ minLevel: Number.NaN, maxLevel: Number.POSITIVE_INFINITY }).maxLevel,
        6,
      );
      const frac = resolveToc({ minLevel: 2.7, maxLevel: 4.2 });
      assert.ok(Number.isInteger(frac.minLevel) && frac.minLevel >= 1 && frac.minLevel <= 6);
      assert.ok(
        Number.isInteger(frac.maxLevel) && frac.maxLevel >= frac.minLevel && frac.maxLevel <= 6,
      );
    });

    test('TC-T1-046: TOC with 0 matching headings emits empty TOC block safely', () => {
      assert.strictEqual(
        generateTableOfContentsExt('# Only H1\n', { minLevel: 3, maxLevel: 6 }),
        '<!-- TOC -->\n<!-- /TOC -->',
      );
      assert.strictEqual(
        generateTableOfContentsExt('No headings here\n'),
        '<!-- TOC -->\n<!-- /TOC -->',
      );
    });

    test('TC-T1-047: omit from toc / omit in toc excludes inline and preceding non-blank headings from TOC only', () => {
      const md = [
        '# Keep',
        '## Hidden 1 <!-- omit from toc -->',
        '## Hidden 2 <!-- OMIT IN TOC -->',
        '<!--   omit from toc   -->',
        '## Hidden 3',
        '<!-- omit in toc -->',
        '',
        '## Hidden 4',
      ].join('\n');
      const toc = generateTableOfContentsExt(md);
      assert.ok(toc.includes('Keep'));
      for (const n of ['Hidden 1', 'Hidden 2', 'Hidden 3', 'Hidden 4']) {
        assert.ok(!toc.includes(n), `${n} must be omitted from TOC:\n${toc}`);
      }
    });

    test('TC-T1-048: omit comment inside code fence is ignored', () => {
      const md = '```md\n<!-- omit from toc -->\n```\n## Visible After Fence\n';
      const toc = generateTableOfContentsExt(md);
      assert.ok(toc.includes('Visible After Fence'), `fence omit leaked:\n${toc}`);
    });

    test('TC-T1-049: omit comment does not affect Outline default or Export H1 extraction (UD-003=A)', async () => {
      const md = '# Doc Title <!-- omit from toc -->\n## Section A\n';
      const outlineDefault = extractOutlineHeadingsExt(md);
      assert.strictEqual(outlineDefault.length, 2);
      const outlineFiltered = extractOutlineHeadingsExt(md, { respectOmitComment: true });
      assert.strictEqual(outlineFiltered.length, 1);
      assert.strictEqual(outlineFiltered[0].text, 'Section A');

      const html = await convertMarkdownToStandaloneHtml(md, os.tmpdir());
      assert.ok(
        html.includes('<title>Doc Title'),
        `Export title lost omit heading: ${html.slice(0, 400)}`,
      );
    });

    test('TC-T1-050: github and gitlab slugs preserve identifier underscores while stripping emphasis _italic_', () => {
      const md = '# foo_bar\n## api_v2_endpoint\n## _italic_ and foo_bar\n';
      for (const slugStyle of ['github', 'gitlab'] as const) {
        const slugs = extractOutlineHeadingsExt(md, { slugStyle }).map((h) => h.slug);
        assert.deepStrictEqual(slugs, ['foo_bar', 'api_v2_endpoint', 'italic-and-foo_bar']);
      }
    });

    test('TC-T1-051: github vs gitlab slug rules differ on hyphens/whitespace and unknown falls back to github', () => {
      const md = '# A - B\n## --Hello World--\n## Foo   Bar\n## C++ / Node.js\n';
      assert.deepStrictEqual(
        extractOutlineHeadingsExt(md, { slugStyle: 'github' }).map((h) => h.slug),
        ['a---b', '--hello-world--', 'foo-bar', 'c-nodejs'],
      );
      assert.deepStrictEqual(
        extractOutlineHeadingsExt(md, { slugStyle: 'gitlab' }).map((h) => h.slug),
        ['a-b', 'hello-world', 'foo-bar', 'c-nodejs'],
      );
      assert.deepStrictEqual(
        extractOutlineHeadingsExt(md, { slugStyle: 'bitbucket' as 'github' }).map((h) => h.slug),
        ['a---b', '--hello-world--', 'foo-bar', 'c-nodejs'],
      );
    });

    test('TC-T1-052: existing link/markup/Japanese heading slug expectations stay compatible', () => {
      const md =
        '# [Home Page](https://example.com)\n## **Important** `Code` Note\n## 日本語のセクション\n';
      assert.deepStrictEqual(
        editorAssistMod.extractOutlineHeadings(md).map((h) => h.slug),
        ['home-page', 'important-code-note', '日本語のセクション'],
      );
    });

    test('TC-T1-053: usedSlugs Set fixes # Foo / # Foo 1 / # Foo duplicate slug collision', () => {
      assert.deepStrictEqual(
        editorAssistMod.extractOutlineHeadings('# Foo\n## Foo 1\n### Foo\n').map((h) => h.slug),
        ['foo', 'foo-1', 'foo-2'],
      );
      assert.deepStrictEqual(
        editorAssistMod
          .extractOutlineHeadings('# Foo\n## Foo\n### Foo 1\n#### Foo\n')
          .map((h) => h.slug),
        ['foo', 'foo-1', 'foo-1-1', 'foo-2'],
      );
      assert.deepStrictEqual(
        editorAssistMod.extractOutlineHeadings('# a\n# a-1\n# a\n# a\n').map((h) => h.slug),
        ['a', 'a-1', 'a-2', 'a-3'],
      );
    });

    test('TC-T1-054: updateOrInsertTableOfContents preserves frontmatter, CRLF, and ignores fake TOC in fence', () => {
      const md = [
        '---',
        'title: X',
        '---',
        '',
        '```md',
        '<!-- TOC -->',
        'fake',
        '<!-- /TOC -->',
        '```',
        '',
        '<!-- TOC -->old<!-- /TOC -->',
        '',
        '# Real',
        '',
      ].join('\r\n');
      const once = updateOrInsertTableOfContentsExt(md);
      const twice = updateOrInsertTableOfContentsExt(once);
      assert.strictEqual(twice, once);
      assert.ok(once.startsWith('---\r\ntitle: X\r\n---\r\n'));
      assert.ok(
        once.includes('<!-- TOC -->\nfake\n<!-- /TOC -->') ||
          once.includes('<!-- TOC -->\r\nfake\r\n<!-- /TOC -->'),
      );
      assert.ok(once.includes('- [Real](#real)'));
    });

    test('TC-T1-055: updateOrInsertTableOfContents handles frontmatter with empty body', () => {
      const out = updateOrInsertTableOfContentsExt('---\ntitle: Empty\n---\n\n');
      assert.ok(out.startsWith('---\ntitle: Empty\n---\n'));
      assert.ok(out.includes('<!-- TOC -->\n<!-- /TOC -->'));
    });

    test('TC-T1-056: package.json defines the 3 toc.* resource settings', () => {
      const props = readPackageJson().contributes?.configuration?.properties ?? {};
      assert.strictEqual(props['md-wysiwyg-editor.toc.minLevel']?.scope, 'resource');
      assert.strictEqual(props['md-wysiwyg-editor.toc.minLevel']?.default, 1);
      assert.strictEqual(props['md-wysiwyg-editor.toc.minLevel']?.minimum, 1);
      assert.strictEqual(props['md-wysiwyg-editor.toc.minLevel']?.maximum, 6);
      assert.strictEqual(props['md-wysiwyg-editor.toc.maxLevel']?.scope, 'resource');
      assert.strictEqual(props['md-wysiwyg-editor.toc.maxLevel']?.default, 6);
      assert.strictEqual(props['md-wysiwyg-editor.toc.maxLevel']?.minimum, 1);
      assert.strictEqual(props['md-wysiwyg-editor.toc.maxLevel']?.maximum, 6);
      assert.strictEqual(props['md-wysiwyg-editor.toc.slugStyle']?.scope, 'resource');
      assert.strictEqual(props['md-wysiwyg-editor.toc.slugStyle']?.default, 'github');
      assert.deepStrictEqual(props['md-wysiwyg-editor.toc.slugStyle']?.enum, ['github', 'gitlab']);
    });

    test('TC-T1-057: punctuation-only headings stay unique with no forbidden slug chars', () => {
      const slugs = editorAssistMod.extractOutlineHeadings('# !!!\n## ???\n').map((h) => h.slug);
      assert.strictEqual(new Set(slugs).size, slugs.length);
      for (const s of slugs) {
        // eslint-disable-next-line no-control-regex
        assert.ok(!/[\s#)\x00-\x1f]/.test(s), `forbidden char in slug: ${JSON.stringify(s)}`);
      }
    });

    test('TC-T1-058: Outline shows omit-marked heading and shares usedSlugs + underscore preservation', () => {
      const md = '# A <!-- omit from toc -->\n## foo_bar\n## foo_bar\n';
      const items = editorAssistMod.extractOutlineHeadings(md);
      assert.strictEqual(items.length, 3);
      assert.deepStrictEqual(
        items.map((h) => h.slug),
        ['a', 'foo_bar', 'foo_bar-1'],
      );
    });
  });

  // =========================================================================
  // E. #6 Heading Promote/Demote (TC-T1-059..068)
  // =========================================================================
  suite('E. #6 heading promote/demote & scope guards', () => {
    test('TC-T1-059: shiftHeadingLevels promotes/demotes single cursor line only', () => {
      const shift = getShiftHeadingLevels();
      const md = '# T\n\n## Sub\n\nBody\n';
      const offset = md.indexOf('Sub');
      const promoted = shift(md, offset, offset, -1);
      assert.strictEqual(promoted.changed, true);
      assert.strictEqual(promoted.updatedText, '# T\n\n# Sub\n\nBody\n');
      const demoted = shift(md, offset, offset, 1);
      assert.strictEqual(demoted.changed, true);
      assert.strictEqual(demoted.updatedText, '# T\n\n### Sub\n\nBody\n');
    });

    test('TC-T1-060: shiftHeadingLevels is non-cascading across selection range (UD-004=A)', () => {
      const shift = getShiftHeadingLevels();
      const md = '# H1\n## H2a\n### H3child\n## H2b\n';
      const end = md.indexOf('## H2a') + '## H2a'.length;
      const res = shift(md, 0, end, 1);
      assert.strictEqual(res.changed, true);
      assert.strictEqual(res.updatedText, '## H1\n### H2a\n### H3child\n## H2b\n');
    });

    test('TC-T1-061: shiftHeadingLevels clamps to [1, 6] and returns changed:false on boundary no-op', () => {
      const shift = getShiftHeadingLevels();
      const h1 = shift('# H1\n', 0, 4, -1);
      assert.strictEqual(h1.changed, false);
      assert.strictEqual(h1.updatedText, '# H1\n');
      const h6 = shift('###### H6\n', 0, 9, 1);
      assert.strictEqual(h6.changed, false);
      assert.strictEqual(h6.updatedText, '###### H6\n');
      const plain = shift('plain text\n', 0, 5, 1);
      assert.strictEqual(plain.changed, false);
      assert.strictEqual(plain.updatedText, 'plain text\n');
      const mixed = shift('# H1\n## H2\n', 0, 10, -1);
      assert.strictEqual(mixed.changed, true);
      assert.strictEqual(mixed.updatedText, '# H1\n# H2\n');
    });

    test('TC-T1-061: regression — shiftHeadingLevels excludes non-overlapping preceding line and keeps collapsed cursor at col 0', () => {
      const shift = getShiftHeadingLevels();
      const nonOverlap = shift('# H1\n## H2', 4, 10, 1);
      assert.strictEqual(nonOverlap.changed, true);
      assert.strictEqual(nonOverlap.updatedText, '# H1\n### H2');
      assert.strictEqual(nonOverlap.newSelectionStart, 4);
      assert.strictEqual(nonOverlap.newSelectionEnd, 11);

      const collapsed = shift('# Title', 0, 0, 1);
      assert.strictEqual(collapsed.changed, true);
      assert.strictEqual(collapsed.updatedText, '## Title');
      assert.strictEqual(collapsed.newSelectionStart, 0);
      assert.strictEqual(collapsed.newSelectionEnd, 0);
    });

    test('TC-T1-062: shiftHeadingLevels never modifies frontmatter or fenced code blocks', () => {
      const shift = getShiftHeadingLevels();
      const md = '---\n# comment\n---\n\n```python\n# py\n```\n\n~~~~md\n## f\n~~~~\n\n## Real\n';
      const promoted = shift(md, 0, md.length, -1);
      assert.strictEqual(promoted.changed, true);
      assert.strictEqual(
        promoted.updatedText,
        '---\n# comment\n---\n\n```python\n# py\n```\n\n~~~~md\n## f\n~~~~\n\n# Real\n',
      );
      const demoted = shift(md, 0, md.length, 1);
      assert.strictEqual(demoted.changed, true);
      assert.strictEqual(
        demoted.updatedText,
        '---\n# comment\n---\n\n```python\n# py\n```\n\n~~~~md\n## f\n~~~~\n\n### Real\n',
      );
    });

    test('TC-T1-063: shiftHeadingLevels preserves CRLF and returns in-bounds offsets', () => {
      const shift = getShiftHeadingLevels();
      const md = '## A\r\n\r\n### B\r\n';
      const res = shift(md, 0, md.length, 1);
      assert.strictEqual(res.changed, true);
      assert.strictEqual(res.updatedText, '### A\r\n\r\n#### B\r\n');
      assert.ok(res.newSelectionStart >= 0 && res.newSelectionEnd <= res.updatedText.length);
    });

    test('TC-T1-064: promote/demote are exact inverses inside interior levels', () => {
      const shift = getShiftHeadingLevels();
      for (let level = 2; level <= 6; level++) {
        const line = `${'#'.repeat(level)} Heading\n`;
        const up = shift(line, 0, line.length - 1, -1);
        const back = shift(up.updatedText, 0, up.updatedText.length - 1, 1);
        assert.strictEqual(back.updatedText, line);
      }
      for (let level = 1; level <= 5; level++) {
        const line = `${'#'.repeat(level)} Heading\n`;
        const down = shift(line, 0, line.length - 1, 1);
        const back = shift(down.updatedText, 0, down.updatedText.length - 1, -1);
        assert.strictEqual(back.updatedText, line);
      }
    });

    test('TC-T1-065: Alt+Shift+[/] promotes/demotes in raw editor and obeys modifier/repeat/IME/RO/popover guards', () => {
      const md = '## Sub\n';
      const harness = bootEditorWebviewInJsdom({
        initMessage: {
          docJson: JSON.stringify(serializerMod.parseMarkdown(md)),
          markdownText: md,
          readonly: false,
          uri: 'file:///ws/heading-keys.md',
          editorMode: 'raw',
        },
      });
      try {
        const raw = harness.document.getElementById('raw-editor') as unknown as HTMLTextAreaElement;
        raw.selectionStart = 3;
        raw.selectionEnd = 3;
        const pRes = harness.dispatchKeydown(
          raw as unknown as Parameters<typeof harness.dispatchKeydown>[0],
          { key: '“', code: 'BracketLeft', altKey: true, shiftKey: true },
        );
        assert.strictEqual(pRes.defaultPrevented, true);
        assert.strictEqual(raw.value, '# Sub\n');

        const dRes = harness.dispatchKeydown(
          raw as unknown as Parameters<typeof harness.dispatchKeydown>[0],
          { key: '’', code: 'BracketRight', altKey: true, shiftKey: true },
        );
        assert.strictEqual(dRes.defaultPrevented, true);
        assert.strictEqual(raw.value, '## Sub\n');

        // Ctrl+Alt+Shift+[ must be ignored
        harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
          key: '[',
          code: 'BracketLeft',
          ctrlKey: true,
          altKey: true,
          shiftKey: true,
        });
        assert.strictEqual(raw.value, '## Sub\n');

        // Repeat must be ignored
        const repeatEv = new harness.window.KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: ']',
          code: 'BracketRight',
          altKey: true,
          shiftKey: true,
          repeat: true,
        });
        raw.dispatchEvent(repeatEv as unknown as Parameters<typeof raw.dispatchEvent>[0]);
        assert.strictEqual(raw.value, '## Sub\n');

        // Readonly must ignore shortcut
        harness.sendHostMessage({ type: 'readonlyChanged', readonly: true });
        harness.dispatchKeydown(raw as unknown as Parameters<typeof harness.dispatchKeydown>[0], {
          key: ']',
          code: 'BracketRight',
          altKey: true,
          shiftKey: true,
        });
        assert.strictEqual(raw.value, '## Sub\n');

        // Find input must ignore shortcut
        harness.sendHostMessage({ type: 'readonlyChanged', readonly: false });
        const findInput = harness.document.getElementById('find-input')!;
        harness.dispatchKeydown(findInput, {
          key: ']',
          code: 'BracketRight',
          altKey: true,
          shiftKey: true,
        });
        assert.strictEqual(raw.value, '## Sub\n');
      } finally {
        harness.dispose();
      }
    });

    test('TC-T1-066: package.json adds no global Alt+Shift+[/] keybindings', () => {
      const bindings = readPackageJson().contributes?.keybindings ?? [];
      for (const b of bindings) {
        assert.ok(!/bracketleft|bracketright|\[|\]/i.test(b.key), `unexpected binding: ${b.key}`);
        assert.ok(
          !/bracketleft|bracketright|\[|\]/i.test(b.mac ?? ''),
          `unexpected mac binding: ${b.mac}`,
        );
      }
    });

    test('TC-T1-067: multi-heading shift commits as single undo point in MarkdownDocument', async () => {
      const shift = getShiftHeadingLevels();
      const uri = vscode.Uri.file('/ws/heading-undo.md');
      const initial = '## A\n### B\n';
      mockVscode.setMockFile(uri, initial);
      const doc = (await MarkdownDocument.create(uri, undefined))!;
      try {
        const res = shift(initial, 0, initial.length, 1);
        assert.strictEqual(res.changed, true);
        doc.applyRawSource(res.updatedText, 'Demote headings', { syncWebview: false });
        assert.strictEqual(doc.undoDepth, 1);
        assert.strictEqual(doc.undo(), true);
        assert.strictEqual(doc.markdownText, initial);
      } finally {
        doc.dispose();
      }
    });

    test('TC-T1-068: package.json defines no section auto-numbering command or setting (UD-005=A)', () => {
      const pkg = readPackageJson();
      const cmdIds = (pkg.contributes?.commands ?? []).map((c) => c.command);
      const cfgKeys = Object.keys(pkg.contributes?.configuration?.properties ?? {});
      assert.ok(!cmdIds.some((id) => /auto.?number|section.?number/i.test(id)));
      assert.ok(!cfgKeys.some((k) => /auto.?number|section.?number/i.test(k)));
    });
  });

  // =========================================================================
  // F. Tier 1 new-feature PBT (TC-T1-087..093)
  // =========================================================================
  suite('F. Tier 1 new-feature invariants (PBT)', () => {
    test('TC-T1-087: all 216 SerializeOptions combinations converge on rich GFM round-trip', () => {
      getResolveSerializeOptions();
      const bullets = ['-', '*', '+'] as const;
      const emphases = ['*', '_'] as const;
      const strongs = ['**', '__'] as const;
      const rules = ['-', '*', '_'] as const;
      const indents = ['one', 'tab', 'mixed'] as const;
      const alignments = ['aligned', 'compact'] as const;
      const sample = [
        '**bold** *em* ~~del~~',
        '',
        '- one',
        '  - two',
        '- [x] done',
        '',
        '---',
        '',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
      ].join('\n');
      const parsed = serializerMod.parseMarkdown(sample);
      for (const bullet of bullets) {
        for (const emphasis of emphases) {
          for (const strong of strongs) {
            for (const rule of rules) {
              for (const listItemIndent of indents) {
                for (const tablePipeAlignment of alignments) {
                  const opts = {
                    bullet,
                    emphasis,
                    strong,
                    rule,
                    listItemIndent,
                    tablePipeAlignment,
                  };
                  const s1 = serializeMarkdownExt(parsed, opts);
                  const s2 = serializeMarkdownExt(serializerMod.parseMarkdown(s1), opts);
                  assert.strictEqual(s2, s1, `failed convergence for ${JSON.stringify(opts)}`);
                }
              }
            }
          }
        }
      }
    });

    test('TC-T1-088: resolveSerializeOptions is total and buildSerializeOptionsCacheKey is injective', () => {
      const resolveSerializeOptions = getResolveSerializeOptions();
      const buildKey = getBuildSerializeOptionsCacheKey();
      assertProperty(
        'hostile config values never throw',
        arb.oneOf<unknown>([null, undefined, 0, 'x', [], {}, { bullet: 99, strong: '___' }]),
        (raw) => {
          const opts = resolveSerializeOptions(raw);
          assert.ok(opts.bullet === '-' || opts.bullet === '*' || opts.bullet === '+');
          assert.ok(opts.emphasis === '*' || opts.emphasis === '_');
          assert.ok(opts.strong === '**' || opts.strong === '__');
          assert.ok(opts.rule === '-' || opts.rule === '*' || opts.rule === '_');
          assert.ok(['one', 'tab', 'mixed'].includes(opts.listItemIndent));
          assert.ok(opts.tablePipeAlignment === 'aligned' || opts.tablePipeAlignment === 'compact');
        },
        { runs: 100 },
      );

      assertProperty(
        'distinct normalized SerializeOptions produce distinct cache keys',
        (rng) => {
          const pick = () => ({
            bullet: rng.pick(['-', '*', '+'] as const),
            emphasis: rng.pick(['*', '_'] as const),
            strong: rng.pick(['**', '__'] as const),
            rule: rng.pick(['-', '*', '_'] as const),
            listItemIndent: rng.pick(['one', 'tab', 'mixed'] as const),
            tablePipeAlignment: rng.pick(['aligned', 'compact'] as const),
          });
          return [pick(), pick()] as const;
        },
        ([a, b]) => {
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            assert.notStrictEqual(buildKey(a), buildKey(b));
          } else {
            assert.strictEqual(buildKey(a), buildKey(b));
          }
        },
        { runs: 300 },
      );
    });

    test('TC-T1-089: template/rename fuzz enforces single segment, <=120 chars, extension lock, monotonic seq', () => {
      const formatFromTemplate = getFormatImageFilenameFromTemplate();
      const chars = 'abc$.+([*?\\^|{} /CON.012日本語';
      assertProperty(
        'template output stays safe and sequence is strictly greater than existing',
        (rng) => ({
          name: arb.stringFrom(chars, 0, 140)(rng),
          seqs: arb.array(arb.int(1, 50), 0, 8)(rng),
        }),
        ({ name, seqs }) => {
          const out = formatFromTemplate('${name}-${seq:3}', 7, 'png', {
            docname: 'doc',
            name,
            date: makeFixedDate(),
          });
          assert.ok(out.endsWith('.png'));
          const base = out.slice(0, -4);
          assert.ok(base.length >= 1 && base.length <= 120);
          assert.ok(!/[\\/\0]/.test(base));

          const existing = seqs.map((n) => `img-${String(n).padStart(4, '0')}.png`);
          const next = getNextImageSequenceExt(existing, 'img-${seq:4}');
          for (const n of seqs) {
            assert.ok(next > n);
          }
        },
        { runs: 200 },
      );
    });

    test('TC-T1-090: custom folder display rewrite -> serializeMarkdown round-trip preserves relative path', () => {
      const folders = ['assets/技術 図', '../../shared/img', 'media/sub dir'];
      const mdUri = vscode.Uri.file('/ws/docs/guide/page.md');
      const wsUri = vscode.Uri.file('/ws');
      const resolver = imageUriRewriteMod.createWebviewUriResolver({
        asWebviewUri: (u) => vscode.Uri.parse(`vscode-webview://host${u.path}`),
      });
      assertProperty(
        'custom folder rewrite round-trips back to original relative path',
        arb.oneOf(folders),
        (folder) => {
          const rel = `${folder}/diagram-01.png`;
          const docJson = JSON.stringify({
            type: 'doc',
            content: [{ type: 'image', attrs: { src: rel, alt: 'a' } }],
          });
          const rewritten = imageUriRewriteMod.rewriteImageUrisInDocJson(
            docJson,
            mdUri,
            resolver,
            wsUri,
          );
          const md = serializerMod.serializeMarkdown(
            JSON.parse(rewritten) as serializerMod.TipTapDoc,
          );
          assert.ok(md.includes(rel), `expected ${rel} in ${md}`);
          assert.ok(!md.includes('vscode-webview://'));
        },
        { runs: 30 },
      );
    });

    test('TC-T1-091: TOC/Outline slugs are always unique across colliding headings (usedSlugs injectivity)', () => {
      const headingPool = [
        'Foo',
        'Foo 1',
        'Foo 2',
        'foo_bar',
        '!!!',
        '日本語',
        'A - B',
        'a',
        'a-1',
      ];
      assertProperty(
        'usedSlugs produces unique slugs without forbidden characters',
        (rng) => ({
          titles: arb.array(arb.oneOf(headingPool), 1, 12)(rng),
          slugStyle: rng.pick(['github', 'gitlab'] as const),
        }),
        ({ titles, slugStyle }) => {
          const md = titles.map((t, i) => `${'#'.repeat((i % 4) + 1)} ${t}`).join('\n');
          const slugs = extractOutlineHeadingsExt(md, { slugStyle }).map((h) => h.slug);
          assert.strictEqual(
            new Set(slugs).size,
            slugs.length,
            `collision in ${JSON.stringify(slugs)}`,
          );
          for (const s of slugs) {
            // eslint-disable-next-line no-control-regex
            assert.ok(!/[\s#)\x00-\x1f]/.test(s));
          }
        },
        { runs: 300 },
      );
    });

    test('TC-T1-092: TOC update is idempotent and Outline count >= TOC count (UD-003=A)', () => {
      const blocks = [
        '# H1',
        '## H2 <!-- omit from toc -->',
        '### foo_bar',
        '```md\n<!-- TOC -->\n<!-- /TOC -->\n# Fake\n```',
        '<!-- omit in toc -->\n## Hidden',
      ];
      assertProperty(
        'TOC update idempotency and omit isolation',
        (rng) => ({
          body: arb.array(arb.oneOf(blocks), 1, 5)(rng).join('\n\n'),
          minLevel: rng.int(0, 7),
          maxLevel: rng.int(0, 7),
          slugStyle: rng.pick(['github', 'gitlab'] as const),
        }),
        ({ body, minLevel, maxLevel, slugStyle }) => {
          const md = `---\ntitle: P\n---\n\n${body}\n`;
          const opts = { minLevel, maxLevel, slugStyle };
          const once = updateOrInsertTableOfContentsExt(md, opts);
          const twice = updateOrInsertTableOfContentsExt(once, opts);
          assert.strictEqual(twice, once);
          const outlineCount = extractOutlineHeadingsExt(md, { slugStyle }).length;
          const tocCount = (once.match(/^- \[/gm) ?? []).length;
          assert.ok(outlineCount >= tocCount);
        },
        { runs: 200 },
      );
    });

    test('TC-T1-093: shiftHeadingLevels invariants across fences, frontmatter, CRLF, and ranges', () => {
      const shift = getShiftHeadingLevels();
      const lines = ['# H1', '## H2', '### H3', '###### H6', 'plain', '```py\n# py comment\n```'];
      assertProperty(
        'shiftHeadingLevels keeps fences intact, levels in [1,6], and respects boundary no-ops',
        (rng) => ({
          body: arb
            .array(
              arb.oneOf(lines),
              1,
              6,
            )(rng)
            .join(rng.pick(['\n', '\r\n'])),
          delta: rng.pick([-1, 1] as const),
          startRatio: rng.next(),
          endRatio: rng.next(),
        }),
        ({ body, delta, startRatio, endRatio }) => {
          const md = `---\n# fm\n---\n\n${body}\n`;
          const s = Math.floor(Math.min(startRatio, endRatio) * md.length);
          const e = Math.floor(Math.max(startRatio, endRatio) * md.length);
          const res = shift(md, s, e, delta);
          assert.ok(res.updatedText.startsWith('---\n# fm\n---\n'));
          if (md.includes('```py\n# py comment\n```')) {
            assert.ok(res.updatedText.includes('```py\n# py comment\n```'));
          }
          if (!res.changed) {
            assert.strictEqual(res.updatedText, md);
          }
          assert.ok(res.newSelectionStart >= 0 && res.newSelectionEnd <= res.updatedText.length);
        },
        { runs: 300 },
      );
    });
  });

  // =========================================================================
  // G. P1 realpath(allowedRoot) hoist check (TC-T1-099)
  // =========================================================================
  suite('G. P1 realpath root hoist', () => {
    test('TC-T1-099: convertMarkdownToStandaloneHtml calls fs.realpathSync on baseDir only once for 100 images', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't1-hoist-'));
      const imgDir = path.join(tmpRoot, 'img');
      fs.mkdirSync(imgDir, { recursive: true });
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const lines: string[] = [];
      for (let i = 0; i < 100; i++) {
        const name = `pic-${String(i).padStart(3, '0')}.png`;
        fs.writeFileSync(path.join(imgDir, name), png);
        lines.push(`![p${i}](img/${name})`);
      }

      const fsCjs = require('fs') as { realpathSync: typeof fs.realpathSync };
      const expMod = require(path.resolve(process.cwd(), 'out/commands/export-document.js')) as {
        convertMarkdownToStandaloneHtml: (md: string, baseDir?: string) => Promise<string>;
      };
      const origRealpathSync = fsCjs.realpathSync;
      let rootCalls = 0;
      const targetRoot = path.resolve(tmpRoot);
      fsCjs.realpathSync = Object.assign(
        ((p: fs.PathLike, opts?: unknown) => {
          if (path.resolve(String(p)) === targetRoot) {
            rootCalls += 1;
          }
          return origRealpathSync(p, opts as fs.EncodingOption);
        }) as typeof fs.realpathSync,
        { native: origRealpathSync.native },
      );
      try {
        const html = await expMod.convertMarkdownToStandaloneHtml(lines.join('\n\n'), tmpRoot);
        assert.ok(html.includes('data:image/png;base64,'));
        assert.strictEqual(rootCalls, 1, `expected baseDir realpathSync 1 time, got ${rootCalls}`);
      } finally {
        fsCjs.realpathSync = origRealpathSync;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    test('TC-T1-099: regression — rewriteImageUrisInDocJson and rewriteImageUrisInHtml hoist fs.realpathSync(root) to 1 call for 100 images', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't1-rewrite-hoist-'));
      const imgDir = path.join(tmpRoot, 'img');
      fs.mkdirSync(imgDir, { recursive: true });
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const imageNodes: Array<{ type: string; attrs: { src: string; alt: string } }> = [];
      const htmlParts: string[] = [];
      for (let i = 0; i < 100; i++) {
        const name = `pic-${String(i).padStart(3, '0')}.png`;
        fs.writeFileSync(path.join(imgDir, name), png);
        imageNodes.push({ type: 'image', attrs: { src: `img/${name}`, alt: `p${i}` } });
        htmlParts.push(`<img src="img/${name}" alt="p${i}" />`);
      }

      const rootUri = vscode.Uri.file(tmpRoot);
      const mdUri = vscode.Uri.file(path.join(tmpRoot, 'doc.md'));
      const resolver = imageUriRewriteMod.createWebviewUriResolver({
        asWebviewUri: (u) => vscode.Uri.parse(`vscode-webview://hoist${u.path}`),
      });

      const fsCjs = require('fs') as { realpathSync: typeof fs.realpathSync };
      const origRealpathSync = fsCjs.realpathSync;
      let rootCalls = 0;
      const targetRoot = path.resolve(tmpRoot);
      fsCjs.realpathSync = Object.assign(
        ((p: fs.PathLike, opts?: unknown) => {
          if (path.resolve(String(p)) === targetRoot) {
            rootCalls += 1;
          }
          return origRealpathSync(p, opts as fs.EncodingOption);
        }) as typeof fs.realpathSync,
        { native: origRealpathSync.native },
      );
      try {
        const docJson = JSON.stringify({ type: 'doc', content: imageNodes });
        const rewrittenDoc = imageUriRewriteMod.rewriteImageUrisInDocJson(
          docJson,
          mdUri,
          resolver,
          rootUri,
        );
        assert.ok(rewrittenDoc.includes('vscode-webview://hoist/'));
        assert.strictEqual(
          rootCalls,
          1,
          `expected docJson root realpathSync 1 time, got ${rootCalls}`,
        );

        rootCalls = 0;
        const rewrittenHtml = imageUriRewriteMod.rewriteImageUrisInHtml(
          htmlParts.join('\n'),
          mdUri,
          resolver,
          rootUri,
        );
        assert.ok(rewrittenHtml.includes('vscode-webview://hoist/'));
        assert.strictEqual(
          rootCalls,
          1,
          `expected html root realpathSync 1 time, got ${rootCalls}`,
        );
      } finally {
        fsCjs.realpathSync = origRealpathSync;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
