import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_EDITOR_MODE,
  EditorModeState,
  resolveConfiguredEditorMode,
} from '../../../utils/editor-mode';

suite('default-editor-mode-config (TC-MODE-001–008)', () => {
  const packageJsonPath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

  suite('TC-MODE-008: package.json configuration schema', () => {
    test('declares md-wysiwyg-editor.defaultMode configuration property', () => {
      const properties = pkg.contributes?.configuration?.properties;
      assert.ok(properties, 'contributes.configuration.properties must exist');
      const defaultModeProp = properties['md-wysiwyg-editor.defaultMode'];
      assert.ok(defaultModeProp, 'md-wysiwyg-editor.defaultMode must be defined');
      assert.strictEqual(defaultModeProp.type, 'string');
      assert.strictEqual(defaultModeProp.scope, 'resource');
      assert.deepStrictEqual(defaultModeProp.enum, ['source', 'visual', 'preview']);
      assert.strictEqual(defaultModeProp.default, 'visual');
      assert.ok(defaultModeProp.description, 'description must be provided');
    });
  });

  suite('TC-MODE-006: resolveConfiguredEditorMode mapping function', () => {
    test('maps "source" to "raw"', () => {
      assert.strictEqual(resolveConfiguredEditorMode('source'), 'raw');
    });

    test('maps "visual" to "markdown"', () => {
      assert.strictEqual(resolveConfiguredEditorMode('visual'), 'markdown');
    });

    test('maps "preview" to "preview"', () => {
      assert.strictEqual(resolveConfiguredEditorMode('preview'), 'preview');
    });

    test('TC-MODE-001: defaults to "markdown" when undefined or empty string', () => {
      assert.strictEqual(resolveConfiguredEditorMode(undefined), 'markdown');
      assert.strictEqual(resolveConfiguredEditorMode(''), 'markdown');
    });

    test('TC-MODE-005: falls back safely to "markdown" for invalid values', () => {
      assert.strictEqual(resolveConfiguredEditorMode('invalid-mode'), 'markdown');
      assert.strictEqual(resolveConfiguredEditorMode(null as unknown as string), 'markdown');
      assert.strictEqual(resolveConfiguredEditorMode(123 as unknown as string), 'markdown');
    });
  });

  suite('TC-MODE-001–005: EditorModeState initialization', () => {
    test('TC-MODE-001: EditorModeState defaults to DEFAULT_EDITOR_MODE ("markdown")', () => {
      assert.strictEqual(DEFAULT_EDITOR_MODE, 'markdown');
      const state = new EditorModeState();
      assert.strictEqual(state.mode, 'markdown');
    });

    test('TC-MODE-002: EditorModeState accepts initial mode "raw"', () => {
      const state = new EditorModeState('raw');
      assert.strictEqual(state.mode, 'raw');
    });

    test('TC-MODE-003: EditorModeState accepts initial mode "markdown"', () => {
      const state = new EditorModeState('markdown');
      assert.strictEqual(state.mode, 'markdown');
    });

    test('TC-MODE-004: EditorModeState accepts initial mode "preview"', () => {
      const state = new EditorModeState('preview');
      assert.strictEqual(state.mode, 'preview');
    });

    test('TC-MODE-007: manual mode switch does not affect state constructor defaults', () => {
      const state = new EditorModeState('markdown');
      state.setMode('raw');
      assert.strictEqual(state.mode, 'raw');
      const nextState = new EditorModeState();
      assert.strictEqual(nextState.mode, 'markdown');
    });
  });

  suite('TC-MODE-009–011: Initial-open mode scoping and modeChanged contract', () => {
    test('TC-MODE-009: configuration changes do not override active tabs mode', () => {
      const providerSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/providers/markdown-editor-provider.ts'),
        'utf8',
      );
      assert.ok(
        !providerSrc.includes('syncDocumentModeWithConfig'),
        'markdown-editor-provider must not re-sync open tabs on config change',
      );
      assert.ok(
        providerSrc.includes('this.modeStateForPanel(document, webviewPanel, true)'),
        'resolveCustomEditor must still read defaultMode when opening a new editor',
      );
    });

    test('TC-MODE-010: onDidChangeViewState does not reset user-selected mode on tab focus', () => {
      const providerSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/providers/markdown-editor-provider.ts'),
        'utf8',
      );
      assert.ok(
        providerSrc.includes('webviewPanel.onDidChangeViewState'),
        'resolveCustomEditor must register onDidChangeViewState',
      );
      assert.ok(
        !providerSrc.includes('this.syncDocumentModeWithConfig(document, webviewPanel)'),
        'onDidChangeViewState must preserve user-selected mode when returning to the tab',
      );
    });

    test('TC-MODE-011: media/editor.ts applies modeChanged unconditionally on valid editorMode', () => {
      const editorSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'media/editor.ts'),
        'utf8',
      );
      const modeChangedBlock = /case "modeChanged":([\s\S]*?)break;/.exec(editorSrc);
      assert.ok(modeChangedBlock, 'case "modeChanged": block must exist in media/editor.ts');
      assert.ok(
        /applyMode\(\s*message\.editorMode\s*,\s*false\s*\)/.test(modeChangedBlock![1]),
        'editor.ts must call applyMode(message.editorMode, false) inside case "modeChanged"',
      );
    });
  });
});

