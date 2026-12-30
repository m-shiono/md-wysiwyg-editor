import * as vscode from 'vscode';
import { toggleReadonly } from '../utils/readonly-state';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';

const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';

/**
 * Registers Workbench clipboard commands (`md-wysiwyg-editor.copy` and
 * `md-wysiwyg-editor.copyPlainText`) that bridge to the active Custom Editor Webview.
 */
export function registerClipboardCommands(
  provider: MarkdownEditorProvider,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('md-wysiwyg-editor.copy', () => {
      provider.requestCopyInActivePanel(false);
    }),
    vscode.commands.registerCommand('md-wysiwyg-editor.copyPlainText', () => {
      provider.requestCopyInActivePanel(true);
    }),
  ];
}

/**
 * Registers Workbench find/replace commands (`md-wysiwyg-editor.find` and
 * `md-wysiwyg-editor.replace`) that bridge to the active Custom Editor Webview.
 */
export function registerFindReplaceCommands(
  provider: MarkdownEditorProvider,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('md-wysiwyg-editor.find', () => {
      provider.openFindInActivePanel(false);
    }),
    vscode.commands.registerCommand('md-wysiwyg-editor.replace', () => {
      provider.openFindInActivePanel(true);
    }),
  ];
}

export function registerToggleReadonlyCommand(
  context: vscode.ExtensionContext,
  provider: MarkdownEditorProvider,
): vscode.Disposable {
  return vscode.commands.registerCommand('md-wysiwyg-editor.toggleReadonly', async () => {
    const uri = provider.getActiveUri();
    if (!uri) {
      void vscode.window.showWarningMessage('No active MD WYSIWYG editor');
      return;
    }
    const next = await toggleReadonly(context, uri);
    provider.refreshReadonly(uri, next);
    void vscode.window.setStatusBarMessage(
      next ? 'Readonly mode enabled' : 'Readonly mode disabled',
      3000,
    );
  });
}

/**
 * Reload VS Code window so updated extension + webview bundles are picked up.
 * Extension Host restart alone does not refresh already-loaded Custom Editor webviews.
 */
export async function reloadExtensionHost(): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    'MD WYSIWYG Editor を再読み込みするには VS Code ウィンドウをリロードします。未保存の変更は保存してください。',
    { modal: true },
    'Reload Plugin',
  );
  if (choice !== 'Reload Plugin') {
    return;
  }
  await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
}

export function registerReloadExtensionCommand(
  _context: vscode.ExtensionContext,
): vscode.Disposable {
  return vscode.commands.registerCommand('md-wysiwyg-editor.reloadExtension', () => {
    void reloadExtensionHost();
  });
}
