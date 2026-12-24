import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isBuiltinSwitchToSameMdFile } from '../../../utils/editor-switch-guard';

const WYSIWYG_VIEW_TYPE = 'md-wysiwyg-editor.wysiwyg';

type MockTab = { input: unknown };

function packageJsonPath(): string {
  return path.resolve(process.cwd(), 'package.json');
}

suite('Editor switch guard (Pattern A)', () => {
  test('TC-083: detects built-in text editor on same .md URI', () => {
    const uri = vscode.Uri.file('/tmp/switch-test.md');
    const tab: MockTab = {
      input: new vscode.TabInputText(uri),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, tab as vscode.Tab, WYSIWYG_VIEW_TYPE),
      true,
    );
  });

  test('TC-083: detects non-wysiwyg non-preview custom editor on same .md URI', () => {
    const uri = vscode.Uri.file('/tmp/switch-test.md');
    const tab: MockTab = {
      input: new vscode.TabInputCustom(uri, 'some.other.custom.editor'),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, tab as vscode.Tab, WYSIWYG_VIEW_TYPE),
      true,
    );
  });

  test('TC-I31-036: excludes TabInputCustom preview editors and TabInputWebview while keeping TabInputText', () => {
    const uri = vscode.Uri.file('/tmp/switch-preview-exclusion.md');

    const vscodePreviewCustom: MockTab = {
      input: new vscode.TabInputCustom(uri, 'vscode.markdown.preview.editor'),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, vscodePreviewCustom as vscode.Tab, WYSIWYG_VIEW_TYPE),
      false,
      'TabInputCustom(vscode.markdown.preview.editor) must return false',
    );

    const genericPreviewCustom: MockTab = {
      input: new vscode.TabInputCustom(uri, 'markdown.preview.editor'),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, genericPreviewCustom as vscode.Tab, WYSIWYG_VIEW_TYPE),
      false,
      'TabInputCustom(markdown.preview.editor) must return false',
    );

    const webviewPreview: MockTab = {
      input: new vscode.TabInputWebview('markdown.preview'),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, webviewPreview as vscode.Tab, WYSIWYG_VIEW_TYPE),
      false,
      'TabInputWebview(markdown.preview) must return false',
    );

    const textTab: MockTab = {
      input: new vscode.TabInputText(uri),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, textTab as vscode.Tab, WYSIWYG_VIEW_TYPE),
      true,
      'TabInputText(uri) must return true',
    );
  });

  test('TC-083: returns false when wysiwyg tab still active', () => {
    const uri = vscode.Uri.file('/tmp/switch-test.md');
    const tab: MockTab = {
      input: new vscode.TabInputCustom(uri, WYSIWYG_VIEW_TYPE),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, tab as vscode.Tab, WYSIWYG_VIEW_TYPE),
      false,
    );
  });

  test('TC-083: returns false for different URI or missing tab', () => {
    const uri = vscode.Uri.file('/tmp/switch-test.md');
    const other = vscode.Uri.file('/tmp/other.md');
    const tab: MockTab = {
      input: new vscode.TabInputText(other),
    };
    assert.strictEqual(
      isBuiltinSwitchToSameMdFile(uri, tab as vscode.Tab, WYSIWYG_VIEW_TYPE),
      false,
    );
    assert.strictEqual(isBuiltinSwitchToSameMdFile(uri, undefined, WYSIWYG_VIEW_TYPE), false);
  });

  test('TC-084: package.json registers openWithWysiwyg command as optional editor without auto-restore', () => {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath(), 'utf8')) as {
      contributes: {
        customEditors: Array<{ viewType: string; priority?: string }>;
        commands: Array<{ command: string }>;
        configuration: { properties: Record<string, unknown> };
        menus: { 'editor/title': Array<{ command: string; when: string; group?: string }> };
      };
    };

    const customEditor = pkg.contributes.customEditors.find(
      (e) => e.viewType === WYSIWYG_VIEW_TYPE,
    );
    assert.ok(customEditor);
    assert.strictEqual(customEditor!.priority, 'option');

    const commands = pkg.contributes.commands.map((c) => c.command);
    assert.ok(commands.includes('md-wysiwyg-editor.openWithWysiwyg'));
    assert.ok(commands.includes('md-wysiwyg-editor.reloadExtension'));

    assert.strictEqual(
      pkg.contributes.configuration.properties['md-wysiwyg-editor.autoRestoreOnBuiltinSwitch'],
      undefined,
    );

    const providerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/providers/markdown-editor-provider.ts'),
      'utf8',
    );
    assert.ok(
      !providerSrc.includes('handleCustomEditorDisposed'),
      'markdown-editor-provider must not auto-restore or prompt on editor dispose',
    );

    const titleMenu = pkg.contributes.menus['editor/title'];
    const openMenu = titleMenu.find((m) => m.command === 'md-wysiwyg-editor.openWithWysiwyg');
    assert.ok(openMenu);
    assert.ok(openMenu.when.includes('resourceExtname == .md'));
    assert.ok(openMenu.when.includes('activeCustomEditorId != md-wysiwyg-editor.wysiwyg'));

    const reloadMenu = titleMenu.find((m) => m.command === 'md-wysiwyg-editor.reloadExtension');
    assert.ok(reloadMenu);
    assert.ok(reloadMenu.when.includes('resourceExtname == .md'));
    assert.strictEqual(reloadMenu.group, 'navigation@0');
  });
});
