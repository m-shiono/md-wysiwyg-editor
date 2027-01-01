import * as vscode from 'vscode';
import { escapeHtml } from '../utils/sanitize';
import { logError } from '../utils/logger';
import {
  NO_MARP_MESSAGE,
  buildMarpRenderOptions,
  renderMarpPreviewFragment,
} from '../utils/marp-render';
import {
  createWebviewUriResolver,
  getAllowedImageRoots,
  rewriteImageUrisInHtml,
} from '../utils/image-uri-rewrite';
import { getMarkdownEditorProvider } from '../utils/extension-hooks';
import { getDocumentText } from './export-document';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';

export class MarpPreviewManager {
  private panel: vscode.WebviewPanel | undefined;
  private currentUri: vscode.Uri | undefined;
  private lastRenderedContent: string | undefined;
  private pendingContent: string | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async show(uri: vscode.Uri, content: string): Promise<void> {
    const localResourceRoots = [
      vscode.Uri.joinPath(this.context.extensionUri, 'media'),
      ...getAllowedImageRoots(uri),
    ];
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'md-wysiwyg-editor.marpPreview',
        'Marp Preview',
        vscode.ViewColumn.Beside,
        {
          enableScripts: false,
          localResourceRoots,
        },
      );
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.currentUri = undefined;
        this.lastRenderedContent = undefined;
        this.pendingContent = undefined;
      });
      this.panel.onDidChangeViewState?.(() => {
        if (
          this.panel &&
          this.panel.visible !== false &&
          this.currentUri &&
          this.pendingContent !== undefined
        ) {
          const contentToRender = this.pendingContent;
          this.pendingContent = undefined;
          this.lastRenderedContent = contentToRender;
          this.panel.webview.html = this.renderHtml(this.currentUri, contentToRender);
        }
      });
    } else {
      this.panel.webview.options = {
        enableScripts: false,
        localResourceRoots,
      };
      this.panel.reveal?.(vscode.ViewColumn.Beside);
    }
    this.currentUri = uri;
    this.pendingContent = undefined;
    this.lastRenderedContent = content;
    this.panel.title = `Marp Preview — ${uri.path.split('/').pop() || 'document'}`;
    this.panel.webview.html = this.renderHtml(uri, content);
  }

  async updatePreview(uri: vscode.Uri, content: string): Promise<void> {
    if (!this.panel) {
      return;
    }
    if (this.currentUri?.toString() === uri.toString() && this.lastRenderedContent !== content) {
      if (this.panel.visible === false) {
        this.pendingContent = content;
        return;
      }
      this.pendingContent = undefined;
      this.lastRenderedContent = content;
      this.panel.webview.html = this.renderHtml(uri, content);
    }
  }

  private renderHtml(uri: vscode.Uri, content: string): string {
    try {
      const fragment = renderMarpPreviewFragment(
        content,
        buildMarpRenderOptions(this.context.extensionUri, this.panel!.webview, vscode.Uri.joinPath),
      );
      if (!fragment) {
        return wrapPreviewHtml(
          `<div class="guidance"><h2>${NO_MARP_MESSAGE}</h2><p>Add Marp front matter to enable slide preview:</p><pre>---\nmarp: true\n---</pre></div>`,
        );
      }
      const rewritten = rewriteImageUrisInHtml(
        fragment,
        uri,
        createWebviewUriResolver(this.panel!.webview),
      );
      return wrapPreviewHtml(rewritten, this.panel!.webview.cspSource);
    } catch (error) {
      logError('Marp parse error', error);
      return wrapPreviewHtml(
        `<div class="error"><h2>Marp preview error</h2><p>${escapeHtml(String(error))}</p></div>`,
      );
    }
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.currentUri = undefined;
    this.lastRenderedContent = undefined;
    this.pendingContent = undefined;
  }
}

function wrapPreviewHtml(body: string, cspSource?: string): string {
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "style-src 'unsafe-inline'",
    `img-src${cspSource ? ` ${cspSource}` : ''} data: https:`,
    `font-src data:${cspSource ? ` ${cspSource}` : ''}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
body { font-family: var(--vscode-font-family); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); padding: 1rem; }
.guidance, .error { padding: 1rem; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
pre { background: var(--vscode-textBlockQuote-background); padding: 0.5rem; }
</style></head><body>${body}</body></html>`;
}

export function registerMarpPreviewCommand(
  _context: vscode.ExtensionContext,
  manager: MarpPreviewManager,
  provider?: MarkdownEditorProvider,
): vscode.Disposable {
  const showForUri = async (uri: vscode.Uri): Promise<void> => {
    try {
      const content = await getDocumentText(uri, provider);
      await manager.show(uri, content);
    } catch (error) {
      logError('Failed to open Marp preview', error);
      void vscode.window.showErrorMessage(
        `Failed to open Marp preview: ${uri.fsPath || uri.toString()}`,
      );
    }
  };

  return vscode.commands.registerCommand('md-wysiwyg-editor.showMarpPreview', async () => {
    const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (
      activeTab?.input instanceof vscode.TabInputCustom &&
      activeTab.input.uri.path.toLowerCase().endsWith('.md')
    ) {
      await showForUri(activeTab.input.uri);
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.languageId === 'markdown') {
      await manager.show(editor.document.uri, editor.document.getText());
      return;
    }

    const activeCustomUri = (provider ?? getMarkdownEditorProvider())?.getActiveUri();
    if (activeCustomUri && activeCustomUri.path.toLowerCase().endsWith('.md')) {
      await showForUri(activeCustomUri);
      return;
    }

    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    for (const tab of tabs) {
      if (
        tab.input instanceof vscode.TabInputCustom &&
        tab.input.uri.path.toLowerCase().endsWith('.md')
      ) {
        await showForUri(tab.input.uri);
        return;
      }
    }
    void vscode.window.showWarningMessage('Open a Markdown file first');
  });
}
