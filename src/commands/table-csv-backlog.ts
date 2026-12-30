import * as vscode from 'vscode';
import { csvToMarkdownTable, markdownTableToCsv } from '../utils/csv-converter';
import {
  markdownToBacklog,
  backlogToMarkdown,
  markdownTableToBacklogTable,
} from '../utils/backlog-converter';
import { findTableBlockAtCursor } from '../utils/table-formatter';
import { getMarkdownEditorProvider } from '../utils/extension-hooks';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';
import { WYSIWYG_VIEW_TYPE } from '../utils/editor-switch-guard';

const CUSTOM_EDITOR_TEXT_ONLY_NOTICE =
  'This command is only available in the Text Editor (Reopen Editor With... > Text Editor). In Visual mode, use smart paste or the table menu.';

function notifyIfCustomEditorActive(provider?: MarkdownEditorProvider): void {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const isCustomEditorTab =
    activeTab?.input instanceof vscode.TabInputCustom &&
    activeTab.input.viewType === WYSIWYG_VIEW_TYPE;
  const resolvedProvider = provider ?? getMarkdownEditorProvider();
  if (isCustomEditorTab || resolvedProvider?.getActiveUri()) {
    void vscode.window.showInformationMessage(CUSTOM_EDITOR_TEXT_ONLY_NOTICE);
  }
}

function resolveTableSelectionOrBlock(
  editor: vscode.TextEditor,
): { tableText: string; range: vscode.Range } | undefined {
  const { document, selection } = editor;
  if (!selection.isEmpty) {
    return { tableText: document.getText(selection), range: selection };
  }
  const offset = document.offsetAt(selection.active);
  const block = findTableBlockAtCursor(document.getText(), offset);
  if (!block) {
    void vscode.window.showWarningMessage('No Markdown table found at cursor position.');
    return undefined;
  }
  return {
    tableText: block.tableText,
    range: new vscode.Range(
      document.positionAt(block.startOffset),
      document.positionAt(block.endOffset),
    ),
  };
}

function resolveCsvFromActiveTable(
  editor: vscode.TextEditor,
): { range: vscode.Range; csvText: string } | undefined {
  const resolved = resolveTableSelectionOrBlock(editor);
  if (!resolved) {
    return undefined;
  }
  const csvText = markdownTableToCsv(resolved.tableText);
  if (!csvText.trim()) {
    void vscode.window.showWarningMessage('Selected content does not contain convertible table rows.');
    return undefined;
  }
  return { range: resolved.range, csvText };
}

/**
 * Register CSV / Backlog format conversion commands.
 */
export function registerTableCsvBacklogCommands(
  _context: vscode.ExtensionContext,
  provider?: MarkdownEditorProvider,
): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];
  const getActiveTextEditorOrNotify = (): vscode.TextEditor | undefined => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      notifyIfCustomEditorActive(provider);
      return undefined;
    }
    return editor;
  };

  // 1. Convert CSV / TSV to Markdown Table
  disposables.push(
    vscode.commands.registerCommand(
      'md-wysiwyg-editor.convertCsvToMarkdownTable',
      async () => {
        const editor = getActiveTextEditorOrNotify();
        if (!editor) {
          return;
        }

        const selection = editor.selection;
        const text = editor.document.getText(selection);
        if (!text || text.trim().length === 0) {
          void vscode.window.showWarningMessage(
            'Please select CSV or TSV text to convert into a Markdown table.'
          );
          return;
        }

        const mdTable = csvToMarkdownTable(text);
        if (!mdTable) {
          void vscode.window.showErrorMessage('Failed to convert CSV/TSV to Markdown table.');
          return;
        }

        await editor.edit((editBuilder) => {
          editBuilder.replace(selection, mdTable);
        });
      }
    )
  );

  // 2. Convert Markdown Table to CSV
  disposables.push(
    vscode.commands.registerCommand(
      'md-wysiwyg-editor.convertMarkdownTableToCsv',
      async () => {
        const editor = getActiveTextEditorOrNotify();
        if (!editor) {
          return;
        }
        const result = resolveCsvFromActiveTable(editor);
        if (!result) {
          return;
        }
        await editor.edit((editBuilder) => {
          editBuilder.replace(result.range, result.csvText);
        });
      }
    )
  );

  // 3. Copy Table as CSV
  disposables.push(
    vscode.commands.registerCommand(
      'md-wysiwyg-editor.copyTableAsCsv',
      async () => {
        const editor = getActiveTextEditorOrNotify();
        if (!editor) {
          return;
        }
        const result = resolveCsvFromActiveTable(editor);
        if (!result) {
          return;
        }
        await vscode.env.clipboard.writeText(result.csvText);
        void vscode.window.showInformationMessage('Table copied as CSV');
      }
    )
  );

  // 4. Copy as Backlog Format (Selection, Table at cursor, or full document)
  disposables.push(
    vscode.commands.registerCommand(
      'md-wysiwyg-editor.copyAsBacklog',
      async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          const resolvedProvider = provider ?? getMarkdownEditorProvider();
          const activeUri = resolvedProvider?.getActiveUri();
          const openDoc = activeUri ? resolvedProvider?.getOpenDocument(activeUri) : undefined;
          if (openDoc) {
            const backlogText = markdownToBacklog(openDoc.markdownText);
            await vscode.env.clipboard.writeText(backlogText);
            void vscode.window.showInformationMessage('Copied as Backlog format');
            return;
          }
          notifyIfCustomEditorActive(resolvedProvider);
          return;
        }

        const document = editor.document;
        const selection = editor.selection;

        let backlogText: string;

        if (!selection.isEmpty) {
          const text = document.getText(selection);
          backlogText = markdownToBacklog(text);
        } else {
          const offset = document.offsetAt(selection.active);
          const block = findTableBlockAtCursor(document.getText(), offset);
          if (block) {
            backlogText = markdownTableToBacklogTable(block.tableText);
          } else {
            backlogText = markdownToBacklog(document.getText());
          }
        }

        await vscode.env.clipboard.writeText(backlogText);
        void vscode.window.showInformationMessage('Copied as Backlog format');
      }
    )
  );

  // 5. Paste Backlog as Markdown
  disposables.push(
    vscode.commands.registerCommand(
      'md-wysiwyg-editor.pasteBacklogAsMarkdown',
      async () => {
        const editor = getActiveTextEditorOrNotify();
        if (!editor) {
          return;
        }

        const clipText = await vscode.env.clipboard.readText();
        if (!clipText || clipText.trim().length === 0) {
          void vscode.window.showWarningMessage('Clipboard is empty.');
          return;
        }

        const mdText = backlogToMarkdown(clipText);
        await editor.edit((editBuilder) => {
          editBuilder.replace(editor.selection, mdText);
        });
      }
    )
  );

  return disposables;
}
