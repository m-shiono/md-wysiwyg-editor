import * as vscode from 'vscode';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';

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
