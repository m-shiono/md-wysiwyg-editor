import * as vscode from 'vscode';
import {
  registerClipboardCommands,
  registerFindReplaceCommands,
  registerReloadExtensionCommand,
  registerToggleReadonlyCommand,
} from './commands/editor-commands';
import { registerMarpPreviewCommand, MarpPreviewManager } from './commands/marp-preview';
import { registerNativeMarkdownPreviewCommand } from './commands/native-markdown-preview';
import { MarkdownEditorProvider } from './providers/markdown-editor-provider';
import { setExtensionContext } from './utils/extension-hooks';
import { registerExportCommands } from './commands/export-document';
import { registerTableCsvBacklogCommands } from './commands/table-csv-backlog';
import { registerEditorSwitchGuard } from './utils/editor-switch-guard';
import { getOutputChannel, disposeOutputChannel } from './utils/logger';

export function activate(context: vscode.ExtensionContext): void {
  setExtensionContext(context);
  const output = getOutputChannel();
  output.appendLine('MD WYSIWYG Editor activated');

  const marpManager = new MarpPreviewManager(context);
  const provider = new MarkdownEditorProvider(context, marpManager);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      MarkdownEditorProvider.viewType,
      provider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    registerToggleReadonlyCommand(context, provider),
    ...registerFindReplaceCommands(provider),
    ...registerClipboardCommands(provider),
    registerMarpPreviewCommand(context, marpManager, provider),
    registerNativeMarkdownPreviewCommand(context, provider),
    ...registerExportCommands(context, provider),
    ...registerTableCsvBacklogCommands(context, provider),
    registerEditorSwitchGuard(context),
    registerReloadExtensionCommand(context),
    marpManager,
    new vscode.Disposable(() => disposeOutputChannel()),
  );
}
