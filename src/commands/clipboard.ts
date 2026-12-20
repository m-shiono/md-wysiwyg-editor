import * as vscode from 'vscode';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';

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
