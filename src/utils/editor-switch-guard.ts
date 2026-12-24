import * as vscode from 'vscode';

export const WYSIWYG_VIEW_TYPE = 'md-wysiwyg-editor.wysiwyg';

/**
 * Pattern A: same `.md` URI active but not on WYSIWYG custom editor after dispose.
 * Markdown Preview tabs (TabInputWebview / markdown.preview.*) must not count as
 * a builtin text switch — Default Preview opens Preview in the same group.
 * Kept as a pure helper for manual switch diagnostics and unit test coverage;
 * this extension never auto-reopens or prompts on editor switch.
 */
export function isBuiltinSwitchToSameMdFile(
  disposedUri: vscode.Uri,
  activeTab: vscode.Tab | undefined,
  wysiwygViewType: string = WYSIWYG_VIEW_TYPE,
): boolean {
  if (!activeTab?.input) {
    return false;
  }
  const targetPath = (disposedUri.path || disposedUri.fsPath || '').toLowerCase();
  if (!targetPath.endsWith('.md')) {
    return false;
  }

  // Standard Markdown Preview (and other webviews) are not Pattern A.
  if (activeTab.input instanceof vscode.TabInputWebview) {
    return false;
  }

  const disposedKey = disposedUri.toString();

  if (activeTab.input instanceof vscode.TabInputText) {
    return activeTab.input.uri.toString() === disposedKey;
  }

  if (activeTab.input instanceof vscode.TabInputCustom) {
    const viewType = activeTab.input.viewType;
    if (
      typeof viewType === 'string' &&
      /markdown\.preview|cursor\.|windsurf\.|antigravity\.|aichat|composer|diff/i.test(viewType)
    ) {
      return false;
    }
    return (
      activeTab.input.uri.toString() === disposedKey &&
      viewType !== wysiwygViewType
    );
  }

  // Unknown preview-like inputs (e.g. vscode.markdown.preview.editor) are not Pattern A.
  const previewLike = activeTab.input as { viewType?: string };
  if (
    typeof previewLike.viewType === 'string' &&
    /markdown\.preview/i.test(previewLike.viewType)
  ) {
    return false;
  }

  return false;
}

export async function openWithWysiwyg(uri: vscode.Uri): Promise<void> {
  await vscode.commands.executeCommand('vscode.openWith', uri, WYSIWYG_VIEW_TYPE);
}

function getActiveMarkdownUri(): vscode.Uri | undefined {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (activeTab?.input instanceof vscode.TabInputText) {
    return activeTab.input.uri;
  }
  if (activeTab?.input instanceof vscode.TabInputCustom) {
    return activeTab.input.uri;
  }
  const doc = vscode.window.activeTextEditor?.document;
  if (doc && (doc.uri.path || doc.uri.fsPath || '').toLowerCase().endsWith('.md')) {
    return doc.uri;
  }
  return undefined;
}

export function registerEditorSwitchGuard(
  _context: vscode.ExtensionContext,
): vscode.Disposable {
  return vscode.commands.registerCommand(
    'md-wysiwyg-editor.openWithWysiwyg',
    async (uri?: vscode.Uri) => {
      const target = uri ?? getActiveMarkdownUri();
      if (!target) {
        void vscode.window.showWarningMessage('アクティブな Markdown ファイルがありません');
        return;
      }
      await openWithWysiwyg(target);
    },
  );
}
