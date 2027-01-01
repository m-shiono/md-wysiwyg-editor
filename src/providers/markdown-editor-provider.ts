import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { MarkdownDocument } from './markdown-document';
import { MarpPreviewManager } from '../commands/marp-preview';
import { jsonToDoc } from '../serializers/markdown-serializer';
import {
  getDefaultPlantUmlRenderer,
  resetDefaultPlantUmlRendererCache,
} from '../utils/plantuml-renderer';
import { isReadonly } from '../utils/readonly-state';
import {
  checkTableLimits,
  convertTableToGfmAtIndex,
  inferTableFormat,
} from '../utils/table-convert';
import { type TablePipeAlignment } from '../utils/table-formatter';
import { WYSIWYG_VIEW_TYPE } from '../utils/editor-switch-guard';
import {
  buildDocumentRelativeImagePath,
  DEFAULT_IMAGE_FILENAME_TEMPLATE,
  DEFAULT_IMAGE_SAVE_DIRECTORY,
  formatImageFilenameFromTemplate,
  getNextImageSequence,
  isSafeImagePath,
  mimeToExtension,
  resolveImageFileNameTemplate,
  resolveImageSaveDirectory,
  resolveUniqueImageFilename,
  validateImageRenameInput,
} from '../utils/image-numbering';
import { resolveRealPathWithinRootAsync } from '../utils/path-security';
import { logError, logInfo, logWarn } from '../utils/logger';
import {
  acceptsWebviewContentUpdate,
  DEFAULT_EDITOR_MODE,
  EditorModeState,
  isEditorMode,
  resolveConfiguredEditorMode,
  shouldAcceptWebviewUpdate,
  type EditorMode,
} from '../utils/editor-mode';
import {
  applyDisplayUriRewrite,
  buildModeSwitchMessages,
  buildPreviewProjectionMessages,
} from '../utils/preview-projection';
import { createWebviewUriResolver, getAllowedImageRoots } from '../utils/image-uri-rewrite';
import { isMarpDocument } from '../utils/is-marp-document';
import { buildMarpRenderOptions } from '../utils/marp-render';
import { buildThemeUpdatedMessage, mapColorThemeKind } from '../utils/mermaid-theme';
import {
  buildPreviewTypographyStyleTag,
  buildPreviewTypographyUpdatedMessage,
  resolvePreviewTypography,
  type PreviewTypographyConfig,
} from '../utils/preview-typography';
import type {
  WebviewDiagnosticSnapshot,
  WebviewInboundMessage,
  WebviewOutboundMessage,
} from '../webviews/messages';
import { describeMessage, isWebviewInboundMessage } from '../webviews/message-guards';
import { showNativeMarkdownPreview } from '../commands/native-markdown-preview';
import { setMarkdownEditorProvider } from '../utils/extension-hooks';
import {
  countDocumentStats,
  formatStatusBarText,
  formatStatusBarTooltip,
} from '../utils/document-stats';
import { classifyLinkHref, resolveRelativeLinkTarget } from '../utils/link-navigation';
import { resolveTocOptions, updateOrInsertTableOfContents } from '../utils/editor-assist';

export class MarkdownEditorProvider implements vscode.CustomEditorProvider<MarkdownDocument> {
  static readonly viewType = WYSIWYG_VIEW_TYPE;
  private static readonly EXTERNAL_CHANGE_DEBOUNCE_MS = 250;
  private static readonly SELF_SAVE_SUPPRESS_MS = 500;

  private readonly _onDidChangeCustomDocument = new vscode.EventEmitter<
    vscode.CustomDocumentEditEvent<MarkdownDocument>
  >();
  readonly onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;

  private readonly _panelsByUri = new Map<string, Set<vscode.WebviewPanel>>();
  private readonly _readyPanels = new WeakSet<vscode.WebviewPanel>();
  private readonly _panelModeStates = new WeakMap<vscode.WebviewPanel, EditorModeState>();
  private readonly _docSubscriptions = new Map<string, vscode.Disposable[]>();
  private readonly _openDocuments = new Map<string, MarkdownDocument>();
  /** Convert bumps this; older webview `update` messages must not restore HTML. */
  private readonly _minUpdateEpoch = new Map<string, number>();
  private readonly _fileWatchers = new Map<string, vscode.FileSystemWatcher>();
  private readonly _reloadDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _savingCounts = new Map<string, number>();
  private readonly _saveAttemptCounts = new Map<string, number>();
  private readonly _selfSaveSuppressUntil = new Map<string, number>();
  private readonly _messageQueues = new Map<string, Promise<void>>();
  private readonly _vscodeEditStates = new Map<
    string,
    { undoDepth: number; saveDepth: number | null }
  >();
  private readonly _silentSyncUris = new Set<string>();
  private readonly _pendingCleanSync = new Set<string>();
  private readonly _cleanSyncPromises = new Map<string, Promise<void>>();
  private readonly _pendingSaveFlushes = new Map<
    string,
    { panel: vscode.WebviewPanel; resolve: () => void }
  >();
  private _saveFlushSeq = 0;
  private readonly _statusBarItem: vscode.StatusBarItem;
  private _activeUriKey: string | undefined;
  private readonly _cursorStatuses = new Map<
    string,
    { line: number; column?: number; selectedText?: string }
  >();
  private readonly _pendingDiagnostics = new Map<
    string,
    {
      panel: vscode.WebviewPanel;
      resolve: (snapshot: WebviewDiagnosticSnapshot) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private _diagnosticSeq = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly marpManager: MarpPreviewManager,
  ) {
    setMarkdownEditorProvider(this);
    this._statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.context.subscriptions.push(
      this._onDidChangeCustomDocument,
      this._statusBarItem,
      ...((
        vscode.workspace as unknown as {
          onDidGrantWorkspaceTrust?: (listener: () => void) => vscode.Disposable;
        }
      ).onDidGrantWorkspaceTrust
        ? [
            (
              vscode.workspace as unknown as {
                onDidGrantWorkspaceTrust: (listener: () => void) => vscode.Disposable;
              }
            ).onDidGrantWorkspaceTrust(() => {
              resetDefaultPlantUmlRendererCache();
            }),
          ]
        : []),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
          this._activeUriKey = undefined;
          this._statusBarItem.hide();
        }
      }),
      vscode.window.onDidChangeActiveColorTheme((theme) => {
        const message = buildThemeUpdatedMessage(mapColorThemeKind(theme.kind));
        for (const panelSet of this._panelsByUri.values()) {
          for (const panel of panelSet) {
            this.postMessage(panel.webview, message);
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        for (const [key, panelSet] of this._panelsByUri.entries()) {
          const document = this._openDocuments.get(key);
          if (!document) {
            continue;
          }
          if (event.affectsConfiguration('markdown.preview', document.uri)) {
            for (const panel of panelSet) {
              this.postPreviewTypographyUpdated(document.uri, panel.webview);
            }
          }
          if (event.affectsConfiguration('md-wysiwyg-editor.table', document.uri)) {
            document.clearTablePipeAlignmentOverride();
            const alignment = document.getTablePipeAlignment();
            for (const panel of panelSet) {
              this.postMessage(panel.webview, {
                type: 'tablePipeAlignmentUpdated',
                alignment,
              });
            }
          }
          if (event.affectsConfiguration('md-wysiwyg-editor.format', document.uri)) {
            document.invalidateSerializeCache();
          }
        }
        if (event.affectsConfiguration('md-wysiwyg-editor.plantuml')) {
          resetDefaultPlantUmlRendererCache();
        }
      }),
      {
        dispose: () => {
          for (const key of Array.from(this._fileWatchers.keys())) {
            this.disposeFileWatcher(key);
          }
          for (const timer of this._reloadDebounceTimers.values()) {
            clearTimeout(timer);
          }
          this._reloadDebounceTimers.clear();
          for (const subs of this._docSubscriptions.values()) {
            for (const sub of subs) {
              sub.dispose();
            }
          }
          this._docSubscriptions.clear();
          for (const entry of this._pendingSaveFlushes.values()) {
            entry.resolve();
          }
          this._pendingSaveFlushes.clear();
          this._savingCounts.clear();
          this._selfSaveSuppressUntil.clear();
          this._saveAttemptCounts.clear();
          for (const entry of this._pendingDiagnostics.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('Editor provider disposed before diagnostic response'));
          }
          this._pendingDiagnostics.clear();
        },
      },
    );
  }

  async openCustomDocument(
    uri: vscode.Uri,
    openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken,
  ): Promise<MarkdownDocument> {
    const doc = await MarkdownDocument.create(
      uri,
      openContext.backupId,
      openContext.untitledDocumentData,
    );
    if (!doc) {
      logError(
        `openCustomDocument fallback empty document for ${uri.toString()}`,
        new Error(`Unable to open document: ${uri.fsPath || uri.toString()}`),
      );
      return MarkdownDocument.createFallback(uri);
    }
    return doc;
  }

  async resolveCustomEditor(
    document: MarkdownDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    const key = document.uri.toString();
    let panelSet = this._panelsByUri.get(key);
    if (!panelSet) {
      panelSet = new Set();
      this._panelsByUri.set(key, panelSet);
    }
    panelSet.add(webviewPanel);
    this._openDocuments.set(key, document);
    const modeState = this.modeStateForPanel(document, webviewPanel, true);

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
        ...getAllowedImageRoots(document.uri),
      ],
    };

    const readonly = isReadonly(this.context, document.uri);
    this.updateReadonlyBadge(webviewPanel, readonly);
    webviewPanel.webview.html = this.getHtml(
      webviewPanel.webview,
      readonly,
      modeState.mode,
      document.uri,
      document.getTablePipeAlignment(),
    );

    // Init only after webview posts `ready` — messages sent before the script
    // loads are dropped by VS Code.
    const receiveSub = webviewPanel.webview.onDidReceiveMessage((raw: unknown) => {
      if (!isWebviewInboundMessage(raw)) {
        logWarn(`Ignored an invalid webview message (${describeMessage(raw)})`);
        return;
      }
      const message = raw;
      void this.dispatchInboundMessage(document, webviewPanel, message).catch((err) => {
        logError(`Unhandled webview message error (${message.type})`, err);
      });
    });

    this.ensureDocumentSubscriptions(document);

    const viewStateSub = webviewPanel.onDidChangeViewState((event) => {
      if (event.webviewPanel.active) {
        const panelSet = this._panelsByUri.get(key);
        if (panelSet) {
          panelSet.delete(webviewPanel);
          panelSet.add(webviewPanel);
        }
        this._activeUriKey = key;
        this.updateStatusBar();
        if (this._pendingCleanSync.has(key)) {
          void this.syncCleanStateWithVsCode(document, webviewPanel);
        }
      } else if (this._activeUriKey === key && !this.findActivePanel(key)) {
        this._activeUriKey = undefined;
        this.updateStatusBar();
      }
    });

    webviewPanel.onDidDispose(() => {
      receiveSub.dispose();
      viewStateSub.dispose();
      for (const [reqId, pending] of Array.from(this._pendingSaveFlushes.entries())) {
        if (pending.panel === webviewPanel) {
          this._pendingSaveFlushes.delete(reqId);
          pending.resolve();
        }
      }
      for (const [reqId, pending] of Array.from(this._pendingDiagnostics.entries())) {
        if (pending.panel === webviewPanel) {
          clearTimeout(pending.timer);
          this._pendingDiagnostics.delete(reqId);
          pending.reject(new Error('Webview panel disposed before diagnostic response'));
        }
      }
      const set = this._panelsByUri.get(key);
      if (set) {
        set.delete(webviewPanel);
        if (set.size > 0) {
          if (this._activeUriKey === key && !this.findActivePanel(key)) {
            this._activeUriKey = undefined;
            this.updateStatusBar();
          }
          return;
        }
        this._panelsByUri.delete(key);
      }

      const subs = this._docSubscriptions.get(key);
      if (subs) {
        for (const sub of subs) {
          sub.dispose();
        }
        this._docSubscriptions.delete(key);
      }
      this.disposeFileWatcher(key);
      this._openDocuments.delete(key);
      this._minUpdateEpoch.delete(key);
      this._messageQueues.delete(key);
      this._cursorStatuses.delete(key);
      this._vscodeEditStates.delete(key);
      this._silentSyncUris.delete(key);
      this._pendingCleanSync.delete(key);
      this._cleanSyncPromises.delete(key);
      if (this._activeUriKey === key) {
        this._activeUriKey = undefined;
        this.updateStatusBar();
      }
    });

    if (!this._fileWatchers.has(key)) {
      this.setupFileWatcher(document);
    }

    if (webviewPanel.active) {
      this._activeUriKey = key;
      this.updateStatusBar();
    }

    void this.marpManager.updatePreview(document.uri, document.markdownText);
  }

  private getVsCodeEditState(key: string): { undoDepth: number; saveDepth: number | null } {
    let state = this._vscodeEditStates.get(key);
    if (!state) {
      state = { undoDepth: 0, saveDepth: 0 };
      this._vscodeEditStates.set(key, state);
    }
    return state;
  }

  private findActivePanel(key?: string): vscode.WebviewPanel | undefined {
    if (key) {
      const set = this._panelsByUri.get(key);
      if (set) {
        for (const panel of set) {
          if (panel.active) {
            return panel;
          }
        }
      }
      return undefined;
    }
    if (this._activeUriKey) {
      const activeForKey = this.findActivePanel(this._activeUriKey);
      if (activeForKey) {
        return activeForKey;
      }
    }
    for (const set of this._panelsByUri.values()) {
      for (const panel of set) {
        if (panel.active) {
          return panel;
        }
      }
    }
    return undefined;
  }

  private ensureDocumentSubscriptions(document: MarkdownDocument): void {
    const key = document.uri.toString();
    if (this._docSubscriptions.has(key)) {
      return;
    }

    const pushDirtyReSyncEdit = (label: string): void => {
      const state = this.getVsCodeEditState(key);
      state.saveDepth = null;
      state.undoDepth += 1;
      this._onDidChangeCustomDocument.fire({
        document,
        label,
        undo: async () => {
          state.undoDepth -= 1;
          if (this._silentSyncUris.has(key)) {
            return;
          }
          document.undo(true);
        },
        redo: async () => {
          state.undoDepth += 1;
          if (this._silentSyncUris.has(key)) {
            return;
          }
          document.redo(true);
        },
      });
    };

    const reconcileVsCodeDirtyState = (): void => {
      const state = this.getVsCodeEditState(key);
      if (document.isDirty && state.saveDepth !== null && state.undoDepth === state.saveDepth) {
        pushDirtyReSyncEdit('Undo/Redo');
      } else if (
        !document.isDirty &&
        state.saveDepth !== null &&
        state.undoDepth !== state.saveDepth
      ) {
        const panel = this.getPrimaryPanel(key);
        if (panel) {
          void this.syncCleanStateWithVsCode(document, panel);
        }
      }
    };

    const docSubscriptions: vscode.Disposable[] = [
      document.onDidChange((event) => {
        const state = this.getVsCodeEditState(key);
        if (state.saveDepth !== null && state.undoDepth < state.saveDepth) {
          state.saveDepth = null;
        }
        state.undoDepth += 1;
        this._pendingCleanSync.delete(key);
        this._onDidChangeCustomDocument.fire({
          document,
          label: event.label,
          undo: async () => {
            state.undoDepth -= 1;
            if (this._silentSyncUris.has(key)) {
              return;
            }
            await event.undo();
            reconcileVsCodeDirtyState();
          },
          redo: async () => {
            state.undoDepth += 1;
            if (this._silentSyncUris.has(key)) {
              return;
            }
            await event.redo();
            reconcileVsCodeDirtyState();
          },
        });
      }),
      document.onDidReturnToClean(() => {
        const panel = this.getPrimaryPanel(key);
        if (panel) {
          void this.syncCleanStateWithVsCode(document, panel);
        }
      }),
      document.onDidContentChange(() => {
        const undoRedoCtx = document.activeUndoRedoContext;
        const panels = this._panelsByUri.get(key);
        let nextEpoch: number | undefined;
        if (undoRedoCtx) {
          nextEpoch = (this._minUpdateEpoch.get(key) ?? 0) + 1;
          this._minUpdateEpoch.set(key, nextEpoch);
        }
        if (panels) {
          for (const panel of panels) {
            this.projectDocumentToPanel(document, panel, {
              updateEpoch: nextEpoch,
              selection: undoRedoCtx?.selection,
              isUndoRedo: Boolean(undoRedoCtx),
              syncRawParseBanner: !document.isRawParseFailed,
            });
          }
        }
        void this.marpManager.updatePreview(document.uri, document.markdownText);
        if (this._activeUriKey === key) {
          this.updateStatusBar();
        }
      }),
    ];

    this._docSubscriptions.set(key, docSubscriptions);
  }

  private setupFileWatcher(document: MarkdownDocument): void {
    const scheme = document.uri.scheme;
    if (scheme !== 'file' && scheme !== 'vscode-remote') {
      return;
    }
    const key = document.uri.toString();
    this.disposeFileWatcher(key);

    const parentUri = vscode.Uri.joinPath(document.uri, '..');
    const fileName = path.posix.basename(document.uri.path);
    const pattern = new vscode.RelativePattern(parentUri, fileName);
    const watcher = vscode.workspace.createFileSystemWatcher(pattern, true, false, true);

    watcher.onDidChange(() => {
      if (this.isSelfSaveSuppressed(key) || document.isDirty) {
        return;
      }
      const existingTimer = this._reloadDebounceTimers.get(key);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        this._reloadDebounceTimers.delete(key);
        const queued = this._messageQueues.get(key) ?? Promise.resolve();
        void queued
          .catch(() => undefined)
          .then(async () => {
            if (this.isSelfSaveSuppressed(key) || document.isDirty) {
              return;
            }
            const reloaded = await document.reloadFromDisk();
            if (reloaded && this._openDocuments.has(key)) {
              this._vscodeEditStates.set(key, { undoDepth: 0, saveDepth: 0 });
              this._pendingCleanSync.delete(key);
            }
          });
      }, MarkdownEditorProvider.EXTERNAL_CHANGE_DEBOUNCE_MS);
      this._reloadDebounceTimers.set(key, timer);
    });

    this._fileWatchers.set(key, watcher);
  }

  private disposeFileWatcher(key: string): void {
    const watcher = this._fileWatchers.get(key);
    if (watcher) {
      watcher.dispose();
      this._fileWatchers.delete(key);
    }
    const timer = this._reloadDebounceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this._reloadDebounceTimers.delete(key);
    }
    this._savingCounts.delete(key);
    this._selfSaveSuppressUntil.delete(key);
    this._saveAttemptCounts.delete(key);
  }

  private isSelfSaveSuppressed(key: string): boolean {
    if ((this._savingCounts.get(key) ?? 0) > 0) {
      return true;
    }
    const until = this._selfSaveSuppressUntil.get(key);
    if (until === undefined) {
      return false;
    }
    if (Date.now() <= until) {
      return true;
    }
    this._selfSaveSuppressUntil.delete(key);
    return false;
  }

  private async flushWebviewBeforeSave(document: MarkdownDocument, timeoutMs = 150): Promise<void> {
    const key = document.uri.toString();
    if (!isReadonly(this.context, document.uri)) {
      const panelSet = this._panelsByUri.get(key);
      if (panelSet && panelSet.size > 0) {
        const panels = Array.from(panelSet).sort((a, b) => Number(b.active) - Number(a.active));
        const readyPanels = panels.filter((p) => this._readyPanels.has(p));
        await Promise.all(
          readyPanels.map(
            (panel) =>
              new Promise<void>((resolve) => {
                const requestId = `flush-${++this._saveFlushSeq}`;
                let settled = false;
                const finish = (): void => {
                  if (settled) {
                    return;
                  }
                  settled = true;
                  clearTimeout(timer);
                  this._pendingSaveFlushes.delete(requestId);
                  resolve();
                };
                const timer = setTimeout(finish, timeoutMs);
                this._pendingSaveFlushes.set(requestId, { panel, resolve: finish });
                this.postMessage(panel.webview, {
                  type: 'flushBeforeSave',
                  requestId,
                });
              }),
          ),
        );
      }
    }
    const queue = this._messageQueues.get(key);
    if (queue) {
      await queue.catch(() => undefined);
    }
  }

  private async performSave(
    document: MarkdownDocument,
    destination: vscode.Uri | undefined,
    cancellation: vscode.CancellationToken,
  ): Promise<void> {
    const docKey = document.uri.toString();
    const isSameFile = !destination || destination.toString() === docKey;
    if (isSameFile || document.uri.scheme === 'untitled') {
      this._saveAttemptCounts.set(docKey, (this._saveAttemptCounts.get(docKey) ?? 0) + 1);
    }
    if (cancellation.isCancellationRequested) {
      return;
    }
    const pendingClean = this._cleanSyncPromises.get(docKey);
    if (pendingClean) {
      await pendingClean.catch(() => undefined);
    }
    await this.flushWebviewBeforeSave(document);
    if (cancellation.isCancellationRequested) {
      return;
    }
    if (isSameFile) {
      this._savingCounts.set(docKey, (this._savingCounts.get(docKey) ?? 0) + 1);
    }
    try {
      if (destination) {
        await document.saveAs(destination, cancellation);
      } else {
        await document.save(cancellation);
      }
      if (isSameFile) {
        const docState = this.getVsCodeEditState(docKey);
        docState.saveDepth = docState.undoDepth;
        this._pendingCleanSync.delete(docKey);
      }
    } finally {
      if (isSameFile) {
        const nextCount = (this._savingCounts.get(docKey) ?? 1) - 1;
        if (nextCount > 0) {
          this._savingCounts.set(docKey, nextCount);
        } else {
          this._savingCounts.delete(docKey);
        }
        this._selfSaveSuppressUntil.set(
          docKey,
          Date.now() + MarkdownEditorProvider.SELF_SAVE_SUPPRESS_MS,
        );
      }
    }
  }

  async saveCustomDocument(
    document: MarkdownDocument,
    cancellation: vscode.CancellationToken,
  ): Promise<void> {
    await this.performSave(document, undefined, cancellation);
  }

  async saveCustomDocumentAs(
    document: MarkdownDocument,
    destination: vscode.Uri,
    cancellation: vscode.CancellationToken,
  ): Promise<void> {
    await this.performSave(document, destination, cancellation);
  }

  async saveDocument(document: MarkdownDocument): Promise<void> {
    const key = document.uri.toString();
    if (this.findActivePanel(key)) {
      const wasInFlight = (this._savingCounts.get(key) ?? 0) > 0;
      const saveAttemptsBefore = this._saveAttemptCounts.get(key) ?? 0;
      let commandRan = false;
      try {
        await vscode.commands.executeCommand('workbench.action.files.save');
        commandRan = true;
      } catch {
        // Fallback below when command is unavailable (e.g. unit tests)
      }
      if (!document.isDirty) {
        return;
      }
      const attemptedViaCommand = (this._saveAttemptCounts.get(key) ?? 0) > saveAttemptsBefore;
      // If VS Code already attempted the save, the panel closed mid-save, or an untitled
      // Save As was cancelled, do not fall through to saveCustomDocument.
      if (
        attemptedViaCommand ||
        !this._openDocuments.has(key) ||
        (commandRan &&
          (document.uri.scheme === 'untitled' ||
            (this._savingCounts.get(key) ?? 0) > 0 ||
            wasInFlight))
      ) {
        throw new Error('Save cancelled or failed.');
      }
    }
    const cts = new vscode.CancellationTokenSource();
    try {
      await this.saveCustomDocument(document, cts.token);
    } finally {
      cts.dispose();
    }
  }

  async revertCustomDocument(document: MarkdownDocument): Promise<void> {
    const key = document.uri.toString();
    await document.revert();
    this._vscodeEditStates.set(key, { undoDepth: 0, saveDepth: 0 });
    this._pendingCleanSync.delete(key);
  }

  private async syncCleanStateWithVsCode(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
  ): Promise<void> {
    const key = document.uri.toString();
    if (document.isDirty) {
      this._pendingCleanSync.delete(key);
      return;
    }
    const state = this.getVsCodeEditState(key);
    const delta = state.saveDepth !== null ? state.undoDepth - state.saveDepth : 0;
    if (state.saveDepth === null || delta === 0) {
      this._pendingCleanSync.delete(key);
      return;
    }
    if (!panel.active) {
      this._pendingCleanSync.add(key);
      return;
    }
    const existingPromise = this._cleanSyncPromises.get(key);
    if (existingPromise) {
      return existingPromise;
    }
    this._pendingCleanSync.delete(key);
    const syncTask = (async () => {
      this._silentSyncUris.add(key);
      try {
        const maxSteps = Math.abs(delta);
        for (let i = 0; i < maxSteps; i++) {
          if (document.isDirty) {
            break;
          }
          const currentState = this.getVsCodeEditState(key);
          const currentDelta =
            currentState.saveDepth !== null ? currentState.undoDepth - currentState.saveDepth : 0;
          if (currentState.saveDepth === null || currentDelta === 0) {
            break;
          }
          const cmd = currentDelta > 0 ? 'undo' : 'redo';
          await vscode.commands.executeCommand(cmd);
          const afterState = this.getVsCodeEditState(key);
          const afterDelta =
            afterState.saveDepth !== null ? afterState.undoDepth - afterState.saveDepth : 0;
          if (afterDelta === currentDelta) {
            break;
          }
        }
      } catch {
        // Ignore if undo/redo command is unavailable
      } finally {
        this._silentSyncUris.delete(key);
        this._cleanSyncPromises.delete(key);
      }
    })();
    this._cleanSyncPromises.set(key, syncTask);
    return syncTask;
  }

  async backupCustomDocument(
    document: MarkdownDocument,
    context: vscode.CustomDocumentBackupContext,
    cancellation: vscode.CancellationToken,
  ): Promise<vscode.CustomDocumentBackup> {
    if (!cancellation.isCancellationRequested) {
      await this.flushWebviewBeforeSave(document);
    }
    await document.backup(context.destination);
    return {
      id: context.destination.toString(),
      delete: async () => {
        try {
          await vscode.workspace.fs.delete(context.destination);
        } catch {
          // Ignore if backup file was already removed
        }
      },
    };
  }

  private getPrimaryPanel(key: string): vscode.WebviewPanel | undefined {
    const active = this.findActivePanel(key);
    if (active) {
      return active;
    }
    const set = this._panelsByUri.get(key);
    if (!set || set.size === 0) {
      return undefined;
    }
    let last: vscode.WebviewPanel | undefined;
    for (const panel of set) {
      last = panel;
    }
    return last;
  }

  getActiveUri(): vscode.Uri | undefined {
    const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (activeTab?.input instanceof vscode.TabInputCustom) {
      if (activeTab.input.viewType === MarkdownEditorProvider.viewType) {
        return activeTab.input.uri;
      }
      return undefined;
    }
    if (activeTab?.input !== undefined || vscode.window.activeTextEditor) {
      return undefined;
    }
    const activePanel = this.findActivePanel();
    if (activePanel) {
      for (const [uriStr, panelSet] of this._panelsByUri) {
        if (panelSet.has(activePanel)) {
          return vscode.Uri.parse(uriStr);
        }
      }
    }
    const firstKey = this._panelsByUri.keys().next().value;
    return firstKey ? vscode.Uri.parse(firstKey) : undefined;
  }

  /**
   * Sends an `openFind` message to the currently active Custom Editor panel, if any.
   * Returns `false` as a safe no-op when no active panel exists.
   */
  openFindInActivePanel(showReplace: boolean): boolean {
    const activePanel = this.findActivePanel();
    if (activePanel) {
      this.postMessage(activePanel.webview, { type: 'openFind', showReplace });
      return true;
    }
    return false;
  }

  /**
   * Sends a `requestCopy` message to the currently active Custom Editor panel, if any.
   * Returns `false` as a safe no-op when no active panel exists.
   */
  requestCopyInActivePanel(plainTextOnly: boolean): boolean {
    const activePanel = this.findActivePanel();
    if (activePanel) {
      this.postMessage(activePanel.webview, { type: 'requestCopy', plainTextOnly });
      return true;
    }
    return false;
  }

  getEditorMode(uri: vscode.Uri): EditorMode {
    const panel = this.getPrimaryPanel(uri.toString());
    return (panel ? this._panelModeStates.get(panel)?.mode : undefined) ?? DEFAULT_EDITOR_MODE;
  }

  /** Integration tests / Host commands: open Document for a custom editor tab. */
  getOpenDocument(uri: vscode.Uri): MarkdownDocument | undefined {
    return this._openDocuments.get(uri.toString());
  }

  /** Integration tests: return rendered Webview HTML for an open custom editor tab. */
  getWebviewHtmlForTest(uri: vscode.Uri): string | undefined {
    return this.getPrimaryPanel(uri.toString())?.webview.html;
  }

  /** Integration tests: request live DOM & Mermaid render diagnostics from Webview. */
  async getWebviewDiagnosticForTest(
    uri: vscode.Uri,
    timeoutMs = 8000,
  ): Promise<WebviewDiagnosticSnapshot> {
    const key = uri.toString();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const panel = this.getPrimaryPanel(key);
      if (panel && this._readyPanels.has(panel)) {
        const requestId = `diag-${++this._diagnosticSeq}`;
        const remaining = Math.max(500, deadline - Date.now());
        return await new Promise<WebviewDiagnosticSnapshot>((resolve, reject) => {
          const timer = setTimeout(() => {
            this._pendingDiagnostics.delete(requestId);
            reject(new Error(`Timed out waiting for testDiagnosticResponse for ${key}`));
          }, remaining);
          this._pendingDiagnostics.set(requestId, {
            panel,
            timer,
            resolve: (snapshot) => {
              clearTimeout(timer);
              resolve(snapshot);
            },
            reject,
          });
          this.postMessage(panel.webview, {
            type: 'testDiagnosticRequest',
            requestId,
          });
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for Webview ready state for ${key}`);
  }

  /** Integration tests: simulate an inbound webview postMessage. */
  async deliverWebviewMessageForTest(
    uri: vscode.Uri,
    message: WebviewInboundMessage,
  ): Promise<void> {
    const key = uri.toString();
    const panel = this.getPrimaryPanel(key);
    const document = this._openDocuments.get(key);
    if (!panel || !document) {
      throw new Error(`No open custom editor for ${key}`);
    }
    await this.dispatchInboundMessage(document, panel, message);
  }

  private dispatchInboundMessage(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    message: WebviewInboundMessage,
  ): Promise<void> {
    switch (message.type) {
      case 'renderPlantUml':
        return this.handleRenderPlantUml(panel, message);
      case 'requestConvertToGfm':
        return this.handleRequestConvertToGfm(document, panel, message);
      default:
        return this.enqueueMessage(document, panel, message);
    }
  }

  private enqueueMessage(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    message: WebviewInboundMessage,
  ): Promise<void> {
    const key = document.uri.toString();
    const prev = this._messageQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.handleMessage(document, panel, message));
    this._messageQueues.set(key, next);
    return next;
  }

  refreshReadonly(uri: vscode.Uri, readonly: boolean): void {
    const panels = this._panelsByUri.get(uri.toString());
    if (panels) {
      for (const panel of panels) {
        this.postMessage(panel.webview, { type: 'readonlyChanged', readonly });
        this.updateReadonlyBadge(panel, readonly);
      }
    }
  }

  private updateReadonlyBadge(panel: vscode.WebviewPanel, readonly: boolean): void {
    const rawTitle = panel.title || 'document.md';
    const baseTitle = path.posix.basename(rawTitle).replace(/(?: \(Readonly\))+$/, '');
    panel.title = readonly ? `${baseTitle} (Readonly)` : baseTitle;
  }

  private postMessage(webview: vscode.Webview, message: WebviewOutboundMessage): void {
    void webview.postMessage(message);
  }

  /** Host → Webview `themeUpdated` on init/ready and VS Code color theme change (TC-013). */
  private postThemeUpdated(webview: vscode.Webview): void {
    this.postMessage(
      webview,
      buildThemeUpdatedMessage(mapColorThemeKind(vscode.window.activeColorTheme.kind)),
    );
  }

  /** Read and sanitize `markdown.preview.*` settings for a document scope (AD-001). */
  private readPreviewTypography(documentUri?: vscode.Uri): PreviewTypographyConfig {
    const config = vscode.workspace.getConfiguration('markdown.preview', documentUri);
    return resolvePreviewTypography({
      fontFamily: config.get<unknown>('fontFamily'),
      fontSize: config.get<unknown>('fontSize'),
      lineHeight: config.get<unknown>('lineHeight'),
    });
  }

  /** Host → Webview `previewTypographyUpdated` on `markdown.preview.*` change (AD-002). */
  private postPreviewTypographyUpdated(documentUri: vscode.Uri, webview: vscode.Webview): void {
    this.postMessage(
      webview,
      buildPreviewTypographyUpdatedMessage(this.readPreviewTypography(documentUri)),
    );
  }

  private postDisplayMessage(
    document: MarkdownDocument,
    webview: vscode.Webview,
    message: WebviewOutboundMessage,
  ): void {
    this.postMessage(
      webview,
      applyDisplayUriRewrite(message, document.uri, createWebviewUriResolver(webview)),
    );
  }

  private postPreviewProjection(
    document: MarkdownDocument,
    webview: vscode.Webview,
    modeOverride: EditorMode,
  ): void {
    // Three-point Preview Marp: isMarpDocument → previewMarpHtml (Side Preview must not remove).
    for (const message of buildPreviewProjectionMessages(
      modeOverride,
      document.docJson,
      document.markdownText,
      buildMarpRenderOptions(this.context.extensionUri, webview, vscode.Uri.joinPath),
    )) {
      this.postDisplayMessage(document, webview, message);
    }
  }

  private projectDocumentToPanel(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    options?: {
      updateEpoch?: number;
      selection?: Extract<WebviewOutboundMessage, { type: 'docUpdated' }>['selection'];
      isUndoRedo?: boolean;
      syncRawParseBanner?: boolean;
    },
  ): void {
    if (options?.syncRawParseBanner) {
      this.postMessage(panel.webview, {
        type: 'rawParseFailed',
        failed: document.isRawParseFailed,
      });
    }
    const mode = this.modeStateForPanel(document, panel).mode;
    if (mode === 'preview') {
      if (options?.updateEpoch !== undefined) {
        this.postMessage(panel.webview, {
          type: 'modeChanged',
          editorMode: mode,
          updateEpoch: options.updateEpoch,
        });
      }
      this.postPreviewProjection(document, panel.webview, mode);
    } else {
      this.postDisplayMessage(document, panel.webview, {
        type: 'docUpdated',
        docJson: document.docJson,
        markdownText: document.markdownText,
        ...(options?.updateEpoch !== undefined ? { updateEpoch: options.updateEpoch } : {}),
        ...(options?.selection !== undefined ? { selection: options.selection } : {}),
        ...(options?.isUndoRedo ? { isUndoRedo: true } : {}),
      });
    }
  }

  private updateStatusBar(): void {
    const key = this._activeUriKey;
    if (!key) {
      this._statusBarItem.hide();
      return;
    }
    const document = this._openDocuments.get(key);
    const panel = this.getPrimaryPanel(key);
    if (!document || !panel) {
      this._statusBarItem.hide();
      return;
    }
    const mode = this._panelModeStates.get(panel)?.mode ?? DEFAULT_EDITOR_MODE;
    const cursor = this._cursorStatuses.get(key);
    const stats = countDocumentStats(document.markdownText, cursor?.selectedText);
    stats.line = cursor?.line ?? 1;
    stats.column = cursor?.column ?? 1;
    this._statusBarItem.text = formatStatusBarText(stats, mode);
    this._statusBarItem.tooltip = formatStatusBarTooltip(stats, mode);
    this._statusBarItem.show();
  }

  private modeStateForPanel(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    refreshFromConfig = false,
  ): EditorModeState {
    let state = this._panelModeStates.get(panel);
    if (!state || refreshFromConfig) {
      const config = vscode.workspace.getConfiguration('md-wysiwyg-editor', document.uri);
      const configuredMode = config.get<string>('defaultMode');
      const initialMode = resolveConfiguredEditorMode(configuredMode);
      if (!state) {
        state = new EditorModeState(initialMode);
        this._panelModeStates.set(panel, state);
      } else {
        state.setMode(initialMode);
      }
    }
    return state;
  }

  private async handleMessage(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    message: WebviewInboundMessage,
  ): Promise<void> {
    const readonly = isReadonly(this.context, document.uri);
    const modeState = this.modeStateForPanel(document, panel);

    switch (message.type) {
      case 'ready':
        this._readyPanels.add(panel);
        this.postDisplayMessage(document, panel.webview, {
          type: 'init',
          docJson: document.docJson,
          markdownText: document.markdownText,
          readonly,
          editorMode: modeState.mode,
          tablePipeAlignment: document.getTablePipeAlignment(),
          ...(this._minUpdateEpoch.get(document.uri.toString()) !== undefined
            ? { updateEpoch: this._minUpdateEpoch.get(document.uri.toString()) }
            : {}),
        });
        this.postThemeUpdated(panel.webview);
        // init already projected docJson for non-Marp Preview; only Marp needs previewMarpHtml.
        if (modeState.mode === 'preview' && isMarpDocument(document.markdownText)) {
          this.postPreviewProjection(document, panel.webview, modeState.mode);
        }
        break;
      case 'flushComplete': {
        if (typeof message.requestId === 'string') {
          const pending = this._pendingSaveFlushes.get(message.requestId);
          if (pending) {
            this._pendingSaveFlushes.delete(message.requestId);
            pending.resolve();
          }
        }
        break;
      }
      case 'testDiagnosticResponse': {
        const entry = this._pendingDiagnostics.get(message.requestId);
        if (entry) {
          this._pendingDiagnostics.delete(message.requestId);
          entry.resolve({
            readyReceived: true,
            hasProseMirror: Boolean(message.hasProseMirror),
            editorText: String(message.editorText ?? ''),
            mermaidSvgCount: Number(message.mermaidSvgCount ?? 0),
            mermaidErrors: Array.isArray(message.mermaidErrors) ? message.mermaidErrors : [],
            csp: String(message.csp ?? ''),
          });
        }
        break;
      }
      case 'setMode':
        // Mode switch alone: display only — no disk I/O, no dirty (AD-016).
        if (!isEditorMode(message.editorMode)) {
          return;
        }
        {
          const next = modeState.setMode(message.editorMode);
          const minEpoch = this._minUpdateEpoch.get(document.uri.toString());
          for (const outbound of buildModeSwitchMessages(
            next,
            document.docJson,
            document.markdownText,
            buildMarpRenderOptions(this.context.extensionUri, panel.webview, vscode.Uri.joinPath),
            minEpoch,
          )) {
            this.postDisplayMessage(document, panel.webview, outbound);
          }
          if (this._activeUriKey === document.uri.toString()) {
            this.updateStatusBar();
          }
        }
        break;
      case 'cursorStatus': {
        const key = document.uri.toString();
        this._cursorStatuses.set(key, {
          line:
            typeof message.line === 'number' && Number.isFinite(message.line) ? message.line : 1,
          column:
            typeof message.column === 'number' && Number.isFinite(message.column)
              ? message.column
              : undefined,
          selectedText: typeof message.selectedText === 'string' ? message.selectedText : '',
        });
        if (panel.active || this._activeUriKey === key) {
          this._activeUriKey = key;
          this.updateStatusBar();
        }
        break;
      }
      case 'update':
        if (
          readonly ||
          !acceptsWebviewContentUpdate(modeState.mode) ||
          typeof message.docJson !== 'string'
        ) {
          return;
        }
        if (
          !shouldAcceptWebviewUpdate(
            message.epoch,
            this._minUpdateEpoch.get(document.uri.toString()) ?? 0,
          )
        ) {
          return;
        }
        {
          const wasRawParseFailed = document.isRawParseFailed;
          // Do not echo docJson — webview already has TipTap content (TC-067).
          try {
            document.updateFromJson(message.docJson, 'Edit', {
              syncWebview: false,
              undoGroupId:
                typeof message.undoGroupId === 'string' ? message.undoGroupId : undefined,
              selectionBefore: message.selectionBefore,
              selectionAfter: message.selectionAfter,
            });
          } catch (err) {
            logError('Invalid docJson in update', err);
            return;
          }
          // Markdown edit clears Raw-fail banner if it was showing.
          if (wasRawParseFailed) {
            this.postMessage(panel.webview, {
              type: 'rawParseFailed',
              failed: false,
            });
          }
          // markdownText only — Raw surface refresh; avoid setContent echo.
          this.postMessage(panel.webview, {
            type: 'docUpdated',
            markdownText: document.markdownText,
          });
          this.afterDocumentEdit(document, panel, wasRawParseFailed);
        }
        break;
      case 'updateRaw':
        // Late flush after Raw→other mode must still apply; only file RO or stale epoch blocks.
        if (readonly || typeof message.markdown !== 'string') {
          return;
        }
        {
          const minEpoch = this._minUpdateEpoch.get(document.uri.toString()) ?? 0;
          if (
            typeof message.epoch === 'number' &&
            !shouldAcceptWebviewUpdate(message.epoch, minEpoch)
          ) {
            return;
          }
          const wasRawParseFailed = document.isRawParseFailed;
          const ok = document.applyRawSource(message.markdown, 'Raw edit', {
            syncWebview: false,
            undoGroupId: typeof message.undoGroupId === 'string' ? message.undoGroupId : undefined,
            selectionBefore: message.selectionBefore,
            selectionAfter: message.selectionAfter,
          });
          if (!ok || wasRawParseFailed) {
            this.postMessage(panel.webview, {
              type: 'rawParseFailed',
              failed: document.isRawParseFailed,
              message: ok ? undefined : 'Raw Markdown parse failed. Document was not modified.',
            });
          }
          if (ok) {
            this.postDisplayMessage(document, panel.webview, {
              type: 'docUpdated',
              docJson: document.docJson,
              markdownText: document.markdownText,
              origin: 'raw',
            });
            this.afterDocumentEdit(document, panel, true);
          }
        }
        break;
      case 'insertToc':
        if (readonly || !acceptsWebviewContentUpdate(modeState.mode)) {
          return;
        }
        {
          const config = vscode.workspace.getConfiguration('md-wysiwyg-editor', document.uri);
          const tocOptions = resolveTocOptions({
            minLevel: config.get<unknown>('toc.minLevel'),
            maxLevel: config.get<unknown>('toc.maxLevel'),
            slugStyle: config.get<unknown>('toc.slugStyle'),
          });
          const updated = updateOrInsertTableOfContents(document.markdownText, {
            minLevel: tocOptions.minLevel,
            maxLevel: tocOptions.maxLevel,
            slugStyle: tocOptions.slugStyle,
          });
          const ok = document.applyRawSource(updated, 'Insert TOC', {
            syncWebview: false,
            undoGroupId: typeof message.undoGroupId === 'string' ? message.undoGroupId : undefined,
            selectionBefore: message.selectionBefore,
          });
          if (ok) {
            const docKey = document.uri.toString();
            const nextEpoch = (this._minUpdateEpoch.get(docKey) ?? 0) + 1;
            this._minUpdateEpoch.set(docKey, nextEpoch);
            this.postDisplayMessage(document, panel.webview, {
              type: 'docUpdated',
              docJson: document.docJson,
              markdownText: document.markdownText,
              updateEpoch: nextEpoch,
            });
            this.afterDocumentEdit(document, panel, false);
          }
        }
        break;
      case 'requestUndo':
        await this.handleUndoRedoRequest(document, panel, modeState, readonly, 'undo');
        break;
      case 'requestRedo':
        await this.handleUndoRedoRequest(document, panel, modeState, readonly, 'redo');
        break;
      case 'checkTableLimits':
        if (typeof message.rows !== 'number' || typeof message.cols !== 'number') {
          return;
        }
        {
          const limits = checkTableLimits(message.rows, message.cols);
          this.postMessage(panel.webview, {
            type: 'tableLimitWarning',
            exceeded: limits.exceeded,
            message: limits.message,
          });
        }
        break;
      case 'pasteImage':
        if (typeof message.mime !== 'string' || typeof message.dataBase64 !== 'string') {
          return;
        }
        await this.handleImagePaste(document, panel, message, readonly);
        break;
      case 'mermaidError':
        if (typeof message.error === 'string') {
          logError(`Mermaid render error: ${message.error}`);
        }
        break;
      case 'setTablePipeAlignment':
        if (readonly) {
          return;
        }
        if (message.alignment === 'aligned' || message.alignment === 'compact') {
          document.setTablePipeAlignment(message.alignment);
          const panelSet = this._panelsByUri.get(document.uri.toString());
          if (panelSet) {
            for (const otherPanel of panelSet) {
              if (otherPanel !== panel) {
                this.postMessage(otherPanel.webview, {
                  type: 'tablePipeAlignmentUpdated',
                  alignment: message.alignment,
                });
              }
            }
          }
          if (message.persist !== false) {
            try {
              const config = vscode.workspace?.getConfiguration?.(
                'md-wysiwyg-editor',
                document.uri,
              );
              const inspected = config?.inspect?.<string>('table.pipeAlignment');
              const target =
                inspected?.workspaceFolderValue !== undefined
                  ? vscode.ConfigurationTarget.WorkspaceFolder
                  : inspected?.workspaceValue !== undefined
                    ? vscode.ConfigurationTarget.Workspace
                    : vscode.ConfigurationTarget.Global;
              await config?.update?.('table.pipeAlignment', message.alignment, target);
            } catch {
              // Ignore in mocked or test environment
            }
          }
        }
        break;
      case 'openLink': {
        if (typeof message.href !== 'string') {
          return;
        }
        const classified = classifyLinkHref(message.href);
        if (classified.kind === 'external') {
          await vscode.env.openExternal(vscode.Uri.parse(classified.url));
        } else if (classified.kind === 'relative') {
          const targetUri = resolveRelativeLinkTarget(
            document.uri,
            classified.path,
            vscode.Uri.joinPath,
          );
          if (!targetUri) {
            void vscode.window.showWarningMessage(
              'Cannot resolve relative link in an unsaved document.',
            );
            return;
          }
          if (document.uri.scheme === 'file' && targetUri.scheme === 'file') {
            const wsFolder = vscode.workspace.getWorkspaceFolder?.(document.uri);
            const allowedRoot = wsFolder?.uri.fsPath ?? path.dirname(document.uri.fsPath);
            const relToRoot = path.relative(allowedRoot, targetUri.fsPath);
            if (
              relToRoot === '..' ||
              relToRoot.startsWith(`..${path.sep}`) ||
              path.isAbsolute(relToRoot)
            ) {
              logError(
                `Blocked relative link escaping allowed root: ${classified.path}`,
                new Error(targetUri.fsPath),
              );
              void vscode.window.showWarningMessage('Blocked link outside workspace.');
              return;
            }
          }
          try {
            await vscode.workspace.fs.stat(targetUri);
            await vscode.commands.executeCommand('vscode.open', targetUri);
          } catch {
            void vscode.window.showWarningMessage(`Target file not found: ${classified.path}`);
          }
        } else if (classified.kind === 'unsafe') {
          logError(`Blocked unsafe link: ${classified.reason}`, new Error(message.href));
          void vscode.window.showWarningMessage('Blocked unsafe link.');
        }
        break;
      }
      case 'copyText':
        if (typeof message.text === 'string' && message.text.length > 0) {
          await vscode.env.clipboard.writeText(message.text);
        }
        break;
      case 'openNativePreview':
        await showNativeMarkdownPreview({
          uri: document.uri,
          isDirty: document.isDirty,
          isRawParseFailed: document.isRawParseFailed,
          save: () => this.saveDocument(document),
        });
        break;
      default:
        break;
    }
  }

  private async handleUndoRedoRequest(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    modeState: EditorModeState,
    readonly: boolean,
    direction: 'undo' | 'redo',
  ): Promise<void> {
    if (readonly) {
      return;
    }
    const key = document.uri.toString();
    const pendingClean = this._cleanSyncPromises.get(key);
    if (pendingClean) {
      await pendingClean.catch(() => undefined);
    }
    const canStep = direction === 'undo' ? document.canUndo : document.canRedo;
    if (!canStep) {
      if (direction === 'undo' && modeState.mode !== 'preview') {
        const nextEpoch = (this._minUpdateEpoch.get(key) ?? 0) + 1;
        this._minUpdateEpoch.set(key, nextEpoch);
        this.postDisplayMessage(document, panel.webview, {
          type: 'docUpdated',
          docJson: document.docJson,
          markdownText: document.markdownText,
          updateEpoch: nextEpoch,
          isUndoRedo: true,
        });
      }
      return;
    }
    const revBefore = document.historyRevision;
    try {
      await vscode.commands.executeCommand(direction);
    } catch {
      // Fallback handled below when command is unavailable or unbound
    }
    if (document.historyRevision === revBefore) {
      if (direction === 'undo') {
        document.undo();
      } else {
        document.redo();
      }
    }
  }

  private afterDocumentEdit(
    document: MarkdownDocument,
    originPanel: vscode.WebviewPanel,
    syncRawParseBanner: boolean,
  ): void {
    const key = document.uri.toString();
    const siblingPanels = this._panelsByUri.get(key);
    if (siblingPanels) {
      for (const otherPanel of siblingPanels) {
        if (otherPanel !== originPanel) {
          this.projectDocumentToPanel(document, otherPanel, { syncRawParseBanner });
        }
      }
    }
    void this.marpManager.updatePreview(document.uri, document.markdownText);
    if (this._activeUriKey === key) {
      this.updateStatusBar();
    }
  }

  private async handleRenderPlantUml(
    panel: vscode.WebviewPanel,
    message: Extract<WebviewInboundMessage, { type: 'renderPlantUml' }>,
  ): Promise<void> {
    if (typeof message.id !== 'string' || typeof message.source !== 'string') {
      return;
    }
    if ((vscode.workspace as { isTrusted?: boolean }).isTrusted === false) {
      this.postMessage(panel.webview, {
        type: 'plantUmlRendered',
        id: message.id,
        svg: '',
        available: false,
      });
      return;
    }
    const renderer = getDefaultPlantUmlRenderer(() => {
      const config = vscode.workspace.getConfiguration('md-wysiwyg-editor');
      return {
        jarPath: config.get<string>('plantuml.jarPath', ''),
        command: config.get<string>('plantuml.command', ''),
      };
    });
    const available = await renderer.isAvailable();
    let svg = '';
    if (available) {
      try {
        svg = await renderer.renderSvg(message.source);
      } catch (err) {
        logError(`PlantUML render error: ${err}`);
      }
    }
    this.postMessage(panel.webview, {
      type: 'plantUmlRendered',
      id: message.id,
      svg,
      available,
    });
  }

  private async handleRequestConvertToGfm(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    message: Extract<WebviewInboundMessage, { type: 'requestConvertToGfm' }>,
  ): Promise<void> {
    const initialReadonly = isReadonly(this.context, document.uri);
    if (initialReadonly || typeof message.tableIndex !== 'number') {
      this.postMessage(panel.webview, { type: 'convertToGfmCancelled' });
      return;
    }
    const initialText = document.markdownText;
    // Show modal warning OUTSIDE _messageQueues so edits and saves are not blocked.
    const answer = await vscode.window.showWarningMessage(
      'リッチ内容（改行・リスト・チェックボックス等）はプレーンテキストに flatten されます。続行しますか？',
      { modal: true },
      '変換',
    );
    if (answer !== '変換') {
      this.postMessage(panel.webview, { type: 'convertToGfmCancelled' });
      return;
    }
    const key = document.uri.toString();
    const prev = this._messageQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => {
        if (!this._openDocuments.has(key)) {
          return;
        }
        if (isReadonly(this.context, document.uri)) {
          this.postMessage(panel.webview, { type: 'convertToGfmCancelled' });
          return;
        }
        const currentMinEpoch = this._minUpdateEpoch.get(key) ?? 0;
        const docChangedDuringModal = document.markdownText !== initialText;
        const messageEpochStale =
          typeof message.epoch === 'number' &&
          !shouldAcceptWebviewUpdate(message.epoch, currentMinEpoch);
        let source = document.doc;
        if (!docChangedDuringModal && !messageEpochStale && typeof message.docJson === 'string') {
          try {
            source = jsonToDoc(message.docJson);
          } catch (err) {
            logError('Invalid docJson in requestConvertToGfm', err);
            this.postMessage(panel.webview, { type: 'convertToGfmCancelled' });
            return;
          }
        }
        const targetTable = source.content.filter((n) => n.type === 'table')[message.tableIndex];
        if (!targetTable || inferTableFormat(targetTable.attrs) !== 'html') {
          this.postMessage(panel.webview, { type: 'convertToGfmCancelled' });
          return;
        }
        const nextEpoch = Math.max(currentMinEpoch, message.epoch ?? 0) + 1;
        this._minUpdateEpoch.set(key, nextEpoch);
        document.updateDoc(
          convertTableToGfmAtIndex(source, message.tableIndex),
          'Convert table to GFM',
          { syncWebview: false },
        );
        const panels = this._panelsByUri.get(key);
        if (panels) {
          for (const p of panels) {
            this.projectDocumentToPanel(document, p, { updateEpoch: nextEpoch });
          }
        }
        void this.marpManager.updatePreview(document.uri, document.markdownText);
        if (this._activeUriKey === key) {
          this.updateStatusBar();
        }
      });
    if (!this._openDocuments.has(key)) {
      this._messageQueues.delete(key);
      return;
    }
    this._messageQueues.set(key, next);
    try {
      await next;
    } finally {
      if (!this._openDocuments.has(key) && this._messageQueues.get(key) === next) {
        this._messageQueues.delete(key);
      }
    }
  }

  private async handleImagePaste(
    document: MarkdownDocument,
    panel: vscode.WebviewPanel,
    message: Extract<WebviewInboundMessage, { type: 'pasteImage' }>,
    readonly: boolean,
  ): Promise<void> {
    if (readonly || !acceptsWebviewContentUpdate(this.modeStateForPanel(document, panel).mode)) {
      return;
    }

    if (document.uri.scheme !== 'file' && document.uri.scheme !== 'vscode-remote') {
      void vscode.window.showWarningMessage('Save document first');
      return;
    }

    const ext = mimeToExtension(message.mime);
    if (!ext) {
      return;
    }

    try {
      const config = vscode.workspace.getConfiguration('md-wysiwyg-editor', document.uri);
      const docDirUri = vscode.Uri.joinPath(document.uri, '..');
      const allowedRootUri = getAllowedImageRoots(document.uri)[0] ?? docDirUri;
      const isInWorkspace = (vscode.workspace.workspaceFolders ?? []).some((folder) => {
        if (
          folder.uri.scheme !== document.uri.scheme ||
          folder.uri.authority !== document.uri.authority
        ) {
          return false;
        }
        const rootPath = folder.uri.path.replace(/\/$/, '');
        return document.uri.path === rootPath || document.uri.path.startsWith(`${rootPath}/`);
      });

      const now = new Date();
      const saveDirRes = resolveImageSaveDirectory(
        config.get<unknown>('image.saveDirectory', DEFAULT_IMAGE_SAVE_DIRECTORY),
        {
          docUri: document.uri.toString(),
          workspaceRootUri: isInWorkspace ? allowedRootUri.toString() : undefined,
          date: now,
        },
      );
      if (saveDirRes.fellBack) {
        logWarn(
          `Invalid image.saveDirectory (${saveDirRes.reason ?? 'invalid'}); falling back to img`,
        );
      }

      const templateRes = resolveImageFileNameTemplate(
        config.get<unknown>('image.fileNameTemplate', DEFAULT_IMAGE_FILENAME_TEMPLATE),
      );
      if (templateRes.fellBack) {
        logWarn(
          `Invalid image.fileNameTemplate (${templateRes.reason ?? 'invalid'}); falling back to default`,
        );
      }

      const imgDirUri = allowedRootUri.with({ path: saveDirRes.resolvedDir });
      const checkRealPath = document.uri.scheme === 'file' && fs.existsSync(allowedRootUri.fsPath);
      if (checkRealPath) {
        const dirCheck = await resolveRealPathWithinRootAsync(
          allowedRootUri.fsPath,
          imgDirUri.fsPath,
          { allowMissingLeaf: true },
        );
        if (!dirCheck.ok) {
          logWarn(`Blocked image save directory (${dirCheck.reason})`);
          void vscode.window.showErrorMessage('Invalid image save directory');
          return;
        }
      }

      let filenames: string[] = [];
      try {
        const entries = await vscode.workspace.fs.readDirectory(imgDirUri);
        filenames = entries.map(([name]) => name);
      } catch {
        filenames = [];
      }

      const seq = getNextImageSequence(filenames, templateRes.template);
      const docname = path.posix.basename(document.uri.path).replace(/\.md$/i, '');
      const candidateFilename = formatImageFilenameFromTemplate(templateRes.template, seq, ext, {
        docname,
        name: message.fileName,
        date: now,
      });
      const candidateBase = candidateFilename.slice(0, -(ext.length + 1));
      const uniqueFilename = resolveUniqueImageFilename(candidateBase, ext, filenames);
      const uniqueBase = uniqueFilename.slice(0, -(ext.length + 1));

      let finalFilename = uniqueFilename;
      const promptForFilename = config.get<boolean>('image.promptForFilename', false) === true;
      if (promptForFilename && !message.isMultiDrop) {
        const entered = await vscode.window.showInputBox({
          prompt: 'Enter image file name (extension is locked)',
          value: uniqueBase,
          validateInput: validateImageRenameInput,
        });
        if (entered === undefined) {
          return;
        }
        const validationError = validateImageRenameInput(entered);
        if (validationError) {
          void vscode.window.showWarningMessage(validationError);
          return;
        }
        finalFilename = resolveUniqueImageFilename(entered.trim(), ext, filenames);
      }

      const imageUri = vscode.Uri.joinPath(imgDirUri, finalFilename);
      const relativePath = buildDocumentRelativeImagePath(docDirUri.path, imageUri.path);

      if (
        !isSafeImagePath(document.uri.toString(), relativePath, {
          allowedRootPath: allowedRootUri.path,
          docDirPath: docDirUri.path,
        })
      ) {
        void vscode.window.showErrorMessage('Invalid image path');
        return;
      }

      if (checkRealPath) {
        const fileCheck = await resolveRealPathWithinRootAsync(
          allowedRootUri.fsPath,
          imageUri.fsPath,
          { allowMissingLeaf: true },
        );
        if (!fileCheck.ok) {
          logWarn(`Blocked image file path (${fileCheck.reason})`);
          void vscode.window.showErrorMessage('Invalid image path');
          return;
        }
        try {
          const stat = await fs.promises.lstat(imageUri.fsPath);
          if (stat.isSymbolicLink()) {
            logWarn('Blocked overwriting symlink target');
            void vscode.window.showErrorMessage('Invalid image path');
            return;
          }
        } catch {
          /* target does not yet exist */
        }
      }

      try {
        await vscode.workspace.fs.createDirectory(imgDirUri);
      } catch {
        /* may exist */
      }

      const data = Buffer.from(message.dataBase64, 'base64');
      await vscode.workspace.fs.writeFile(imageUri, data);

      this.postDisplayMessage(document, panel.webview, {
        type: 'imageInserted',
        relativePath,
      });
      logInfo('Image saved');
    } catch (error) {
      logError('Image paste failed', error);
      void vscode.window.showErrorMessage('Failed to save pasted image');
    }
  }

  private getHtml(
    webview: vscode.Webview,
    readonly: boolean,
    initialMode: EditorMode = DEFAULT_EDITOR_MODE,
    documentUri?: vscode.Uri,
    tablePipeAlignment: TablePipeAlignment = 'aligned',
  ): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'editor.js'),
    );
    const elkChunkUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'mermaid-layout-elk.js'),
    );
    const mermaidChunkUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'mermaid-chunk.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'editor.css'),
    );
    const katexStyleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'katex.min.css'),
    );
    const nonce = getNonce();
    const previewTypographyStyle = buildPreviewTypographyStyleTag(
      this.readPreviewTypography(documentUri),
      nonce,
    );

    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
      // nonce for entry; cspSource for ESM dynamic-import chunk (ELK lazy load)
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `img-src ${webview.cspSource} data: https: file:`,
      `font-src ${webview.cspSource}`,
    ].join('; ');

    const tableOpButtons = `
    <button type="button" data-table-op="addRowBefore" role="menuitem">Add row above</button>
    <button type="button" data-table-op="addRowAfter" role="menuitem">Add row below</button>
    <button type="button" data-table-op="moveRowUp" role="menuitem">Move row up</button>
    <button type="button" data-table-op="moveRowDown" role="menuitem">Move row down</button>
    <button type="button" data-table-op="duplicateRow" role="menuitem">Duplicate row</button>
    <button type="button" data-table-op="deleteRow" role="menuitem">Delete row</button>
    <hr class="toolbar-dropdown-sep" />
    <button type="button" data-table-op="addColumnBefore" role="menuitem">Add column left</button>
    <button type="button" data-table-op="addColumnAfter" role="menuitem">Add column right</button>
    <button type="button" data-table-op="moveColumnLeft" role="menuitem">Move column left</button>
    <button type="button" data-table-op="moveColumnRight" role="menuitem">Move column right</button>
    <button type="button" data-table-op="deleteColumn" role="menuitem">Delete column</button>
    <hr class="toolbar-dropdown-sep" />
    <button type="button" data-table-op="alignLeft" role="menuitem">Align Left</button>
    <button type="button" data-table-op="alignCenter" role="menuitem">Align Center</button>
    <button type="button" data-table-op="alignRight" role="menuitem">Align Right</button>
    <hr class="toolbar-dropdown-sep" />
    <button type="button" data-table-op="deleteTable" role="menuitem">Delete table</button>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}" />
  <link rel="stylesheet" href="${katexStyleUri}" nonce="${nonce}" />
  ${previewTypographyStyle}
  <title>MD WYSIWYG Editor</title>
</head>
<body data-readonly="${readonly}" data-mode="${initialMode}" data-csp-nonce="${nonce}" data-elk-chunk-uri="${elkChunkUri}" data-mermaid-chunk-uri="${mermaidChunkUri}" data-table-pipe-alignment="${tablePipeAlignment}">
  <div id="mode-toolbar" role="toolbar" aria-label="Editor mode">
    <span class="mode-segment-group" role="group" aria-label="Mode selection">
      <button type="button" data-mode="markdown"${initialMode === 'markdown' ? ' class="active"' : ''} title="Visual Editor (WYSIWYG)" aria-label="Visual Editor">Visual</button>
      <button type="button" data-mode="raw"${initialMode === 'raw' ? ' class="active"' : ''} title="Source Editor (Markdown)" aria-label="Source Editor">Source</button>
    </span>
    <button type="button" data-mode="preview"${initialMode === 'preview' ? ' class="active"' : ''} title="Editor Preview" aria-label="Editor Preview">Preview</button>
    <button type="button" data-action="toggle-outline" aria-pressed="false" title="Toggle Document Outline" aria-label="Toggle Document Outline">Outline</button>
    <button type="button" data-action="toggle-table-pipe-alignment" data-alignment="${tablePipeAlignment}" aria-pressed="${tablePipeAlignment === 'aligned'}" title="Toggle Table Tab Format: Aligned / Compact (Alt+Shift+T)" aria-label="Toggle Table Tab Format (Alt+Shift+T)"${readonly ? ' disabled' : ''}>Table: ${tablePipeAlignment === 'compact' ? 'Compact' : 'Aligned'}</button>
    <button type="button" data-action="native-preview" title="Open Default Markdown Preview" aria-label="Open Default Markdown Preview">Default Preview</button>
  </div>
  <div id="toolbar" role="toolbar" aria-label="Formatting">
    <button type="button" data-cmd="bold" title="Bold" aria-pressed="false"><b>B</b></button>
    <button type="button" data-cmd="italic" title="Italic" aria-pressed="false"><i>I</i></button>
    <button type="button" data-cmd="strike" title="Strikethrough" aria-pressed="false"><s>S</s></button>
    <button type="button" data-cmd="inlineCode" title="Inline Code" aria-pressed="false">\`</button>
    <span class="toolbar-sep" role="separator" aria-hidden="true"></span>
    <button type="button" data-cmd="heading" data-level="1" title="Heading 1" aria-pressed="false">H1</button>
    <button type="button" data-cmd="heading" data-level="2" title="Heading 2" aria-pressed="false">H2</button>
    <button type="button" data-cmd="heading" data-level="3" title="H3" aria-pressed="false">H3</button>
    <button type="button" data-cmd="heading" data-level="4" title="H4" aria-pressed="false">H4</button>
    <button type="button" data-cmd="heading" data-level="5" title="H5" aria-pressed="false">H5</button>
    <button type="button" data-cmd="heading" data-level="6" title="H6" aria-pressed="false">H6</button>
    <span class="toolbar-sep" role="separator" aria-hidden="true"></span>
    <button type="button" data-cmd="bulletList" title="Bullet List" aria-pressed="false">• List</button>
    <button type="button" data-cmd="orderedList" title="Ordered List" aria-pressed="false">1. List</button>
    <button type="button" data-cmd="taskList" title="Task List" aria-pressed="false">Task</button>
    <button type="button" data-cmd="blockquote" title="Blockquote" aria-pressed="false">Quote</button>
    <span class="toolbar-sep" role="separator" aria-hidden="true"></span>
    <button type="button" data-cmd="link" title="Link" aria-pressed="false">Link</button>
    <button type="button" data-cmd="codeBlock" title="Code Block" aria-pressed="false">Code</button>
    <button type="button" data-cmd="horizontalRule" title="Horizontal rule">―</button>
    <button type="button" data-cmd="insertToc" title="Table of Contents">TOC</button>
    <div id="table-menu" class="toolbar-dropdown">
      <button type="button" id="table-menu-btn" title="Table">Table ▼</button>
      <div id="table-menu-panel" class="toolbar-dropdown-panel hidden" role="menu" aria-label="Table operations">
        <button type="button" data-table-op="insert" role="menuitem">Insert table</button>
        <hr class="toolbar-dropdown-sep" />${tableOpButtons}
        <hr class="toolbar-dropdown-sep" />
        <button type="button" data-table-op="convertToGfm" role="menuitem">Convert to GFM pipe table</button>
        <button type="button" data-table-op="convertToHtml" role="menuitem">Convert to HTML table</button>
        <hr class="toolbar-dropdown-sep" />
        <button type="button" data-table-op="setDefaultGfm" role="menuitem">New tables default: GFM</button>
        <button type="button" data-table-op="setDefaultHtml" role="menuitem">New tables default: HTML</button>
        <hr class="toolbar-dropdown-sep" />
        <button type="button" data-table-op="formatTable" role="menuitem">Format table</button>
        <button type="button" data-table-op="setPipeAligned" role="menuitem">Table style: Aligned</button>
        <button type="button" data-table-op="setPipeCompact" role="menuitem">Table style: Compact</button>
      </div>
    </div>
  </div>
  <div id="link-input-bar" class="hidden" role="group" aria-label="Link URL">
    <input type="url" id="link-url-input" placeholder="https://example.com" spellcheck="false" aria-label="Link URL" />
  </div>
  <div id="find-widget" class="hidden" role="dialog" aria-label="Find and Replace">
    <div class="find-widget-row find-row">
      <button type="button" id="find-toggle-replace" class="find-icon-btn" title="Toggle Replace" aria-label="Toggle Replace" aria-expanded="false">
        <span class="codicon-arrow">▸</span>
      </button>
      <div class="find-input-wrapper">
        <input type="text" id="find-input" placeholder="Find" spellcheck="false" aria-label="Find" />
        <div class="find-options-group" role="group" aria-label="Find options">
          <button type="button" class="find-opt-btn" data-option="matchCase" title="Match Case" aria-pressed="false" aria-label="Match Case">Aa</button>
          <button type="button" class="find-opt-btn" data-option="matchWholeWord" title="Match Whole Word" aria-pressed="false" aria-label="Match Whole Word">\b</button>
          <button type="button" class="find-opt-btn" data-option="useRegex" title="Use Regular Expression" aria-pressed="false" aria-label="Use Regular Expression">.*</button>
        </div>
      </div>
      <span id="find-count" class="find-count-label" aria-live="polite">No results</span>
      <button type="button" class="find-icon-btn" data-action="find-prev" title="Previous Match (Shift+Enter)" aria-label="Previous Match">▲</button>
      <button type="button" class="find-icon-btn" data-action="find-next" title="Next Match (Enter)" aria-label="Next Match">▼</button>
      <button type="button" class="find-icon-btn" data-action="find-close" title="Close (Escape)" aria-label="Close">✕</button>
    </div>
    <div id="replace-row" class="find-widget-row replace-row hidden">
      <div class="find-replace-spacer"></div>
      <div class="replace-input-wrapper">
        <input type="text" id="replace-input" placeholder="Replace" spellcheck="false" aria-label="Replace" />
      </div>
      <button type="button" class="find-action-btn" data-action="replace-one" title="Replace (Enter)" aria-label="Replace">Replace</button>
      <button type="button" class="find-action-btn" data-action="replace-all" title="Replace All" aria-label="Replace All">Replace All</button>
    </div>
  </div>
  <div id="table-warning" class="hidden"></div>
  <div id="raw-parse-banner" class="hidden" role="alert"></div>
  <div id="editor-workspace">
    <aside id="outline-panel" class="hidden" role="navigation" aria-label="Document Outline">
      <div class="outline-header">
        <span class="outline-title">Outline</span>
        <button type="button" id="outline-close-btn" title="Close Outline" aria-label="Close Outline">×</button>
      </div>
      <div id="outline-list" role="list"></div>
    </aside>
    <div id="editor-main">
      <div id="preview-marp-root" class="hidden" role="document" aria-readonly="true"></div>
      <div id="editor"></div>
      <div id="raw-editor-container" class="hidden">
        <div id="raw-line-numbers" aria-hidden="true"></div>
        <div id="raw-editor-main">
          <div id="raw-search-backdrop" aria-hidden="true"></div>
          <textarea id="raw-editor" spellcheck="false" aria-label="Raw Markdown"></textarea>
        </div>
      </div>
    </div>
  </div>
  <div id="selection-context-menu" class="context-menu hidden" role="menu" aria-label="Selection Context Menu">
    <button type="button" data-copy-op="rich" role="menuitem">Copy</button>
    <button type="button" data-copy-op="plain" role="menuitem">Copy as Plain Text</button>
  </div>
  <div id="table-context-menu" class="context-menu hidden" role="menu" aria-label="Table Context Menu">
    <button type="button" data-copy-op="rich" role="menuitem">Copy</button>
    <button type="button" data-copy-op="plain" role="menuitem">Copy as Plain Text</button>
    <hr class="toolbar-dropdown-sep" />${tableOpButtons}
  </div>
  <div id="image-popover" class="image-popover hidden" role="toolbar" aria-label="Image Options">
    <button type="button" data-preset="25%" title="25%">25%</button>
    <button type="button" data-preset="50%" title="50%">50%</button>
    <button type="button" data-preset="75%" title="75%">75%</button>
    <button type="button" data-preset="100%" title="100%">100%</button>
    <button type="button" data-align="left" title="Align left">Align left</button>
    <button type="button" data-align="center" title="Align center">Align center</button>
    <button type="button" data-align="right" title="Align right">Align right</button>
    <input type="text" id="image-alt-input" placeholder="Alt text" aria-label="Alt text" />
    <button type="button" data-action="zoom" title="Zoom">Zoom</button>
  </div>
  <div id="link-popover" class="link-popover hidden" role="toolbar" aria-label="Link Options">
    <span id="link-popover-url" class="link-popover-url"></span>
    <button type="button" data-link-action="open" title="Open link">Open</button>
    <button type="button" data-link-action="edit" title="Edit link">Edit</button>
    <button type="button" data-link-action="unlink" title="Remove link">Unlink</button>
  </div>
  <div id="slash-menu" class="slash-menu hidden" role="listbox" aria-label="Insert block"></div>
  <div id="image-lightbox" class="hidden" role="dialog" aria-modal="true" aria-label="Image Preview">
    <div class="lightbox-backdrop"></div>
    <div class="lightbox-content">
      <button type="button" class="lightbox-close" aria-label="Close">×</button>
      <img class="lightbox-image" src="" alt="" />
      <div class="lightbox-caption"></div>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}
