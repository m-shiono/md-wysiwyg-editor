import type * as vscode from 'vscode';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';

const CONTEXT_GLOBAL_KEY = '__vscMdEditorExtensionContext';
const PROVIDER_GLOBAL_KEY = '__vscMdEditorProvider';

type GlobalWithHooks = typeof globalThis & {
  [CONTEXT_GLOBAL_KEY]?: vscode.ExtensionContext;
  [PROVIDER_GLOBAL_KEY]?: MarkdownEditorProvider;
};

/** Called from activate so tests can access workspaceState across bundle boundaries. */
export function setExtensionContext(context: vscode.ExtensionContext): void {
  (globalThis as GlobalWithHooks)[CONTEXT_GLOBAL_KEY] = context;
}

/** Returns activation context for integration tests. */
export function getExtensionContext(): vscode.ExtensionContext | undefined {
  return (globalThis as GlobalWithHooks)[CONTEXT_GLOBAL_KEY];
}

/** Called from activate so integration tests can drive the open custom editor. */
export function setMarkdownEditorProvider(provider: MarkdownEditorProvider): void {
  (globalThis as GlobalWithHooks)[PROVIDER_GLOBAL_KEY] = provider;
}

/** Returns the active custom editor provider (integration tests). */
export function getMarkdownEditorProvider(): MarkdownEditorProvider | undefined {
  return (globalThis as GlobalWithHooks)[PROVIDER_GLOBAL_KEY];
}
