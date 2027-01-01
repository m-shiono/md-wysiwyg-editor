import * as vscode from 'vscode';
import {
  buildSerializeOptionsCacheKey,
  docToJson,
  isLargeFile,
  jsonToDoc,
  parseMarkdown,
  resolveSerializeOptions,
  serializeMarkdown,
  type ResolvedSerializeOptions,
  type SerializeOptions,
  type TipTapDoc,
} from '../serializers/markdown-serializer';
import { logError, logWarn } from '../utils/logger';
import { MAX_UNDO_HISTORY } from '../utils/undo-grouping';
import { normalizeTablePipeAlignment, type TablePipeAlignment } from '../utils/table-formatter';
import type { EditorSelectionSnapshot } from '../webviews/messages';

interface UpdateDocOptions {
  syncWebview?: boolean;
  undoGroupId?: string;
  selectionBefore?: EditorSelectionSnapshot;
  selectionAfter?: EditorSelectionSnapshot;
}

interface UndoRedoContext {
  selection?: EditorSelectionSnapshot;
  isUndoRedo: true;
}

interface DocumentSnapshot {
  doc: TipTapDoc;
  markdownText: string;
  preserveRawText: boolean;
  selection?: EditorSelectionSnapshot;
}

interface EditHistoryEntry {
  label: string;
  undoGroupId?: string;
  before: DocumentSnapshot;
  after: DocumentSnapshot;
}

export class MarkdownDocument implements vscode.CustomDocument {
  static async create(
    uri: vscode.Uri,
    backupId: string | undefined,
    untitledDocumentData?: Uint8Array,
  ): Promise<MarkdownDocument | undefined> {
    if (uri.scheme === 'untitled' && !backupId) {
      const existing = vscode.workspace.textDocuments.find(
        (d) => d.uri.toString() === uri.toString(),
      );
      if (existing) {
        return new MarkdownDocument(uri, Buffer.from(existing.getText(), 'utf8'));
      }
      if (untitledDocumentData) {
        return new MarkdownDocument(uri, untitledDocumentData);
      }
      return new MarkdownDocument(uri, Buffer.from('', 'utf8'));
    }
    try {
      const source = backupId ? vscode.Uri.parse(backupId) : uri;
      const data = await vscode.workspace.fs.readFile(source);
      let savedMarkdownOverride: string | undefined;
      if (backupId) {
        if (uri.scheme === 'untitled') {
          savedMarkdownOverride = '';
        } else {
          try {
            const diskData = await vscode.workspace.fs.readFile(uri);
            savedMarkdownOverride = Buffer.from(diskData).toString('utf8');
          } catch {
            savedMarkdownOverride = '';
          }
        }
      }
      return new MarkdownDocument(uri, data, savedMarkdownOverride);
    } catch (error) {
      logError('Failed to read document', error);
      void vscode.window.showErrorMessage(`Failed to open ${uri.fsPath || uri.toString()}`);
      return undefined;
    }
  }

  static createFallback(uri: vscode.Uri): MarkdownDocument {
    return new MarkdownDocument(uri, new Uint8Array(), undefined, true);
  }

  private readonly _uri: vscode.Uri;
  private readonly _isFallback: boolean;
  private _markdownText: string;
  private _doc: TipTapDoc;
  private _isRawParseFailed = false;
  /** True when `_markdownText` holds an exact raw source buffer (open/raw edit/revert/reload). */
  private _preserveRawText = true;
  /** Host-side dirty for Side Preview gate — VS Code also tracks via edit events. */
  private _isDirty = false;
  private readonly _onDidChange = new vscode.EventEmitter<
    vscode.CustomDocumentEditEvent<MarkdownDocument>
  >();
  readonly onDidChange = this._onDidChange.event;

  /** Fires after any content mutation including undo/redo (for Webview sync). */
  private readonly _onDidContentChange = new vscode.EventEmitter<void>();
  readonly onDidContentChange = this._onDidContentChange.event;

  /** Fires when document transitions from dirty back to clean without save/revert. */
  private readonly _onDidReturnToClean = new vscode.EventEmitter<void>();
  readonly onDidReturnToClean = this._onDidReturnToClean.event;

  private _editStack: EditHistoryEntry[] = [];
  private _editIndex = -1;
  private _savedMarkdownText: string;
  private _savedSerializedMarkdownText: string | undefined;
  private _savedEditIndex = -1;
  private _historyRevision = 0;
  private _activeUndoRedoContext: UndoRedoContext | undefined;

  private constructor(
    uri: vscode.Uri,
    initialData: Uint8Array,
    savedMarkdownOverride?: string,
    isFallback = false,
  ) {
    this._uri = uri;
    this._isFallback = isFallback;
    this._markdownText = Buffer.from(initialData).toString('utf8');
    this._savedMarkdownText =
      savedMarkdownOverride !== undefined ? savedMarkdownOverride : this._markdownText;
    this._preserveRawText = true;
    this._isDirty = savedMarkdownOverride !== undefined ? this.computeIsDirty() : false;
    if (isLargeFile(this._markdownText)) {
      logWarn(`Large file detected (${this._uri.fsPath}): editing continues with performance warning`);
    }
    try {
      this._doc = parseMarkdown(this._markdownText);
    } catch (error) {
      logError('Parse failure on open', error);
      this._doc = {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: this._markdownText }] }],
      };
    }
  }

  get uri(): vscode.Uri {
    return this._uri;
  }

  get markdownText(): string {
    return this._markdownText;
  }

  get doc(): TipTapDoc {
    return this._doc;
  }

  get docJson(): string {
    return docToJson(this._doc);
  }

  /** True while Raw source cannot be parsed — save is blocked (§1 / §8). */
  get isRawParseFailed(): boolean {
    return this._isRawParseFailed;
  }

  /** True when Document has unsaved edits (Side Preview Save/Cancel gate). */
  get isDirty(): boolean {
    return this._isDirty;
  }

  get canUndo(): boolean {
    return this._editIndex >= 0;
  }

  get canRedo(): boolean {
    return this._editIndex + 1 < this._editStack.length;
  }

  get undoDepth(): number {
    return this._editIndex + 1;
  }

  get historyRevision(): number {
    return this._historyRevision;
  }

  get activeUndoRedoContext(): UndoRedoContext | undefined {
    return this._activeUndoRedoContext;
  }

  dispose(): void {
    this._onDidChange.dispose();
    this._onDidContentChange.dispose();
    this._onDidReturnToClean.dispose();
  }

  async save(cancellation: vscode.CancellationToken): Promise<void> {
    await this.saveAs(this._uri, cancellation);
  }

  async saveAs(
    targetResource: vscode.Uri,
    cancellation: vscode.CancellationToken,
  ): Promise<void> {
    if (cancellation.isCancellationRequested) {
      return;
    }
    if (this._isFallback) {
      const message = 'Cannot save: document failed to open from disk.';
      logError(message);
      void vscode.window.showErrorMessage(message);
      throw new Error(message);
    }
    if (this._isRawParseFailed) {
      const message = 'Cannot save: Raw Markdown parse failed. Fix the source and try again.';
      logError(message);
      void vscode.window.showErrorMessage(message);
      throw new Error(message);
    }
    let output: string;
    try {
      const serialized = serializeMarkdown(this._doc, this.getSerializeOptions());
      output = this._preserveRawText ? this._markdownText : serialized;
    } catch (error) {
      logError('Serialize failure on save', error);
      void vscode.window.showErrorMessage('Failed to save: serialization error');
      throw error;
    }
    try {
      await vscode.workspace.fs.writeFile(targetResource, Buffer.from(output, 'utf8'));
    } catch (error) {
      logError('File write failure on save', error);
      void vscode.window.showErrorMessage('Failed to save: file write error');
      throw error;
    }
    if (targetResource.toString() === this._uri.toString() || this._uri.scheme === 'untitled') {
      this._markdownText = output;
      this._isDirty = false;
      this._savedMarkdownText = output;
      this.invalidateSerializeCache();
      this._savedEditIndex = this._editIndex;
    }
  }

  async reloadFromDisk(): Promise<boolean> {
    if (this._isDirty) {
      return false;
    }
    let data: Uint8Array;
    try {
      data = await vscode.workspace.fs.readFile(this._uri);
    } catch (error) {
      logError('Failed to reload document from disk', error);
      return false;
    }
    if (this._isDirty) {
      return false;
    }
    const diskText = Buffer.from(data).toString('utf8');
    if (diskText === this._markdownText && !this._isRawParseFailed) {
      return false;
    }
    let newDoc: TipTapDoc;
    try {
      newDoc = parseMarkdown(diskText);
    } catch (error) {
      logError('Failed to parse reloaded document from disk', error);
      return false;
    }
    this.resetToDiskState(diskText, newDoc);
    return true;
  }

  async revert(): Promise<void> {
    const data = await vscode.workspace.fs.readFile(this._uri);
    const diskText = Buffer.from(data).toString('utf8');
    const newDoc = parseMarkdown(diskText);
    this.resetToDiskState(diskText, newDoc);
  }

  private resetToDiskState(diskText: string, newDoc: TipTapDoc): void {
    this._markdownText = diskText;
    this._doc = newDoc;
    this._isRawParseFailed = false;
    this._preserveRawText = true;
    this._isDirty = false;
    this._editStack = [];
    this._editIndex = -1;
    this._savedMarkdownText = diskText;
    this.invalidateSerializeCache();
    this._savedEditIndex = -1;
    this._onDidContentChange.fire();
  }

  async backup(destination: vscode.Uri): Promise<void> {
    if (this._isFallback) {
      const message = 'Cannot save: document failed to open from disk.';
      logError(message);
      void vscode.window.showErrorMessage(message);
      throw new Error(message);
    }
    if (this._isRawParseFailed) {
      throw new Error('Cannot backup: Raw Markdown parse failed');
    }
    const serialized = serializeMarkdown(this._doc, this.getSerializeOptions());
    const output = this._preserveRawText ? this._markdownText : serialized;
    await vscode.workspace.fs.writeFile(destination, Buffer.from(output, 'utf8'));
  }

  private _tablePipeAlignmentOverride?: TablePipeAlignment;

  setTablePipeAlignment(alignment: TablePipeAlignment): void {
    this._tablePipeAlignmentOverride = alignment;
    this.invalidateSerializeCache();
  }

  clearTablePipeAlignmentOverride(): void {
    this._tablePipeAlignmentOverride = undefined;
    this.invalidateSerializeCache();
  }

  /** Clear cached serialized Markdown after format.* or alignment changes (no dirtying). */
  readonly invalidateSerializeCache = (): void => {
    this._lastSerializedCache = undefined;
    this._savedSerializedMarkdownText = undefined;
  };

  getTablePipeAlignment(): TablePipeAlignment {
    if (this._tablePipeAlignmentOverride) {
      return this._tablePipeAlignmentOverride;
    }
    try {
      const config = vscode.workspace?.getConfiguration?.('md-wysiwyg-editor', this.uri);
      return normalizeTablePipeAlignment(config?.get<unknown>('table.pipeAlignment', 'aligned'));
    } catch {
      return 'aligned';
    }
  }

  private getSavedSerializedMarkdownText(): string | undefined {
    if (this._savedSerializedMarkdownText !== undefined) {
      return this._savedSerializedMarkdownText;
    }
    try {
      const parsed = parseMarkdown(this._savedMarkdownText);
      this._savedSerializedMarkdownText = serializeMarkdown(parsed, this.getSerializeOptions());
      return this._savedSerializedMarkdownText;
    } catch {
      return undefined;
    }
  }

  private _lastSerializedCache: { doc: TipTapDoc; key: string; text: string } | undefined;

  private getSerializedForDoc(doc: TipTapDoc, opts: SerializeOptions): string {
    const key = buildSerializeOptionsCacheKey(opts);
    if (
      this._lastSerializedCache &&
      this._lastSerializedCache.doc === doc &&
      this._lastSerializedCache.key === key
    ) {
      return this._lastSerializedCache.text;
    }
    const text = serializeMarkdown(doc, opts);
    this._lastSerializedCache = { doc, key, text };
    return text;
  }

  private computeIsDirty(): boolean {
    return this._isRawParseFailed || this._markdownText !== this._savedMarkdownText;
  }

  private getSerializeOptions(): ResolvedSerializeOptions {
    const alignment = this.getTablePipeAlignment();
    try {
      const config = vscode.workspace?.getConfiguration?.('md-wysiwyg-editor', this.uri);
      return resolveSerializeOptions({
        tablePipeAlignment: alignment,
        bullet: config?.get<unknown>('format.bullet'),
        emphasis: config?.get<unknown>('format.emphasis'),
        strong: config?.get<unknown>('format.strong'),
        rule: config?.get<unknown>('format.rule'),
        listItemIndent: config?.get<unknown>('format.listItemIndent'),
      });
    } catch {
      return resolveSerializeOptions({ tablePipeAlignment: alignment });
    }
  }

  /**
   * Apply Raw-mode source. On parse failure, leave Document intact and set
   * `isRawParseFailed` (blocks save until recovery).
   * @returns true when Document was updated
   */
  applyRawSource(
    markdown: string,
    label = 'Raw edit',
    options?: UpdateDocOptions,
  ): boolean {
    if (markdown === this._markdownText) {
      if (this._isFallback) {
      const message = 'Cannot save: document failed to open from disk.';
      logError(message);
      void vscode.window.showErrorMessage(message);
      throw new Error(message);
    }
    if (this._isRawParseFailed) {
        this._isRawParseFailed = false;
        if (options?.syncWebview !== false) {
          this._onDidContentChange.fire();
        }
      }
      return true;
    }
    try {
      const newDoc = parseMarkdown(markdown);
      // Ensure the model is serializable before committing.
      serializeMarkdown(newDoc);
      const previousDoc = this._doc;
      const previousText = this._markdownText;
      const previousPreserveRaw = this._preserveRawText;
      this._doc = newDoc;
      this._markdownText = markdown;
      this._isRawParseFailed = false;
      this._preserveRawText = true;
      this.commitHistoryEdit(
        label,
        {
          doc: previousDoc,
          markdownText: previousText,
          preserveRawText: previousPreserveRaw,
          selection: options?.selectionBefore,
        },
        {
          doc: newDoc,
          markdownText: markdown,
          preserveRawText: true,
          selection: options?.selectionAfter,
        },
        options,
      );
      if (options?.syncWebview !== false) {
        this._onDidContentChange.fire();
      }
      return true;
    } catch (error) {
      this._isRawParseFailed = true;
      logError('Raw parse failure — Document left intact', error);
      void vscode.window.showErrorMessage(
        'Raw Markdown parse failed. Document was not modified. Fix the source to enable save.',
      );
      return false;
    }
  }

  /**
   * @param options.syncWebview - When false, skip immediate webview echo
   *   (webview already applied the edit). Undo/redo still notify the webview.
   */
  updateDoc(
    newDoc: TipTapDoc,
    label = 'Edit',
    options?: UpdateDocOptions,
  ): void {
    const previous = this._doc;
    const previousText = this._markdownText;
    const previousPreserveRaw = this._preserveRawText;
    this._doc = newDoc;
    this._isRawParseFailed = false;
    const opts = this.getSerializeOptions();
    let prevSerialized = this._markdownText;
    try {
      prevSerialized = this.getSerializedForDoc(previous, opts);
    } catch {
      // Fallback to _markdownText if previous serialization fails
    }

    let serialized = prevSerialized;
    let serializeFailed = false;
    try {
      serialized = this.getSerializedForDoc(newDoc, opts);
    } catch {
      serializeFailed = true;
      // Keep in-memory doc and still mark dirty so unsaved edit isn't dropped
    }

    const savedSerialized = this.getSavedSerializedMarkdownText();
    const matchesSaved =
      !serializeFailed && savedSerialized !== undefined && serialized === savedSerialized;

    if (
      !serializeFailed &&
      serialized === prevSerialized &&
      (this._preserveRawText ||
        serialized === this._markdownText ||
        (matchesSaved && this._markdownText === this._savedMarkdownText))
    ) {
      // No substantive Markdown diff (e.g. TipTap roundtrip / format variant normalization).
      // Keep updated in-memory doc model, but avoid marking document dirty or pushing undo item.
      if (options?.syncWebview !== false) {
        this._onDidContentChange.fire();
      }
      return;
    }

    const effectiveMarkdownText = matchesSaved ? this._savedMarkdownText : serialized;

    this._markdownText = effectiveMarkdownText;
    this._preserveRawText = matchesSaved;
    this.commitHistoryEdit(
      label,
      {
        doc: previous,
        markdownText: previousText,
        preserveRawText: previousPreserveRaw,
        selection: options?.selectionBefore,
      },
      {
        doc: newDoc,
        markdownText: effectiveMarkdownText,
        preserveRawText: matchesSaved,
        selection: options?.selectionAfter,
      },
      options,
      serializeFailed,
    );
    // Webview-originated edits must not echo setContent back into the same editor.
    if (options?.syncWebview !== false) {
      this._onDidContentChange.fire();
    }
  }

  updateFromJson(
    json: string,
    label = 'Edit',
    options?: UpdateDocOptions,
  ): void {
    this.updateDoc(jsonToDoc(json), label, options);
  }

  undo(fromVsCode = false): boolean {
    return this.applyHistoryStep('undo', fromVsCode);
  }

  redo(fromVsCode = false): boolean {
    return this.applyHistoryStep('redo', fromVsCode);
  }

  private applyHistoryStep(direction: 'undo' | 'redo', fromVsCode: boolean): boolean {
    let snapshot: DocumentSnapshot;
    if (direction === 'undo') {
      if (this._editIndex < 0) {
        return false;
      }
      snapshot = this._editStack[this._editIndex].before;
      this._editIndex -= 1;
    } else {
      if (this._editIndex + 1 >= this._editStack.length) {
        return false;
      }
      this._editIndex += 1;
      snapshot = this._editStack[this._editIndex].after;
    }
    const wasDirty = this._isDirty;
    this._historyRevision += 1;
    this._doc = snapshot.doc;
    this._markdownText = snapshot.markdownText;
    this._isRawParseFailed = false;
    this._preserveRawText = snapshot.preserveRawText;
    this._isDirty = this.computeIsDirty();
    this._activeUndoRedoContext = {
      selection: snapshot.selection,
      isUndoRedo: true,
    };
    try {
      this._onDidContentChange.fire();
    } finally {
      this._activeUndoRedoContext = undefined;
    }
    if (!fromVsCode) {
      if (wasDirty && !this._isDirty) {
        this._onDidReturnToClean.fire();
      } else if (!wasDirty && this._isDirty) {
        this.fireEditEvent('Undo/Redo');
      }
    }
    return true;
  }

  private fireEditEvent(label: string): void {
    this._onDidChange.fire({
      document: this,
      label,
      undo: async () => {
        this.undo(true);
      },
      redo: async () => {
        this.redo(true);
      },
    });
  }

  private commitHistoryEdit(
    label: string,
    before: DocumentSnapshot,
    after: DocumentSnapshot,
    options?: UpdateDocOptions,
    forceDirty = false,
  ): void {
    const wasDirty = this._isDirty;
    const nextDirty = forceDirty || this.computeIsDirty();
    const groupId = options?.undoGroupId;
    if (
      groupId &&
      this._editIndex >= 0 &&
      this._editIndex === this._editStack.length - 1 &&
      this._editIndex !== this._savedEditIndex &&
      this._editStack[this._editIndex]?.undoGroupId === groupId
    ) {
      this._editStack[this._editIndex].after = after;
      this._isDirty = nextDirty;
      if (wasDirty && !nextDirty) {
        this._onDidReturnToClean.fire();
      } else if (!wasDirty && nextDirty) {
        this.fireEditEvent(this._editStack[this._editIndex].label);
      }
      return;
    }

    if (this._savedEditIndex > this._editIndex) {
      this._savedEditIndex = -2;
    }
    this._editStack = this._editStack.slice(0, this._editIndex + 1);
    this._editStack.push({ label, undoGroupId: groupId, before, after });
    while (this._editStack.length > MAX_UNDO_HISTORY) {
      this._editStack.shift();
      if (this._savedEditIndex >= -1) {
        this._savedEditIndex = this._savedEditIndex > 0 ? this._savedEditIndex - 1 : -2;
      }
    }
    this._editIndex = this._editStack.length - 1;
    this._isDirty = nextDirty;
    if (nextDirty) {
      this.fireEditEvent(label);
    } else if (wasDirty) {
      this._onDidReturnToClean.fire();
    }
  }
}
