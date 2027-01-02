# System Specification — md-wysiwyg-editor

VS Code 拡張 **md-wysiwyg-editor** の振る舞い仕様（WHAT）。実装詳細・テストケース一覧は本書に含めない。

設計（AD-* HOW 境界）の正本: [doc/design/architecture.md](../design/architecture.md)。

---

## 概要

チーム向け技術ドキュメントを Git 管理しながら、Word/Excel に近い WYSIWYG 体験で Markdown（`.md`）を編集する VS Code 拡張機能。MVP では同一 Custom Editor 上の **Preview / Markdown / Raw 三点モード**、**GFM 書式ツールバー**（§2 — 取り消し線・H1–H6・インラインコード・引用・タスクリスト・水平線等）、**GFM / HTML 二形式表編集**（§3・アーキテクチャ AD-005）、ファイル単位 Readonly 切替、Mermaid リアルタイム描画（VS Code kind → Mermaid `redux` / `redux-dark`、表示密度 `themeVariables.fontSize: '16px'`・ラベル `font-family` は Mermaid default 相当・`line-height: 1`（`line-height: 1 !important` で `createText` 既定を上書き）、タイトル全文可視、Editor Preview / Rich Editor のみビューポート自然サイズ（scale 1）／Fit 時 contain／中央寄せ／ズーム／パン／スクロール、CSP 下 Host 同一 nonce による presentation `<style>` 再注入、frontmatter オプトイン ELK、Visual のみ図下ソース併記・Preview では非表示 — §5）、**Marp プレビュー**（§6 — サイド/パネル。**Preview モードでも Marp 検出時は同一 Webview 内にスライド描画可** — §1 / AD-008）、**Host 側ローカル画像 URI 解決**（§7 / §9 — 既定 `img/`、`allowedRoot` 境界検証）、クリップボード画像のローカル保存を提供する。リッチ表現（拡張記法・HTML 混在）を Markdown 厳密互換より優先する（UD-001）。今回追加の書式ノードは GFM として往復できること（§8）。

**feature-slug:** `vsc-md-wysiwyg`（既存 MVP testspec ファイル名。製品識別子は下表）

**Custom Editor viewType:** `md-wysiwyg-editor.wysiwyg`（`package.json` `contributes.customEditors` と一致）

### Extension 識別子（正本）

> **識別子・命名の統一方針:**
> - `package.json` の `name`: `vsc-md-editor`（Extension ID: `mshiono.vsc-md-editor`）を採用。
> - **その他の識別子の統一**: `package.json` の `name` 以外のすべての要素（表示名 `displayName: "MD WYSIWYG Editor"`、`viewType: "md-wysiwyg-editor.wysiwyg"`、コマンド ID `md-wysiwyg-editor.*`、設定キー `md-wysiwyg-editor.*`、リポジトリ名）は、すべて `md-wysiwyg-editor` で統一されている。

| 種別 | 値 | 備考 |
|------|-----|------|
| Extension name（`package.json` `name`） | `vsc-md-editor` | 拡張機能識別名（`vsc-md-editor` を採用） |
| Extension ID（`publisher.name`） | `mshiono.vsc-md-editor` | 完全修飾識別子 |
| 表示名（`displayName`） | `MD WYSIWYG Editor` | UI 表示名 |
| Publisher | `mshiono` | パブリッシャー |
| viewType | `md-wysiwyg-editor.wysiwyg` | `md-wysiwyg-editor` で統一 |
| commands / configuration / activationEvents | `md-wysiwyg-editor.*` | `md-wysiwyg-editor` で統一 |
| Repository | `https://github.com/m-shiono/md-wysiwyg-editor.git` | `md-wysiwyg-editor` で統一 |

### アーキテクチャ方針

AD-* の HOW 境界・レイヤ方針の正本は [architecture.md](../design/architecture.md) です。本ファイルの § 契約内では AD ID を相互参照します。

---

## §1 Custom Editor 基盤

### 概要

`.md` ファイルを Custom Editor（viewType `md-wysiwyg-editor.wysiwyg`）として開き、Extension Host 上の `MarkdownDocument` を正本として、同一タブ内の **Preview / Markdown / Raw** 三点モードと同期する（AD-002, AD-016）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `documentUri` | `vscode.Uri` | はい | — | — | `file` / `untitled` / `vscode-remote` 各スキームの `.md`。URI 結合・読込は `vscode.Uri.joinPath` と `vscode.workspace.fs` でスキーム/authority を保全（`fsPath` / `vscode.Uri.file` 前提禁止 — AD-005） |
| `fileContent` | `string` (UTF-8) | はい | 0 B | 推奨 500 KB 未満 | 超過時は警告のみ（RK-004） |
| `extensionActivation` | イベント | はい | — | — | `onCustomEditor:md-wysiwyg-editor.wysiwyg` / `onLanguage:markdown`、および `contributes.commands` 全 20 コマンド（`find`, `replace`, `copy`, `copyPlainText`, `toggleReadonly`, `showMarpPreview` 含む全 `onCommand:md-wysiwyg-editor.*`）を `package.json` `activationEvents` に明示列挙（AD-006, AD-028） |
| `editorMode` | `"preview" \| "markdown" \| "raw"` | はい | — | — | 初期値は設定 `md-wysiwyg-editor.defaultMode` に従う（未設定時デフォルト `"visual"` -> `markdown` / AD-016）。第 4 の mode id は持たない |
| `modeSwitchCommand` | コマンド / UI 切替 | 任意 | — | — | 三点モード変更のみ。ディスク I/O なし。Default Preview は対象外 |
| `openNativePreview` | Webview → Host postMessage | 任意 | — | — | Default Preview ボタン押下。payload 型は `messages.ts`（旧名 `openNativePreviewToSide` は廃止）。Host のみ dirty/save/コマンド実行 |
| `markdown.preview.fontFamily` | `string` | 任意 | 0 文字 | 512 文字 | `vscode.workspace.getConfiguration('markdown.preview', document.uri)`。構文破壊・外部読込トークン（`{`, `}`, `;`, `<`, `>`, `\`, `@`, `/*`, `*/`, 改行, `url(`, `expression(` 等）または 512 文字超は拒否し、未設定・空文字・拒否時は Default Preview 準拠サンセリフ（`-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif`）へフォールバック（§9 / AD-027） |
| `markdown.preview.fontSize` | `number` | 任意 | `8` (`px`) | `64` (`px`) | 同上。`Number.isFinite` を満たす数値を `[8, 64]` へクランプ。未設定・非有限値は既定 `14`（`14px`） |
| `markdown.preview.lineHeight` | `number` | 任意 | `1.0` | `4.0` | 同上。`Number.isFinite` を満たす数値を `[1.0, 4.0]`（単位なし倍率）へクランプ。未設定・非有限値は既定 `1.6` |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功（オープン） | Custom Editor タブ表示、Webview ロード完了、設定に基づく初期モード（デフォルト **Visual**、表示ラベル Visual）、CSP 同一 `nonce` 付き `<style id="md-preview-typography">` による初期タイポグラフィ反映 | AD-016, AD-027。`backupId` 指定時は Hot Exit バッファ復元 |
| 成功（`markdown.preview.*` 設定変更ライブ同期） | `onDidChangeConfiguration` 検知時に Host 正規化済み `previewTypographyUpdated` を送信し、Webview `#md-preview-typography` の `:root` カスタムプロパティのみを更新 | Visual / 非 Marp Preview が即座に追随。`MarkdownDocument` / `isDirty` / Undo 履歴は不変（AD-027） |
| 不正な `markdown.preview.*` 設定値 | 例外・モーダル通知なしで安全な既定値（システムサンセリフ / `14px` / `1.6`）またはクランプ範囲（`[8, 64]` / `[1.0, 4.0]`）へ静かにフォールバック | §9 / RK-036。`markdown.styles` 外部 CSS は読込対象外 |
| 成功（モード切替） | 対象面を表示、Document 内容は維持、**ディスク未書込** | dirty 状態も変更しない（内容未変更時）。三点往復可（下記受け入れ） |
| 成功（Default Preview・clean） | 現在面不変のまま `markdown.showPreview` で標準 Preview を開き、**アクティブ WYSIWYG と同一 editor group** に配置する | Host コマンド §10。Beside（新規グループ）を作らない。`editorMode` は変更しない |
| 成功（Default Preview・dirty→Save） | Save 成功後のみ標準 Preview を同一グループに開く | Cancel / 閉じる / save 失敗時は開かない |
| 成功（保存） | ディスク上 `.md` 更新、`dirty` 解除 | AD-013 整形後。自己保存抑止ウィンドウ（500ms）を設定 |
| 成功（外部ファイル変更自動同期・`!isDirty`） | ディスク UTF-8 再読込、全表示面（`preview` / `markdown` / `raw` / `MarpPreviewManager`）へ一括同期、Undo スタックリセット、`isDirty === false` 維持 | AD-021（250ms デバウンス、自己保存・同一内容スキップ） |
| 外部ファイル変更（`isDirty === true`） | 外部変更を無視しユーザー編集を保護（上書き・マージなし） | `reloadFromDisk()` 非実行、`readFile` 完了直前にも再確認 |
| 外部ファイル読込 / パース失敗（`reloadFromDisk`） | 既存 `MarkdownDocument` 正本を維持・非破壊、Output にエラー記録 | モーダル通知は出さず次の変更イベントで自然回復 |
| ファイル読込失敗（`openCustomDocument`） | プロバイダ側で予期せぬ例外を throw せず、安全なフォールバック状態（または空ドキュメント）でハンドリングし通知 + Output | VS Code に予期せぬエラーダイアログを表示させない（C-2 / `scm-diff-config-defaults`） |
| シリアライズ失敗 | 保存拒否、`dirty` 維持、通知 + Output | Document 正本は維持。Default Preview も開かない |
| Raw パース失敗 | Document **を更新しない**、通知 + Output、**save ブロック** | 失敗中フラグ。直前の有効 Document を保持。Default Preview Save ゲートも拒否 |
| Default Preview URI 解決不能 | Warning（`Open a Markdown file first` 相当）、プレビュー非オープン | アクティブ WYSIWYG `TabInputCustom.uri` 前提 |
| Default Preview コマンド失敗 | ErrorMessage + Output、プレビュー非オープン | `markdown.showPreview` 欠如・失敗。**`showPreviewToSide` へフォールバックしない** |
| 大ファイル警告 | 編集継続可、Output に警告 | RK-004 |

### Preconditions

- VS Code が `engines.vscode`（`^1.123.0`）を満たすこと。拡張が使用するすべての `vscode` API は `@types/vscode: 1.120.0` 互換範囲に限定し、1.121+ 限定 API を使用しないこと（AD-001 / AD-007）
- 対象 URI が対応スキーム（`file`, `untitled`, `vscode-remote`）であること（`package.json` の `customEditors.selector` で明示的に制限）
- Source Control（Git 差分など `git:` スキーム）は、`contributes.configurationDefaults`（`workbench.diffEditorAssociations` および `workbench.editorAssociations`）およびセレクタ制限により、VS Code 標準のテキスト Diff Editor（Monaco Diff Editor）へ自動フォールバックさせること（AD-001 / AD-002 / UD-001）
- Webview でスクリプト有効化が許可されること

### Behavior

#### 三点モード定義（AD-016）

同一 Custom Editor タブ内で次の 3 モードを切り替える。**§6 Marp Preview パネル**（サイド/パネル）は別 UI インスタンスとして維持するが、**Preview モード**（`editorMode === 'preview'`）でも Marp 文書検出時は同一 Webview 内で Marp スライドを RO 表示できる（§1 Preview 分岐 / AD-008）。

概念名（Preview / Markdown / Raw）は編集面・同期契約の記述に用いる。プロトコル・状態の正は **mode id**（`editorMode` / ボタン `data-mode`）。ツールバーの**表示ラベル**は mode id とは別契約であり、実装・テストは mode id をリネームしてはならない。

| モード（概念） | mode id | 役割 | 編集可否 | Document との関係 |
|----------------|---------|------|----------|-------------------|
| **Preview** | `preview` | 読み取り専用の描画表示。**非 Marp:** TipTap RO + Host 解決済み画像 + Mermaid 図（Preview はソース非表示 — §5）。**Marp 検出時:** `#preview-marp-root` に Host 生成サニタイズ HTML（縦スクロール一覧） | **不可（厳密 RO）** | **Document → 一方表示**のみ。キー入力・paste・ツールバー等の編集イベントを Document へ送らない |
| **Markdown** | `markdown` | TipTap WYSIWYG 本文編集（§2）。画像は Host rewrite 済み `docJson` を投影（§7） | 可（ファイル RO 時は不可 — §4） | Markdown 面 ↔ Document 双方向。変更で `dirty` |
| **Raw** | `raw` | Markdown ソース文字列の直接編集 | 可（ファイル RO 時は不可 — §4） | Raw 面 ↔ Document 双方向。変更で `dirty` |

##### mode-toolbar 表示ラベル（UI）

Webview `#mode-toolbar`（`role="toolbar"`）は、編集モード（Visual / Source）をセグメントコントロールに集約し、プレビューモード（Preview）および外部プレビュー起動（Default Preview）を整理して一覧をコンパクトにする（表示・レイアウトのみ。mode id / `editorMode` は変更しない）。**Default Preview は 4 つ目の `editorMode` ではない。**

| 区分 / 順序 | 種別 | mode id / action | 表示ラベル（ボタン文言） | `title` / `aria-label` | 備考 |
|---|---|---|---|---|---|
| セグメント 1 | モード | `markdown` | `Visual` | `Visual Editor` | WYSIWYG 編集（未設定時の既定初期アクティブ） |
| セグメント 2 | モード | `raw` | `Source` | `Source Editor` | Markdown ソース直接編集 |
| 単独 3 | モード | `preview` | `Preview` | `Editor Preview` | Read-only 表示（非編集） |
| アクション 4 | 非モード | `data-action="native-preview"`（**`data-mode` なし**） | `Default Preview` | `Open Default Markdown Preview` | VS Code 標準プレビュー（同一グループ） |

##### mode-toolbar — Default Preview（非モード導線）

ツールバー内の **Default Preview** は **モードボタンではない**（同一 `#mode-toolbar`）。押下は `editorMode` を変更せず、VS Code 標準 `markdown.showPreview` を開き、Host 補償で **同一 editor group** に配置する（§10）。Beside（横分割・新規グループ）は作らない。

| 項目 | 契約 |
|------|------|
| 文言 | `Default Preview` |
| `title` / `aria-label` | `Open Default Markdown Preview`（`to the Side` を含めない） |
| 属性 | `data-action="native-preview"`（または同等）。**`data-mode` を付けない** |
| クリック | `applyMode` / `setMode` を通さない。Webview は `openNativePreview` 系 postMessage のみ送る（Webview から `markdown.showPreview*` を直接呼ばない） |
| 押下後の表示面 | `editorMode` / `body[data-mode]` / 三点モードボタンの `active` は **不変** |
| Host | dirty 判定・Save/Cancel・`markdown.showPreview`・同一グループ補償（§10）はすべて Host（§8 / §10） |
| editor/title | Default Preview 用アイコンを **出さない**（Webview バー + Command Palette） |

**受け入れ（モード切替・P0）:** mode-toolbar の三点モードボタン（Visual / Source / Preview）で `preview` ↔ `markdown` ↔ `raw` が往復できること。初期 HTML の `active` / `body[data-mode]` は設定 `md-wysiwyg-editor.defaultMode`（未設定時は `DEFAULT_EDITOR_MODE = 'markdown'`、Visual が active）と一致させる。Default Preview 押下では mode id が変わらないこと。

#### 三者同期（正本: `MarkdownDocument`）

```text
Raw（markdownText）  ←→  Document（doc + markdownText）  ←→  Markdown（TipTap WYSIWYG）
                                    ↓
                              Preview（表示層のみ — 正本は変更しない）
                                    ├─ 非 Marp: TipTap RO（docJson + 画像 URI rewrite）
                                    └─ Marp: Host render → previewMarpHtml → #preview-marp-root
```

- **編集可能なのは Markdown / Raw のみ**。Preview は常に Document の投影を RO 表示する
- Markdown 編集 → Document 更新 → Raw テキスト投影 + Preview 描画追随（Markdown フォーカス中は TipTap を破壊しない — TC-067）
- Raw 編集（パース成功）→ Document 更新 → Markdown / Preview へ `docJson` 投影（画像 `src` は Host が rewrite 後に送信）
- **Preview 表示中**も Document 更新時は描画を追随する（一方通行）
- **表示層およびタイポグラフィ同期**（Marp HTML 注入・画像 URI rewrite・Mermaid 描画/CSS・`#editor .ProseMirror` タイポグラフィ/表 CSS・`previewTypographyUpdated`）は `docJson` / `markdownText` / serialize / `isDirty` / Undo 履歴を変更しない（三者同期維持 — `preview-mode-quality` AD-002 / `default-preview-style-alignment` AD-008）

#### Preview 表示分岐（`preview-rich-embed`）

| 条件 | 表示 | Host 処理 |
|------|------|-----------|
| `editorMode === 'preview'` かつ **非 Marp** | `#editor`（TipTap）表示、`#preview-marp-root` 空 | `docJson` 内 `image.src` を `asWebviewUri` 済み URL に rewrite して投影 |
| `editorMode === 'preview'` かつ **`isMarpDocument(markdownText)`** | `#editor` 非表示、`#preview-marp-root` に Marp HTML | `@marp-team/marp-core` + 既存 `sanitizeHtml` / `sanitizeCss`（§6 と共用）。`markdownText` を入力。`previewMarpHtml` postMessage |
| `editorMode !== 'preview'` または非 Marp 離脱 | `#preview-marp-root` 空、`#editor` 表示 | Marp 分岐しない |

- **Marp 検出**は共有ユーティリティ `isMarpDocument()` を正とする（`src/commands/marp-preview.ts` から export または `src/utils/` へ移行）。Preview 切入時と `markdownText` 更新の両方で再評価
- **Markdown / Raw モード**では Marp 分岐しない（Rich Editor Marp WYSIWYG は Non-Goal）
- `#preview-marp-root` は `role="document"` `aria-readonly="true"`。スライド UX は §6 パネルと同じ **縦スクロール一覧**（ページ送り UI は作らない）
- Preview 切入で §6 Marp Preview パネルを自動オープンしない

#### Visual・Preview 本文タイポグラフィ統一と `markdown.preview.*` 設定同期（`default-preview-style-alignment` / `preview-mode-quality` 更新）

旧「Preview（`body[data-mode='preview']`）限定タイポグラフィ／Markdown モードのスタイルは変更しない」制約を更新し、**Visual（`markdown`）と非 Marp Preview（`preview`）の本文タイポグラフィ・見出し・余白・表スタイルを `#editor .ProseMirror` スコープで VS Code 標準 `Default Preview` 基準に統一**する（Preview ↔ Visual 切替時の視覚ジャンプ解消 — UD-001 / AD-027）。一方、**Raw（`raw` / Source）モード**の等幅エディタ表示および **UI クローム**のスタイルは変更しない。

| 要素 / 契約 | 要件 |
|------|------|
| 本文タイポグラフィ（`#editor .ProseMirror`） | `font-family: var(--md-wysiwyg-font-family)`（既定: `-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif`）、`font-size: var(--md-wysiwyg-font-size)`（既定 `14px`、クランプ `[8, 64]` px）、`line-height: var(--md-wysiwyg-line-height)`（既定 `1.6`、クランプ `[1.0, 4.0]`） |
| CSP 安全注入・ライブ設定追随 | 初期 HTML に Host 発行 `nonce` 付き `<style id="md-preview-typography" nonce="${nonce}">` を埋め込み `:root` カスタムプロパティを定義。`vscode.workspace.onDidChangeConfiguration`（`e.affectsConfiguration('markdown.preview', document.uri)`、`webviewPanel.onDidDispose` で確実に dispose）検知時に Host 正規化済み `previewTypographyUpdated` を送信し、Webview は `#md-preview-typography` の `textContent` のみを書き換える（`'unsafe-inline'`・DOM インライン `style` 属性は不使用 — §9） |
| テーマ対応ボーダートークン（TC-013 準拠） | `media/editor.css` では 16 進カラーリテラル（`#hex`）を一切用いず、`body.vscode-light` / `body.vscode-dark` / `body.vscode-high-contrast`（および `.vscode-high-contrast-light`）ごとに `rgba(...)` と `var(--vscode-*)`（High Contrast は `var(--vscode-contrastBorder)` 優先）のみを用いた `--md-wysiwyg-border-subtle`, `--md-wysiwyg-border-strong`, `--md-wysiwyg-table-header-bg` を定義する |
| 非干渉スコープ保護 | `#raw-editor` / `#raw-line-numbers`（Source 等幅フォント維持）、UI クローム（`#mode-toolbar`, `#toolbar`, `#outline-panel`, `#find-widget`, `#table-context-menu`, `#link-input-bar`, `#link-popover`, `#image-popover`, `#slash-menu`）、Marp（`#preview-marp-root`）、図表・数式（`.mermaid-preview` の §5 `16px`・Mermaid 既定フォント・`line-height: 1 !important` 計測契約、`.plantuml-preview`、`.math-preview`）、およびコード要素（`code`, `pre` の等幅維持）には本文フォント・行間を波及させない |
| Preview 固有の RO 表示制御 | `.ProseMirror[contenteditable='false']` の `opacity: 1`、`.mermaid-source` / `.plantuml-source` / `.math-source` の非表示、および `#toolbar` 非表示は引き続き `body[data-mode='preview']` スコープで維持する |

- Mermaid 図は VS Code 面＋redux テーマに乗せ、`.mermaid-preview` / `.mermaid-block` への明るい島サーフェス強制は行わない（§5 / `fix-mermaid-edge-styles`）。`#editor` 全体や広いエディタ面の背景は変えない
- Marp 分岐（`#preview-marp-root` / `previewMarpHtml`）の契約は変更しない（`preview-mode-quality` AD-008）
- 表示層 CSS および `previewTypographyUpdated` 設定同期は Document 正本・シリアライザ・`isDirty`・Undo 履歴に影響しない（`default-preview-style-alignment` AD-008）

#### postMessage — Host → Webview（Preview・タイポグラフィ・Undo・検索起動追加）

| メッセージ | 方向 | payload | 備考 |
|-----------|------|---------|------|
| `previewMarpHtml` | Host → Webview | `{ html: string }` | サニタイズ済み body 断片 + inline style。Webview は DOM 注入のみ（`innerHTML` は Host 済み HTML のみ） |
| `themeUpdated` | Host → Webview | `{ kind: 'light' \| 'dark' \| 'highContrast' }` | VS Code カラーテーマ変更時（Host: `onDidChangeActiveColorTheme`）および Webview `init` / `ready` 時に送信。payload は列挙型 `kind` のみ — 任意 HTML / 設定オブジェクトは送らない（§9 / `preview-mode-quality` AD-010）。Webview は Mermaid グローバルテーマ更新・再描画に用いる（§5） |
| `previewTypographyUpdated` | Host → Webview | `{ fontFamily: string; fontSize: number; lineHeight: number }` | `vscode.workspace.onDidChangeConfiguration`（`markdown.preview` 変更時）に送信。Host でサニタイズ・クランプ済みの最小構造体のみを格納し、生の Workspace 設定オブジェクトや任意 CSS/HTML は送らない（§9 / AD-027）。Webview は nonce 付き `<style id="md-preview-typography">` の `textContent` のみを更新する |
| `openFind` | Host → Webview | `{ showReplace: boolean }` | Workbench コマンド `md-wysiwyg-editor.find`（`showReplace: false`）または `md-wysiwyg-editor.replace`（`showReplace: true`）実行時に、現在アクティブな Custom Editor WebviewPanel（`webviewPanel.active === true`）へ送信し、Webview 内の `#find-widget` を起動・フォーカスする（§11 / AD-028）。対象アクティブパネル不在時は安全に no-op |
| `docUpdated`（Undo/Redo 拡張） | Host → Webview | `{ docJson?: string; markdownText: string; updateEpoch?: number; selection?: EditorSelectionSnapshot; isUndoRedo?: boolean }` | Undo/Redo 時は `_minUpdateEpoch` を進め、`isUndoRedo: true` と復元対象 `selection`（Visual `anchor`/`head` または Raw `start`/`end`）を付与して最小差分適用とカーソル復元を行う |
| `update` / `updateRaw`（Undo 拡張） | Webview → Host | `undoGroupId?: string; selectionBefore?: EditorSelectionSnapshot; selectionAfter?: EditorSelectionSnapshot` | 連続入力の記録ポイント結合キーと編集前後カーソル位置を Host へ伝達 |
| `requestUndo` / `requestRedo` | Webview → Host | `{ type: 'requestUndo' \| 'requestRedo' }` | Webview エディタ面からの Undo/Redo 要求。Host はドキュメント単位の直列キューで先行 flush 完了後に VS Code `undo` / `redo`（または `MarkdownDocument.undo()` / `redo()`）を実行 |
| （既存）`docJson` 投影 | Host → Webview | TipTap JSON | 送信前に Host が `image.src` を rewrite |

型定義は `src/webviews/messages.ts` に追加する。

#### 正常系

1. ユーザーが `.md` を開くと Custom Editor が起動し、ディスク内容を `MarkdownDocument` に読み込み、VS Code 設定 `md-wysiwyg-editor.defaultMode`（未設定時デフォルト `visual` -> 内部モード `markdown`、表示ラベル Visual）に従った初期モードで Webview に表示する（AD-016）。セッション永続モードは新設しない
2. **Markdown ↔ Raw 相互リアルタイム同期:** 一方の編集は postMessage 経由で Document に反映され、他方面も Document から再投影される。正本は常に Extension Host の `MarkdownDocument`
3. **Preview** は Document の現在内容を **厳密 RO** で描画する一方通行。Preview 表示中に Document が更新されれば描画を追随する。**Preview への切替時**は Host が Document 最新を再投影する（Raw 離脱時の flush 後を含む）。非 Marp は rewrite 済み `docJson`、Marp 検出時は `previewMarpHtml` で `#preview-marp-root` を更新
4. **モード切替**（Preview ↔ Markdown ↔ Raw）は表示面の切替のみであり、**ディスクへの書き込みを行わない**。内容に差分がなければ `dirty` も変化しない。Preview / Markdown への切替時は Document から視覚面を refresh する。Preview 離脱時は `#preview-marp-root` を空にし `#editor` を復帰
5. Markdown / Raw での内容変更は既存の CustomDocument フローに乗り `dirty` となる。`save` / `saveAs` で Document 内容をシリアライズし UTF-8 で書き込む（§8）。`revert` / `backup`（Hot Exit 復元含む）および `onDidDispose` によるパネル/ドキュメント/Switch Guard のクリーンアップを完了する
6. **単一正本 Undo / Redo（AD-002 / AD-022）:**
   - Extension Host の `MarkdownDocument` を唯一の Undo / Redo 履歴正本（保持上限 `MAX_UNDO_HISTORY = 100` 段、最低 10 回以上の巻き戻しを保証）とし、Visual（TipTap `undoRedo: false`）および Source（独自 `rawUndoStack` 廃止）の二重スタック競合を排除する。Visual ↔ Source モードを跨いでも同一履歴として連続して Undo / Redo できる。
   - **記録ポイント（`undoGroupId` コアレッシング）:** 同一 `undoGroupId` を持つ連続編集は `MarkdownDocument` の末尾エントリにインプレース結合し、グループ先頭でのみ VS Code `onDidChangeCustomDocument` を 1 回発火する。記録ポイントの区切りは以下に従う：
     - **日本語等の IME 入力:** `compositionstart`〜`compositionend` の変換中未確定文字は履歴・Host 送信せず、`compositionend`（変換確定）ごとに 1 記録ポイントとする。
     - **英語等の直接入力:** 連続文字入力は 1 グループにまとめ、単語・文節境界（空白・タブ入力後の次語開始、句読点 `.,!?;:)]}` / `、。，．！？；：」』）】` 後の次文字入力開始）、改行（`Enter`）、操作種別切替（挿入 ↔ `Backspace`/`Delete`）、テキスト変更を伴わないカーソル移動後の入力、打鍵休止（`800ms` 超）で新しい記録ポイントへ区切る。
     - **構造・書式コマンド:** ペースト（通常・スマート URL・表・画像）、カット、選択範囲置換/削除、ツールバー書式、表操作、画像属性変更、検索置換、TOC 挿入、フロントマター編集はそれぞれ 1 操作＝1 記録ポイントとする。
   - **キーバインドとワークベンチ連動:** エディタ面（`#editor`, `#raw-editor`）フォーカス時、OS を問わず `Ctrl+Z` および `Cmd+Z` で Undo、`Ctrl+Y` / `Ctrl+Shift+Z` / `Cmd+Shift+Z` / `Cmd+Y` で Redo が動作し、VS Code 標準メニュー `Edit > Undo` / `Redo` とも同一スタックで連動する（`#find-widget` / `#link-input-bar` / `#image-popover` 内の `<input>` フォーカス時は各入力欄のネイティブ操作を妨げず、Readonly / Preview 時は無効）。
   - **状態・カーソル復元:** 初期状態または `save` / `saveAs` 時点の状態へ Undo / Redo で戻った場合は `isDirty === false` へ復帰する。Visual モード反映時は ProseMirror `Fragment.findDiffStart` / `findDiffEnd` による最小差分置換（NodeView 非破壊）＋ `TextSelection` 復元、Source モード反映時は `setSelectionRange` で編集箇所のカーソル・選択位置を復元する。
7. エディタを閉じる際、未保存変更があれば VS Code 標準の確認ダイアログが表示される
8. **Default Preview:** ツールバー **Default Preview** 押下で Host が対象 URI を解決し、Document が clean なら即 `markdown.showPreview`（同一グループ補償付き — §10）。dirty のときは §8 / §10 の Save/Cancel ゲートに従う。押下は三点モード面（`editorMode`）を変更しない

#### 誤 dirty 防止と外部ファイル変更の自動同期（`auto-sync-dirty-fix` / AD-021）

1. **Host 実質差分判定（`MarkdownDocument.updateDoc`）:**
   - `updateDoc` における実質差分判定は、ディスク由来の生テキスト `this._markdownText` ではなく、変更前モデル `previous` を同一 `SerializeOptions` でシリアライズした結果 `serializeMarkdown(previous, opts)` と新規シリアライズ結果 `serialized` の比較で行う。
   - 両者が一致する場合（オープン直後の未整形 Markdown に対する無害なトランザクションや初期 `update` 等）は、`_doc` のみ更新し `_markdownText` / `_isDirty` / `_editStack`（Undo 履歴）を変更せず、無断フォーマット書き換えおよび誤 `dirty` 化を防ぐ（§8）。
2. **Webview 誤発火抑止（`media/editor.ts`）:**
   - `StarterKit` の設定で `link: false` を明示（または重複登録を排除）し、`Link.configure({ openOnClick: false })` との二重登録による警告および不要トランザクションを解消する。
   - `onUpdate` デバウンス送信前に、直近の同期済み `docJson` 文字列と一致する場合は `postMessage({ type: 'update', ... })` を送信しない二次ガードを設ける（no-op `update` 送信抑止）。
   - `math` / `plantuml` NodeView に `mermaid` NodeView と同等の `ignoreMutation`（`code` 要素外の DOM 変更を無視）および `stopEvent`（`code` 要素外のイベントを抑止）ガードを付与する（§12, §14）。
3. **外部ファイル変更の自動同期（`FileSystemWatcher` & `MarkdownDocument.reloadFromDisk()`）:**
   - **監視スコープ:** 開いている `MarkdownDocument` ごとに `vscode.workspace.createFileSystemWatcher` を作成する（`file` / `vscode-remote` スキームのみ対象、`untitled` は対象外）。監視パターンは対象ファイル親ディレクトリ＋ファイル名に限定した `vscode.RelativePattern`（単一ファイル監視、`ignoreCreateEvents: true`, `ignoreDeleteEvents: true`）とし、`webviewPanel.onDidDispose` で確実に `dispose()` する。
   - **デバウンス:** `FileSystemWatcher.onDidChange` 受信時に URI 単位で `250ms` のデバウンスタイマーを挟み、連続書き込みを集約してから読込・再パース・投影を実行する。タイマーもパネル破棄時に `clearTimeout` する。
   - **自己保存抑止:** `MarkdownDocument.save()` / `saveAs()`（および同一 URI への書き込み）の実行中は対象 URI を自己保存中としてマークし、完了後 `500ms` の抑止ウィンドウを設ける。さらにディスク読込後の文字列が現在の `document.markdownText` と完全一致する場合は no-op としてスキップする二重ガードにより、自己保存による再読込ループを防止する。
   - **Dirty ガード:** 外部変更検知時は `document.isDirty === false` の場合のみ `reloadFromDisk()` を実行する。`document.isDirty === true` の場合はユーザー編集保護を最優先し、外部変更を無視して上書き・マージを行わない。また `reloadFromDisk()` 内で `readFile` 完了直前にも再度 `this._isDirty` を確認し、非同期読込中のユーザー編集開始による競合を防ぐ。
   - **全モード同期と Undo スタック扱い:** `MarkdownDocument.reloadFromDisk()` はディスク UTF-8 読込・`parseMarkdown`・`_isRawParseFailed = false`・`_isDirty = false` を更新し、Host の `_editStack` / `_editIndex = -1` をリセットした上で `_onDidContentChange.fire()` を発火する（`_onDidChange` は発火しないためタブは clean / `isDirty === false` を維持）。`MarkdownEditorProvider` の `document.onDidContentChange` ハンドラ経由で、`preview` / `markdown`（Visual）/ `raw`（Source）/ サイド `MarpPreviewManager` へ一括投影する。Webview 側 `applyExternalDoc(..., { force: true })` により Visual フォーカス中でも `!isDirty` であれば最新化される。

#### 例外系

1. オープン時に `openCustomDocument` が読込不能や不正内容に遭遇した場合でも例外を throw して VS Code 標準の予期せぬエラー表示を誘発させず、安全なフォールバック文書またはエラー通知＋Output 記録でハンドリングする（C-2）。パース不能な Markdown/HTML 混在は可能な範囲で表示し、保存時にシリアライズエラーを報告する
2. **Raw 編集中のパース失敗:** Document を破壊・上書きしない。ユーザーへ通知し Output に記録する。パース失敗が解消されるまで **save をブロック**する（直前の有効 Document 内容を正本として維持）
3. **外部ファイル変更時の例外系:**
   - 外部ツールによる書き込み途中（truncate → write 等）で `reloadFromDisk()` の `readFile` または `parseMarkdown` が失敗した場合は、既存の `MarkdownDocument` 正本を破壊せず Output（`logError`）に記録するのみとし、モーダルエラーを連発せず次の変更イベントで自然回復させる（RK-033）。
   - `isDirty === true` の状態で外部変更が発生した場合は自動上書き・マージを行わず、ユーザー編集内容を保持する。
   - 外部でファイルが削除された場合は `ignoreDeleteEvents: true` によりタブの強制クローズを行わない。
4. **Default Preview 失敗:** URI 解決不能・Save Cancel・save 失敗・`markdown.showPreview` 失敗時はプレビューを開かず、Warning / ErrorMessage + Output（§10）。**`markdown.showPreviewToSide` へのフォールバックはしない**

### Non-Goals

- Language Server との完全統合（RK-008 — backlog 検討）
- 仮想スクロールによる大ファイル最適化（RK-004 — backlog）
- Preview / Markdown / Raw の同時分割表示（同一タブ内の三点切替のみ）
- モードごとに別 Custom Editor / 別 viewType を登録すること
- **4 つ目の `editorMode` / mode id**（例: `native-preview` を mode id として追加）および Default Preview の mode 化（`data-mode` / `applyMode` 経由）。※ `data-action="native-preview"` は非モード action 名であり mode id ではない
- VS Code ビルトイン Markdown Preview の **同一 Webview への埋め込み**・markdown-it HTML パイプラインへの全面置換（三点 Preview は TipTap RO / Marp 分岐を維持）
- Custom Editor バッファの未保存差分を標準 Preview へリアルタイム同期すること（dirty 時は保存ゲートで整合 — AD-013）
- Preview 内 Marp のページ送り UI（縦スクロール一覧のみ）
- Preview 切入時の §6 Marp Preview パネル自動オープン
- Rich Editor（Markdown モード）での Marp WYSIWYG 描画（§6 Non-Goals と同旨）
- VS Code ビルトイン Markdown Preview とのピクセル完全一致（`preview-mode-quality` / `default-preview-style-alignment` — TipTap ProseMirror DOM 上で Default Preview 親和性・三点モード一体感・テーマ連動可読性を両立）
- `markdown.styles` による任意外部 CSS ファイル・リモートスタイルシートの読込（CSP・セキュリティ保護のため対象外 — §9 / `default-preview-style-alignment` AD-001, RK-005）
- VS Code ビルトイン Preview の嵌め込み・別 Webview 化・markdown-it HTML パイプラインへの全面置換（非 Marp Preview は TipTap RO 表示層を維持 — `preview-mode-quality` AD-001）
- Default Preview 失敗時の **`markdown.showPreviewToSide` フォールバック**（同一グループ優先に反する）
- 隣接タブ index（`activeIndex + 1`）の **厳密保証**（best-effort。必須は同一 group のみ — §10 / RK-018）
- `isDirty === true` 時の外部ファイル変更による自動上書きまたは 3-way マージ
- 外部でファイルが削除された際の Custom Editor タブ自動クローズ

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-001–009（基盤）および三点モード追加 TC。Preview Marp 分岐・`previewMarpHtml`・`isMarpDocument` 共用: TC-124–142（`preview-rich-embed`）。Preview RO 可読性・`themeUpdated`: TC-146–148（`preview-mode-quality`）
- 既定エディタモード設定・Default Preview・dirty Save/Cancel・Pattern A 非干渉・三点往復・表示ラベル・同一グループ配置: [doc/test/testspec-default-editor-mode-config.md](../test/testspec-default-editor-mode-config.md)、[doc/test/testspec-native-preview-side-and-default-raw.md](../test/testspec-native-preview-side-and-default-raw.md)（`native-preview-side-and-default-raw` / `default-preview-same-tab-group`）
- 誤 dirty 防止（`updateDoc` 実質差分判定・NodeView ガード・`Link` 重複排除・no-op `update` 抑止）および外部ファイル変更自動同期（`FileSystemWatcher` / `reloadFromDisk()`）: [doc/test/testspec-auto-sync-dirty-fix.md](../test/testspec-auto-sync-dirty-fix.md)
- 単一正本 Undo / Redo・記録ポイント（英語単語/文節・IME 確定）・`Ctrl+Z`/`Cmd+Z` 両対応・カーソル復元・`isDirty` 連動: [doc/test/testspec-undo-redo.md](../test/testspec-undo-redo.md)
- Visual / Preview 共通 Default Preview 準拠タイポグラフィ・`markdown.preview.*` Host サニタイズ/クランプ・nonce `<style id="md-preview-typography">`・`previewTypographyUpdated` 動的同期・UI クローム/Raw/図表非干渉: [doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md)（`TC-DPSA-001`–`015`, `022`–`023`）

### Spec Gaps

- なし（モード初期値 `Visual` / `markdown`・`defaultMode` 設定・`openCustomDocument` 安全読込・Raw パース失敗時 save ブロック・モード切替でディスク非書込・Preview Marp 分岐・画像 Host rewrite・Visual/Preview タイポグラフィ統一・`markdown.preview.*` 同期・`themeUpdated`・Default Preview 同一グループ配置・`engines.vscode: ^1.85.0` API 下限は本節および §2 / §3 / §5 / §6 / §7 / §8 / §9 / §10 で確定）

---

## §2 WYSIWYG 本文編集（Markdown モード）

### 概要

三点モードのうち **Markdown モード**で、Webview 内 TipTap により Markdown 本文を WYSIWYG 編集する（アーキテクチャ AD-003）。書式ツールバーは GFM 基本装飾を充足する（Requirements Brief `gfm-format-toolbar`）。対象ノードは見出し（h1–h6）、太字、斜体、取り消し線（GFM `~~`）、箇条書き、番号リスト、タスクリスト（`- [ ]` / `- [x]`）、リンク、インラインコード、コードブロック、引用（`>`）、水平線（`---`）、表（§3）。今回追加分は parse/serialize 往復できること（§8）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `editOperation` | 編集コマンド / キー入力 / ツールバー | はい | — | — | ファイル RO 時は拒否（§4）。Preview では Document へ送らない（§1） |
| `formatToolbarCommand` | `data-cmd` 列挙 | 任意 | — | — | 下記「書式ツールバー」表。第一操作はツールバー |
| `documentSnapshot` | 内部ドキュメントモデル | はい | — | — | TipTap / ProseMirror 相当（アーキテクチャ AD-003）。投影時 `image.src` は Host rewrite 済み（§7） |

#### 書式ツールバー（In / Out）

| 区分 | 項目 | `data-cmd` | 備考 |
|------|------|------------|------|
| **In** | Bold / Italic（既存） | 既存どおり | — |
| **In** | Strikethrough | `strike` | シリアライズ正本は GFM `~~text~~`。HTML `<del>` / `<s>` は入力時 strike に正規化し、保存は `~~`（`<del>`/`<s>` は出さない）。単独 `~` は取り消し線にしない |
| **In** | Inline Code | `inlineCode` | `` `code` `` mark（`toggleCode`）。フェンスコードブロックとは別コマンド |
| **In** | Heading H1–H6 | `heading` + `data-level` 1–6 | `toggleHeading({ level })`。同一レベル再クリックで paragraph。別レベルは置き換え |
| **In** | Bullet / Ordered（既存） | 既存どおり | タスクリスト上で実行すると当該リスト種へ変換し、**checked は捨てる** |
| **In** | Task List | `taskList` | `toggleTaskList`。出力 `- [ ]`（未チェック）/ `- [x]`（チェック、小文字 `x`、括弧内スペース必須）。入力 `[ ]` / `[x]` / `[X]` を受け、出力は `[x]` に正規化。`1. [ ]` は **unordered タスクリストへ正規化**（番号非保持）。同一リストに `listItem` と `taskItem` を混在させない |
| **In** | Blockquote | `blockquote` | `toggleBlockquote`。出力 GFM `>`。paragraph 以外のブロック子（heading, list, taskList, codeBlock, 入れ子 blockquote）を落とさない |
| **In** | Link / Code Block（既存） | 既存どおり（Code Block は `codeBlock`） | 可視ラベル `Code` / `title="Code Block"` 維持。インラインとコマンドで区別 |
| **In** | Horizontal rule | `horizontalRule` | `setHorizontalRule`（トグル削除ではない）。出力 `---`（mdast `thematicBreak`）。前後空行はアーキテクチャ AD-013 の決定的整形に従う |
| **In** | Table（既存） | 既存どおり | §3。ドロップダウン契約は変更しない |
| **Out** | 画像挿入ボタン | — | クリップボード paste（§7）は維持 |
| **Out** | 下線・highlight（`mark`） | — | GFM にない装飾 |
| **Out** | 脚注・GitHub Alerts（`> [!NOTE]` 等） | — | GFM 拡張として有効化しない |
| **Out** | 絵文字ショートコード | — | Intent Out |

#### ツールバー構成・ラベル（UI）

個別ボタン（折りたたみ・見出しドロップダウン・overflow なし）。`#toolbar` は既存 `flex-wrap` で折り返す。視覚セパレータで 4 群:

1. **インライン:** Bold, Italic, Strikethrough, Inline Code  
2. **見出し:** H1, H2, H3, H4, H5, H6  
3. **ブロック:** Bullet, Ordered, Task List, Blockquote  
4. **挿入:** Link, Code Block, Horizontal rule, Table  

| ボタン | 可視ラベル | `title` | `data-cmd` |
|--------|------------|---------|------------|
| Strikethrough | `S`（表示に line-through） | `Strikethrough` | `strike` |
| H3–H6 | `H3`…`H6` | 同左 | `heading` + `data-level` |
| Inline Code | `` ` `` | `Inline Code` | `inlineCode` |
| Task List | `Task` | `Task List` | `taskList` |
| Blockquote | `Quote` | `Blockquote` | `blockquote` |
| Horizontal rule | `―` | `Horizontal rule` | `horizontalRule` |

ラベルは英語（i18n は Non-Goal）。`#toolbar` に `role="toolbar"` `aria-label="Formatting"`。トグル系は `aria-pressed` と選択に連動する pressed 見た目（`var(--vscode-*)`）。HR は挿入のため pressed なし。ネイティブ `button` の Tab / Enter / Space で操作可能。

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功 | UI 更新、Document dirty、Raw 投影（§1） | Markdown かつ非 RO |
| ファイル RO 中の編集試行 | 操作無効（`#toolbar` の `pointer-events: none` + ハンドラ `readonly` ガード）。タスクチェックボックスもトグル不可 | §4。新例外なし |
| Preview モード | 書式ツールバー非表示、編集イベントを Document へ送らない | §1 |
| Raw モード | ツールバー表示は変えないが、Markdown モード以外では書式コマンドは no-op | — |
| 未対応ノード / 記法 | 読み取り表示または raw 保持 | データ損失を避ける。脚注・Alerts 等は本節 Out |

### Preconditions

- Custom Editor が **Markdown モード**であり、かつファイル単位 RO でないこと（§1, §4）— 書式適用の実行条件
- Webview がロード済みであること

### Behavior

#### Default Preview 準拠の本文・見出し・余白・要素タイポグラフィ（`#editor .ProseMirror` — `default-preview-style-alignment`）

Visual（`markdown`）および非 Marp Preview（`preview`）の `#editor .ProseMirror` 表示層は、以下の Default Preview 準拠タイポグラフィ契約に従う（§1 / AD-027）:

1. **本文ベース**: `font-family: var(--md-wysiwyg-font-family)`、`font-size: var(--md-wysiwyg-font-size)`（既定 `14px`）、`line-height: var(--md-wysiwyg-line-height)`（既定 `1.6`）を `#editor .ProseMirror` に適用する。
2. **見出しスケール（H1〜H6）とテーマ対応下線（Brief AD-004, AD-006）**:
   - サイズ比率は `h1: 2em`、`h2: 1.5em`、`h3: 1.25em`、`h4: 1em`、`h5: 0.875em`、`h6: 0.85em`（`h6` は `color: var(--vscode-descriptionForeground)`）とする。
   - 全見出し共通で `font-weight: 600`、`line-height: 1.25`、上下余白 `margin-top: 1.5em; margin-bottom: 0.75em`〜`1em`（`#editor .ProseMirror` 直下の先頭要素 `:first-child` は `margin-top: 0`）とする。
   - `h1` および `h2` には `padding-bottom: 0.3em` と `border-bottom: 1px solid var(--md-wysiwyg-border-subtle)` を付与し、`--vscode-panel-border` が薄いテーマでも下線の視認性を確保する（`#hex` 不使用）。
3. **段落・リスト `li > p` 余白リセット（Brief AD-005）**:
   - 段落 `p` は `margin: 0 0 1em 0` とする。
   - リスト（`ul`, `ol`）は `margin: 0 0 1em 0; padding-left: 2em` とし、入れ子リスト（`li ul`, `li ol`）は下マージン `0` とする。
   - TipTap が生成する `<li><p>`（および `taskList` 内の `li[data-type="taskItem"] p`）による縦間延びを防ぐため、`li > p` の上下マージンを `0` にリセットする（同一リスト項目内の複数段落時のみ `p + p { margin-top: 0.5em }`、リスト項目間は `li + li { margin-top: 0.25em }`）。
4. **コード・引用・リンク・水平線（Brief AD-005, AD-006）**:
   - インライン `code`（`font-size: 0.875em`、`padding: 0.2em 0.4em`、背景 `var(--vscode-textCodeBlock-background)`）およびフェンス `pre`（`padding: 16px`、`line-height: 1.45`）は本文サンセリフを継承せず `var(--vscode-editor-font-family)`（等幅）を維持する（`.mermaid-preview` / `.plantuml-preview` / `.math-preview` への非干渉は §1 / §5 のとおり）。
   - `blockquote`（左ボーダー・薄背景・上下余白 `0 0 1em 0`）、リンク `a`（`var(--vscode-textLink-foreground)` / `:hover` `var(--vscode-textLink-activeForeground)`）、水平線 `hr`（`var(--md-wysiwyg-border-subtle)` または `var(--md-wysiwyg-border-strong)` によるテーマ対応罫線、`#hex` 不使用）も Default Preview 準拠で統一する。

#### 正常系

1. ツールバー（および既存ショートカット）で書式を適用できる。新項目の第一操作はツールバー
2. 編集内容はリアルタイムで内部モデルおよび `MarkdownDocument` に反映される（§1 同期）
3. 保存時に remark パイプラインで Markdown（+ 許可 HTML）へシリアライズされる（アーキテクチャ AD-004）。今回追加ノードの往復契約は §8
4. VS Code テーマ CSS 変数（`var(--vscode-*)`）およびテーマクラス別 `rgba(...)` トークン（`--md-wysiwyg-border-*`、`#hex` リテラル不使用 — TC-013）で見た目を統合する（見出し H1–H6・`li > p`・blockquote・hr・strike・task list・code・link を含む）
5. Markdown モードでの変更は Raw 面へ Document 経由でリアルタイム反映される（§1）
6. **取り消し線:** パースは GFM strikethrough 拡張で `~~` → TipTap `strike`。HTML 混在の `<del>` / `<s>` は strike に正規化し保存は `~~`。空選択トグルは TipTap stored mark（次入力に適用）でよい
7. **タスクリスト:** TipTap `taskList` / `taskItem`。ネストは `TaskItem.nested: true` を維持。エディタ内チェックボックス操作は編集であり Document を更新する。パース/シリアライズに GFM task-list 拡張を用いる（direct dependency）
8. **インラインコード vs フェンス:** `inlineCode` は `toggleCode`、Code Block は既存 `toggleCodeBlock`。インラインコード内の `~~` はコード文字として扱い、strike と同時適用しない（code 優先）
9. **複合 mark:** 同一 text ノードに複数 mark（例: strike+bold）。`~~**bold**~~` / `**~~bold~~**` は strike+bold としてパースし、保存は決定的な一方のネストでよい。見た目同等なら byte 一致は要求しない。既存 phrasing 平坦化の全面書き換えはしない
10. **キーボード:** 新項目の `contributes.keybindings` は追加しない。Strike 既定 `Mod-Shift-s`（Save All）と Blockquote 既定 `Mod-Shift-b`（Run Build Task）は **無効化**。HR / Task に新ショートカットは付けない。既存 Bold/Italic および Heading `Mod-Alt-1..6`（StarterKit）は変更しない。ショートカットは Markdown モードかつ Webview フォーカス時のみ。TipTap の `UndoRedo`（`undoRedo: false`）は無効化し、§1 の単一正本 Undo/Redo（`Ctrl+Z` / `Cmd+Z`、`Ctrl+Y` / `Shift+Mod+Z`）および IME `compositionstart`〜`compositionend` 保護・最小差分カーソル復元を用いる
11. **レイヤ分割:** ツールバー HTML は `markdown-editor-provider`、コマンドは `media/editor.ts`、往復は `src/serializers/markdown-serializer.ts`、見た目は `media/editor.css`。Table メニュー・画像 paste・三点 mode-toolbar は触らない。新編集面は作らない
12. **GFM 拡張の追加面:** strikethrough と task-list のみ（既存 `gfm-table` は維持）。footnotes / autolink-literal / GitHub Alerts / tagfilter 変更は有効化しない
13. **表現できない記法の保持:** 参照リンク・脚注・未対応のインライン HTML などを含むブロックは、原文のまま編集・保存する（一覧は [doc/invariants.md](../invariants.md)）

#### 例外系

1. 既存 `.md` に本拡張未対応の記法がある場合、可能な限り原文を保持する
2. シリアライズ不能な構造は保存をブロックしエラーを表示する（アーキテクチャ AD-015）
3. 既存ファイルの `~~` および行頭 `- [ ]` は WYSIWYG で strike / task として解釈される（literal 表示からの変更。GFM 正の修正。ディスク記法は概ね維持）

### Non-Goals

- CommonMark / GFM の厳密互換（UD-001 — リッチ優先）。ただし本節 In の追加分は GFM 往復必須
- 全 Markdown 拡張記法の WYSIWYG 対応（脚注・Alerts・下線・highlight・画像挿入ボタン等 — Scope Out）
- 画像挿入ボタン（§7 クリップボード paste は維持）
- i18n（UI 文言の多言語化 — backlog）
- Raw / Preview モード中の TipTap 書式適用（Preview は非表示 / Raw は no-op）
- 書式ツールバー用の `package.json` への新 keybindings 登録（※ §11 検索・置換用の Custom Editor スコープ keybindings は除く）
- 三点モード id・表契約（§3）の変更

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-010–015（TC-013 `media/editor.css` `#hex` 不使用検査含む）および GFM 書式ツールバー追記 TC（`gfm-format-toolbar`）
- [doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md) — `TC-DPSA-013`, `016`–`018`, `022`–`023`（`#editor .ProseMirror` 見出し H1〜H6 スケール・H1/H2 下線・`p` / `li > p` マージンリセット・`code`/`pre`/`blockquote`/`a`/`hr` タイポグラフィ契約、`default-preview-style-alignment`）

### Spec Gaps

- なし（Scope In/Out・Advisor Defaults は Requirements Brief `gfm-format-toolbar` で確定。番号付きタスクリスト `1. [ ]` の unordered 正規化・複合 mark のネスト順は許容リスクとして本節・§8 に契約化）

---

## §3 表編集

### 概要

Excel 的な表編集。各表は per-table `tableFormat`（`gfm` \| `html`）で永続化する。新規挿入のデフォルトは **GFM パイプ表**（GitHub 親和性）。HTML 形式ではセル内改行・箇条書き・チェックボックス等のリッチ表現を WYSIWYG で保持する（AD-005, UD-006）。形式変更は Table メニューの明示操作のみとし、編集操作による自動変換は行わない。
また、GFM パイプ表の区切り文字 `|` の配置スタイルとして、各列の最大幅に合わせて固定長の空白で揃える **Aligned モード** と、余分な空白を省く最小パディングの **Compact モード** を切り替え可能とし、ソースモード（Source Editor）では Tab キーによる表ブロック自動整列（`aligned` / `compact`、カーソル位置維持）および上部バー・`Alt+Shift+T` によるセッション内トグルを提供する（AD-017, AD-018）。
さらに、**列アライメント（左寄せ / 中央寄せ / 右寄せ / 未指定）** の WYSIWYG 操作・リアルタイム描画・GFM/HTML 双方向往復、**行・列の入れ替え（上下左右移動）および行複製**、ならびに Excel / スプレッドシート等からの **TSV（タブ区切りテキスト）および HTML `<table>` スマートペースト** を Visual / Source 両モードで提供する（`table-rich-editing` AD-001〜AD-005 / アーキテクチャ AD-019）。
Visual / Preview 両モードの表描画は、内容に応じた自然な横幅（`width: auto; max-width: 100%`）、セル内 `<p>` マージンリセット、引き締まったセル余白・行間、およびテーマ非依存で視認性の高い縦横グリッド線＋強調ヘッダ下線・薄背景のハイブリッド表スタイルで統一する（`default-preview-style-alignment` AD-006, AD-007 / アーキテクチャ AD-027）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `tableFormat` | `'gfm'` \| `'html'` | はい（表ごと） | — | — | 当該表の永続化形式。読込時はソースから推論（既存 `gfmSource` / `html` 属性は互換推論に使用） |
| `tablePipeAlignment` | `'aligned'` \| `'compact'` | 任意 | — | — | GFM パイプ表のフォーマットスタイル。既定値 `'aligned'`（VS Code 設定 `md-wysiwyg-editor.table.pipeAlignment`、`scope: "resource"`、変更は `onDidChangeConfiguration` → `tablePipeAlignmentUpdated` postMessage でライブ反映。Table メニューで設定更新、Source モード上部バーボタンおよび `Alt+Shift+T` でセッション内のみトグル可能）。`aligned` は列幅に合わせた固定長空白パディング、`compact` は区切り `|` 前後1スペースのみの最小配置 |
| `insertTableFormat` | `'gfm'` \| `'html'` | はい（セッション） | — | — | 新規挿入のデフォルト形式。Webview 内メモリのみ（VS Code 再起動で `gfm` にリセット）。ワークスペース / ユーザー設定への永続化は MVP 非対象 |
| `columnAlignment` (`textAlign`) | `'left'` \| `'center'` \| `'right'` \| `null` | 任意（列/セルごと） | — | — | 既定値 `null`（未指定）。TipTap `tableHeader` (`th`) / `tableCell` (`td`) の `textAlign` 属性として保持。Webview DOM 描画では CSP（`style-src` に `'unsafe-inline'` 禁止 — §9）遵守のためインライン `style` を出力せず、`data-align`（または `align`）属性と外部 CSS（`media/editor.css`）で描画する（`table-rich-editing` AD-001） |
| `tableOperation` | 列挙 | 操作ごと | — | — | `insert`、行/列追加・削除（`addRowBefore` / `addRowAfter` / `deleteRow` / `addColumnBefore` / `addColumnAfter` / `deleteColumn`）、行/列移動・複製（`moveRowUp` / `moveRowDown` / `duplicateRow` / `moveColumnLeft` / `moveColumnRight`）、列アライメント変更（`alignLeft` / `alignCenter` / `alignRight` / `alignClear`）、`deleteTable`、`convertToGfm`、`convertToHtml`、`setInsertDefault`、`setPipeAlignment`、`formatTable` |
| `smartPasteInput` | クリップボード（`text/plain` TSV \| `text/html` `<table>`） | 任意 | 2行×2列（TSV） / `<table>`（HTML） | ソフト上限 100行×20列（警告のみ） | Visual / Source モードでのペースト時に判定・変換。コードブロック / インラインコード内・Readonly 時は対象外（通常ペーストに委譲 — `table-rich-editing` AD-005） |
| `cellContent` | テキスト / リッチ | 任意 | 空 | — | `gfm`: インラインマーク・プレーンテキスト。**セル内改行**は `<br />`（または同等 hard break）として永続化し、Markdown↔Raw で**単一改行**として往復する（連続 `<br />` による空行相当・多重改行は不可／単一改行へ正規化）。リスト等のブロック構造は不可。`html`: 改行・リスト・チェックボックス可（本項の GFM 改行契約は HTML リッチセル仕様を変更しない） |
| 表サイズ | 行 × 列 | はい | 1 × 1 | ソフト上限 100 行 × 20 列 | 超過時 UI 警告、保存は許可 |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功（`gfm`・aligned） | 表 UI 更新、保存時固定長空白で列位置を揃えた GFM パイプ表出力 | 全角文字（East Asian Width）を半角2文字分として計算し、視覚的な垂直ラインを保持。デリミタ行に列アライメント記号（`:---`, `:---:`, `---:`, `---`）を保持・整形（`table-rich-editing` AD-002） |
| 成功（`gfm`・compact） | 表 UI 更新、保存時パイプ `|` 前後最小スペース（1文字）の GFM パイプ表出力 | 余剰空白を排除した最小幅シリアライズ。デリミタ行の列アライメント記号を保持 |
| 成功（`html`） | 表 UI 更新、保存時 HTML `<table>` ブロック出力 | AD-005, AD-010, AD-013。列アライメントは `<th align="...">` / `<td align="...">` として出力（`table-rich-editing` AD-002） |
| 成功（列アライメント変更） | 対象列の全行セル（`th` および全 `td`）の `textAlign` 属性を一括更新し、DOM（`data-align` / `align`）および Markdown シリアライズに反映 | 既に同一アライメントが設定されている場合は再実行で `null`（未指定）にトグル解除、または明示設定（`table-rich-editing` AD-001, AD-002, AD-004） |
| 成功（行/列移動: `moveRowUp` / `moveRowDown` / `moveColumnLeft` / `moveColumnRight`） | 対象行または列を隣接行/列と入れ替え、移動先セルにキャレットを追随。1トランザクション（Undo/Redo 1段）で確定 | ヘッダ行（index 0）とデータ行の入れ替え時は先頭行を `th`・2行目以降を `td` に正規化。端（先頭行での `moveRowUp`、最終行での `moveRowDown`、最左列での `moveColumnLeft`、最右列での `moveColumnRight`）は安全に no-op（`table-rich-editing` AD-003） |
| 成功（行複製: `duplicateRow`） | 現在行のセル内容・`textAlign` 属性をコピーし、直下にデータ行（`td`）として挿入。複製行の対応セルにキャレット移動 | ヘッダ行（index 0）で実行した場合も直下にデータ行（`td`）として複製挿入。Undo/Redo 1段で復元可（`table-rich-editing` AD-003） |
| 成功（スマートペースト: TSV / HTML `<table>`） | Visual モードでは新規テーブルノード挿入（または表内セル展開/置換）、Source モードでは GFM パイプ表テキストに変換して挿入 | コードブロック / インラインコード内、単一行テキスト、タブインデントされたソースコード等は誤変換せず通常ペーストへ委譲（`table-rich-editing` AD-005, RK-022） |
| 成功（Source モード Tab） | 表ブロック検出・整列（aligned時）、次セルへカーソル移動 | 最終セル押下時は新規行を自動生成し先頭セルへ移動 |
| 成功（Source モード Shift+Tab） | 前セルへカーソル移動 | 先頭セルの場合は前行の末尾セルへ移動 |
| `convertToHtml` 成功 | 当該表の `tableFormat` を `html` に更新。確認なし即時実行（プレーンテキスト昇格、実質ロスレス）。列アライメントも保持 | Undo 1 段で復元可 |
| `convertToGfm` 成功 | 当該表の `tableFormat` を `gfm` に更新。リスト・チェックボックス等のブロックリッチはプレーンテキストへ flatten。セル内改行は GFM の `<br />`（または同等 hard break）として保持し、単一改行へ正規化する。列アライメントも保持 | 実行前に確認ダイアログ必須 |
| `convertToGfm` キャンセル | 変換なし、表・`tableFormat` 不変 | ユーザーが確認を拒否 |
| `setInsertDefault` 成功 | `insertTableFormat` 更新、Table ボタン色を反映。既存表の `tableFormat` は不変 | AD-004 |
| ソフト上限超過 | UI 警告表示、編集・保存は継続可 | 100 行 × 20 列、両形式・スマートペースト共通（RK-024） |
| RO 中 / Preview モード中 | 全 Table メニュー項目・コンテキストメニュー・ショートカット・スマートペースト無効 | §4, §1 |
| サニタイズ拒否 | 危険タグ/属性を除去して表示 | AD-010, RK-003 |

### Preconditions

- 編集モードであること（Readonly 時は §4、Preview モード時は §1 に従い全編集操作無効）
- 表は WYSIWYG 内部の表モデル、または Source モードにおける連続したパイプ行ブロックとして存在すること
- 行/列操作・アライメント変更・形式変換はカーソルが当該表内にあること（挿入・スマートペースト・セッションデフォルト切替を除く）

### Behavior

#### Table ツールバー UI

Table ボタン（▼ ドロップダウン）の構成:

1. **Insert table** — 3×3・ヘッダ行あり。`insertTableFormat` に従い `tableFormat` を設定して挿入
2. **行/列追加・削除・移動・複製操作**（カーソルが表内のときのみ有効）:
   - 行操作: **Add row above** / **Add row below** / **Move row up** / **Move row down** / **Duplicate row** / **Delete row**
   - 列操作: **Add column left** / **Add column right** / **Move column left** / **Move column right** / **Delete column**
   - 表削除: **Delete table**
3. **列アライメント操作**（カーソルが表内のときのみ有効）:
   - **Align Left** / **Align Center** / **Align Right**（現在列が既に該当アライメントの場合は再選択で `null` 解除または明示設定）
4. **Convert to GFM pipe table** — 当該表が `html` のときのみ有効
5. **Convert to HTML table** — 当該表が `gfm` のときのみ有効
6. **New tables default: GFM / HTML** — `insertTableFormat` とボタン色を更新（既存表の `tableFormat` は変更しない）
7. **Table Style: Aligned / Compact** — GFM パイプ表のシリアライズおよび整形時の区切り配置スタイル（固定長空白揃え / 最小パディング）を切り替える

Table ボタンの色は **セッション挿入デフォルト**（`insertTableFormat`）を反映する。GFM = 通常ツールバースタイル、HTML = アクセント色。カーソルが表内にあるときはドロップダウン内チェックマークで **当該表の `tableFormat`** を示し、ボタン色とは分離する。

#### Table 右クリックメニュー（コンテキストメニュー）UI

Visual（Markdown）モードにおいて、表（`td` / `th` / `table`）要素上で右クリック（`contextmenu` イベント）した際、ポインター位置に対象セルをターゲットとするコンテキストメニュー（`#table-context-menu`）を表示する。

- **メニュー項目構成（英語表記・UD-1 A / UD-2 A / `table-rich-editing` AD-004）:**
  1. **Add row above**（行を上に追加）
  2. **Add row below**（行を下に追加）
  3. **Move row up**（行を上へ移動）
  4. **Move row down**（行を下へ移動）
  5. **Duplicate row**（行を複製）
  6. **Delete row**（行を削除）
  7. （セパレータ）
  8. **Add column left**（列を左に追加）
  9. **Add column right**（列を右に追加）
  10. **Move column left**（列を左へ移動）
  11. **Move column right**（列を右へ移動）
  12. **Delete column**（列を削除）
  13. （セパレータ）
  14. **Align Left**（列を左寄せ）
  15. **Align Center**（列を中央寄せ）
  16. **Align Right**（列を右寄せ）
  17. （セパレータ）
  18. **Delete table**（表を削除）
- **セル選択とフォーカス同期:** 右クリック時にポインター直下のセルにエディタのカーソル/選択を同期させ、クリックされたセルに対して操作を正確に適用する。
- **メニュー非表示条件:** 項目選択時、メニュー外クリック時、`Escape` キー押下時、スクロールまたはリサイズ時にメニューを閉じる。
- **配置境界調整:** 画面端（右端・下端）付近で開かれた場合、ビューポート内に収まるよう座標を調整する。

#### 表内キーボードショートカット（Visual モード）

Webview 内の Visual（`markdown`）モードにおいて、カーソルが表セル内にあるときのみ以下のショートカットを発火させる（`package.json` のグローバル `contributes.keybindings` は汚染しない — `table-rich-editing` AD-004）:

| ショートカット | 対応操作 | 備考 |
|----------------|----------|------|
| `Alt+ArrowUp` | `moveRowUp`（Move row up） | 先頭行（index 0）では no-op |
| `Alt+ArrowDown` | `moveRowDown`（Move row down） | 最終行では no-op |
| `Alt+ArrowLeft` | `moveColumnLeft`（Move column left） | 最左列では no-op |
| `Alt+ArrowRight` | `moveColumnRight`（Move column right） | 最右列では no-op |
| `Shift+Alt+ArrowDown` | `duplicateRow`（Duplicate row） | 現在行を直下にデータ行（`td`）として複製 |

#### 列アライメントの内部モデル・CSP 安全描画・往復シリアライズ（AD-001, AD-002）

1. **内部モデルと DOM 描画（AD-001）:**
   - TipTap の `tableHeader` (`th`) および `tableCell` (`td`) ノード属性として `textAlign: 'left' | 'center' | 'right' | null`（既定 `null`）を保持する。
   - Webview の厳格 CSP（`style-src` に `'unsafe-inline'` 禁止 — §9）を遵守するため、DOM 要素にはインライン `style` 属性を出力せず、`data-align="left|center|right"`（または HTML 標準 `align` 属性）を付与し、`media/editor.css` の属性セレクタ（`td[data-align="center"], th[data-align="center"] { text-align: center; }` 等）によって Visual / Preview 両モードのセル配置を描画する。
2. **列単位の一貫性（AD-002）:**
   - Visual モードで列アライメントを変更した際、カーソルがある列の **全行（ヘッダ行および全データ行）の対象列セル** の `textAlign` 属性を一括更新する。
3. **GFM / HTML 双方向往復と Table Formatter 統合（AD-002）:**
   - **GFM パイプ表 (`tableFormat: 'gfm'`)**: mdast `table.align` 配列（`'left' | 'center' | 'right' | null`）と TipTap 各列の `textAlign` 属性を双方向マッピングする。シリアライズ時はデリミタ行を `:---`（left）、`:---:`（center）、`---:`（right）、`---`（null）として出力し、`src/utils/table-formatter.ts`（Aligned / Compact 両モード）でもデリミタ行のコロン記号を保持・整形する。
   - **HTML 表 (`tableFormat: 'html'`)**: パース時は `<th/td align="...">` または既存の `style="text-align: ..."` から `textAlign`（`left | center | right`）を抽出し、シリアライズ時は `<th align="center">` / `<td align="right">` 形式で永続化する（サニタイザ許可属性に `th`/`td` の `align` / `data-align` を含める — §9）。

#### 行・列の入れ替えおよび行複製の操作契約（AD-003）

1. **トランザクションと Undo/Redo:**
   - `moveRowUp`、`moveRowDown`、`moveColumnLeft`、`moveColumnRight`、`duplicateRow` はすべて 1 トランザクションとして実行し、Undo / Redo 1 段で復元可能とする。操作完了後は移動先または複製先の対応セルにキャレット/選択を追随させる。
2. **ヘッダ行（先頭行）の境界保護と端の no-op:**
   - 先頭行（index 0）での `moveRowUp`、最終行での `moveRowDown`、最左列での `moveColumnLeft`、最右列での `moveColumnRight` は安全に no-op とする。
   - データ行（index 1）を先頭行（index 0）と入れ替える場合（または先頭行を `moveRowDown` する場合）は、入れ替え後の先頭行（index 0）のセルを `tableHeader` (`th`)、2行目以降（index ≥ 1）のセルを `tableCell` (`td`) に自動正規化し、データ欠損防止と GFM シリアライズ整合を両立する。
3. **行複製 (`duplicateRow`):**
   - カーソルがある行のセル内容および `textAlign` 属性をそのままコピーし、現在行の直下にデータ行（`td`）として挿入する（ヘッダ行 index 0 で実行した場合も、直下にデータ行 `td` として同一内容・同一アライメントで複製挿入する）。

#### スマートペースト — TSV / HTML `<table>` の安全判定と Visual / Source 挿入契約（AD-005）

Excel / Google スプレッドシート / Web ページの表等からクリップボード経由でペーストした際、以下のガード条件と変換規則に従い自動的にテーブルとして挿入・展開する。

1. **発火ガード（誤変換防止）:**
   - コードブロック（`codeBlock` / Mermaid / PlantUML / Math フェンス）内やインラインコード内へのペースト、および Readonly / Preview 時はスマートペーストを行わず通常ペーストに委譲する。
   - **TSV 判定条件**: クリップボードの `text/plain` にタブ文字（`\t`）が含まれ、**2行以上**かつ**全有効行が2列以上（非空トークン間にタブ区切りが1個以上）**で構成され、各行の列数が概ね一致（または RFC 4180 TSV として2行×2列以上）する場合のみ TSV 表データと判定する。単一行のタブ混じりテキストや、行頭のみにタブがあるインデント付きソースコードは変換しない（RK-022）。
   - **HTML `<table>` 判定条件**: クリップボードの `text/html` に `<table>` 要素が含まれ、かつ有効な行・セル構造を持つ場合、サニタイズまたは DOM パースにより安全なセルテキスト（およびセル内改行 `<br />`、列アライメント `align` / `text-align`）のみを抽出する（`<script>` や `on*` 等の危険属性は除去 — §9）。
2. **モード別の挿入動作:**
   - **Visual (`markdown`) モード**: カーソルが表の外にある場合は、現在の `insertTableFormat`（既定 `'gfm'`）に従い新規テーブルノード（先頭行をヘッダ `th`、2行目以降を `td`）として挿入する。カーソルが既存の表セル内にある場合は、複数セルの TSV / HTML 表ペーストであれば新規表またはセル展開（カーソル位置への表置換/挿入、単一セルテキストなら通常テキスト挿入）として扱う。
   - **Source (`raw`) モード**: `<textarea id="raw-editor">` へのペースト時、上記 TSV 判定（または HTML `<table>` 抽出）に合致した場合、CSV/TSV 変換ユーティリティ（`src/utils/csv-converter.ts`）および `table-formatter.ts`（現在の `tablePipeAlignment` 設定: `'aligned' | 'compact'`）を通して GFM パイプ表テキストに変換し、カーソル位置（または選択範囲）へ挿入して Undo 履歴・Host 同期（`input` イベント）に乗せる。

#### ソースモードでの表編集・Tab 自動整列（AD-018）

Source モード（`<textarea id="raw-editor">`）において、カーソルが Markdown 表（パイプ文字 `|` を含む連続行）内にある場合、以下のキー操作および切替 UI による編集支援を提供する。

1. **Tab キー押下時の挙動:**
   - カーソル位置の前後の空行または非テーブル行までの範囲を「現在の表ブロック」として抽出・解析する。
   - 現在の `tablePipeAlignment` 設定に従って表ブロックを整形し、カーソル位置はセル内に維持（`direction: 'stay'`、空セルでは `| ` 直後）する。整形前後でテキストに変化がない場合はカーソル更新のみ行い、不要な `updateRaw` 送信を行わない。
     - `aligned`: 全列の最大表示文字幅（全角文字=2幅、半角文字=1幅）を算出し、全行のセルを固定長空白でパディングして垂直パイプラインを整列させる（デリミタ行の `:---`, `:---:`, `---:` アライメント記号も保持する）。
     - `compact`: パイプ文字 `|` の前後に最小1文字の半角スペースのみを配置し（`| cell | cell |`）、余剰空白を排除する。
2. **デフォルト設定のライブ反映:**
   - VS Code 設定 `md-wysiwyg-editor.table.pipeAlignment`（`scope: "resource"`、既定 `'aligned'`）の変更を `onDidChangeConfiguration` で検知し、当該ドキュメントのセッション上書きを解除したうえで開いている全 Webview へ `tablePipeAlignmentUpdated` postMessage を送信してライブ反映する。
3. **Source モード上部バー切替ボタンと `Alt+Shift+T` ショートカット（セッション内トグル）:**
   - Source (`raw`) モード上部バー（`#mode-toolbar`）に現在の方式表示兼クリック切替ボタン（`data-action="toggle-table-pipe-alignment"`、`Table: Aligned` / `Table: Compact`）を配置する（Source モード時のみ表示、Visual/Preview 時は非表示、Readonly 時は無効）。
   - Source モードにおいて `Alt+Shift+T`（Mac: `Option+Shift+T`、`event.code === 'KeyT'` 対応で macOS Option 記号入力でも動作、`event.repeat`・IME 変換中・Readonly・専用ポップオーバー `<input>`（`#find-widget`, `#link-input-bar`, `#image-popover`）内は除外）で `aligned` ⇄ `compact` をトグルする。
   - 上記ボタンおよび `Alt+Shift+T` による切替は **モード状態のトグルのみ** を行い、既存表テキストは即時再整形せず非 dirty とする（次回の `Tab` 押下やスマートペースト等から新方式が適用される）。
   - 切替の反映範囲は **現在のエディタ（セッション）内のみ**（`setTablePipeAlignment` に `persist: false` を送信し、VS Code 設定は書き換えない）。同一 URI に複数パネル（分割表示）が開かれている場合は送信元以外のパネルにも `tablePipeAlignmentUpdated` をブロードキャストし、新規に開く 2 枚目パネルの初期 HTML にもセッション状態を反映する。
   - Visual モード Table メニューからの切替（`persist !== false`）は `config.inspect('table.pipeAlignment')` で `workspaceFolderValue` / `workspaceValue` が設定済みなら該当スコープ（`WorkspaceFolder` / `Workspace`）を更新し、未設定時のみ `Global` を更新する。
4. **非テーブル行での挙動:**
   - 表以外の行で Tab / Shift+Tab を押下した場合は、通常のインデント（2スペース挿入または選択範囲のインデント/アウトデント）を実行する。

#### 表の表示スタイル・レイアウト契約（Visual / Preview 共通 — `default-preview-style-alignment` AD-006, AD-007）

1. **自然な横幅と ProseMirror 互換レイアウト:**
   - `#editor .ProseMirror table` の `width: 100%` 強制を廃止し、`display: table; width: auto; max-width: 100%; border-collapse: collapse; border-spacing: 0;` とする（UD-002）。
   - ProseMirror のセル選択ハイライト（`.selectedCell`）や右クリックコンテキストメニュー（`#table-context-menu`）のセル矩形計算・位置特定を壊さないよう `table { display: block }` は使用せず、大表の横スクロール（`overflow-x: auto`）は外側の `.tableWrapper` で処理する（RK-038）。
2. **セル内 `<p>` マージンリセットとコンパクトな余白・行間:**
   - TipTap が生成する `<th><p>` / `<td><p>` による上下間延びを解消するため、`th > p, td > p { margin: 0; }` にリセットする（HTML 表の複数段落セルのみ `th > p + p, td > p + p { margin-top: 0.4em; }`）。
   - セル（`th`, `td`）の余白・行間は `padding: 6px 13px`・`line-height: 1.45` に引き締める。
3. **ハイブリッド高視認グリッド線と強調ヘッダ（TC-013 `#hex` 禁止準拠）:**
   - 全セル（`th`, `td`）に縦横グリッド線 `border: 1px solid var(--md-wysiwyg-border-subtle)` を付与し、列・行境界を明確にする（UD-002）。
   - ヘッダ `th` には `font-weight: 600`、`background-color: var(--md-wysiwyg-table-header-bg)`、および一段濃い下線 `border-bottom: 2px solid var(--md-wysiwyg-border-strong)` を付与する。
   - トークン定義は Light / Dark / High Contrast 各テーマクラスで `rgba(...)` と `var(--vscode-*)`（High Contrast 時は `var(--vscode-contrastBorder)` 優先）のみを用い、`media/editor.css` に 16 進カラーリテラル（`#hex`）を含めない（§1, §9 / TC-013）。既存の列アライメント属性セレクタ（`data-align` / `align`）はそのまま維持する。

#### 正常系

1. 表の挿入、行/列の追加・削除・上下左右移動・行複製、列アライメント変更（左/中央/右/解除）、セル編集ができる（ツールバー Table メニュー、表セルの右クリックコンテキストメニュー、および表内キーボードショートカットから実行可能）
2. `tableFormat: 'html'` の表では、セル内に複数行テキスト、箇条書き、チェックボックスを入力できる（HTML リッチセルの既存仕様は変更しない）
3. `tableFormat: 'gfm'` の表では、セル内容はインラインマーク・プレーンテキストに制限する。**セル内改行**はソース上 `<br />`（または同等 hard break）として永続化し、Markdown 面では単一改行として表示・編集する。Raw の `<br />` を Markdown へ投影するときも単一改行とする（空行相当の多重改行は作らない）。リスト・複数段落などのブロック構造は不可
4. 保存後の `.md` は当該表の `tableFormat` に応じて GFM パイプ表（デリミタ行 `:---`, `:---:`, `---:`, `---` による列アライメント付き）または HTML `<table>`（`<th/td align="...">` 属性付き）として記録される。GFM 表セル内の改行はパイプ行内の `<br />`（または同等 hard break）として出力する。`tablePipeAlignment` 設定に基づき、固定長揃え（aligned）または最小空白（compact）でフォーマットされる
5. 既存 GFM パイプ表の読込 → `tableFormat: 'gfm'`（デリミタ行から各列の `textAlign` を復元）、既存 HTML `<table>` の読込 → `tableFormat: 'html'`（サニタイズ後、`align` 属性または `style="text-align:..."` から `textAlign` を復元）。属性欠落時は `gfmSource` / `html` 属性から推論する。GFM セル内の `<br />`（または同等）は単一改行として Document / Markdown 面へ復元する
   - **編集可能な表に変換するのは、行・セル・文字装飾（太字・斜体・取り消し線・コード・リンク）・改行・セル内リストと、列でそろった左右揃えだけでできた HTML `<table>` に限る。** それ以外の要素や属性（`rowspan` / `colspan`、`<caption>`、`<colgroup>`、`<thead>` / `<tbody>`、画像、`style` / `class` / `width` など）を含む表は、表として表示し、原文のまま保存する。Visual モードでは次の編集ができ、触った範囲の原文だけを書き換える
   - 原文保持の表の Visual 編集: 文字（装飾や入れ子の表の中を含む）を直接編集する。Enter は `<br>` を挿入し、空行は作らない。画像や未対応の要素は 1 つの部品として扱い、削除と、その要素の HTML の編集ができる。検索と置換の対象になる。タグが閉じていない表や空行で分断された表は表示だけにし、Source モードで編集する
   - 原文保持の表の行・列の操作（追加・削除・上下左右移動。Table メニュー、右クリックメニュー、`Alt+矢印`）は、結合セルを含めた格子を計算してから原文の該当箇所だけを書き換える。結合の途中に追加すると結合の幅が 1 つ広がり、削除すると 1 つ縮んで中身は残る。結合でつながった行や列はまとめて 1 つの塊として移動する。行は `<thead>` / `<tbody>` / `<tfoot>` の境目を越えない。移動先がない場合は項目を無効にして理由を表示する。行の複製、列アライメント、表の削除は使えない。セルが重なる表の行・列は Source モードで操作する
   - 原文のまま保存する表の表示には `style` 属性と `width` / `bgcolor` などの属性を反映する。スクリプトは動かさず、外部リソースを読み込む指定、画面に重ねて配置する指定、`class` は反映しない（ファイルには残る）
   - 空行で分断された表（最上位にあるもの）も、閉じタグまでをまとめて原文のまま保存する
6. **GFM→HTML** 変換は確認なしで即時実行する。**HTML→GFM** 変換は実行前に確認ダイアログを表示する（例: 「リスト・チェックボックス等はプレーンテキストに flatten されます。セル内改行は `<br />` として保持されます。続行しますか？」）。flatten はブロックリッチの除去を指し、セル内改行および列アライメント（`textAlign`）は上記契約に従い保持する。MVP に「今後表示しない」オプションは設けない
7. 行数が 100 を超える、または列数が 20 を超える場合、エディタ内にソフト上限警告を表示する（保存は拒否しない）
8. 表セル上で右クリックするとコンテキストメニューが表示され、選択した行列操作（追加・削除・移動・複製・列アライメント・表削除）が即座に対象セルに適用されてドキュメントが更新（dirty）される
9. Source モードで表編集中に Tab キーを押下すると、現在の `tablePipeAlignment`（`aligned` / `compact`）に応じて列アライメント記号を保ったまま表ブロック全体が自動整形され、カーソル位置はセル内に維持される。また `Alt+Shift+T` または上部バーボタンによりセッション内のみで方式をトグルできる
10. Excel / スプレッドシート等からコピーした複数行・複数列の TSV または HTML `<table>` を Visual / Source モードにペーストすると、自動的に Markdown テーブルとして挿入・整形される

#### 例外系

1. 外部 HTML 表またはクリップボード HTML `<table>` の読込・ペースト時、サニタイズ後に表示・変換する（RK-003）。インライン `style="text-align: ..."` はモデル属性 `textAlign` に正規化し、DOM 上は CSP 安全な `data-align` / `align` 属性で描画する（RK-023）
2. 手書き GFM 表と HTML 表が同一リポジトリに混在しうる（RK-006 — スタイルガイド推奨）
3. Readonly（§4）時、または Visual 以外のモード（Preview / Raw）では右クリックコンテキストメニューおよび表内移動ショートカットを発火させない（ツールバー項目も無効化）
4. 不正なパイプ構文（列数が不一致な行など）を含む表ブロックで Tab を押下した場合、またはスマートペースト・行列移動で不正な構造に遭遇した場合は、例外でクラッシュさせず、通常のペーストまたは no-op に安全にフォールバックする
5. 端の行/列での移動操作（先頭行での `moveRowUp`、最終行での `moveRowDown`、最左列での `moveColumnLeft`、最右列での `moveColumnRight`）はエラーを出さず no-op とする

#### 廃止（本機能以前の挙動）

- 既存 GFM パイプ表の **初回編集時による自動 HTML 変換** は廃止する。形式変更はメニュー明示操作のみ

### Non-Goals

- 表内数式・ピボット等の Excel 高度機能
- セル結合（`colspan` / `rowspan`）の WYSIWYG 編集・分割
- マウスドラッグ＆ドロップによる行・列の並び替え（メニュー・コンテキストメニュー・キーボードショートカットで提供）
- 右クリックメニュー内での GFM/HTML 変換（ツールバー Table メニューで提供）
- `insertTableFormat` のワークスペース / ユーザー設定への永続化（MVP）
- HTML→GFM 変換確認ダイアログの「今後表示しない」オプション（MVP）
- GFM セル内のリスト・複数段落などブロック構造、および連続 `<br />` による空行相当の保持（単一改行へ正規化）

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-016–024, TC-065（既存）。**要追記:** 挿入デフォルト GFM、HTML 挿入、HTML→GFM 確認付き変換・flatten、GFM→HTML 変換、メニュー行/列操作、ボタン色 / セッションデフォルト切替、Readonly 無効、GFM/HTML round-trip（`table-gfm-html-mode`）。**要追記（回帰）:** GFM セル内改行 ↔ Raw `<br />` 単一改行往復、連続 `<br />` の単一改行正規化（`gfm-table-linebreak-fix`）。**右クリックコンテキストメニュー:** TC-160–165（`table-context-menu`）
- [doc/test/testspec-table-format-and-editor-assist.md](../test/testspec-table-format-and-editor-assist.md) — `TC-TAB-001`–`019`, `TC-AST-001`–`009`（Aligned/Compact 表フォーマット・全角文字幅・`md-wysiwyg-editor.table.pipeAlignment` ライブ反映・Source モード上部バー/`Alt+Shift+T` セッション内トグル・スコープ付き永続化・マルチパネル同期・空セル `direction: 'stay'`・入力支援）
- [doc/test/testspec-table-rich-editing.md](../test/testspec-table-rich-editing.md) — 列アライメント（`left` \| `center` \| `right` \| `null`）の GFM/HTML 往復と CSP 安全描画、行/列移動と行複製（`moveRowUp` / `moveRowDown` / `duplicateRow` / `moveColumnLeft` / `moveColumnRight`）、Table メニュー・コンテキストメニュー・ショートカット統合、TSV / HTML `<table>` スマートペーストと誤変換防止ガード（`table-rich-editing`）
- [doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md) — `TC-DPSA-019`–`023`（表の自然な幅 `display: table; width: auto; max-width: 100%`・`.tableWrapper` 横スクロール・`th > p, td > p` マージンリセット・コンパクト余白 `6px 13px` / `1.45`・縦横グリッド線＋強調 `th` 下線/薄背景・`#hex` ゼロ TC-013 整合契約、`default-preview-style-alignment`）

---

## §4 Readonly モード（ファイル単位）

### 概要

ファイル単位で編集可否を切り替える（UD-005, AD-006）。**三点モードの Preview（読み取り専用描画）とは別概念**である。ファイル RO は Markdown / Raw の **全編集面をロック**する。状態はワークスペースに永続化する。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `toggleReadonlyCommand` | コマンド実行 | はい | — | — | `Toggle Readonly Mode` |
| `targetUri` | `vscode.Uri` | はい | — | — | キー: `readonly:<uri>` |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功（RO ON） | Markdown / Raw とも編集不可、バッジ表示（`panel.title` に ` (Readonly)` サフィックスを 1 回のみ付与） | Webview `editable: false`（全編集面）。既に付与済みなら重複付与しない |
| 成功（RO OFF） | 編集可（現在モードに応じる）、`panel.title` から ` (Readonly)` サフィックスを確実に除去 | ON/OFF 繰り返しによる多重付与や解除漏れを防止（AD-006）。Preview モード自体は常に非編集 |
| 未オープン URI | 次回オープン時に状態復元 | workspaceState |

### Preconditions

- 対象 `.md` が Custom Editor で開かれている、または URI が有効であること

### Behavior

#### 正常系

1. コマンド実行で当該ファイルの RO 状態がトグルされる
2. RO 状態は `workspaceState` に `readonly:<uri>` として保存される
3. RO 中は **Markdown モードの WYSIWYG（書式ツールバー・タスクチェックボックス含む）・表編集・画像 paste** および **Raw モードのソース編集**が無効化される
4. RO 中も三点の Preview 描画・Mermaid 描画・**Marp Preview（§6）** 等の閲覧系機能は利用できる
5. RO 中でも三点モードの切替自体は可能（表示面の変更のみ。編集は不可のまま）
6. 再オープン時に RO 状態が復元される
7. 書式ツールバーの RO / Preview / Raw ガードは §2 Outputs に従い、本節に新例外を設けない（`gfm-format-toolbar`）

#### 例外系

1. ワークスペース未保存（Untitled Workspace）時は RO 状態をセッション内のみ保持し、VS Code 再起動後は復元しない
2. 保存済みワークスペースでは `workspaceState` キー `readonly:<uri>` により再起動後も RO 状態を復元する

### Non-Goals

- ワークスペース全体 RO（`mdEditor.workspaceReadonly` — Phase 2 / backlog）
- ファイル RO と三点 Preview モードの統合（別概念として維持）

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-025–030、および RO×Raw/モード切替 TC（後続）

---

## §5 Mermaid 描画

### 概要

` ```mermaid ` フェンスブロックをリアルタイムに図として描画する。編集はテキストのみ（UD-004, AD-007）。**Edit Rich Editor（`markdown`）** ではブロック内順は **図（`.mermaid-preview`）→ ソース（`.mermaid-source`）**（図の下にソース併記）。**Editor Preview（`preview`）** では `body[data-mode='preview'] .mermaid-source { display: none; }` によりソース領域を非表示とし、図のみを表示する（厳密 RO — §1）。フェンス内 YAML frontmatter / `%%{init:...}%%` は Mermaid ネイティブに委譲する（`preview-mode-quality` AD-003）— per-diagram の `theme` / `layout` はグローバル initialize より優先。グローバル見た目は **VS Code kind → Mermaid redux 系マップ**（`light`→`redux`、`dark`/`highContrast`→`redux-dark`）とし、classic `default`/`dark` マップおよび島ライト強制・全 kind `theme: 'default'` は **撤回**する（`mermaid-redux-elk-fidelity` / `fix-mermaid-edge-styles`）。**表示密度**はグローバル `themeVariables.fontSize: '16px'`（固定 px。VS Code 既定 Markdown Preview / Mermaid 既定相当。旧 `'12px'`／`'8px'`／`'10px'`／`'13px'` を置換 — `mermaid-default-preview-parity` / 継承 `mermaid-readable-viewport`）。**ラベルタイポ**は Mermaid default テーマに寄せ、`font-family: "trebuchet ms", verdana, arial, sans-serif`・**`line-height: 1`**（`line-height: 1 !important` で Mermaid `createText` 既定 `1.5` を上書きし、エディタ本文の `line-height: 1.6` を継承しない — `mermaid-label-metrics`）。flowchart ノード寸法は stock Mermaid に近い **hug→wrap**（グローバル `flowchart.wrappingWidth: 200`・`flowchart.padding: 2`。htmlLabels 既定 true のまま）。`themeVariables` に `var(--vscode-...)` は置かない。**密度の主手段は `themeVariables.fontSize`** であり、CSS `transform: scale(...)` / `zoom` を密度の代替にしない。CSP が SVG 内インライン `<style>` を無効化する前提で、`mermaid.render` **測定前**にも Host 同一 nonce の密度 CSS（ラベル `font-size: 16px`・同一 `font-family`・`line-height: 1 !important`）を効かせ、測定時と presentation 再注入後の食い違いを防ぐ。一方、**閲覧用ビューポート変換**（初期・再 render・テーマ切替後は **scale 1（自然サイズ）**・自動 contain なし・図が小さい軸は中央寄せ・はみ出しはスクロール・**Fit ボタン押下時のみ**枠内 contain・ズーム原点中央・ズームイン／アウト・パン／スクロール）は密度契約とは別であり、Editor Preview / Rich Editor の Mermaid NodeView で提供する（Default Preview への UI 埋め込み・別 Webview 化はしない）。図タイトル全文がクリップされないこと（表示層の viewBox / overflow / 余白調整。Document / serialize 非干渉）。per-diagram frontmatter / `%%{init}%%` による上書きは従来どおり可。Mermaid `render` 結果の presentation `<style>` を抽出し **Host 発行と同一 nonce** を付与して Webview に再注入する（セレクタは `.mermaid-preview` / 当該図スコープ）。静的 Host CSS エッジフォールバックは再注入が効く前提で **縮小または撤廃**する。`style-src` に `'unsafe-inline'` は追加しない（§9）。`@mermaid-js/layout-elk` を登録し、図が `layout: elk`（等）を要求したときのみ ELK を用いる（グローバル強制なし・遅延ロード）。HIP sanitize・`securityLevel: 'strict'`・DOMPurify・**`HTML_INTEGRATION_POINTS: { foreignobject: true }`** は不変（§9）。Mermaid Chart 拡張依存・ピクセル完全一致は Out。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `mermaidSource` | `string` | はい | 0 文字 | — | フェンス内**全文**（YAML frontmatter / `%%{init:...}%%` 含む。Webview は strip しない — AD-003）。`config.layout: elk` 等はネイティブ委譲 |
| `debounceMs` | 数値 | いいえ | — | — | 目安 300 ms。テーマ切替再描画・ビューポート scale 1 リセット／Fit トリガにも適用 |
| `editorMode` | `"preview" \| "markdown" \| "raw"` | はい | — | — | Markdown はソース表示、Preview はソース非表示（RO — §1）。ビューポート UX は `preview` / `markdown` の Mermaid NodeView のみ |
| `themeUpdated` | postMessage | 任意 | — | — | §1 `{ kind: 'light' \| 'dark' \| 'highContrast' }` |
| `themeVariables.fontSize` | `string`（固定 px） | はい（グローバル既定） | — | — | プロジェクト既定 **`'16px'`**（表示密度。旧 `'12px'`／`'8px'`／`'10px'`／`'13px'` を置換）。`var(--vscode-...)` 禁止。per-diagram frontmatter / `%%{init}%%` で上書き可 |
| `flowchart.wrappingWidth` / `padding` | 数値 | はい（グローバル既定） | — | — | **`wrappingWidth: 200`**・**`padding: 2`**（文字と枠線の間隔を stock 15 より詰める。明示渡しも可） |
| ビューポート操作 | UI（ローカル DOM） | 描画成功時 | — | — | Zoom in / Zoom out / Fit（キーボード到達可・`aria-label`）。パン／ドラッグ・縦横スクロール。セッション永続なし（MVP） |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功 | ブロック内に SVG/図表示＋ソース表示（Markdown）／図のみ表示（Preview）＋ビューポート | ソースは Document に保持。Markdown では `.mermaid-source` を表示（図の下）、Preview では `.mermaid-source` を非表示（`display: none`）。presentation CSS は Host 同一 nonce 再注入後に効く。グローバル密度は `fontSize: '16px'`（図単位上書きがなければ）。ラベルは Mermaid default 相当の `font-family`・`line-height: 1`（`line-height: 1 !important`）。タイトル全文可視。初期・再 render・テーマ切替後は scale 1（自然サイズ・自動 contain なし）；図がビューポートより小さい軸は中央寄せ；はみ出しはスクロール。Fit 押下時のみ枠内 contain |
| 構文エラー | ブロック内にエラーメッセージ | ソースは Document に保持。Markdown ではソース表示のまま error、Preview ではソース非表示のまま preview 領域に `.mermaid-error`。ビューポート UI は隠すか無効化。Output に記録（AD-015） |
| ELK 登録・ロード失敗 | 当該図のみエラー表示 | Webview 全体は止めない（既存 try-catch 隔離）。Output に記録可 |
| レンダリングタイムアウト | エラー表示 | RK-004 |

### Preconditions

- Webview 内で Mermaid レンダラがロード済みであること
- `layout: elk`（等）を要求する図を描画する前に、`@mermaid-js/layout-elk` のローダ登録が完了していること（遅延ロード可）

### Behavior

#### 正常系

1. Mermaid コードブロック内のテキスト変更を debounce（目安 300 ms）後に再描画する
2. 保存内容は ```mermaid フェンスとして .md に残る
3. RO 中も描画は更新される（ソース変更は不可）
4. **ソース表示制御**: 既存 Mermaid NodeView DOM を維持し、Markdown モードではブロック内順は **図（`.mermaid-preview`）→ ソース（`.mermaid-source`）**（図下にソース併記）。Preview モードでは `body[data-mode='preview'] .mermaid-source { display: none; }` によりソース領域を非表示とし、図（またはエラー表示）のみを描画する。構文エラーは `.mermaid-error` に `--vscode-errorForeground` / `--vscode-inputValidation-errorBackground` で表示（`preview-mode-quality` AD-007）。`securityLevel: 'strict'`・DOMPurify SVG サニタイズは不変（下記 10 および §9）
5. **モード別編集可否**: **Preview** — 図のみ表示（ソース非表示）、厳密 RO（編集イベントを Document へ送らない）。**Markdown** — 図＋ソース表示、ソース編集可（ファイル RO 時は不可 — §4）。**Raw** — フェンスはテキストとして編集（NodeView 島は Markdown / Preview 面の契約）
6. **フェンス全文レンダリング**（`preview-mode-quality` AD-003 / `mermaid-redux-elk-fidelity` AD-013）: `mermaid.render(id, source)` にはフェンス内 **全文**を渡す。YAML frontmatter および `%%{init:...}%%` による per-diagram 設定（`theme`・`layout` 含む）は Mermaid ネイティブに委譲し、Webview 側で frontmatter を strip しない。per-diagram 設定はグローバル `mermaid.initialize` より優先（Mermaid v11 仕様）
7. **グローバルテーマ（redux kind マップ）**（`mermaid-redux-elk-fidelity` / `mermaid-theme-crash-fix` 継承）: `buildMermaidThemeConfig`（または同等）は VS Code kind を次のとおりマップする — `light` → Mermaid `theme: 'redux'`、`dark` / `highContrast` → Mermaid `theme: 'redux-dark'`（同等の redux 系が必要なら同系に限る）。いずれも `securityLevel: 'strict'`。classic `default`/`dark` マップおよび全 kind 強制 `theme: 'default'` は廃止。`themeVariables` への `var(--vscode-...)` 指定は再導入しない（`mermaid-theme-crash-fix`）。`highContrast` 専用パレット・Chart テーマピッカーは本タスク Out。

7a. **表示密度（グローバル `fontSize`）＋ ラベルタイポグラフィ＋ flowchart hug→wrap**（`mermaid-label-metrics` / 継承 `mermaid-default-preview-parity` / `mermaid-readable-viewport` / `mermaid-display-density`）: グローバル `mermaid.initialize` / `buildMermaidThemeConfig`（または同等）の `themeVariables` に **`fontSize: '16px'`** を含める（旧 `'12px'`／`'8px'`／`'10px'`／`'13px'` を置換。図テキストおよびノード寸法に効く固定 px。VS Code 既定 Markdown Preview / Mermaid 既定相当）。**ラベルの `font-family`** は Mermaid default テーマと同じ **`"trebuchet ms", verdana, arial, sans-serif`** とする。**ラベルの `line-height` は `1`**（Mermaid createText のインライン `1.5` を Host nonce／表示 CSS の `line-height: 1 !important` で上書きし、測定と描画を一致させる。§1 Preview 本文の `1.6` も非継承）。flowchart は **`wrappingWidth: 200`**・**`padding: 2`**（文字と枠線の間隔。stock 15 より詰める。ピクセル一致は Non-Goal）。htmlLabels 既定 true のまま。`useMaxWidth` は不要なら変更しない。**密度の主手段は `themeVariables.fontSize`（および Mermaid がそれに追随するノード寸法）**であり、`.mermaid-preview` 等への CSS `transform: scale(...)` / `zoom` による見た目縮小を **密度の代替にしてはならない**。CSP 下では `mermaid.render` **前**に Host 同一 nonce CSS でラベル測定コンテキストへ **`font-size: 16px`・同一 `font-family`（`"trebuchet ms", verdana, arial, sans-serif`）・`line-height: 1 !important`** を適用し、測定と presentation 再注入後の描画が食い違わないようにする（`style-src` に `'unsafe-inline'` を追加しない）。閲覧用のビューポート変換（下記 7b / 7c）は本項とは別契約であり、ズーム後に 16px 描画の文字・ノードを拡大して読めることを目的とする。`themeVariables` に `var(--vscode-...)` は置かない（上記 7 と同一禁止）。per-diagram YAML frontmatter / `%%{init}%%` による `themeVariables` / `fontSize` 上書きは Mermaid ネイティブ優先のまま許容（上記 6）。redux kind マップ・nonce 再注入・ELK オプトイン・strict / HIP は不変。

7b. **タイトル全文可視**（`mermaid-readable-viewport` AD-003）: 表示層で viewBox / overflow / 余白（padding）等を調整し、図タイトル（Mermaid が描画するタイトル文字列）が枠外クリップや欠落なく **全文可視**であること。タイトルが図コンテンツ左端より左にはみ出している場合は、表示層でタイトル位置を右へ揃え（title left ≥ diagram content left）、ズーム時の先頭文字欠けを防ぐ。Document / serialize / `docJson` / `markdownText` は変更しない。

7c. **ビューポート UX（自然サイズ／Fit／中央寄せ／ズーム／パン／スクロール）**（`mermaid-label-metrics` / 継承 `mermaid-default-preview-parity` AD-006–AD-008 / `mermaid-readable-viewport` AD-002 / AD-004–AD-007 / AD-010 / AD-011）: 適用範囲は **Editor Preview（`preview`）および Edit Rich Editor（`markdown`）内の Mermaid NodeView のみ**。Default Preview（`native-preview`）への UI 埋め込み・別 Webview 化はしない。

**既定表示（初期描画成功・再 render・テーマ切替後）:** ビューポートは **contain** する。図が枠より小さいときは **scale は 1 を超えてよい**（枠の短辺に接するまで拡大）。図が枠より大きいときは縮小して収める。縦横比が枠と違うときは、接しない軸は中央寄せし、四辺同時の一致は求めない。はみ出し時のスクロールはズーム後に使う。

**Fit ボタン:** ユーザーが Fit を押したときだけ、従来どおり全体が枠内に収まる（contain / fit-to-viewport）。Fit の結果、図がビューポートより小さい軸があるときはその軸で中央寄せする。パン後の手動オフセットはユーザー操作として許容し、**次の Fit で上記中央寄せに戻す**（再 render／テーマ切替は Fit ではなく **scale 1** に戻す）。

虫眼鏡または同等 UI で **ズームイン／アウト**を提供する。ズームのピボット／`transform-origin`（または同等）は **ビューポート中央**とする。ユーザー操作による拡大縮小は **CSS transform（または同等のビューポート変換）**でよい（密度契約 7a とは別）。枠内 **ドラッグ（またはクリック操作）によるパン**と、必要時の **縦横スクロールバー**を提供する。図ソース変更・再 render（debounce 後）およびテーマ切替一括再描画では当該ブロックのビューポートを **scale 1（自然サイズ）に戻す**（中央寄せ含む。自動 contain はしない）。ビューポート状態のセッション永続・設定保存は不要（MVP）。実装方針の既定は **ネイティブ CSS（overflow + transform）＋軽量自前ハンドラ**（重い pan-zoom ライブラリは初期採用しない）。ズーム操作は **キーボード到達可能なコントロール**とし、`aria-label`（例: Zoom in / Zoom out / Fit）を付ける。コントラストは `--vscode-*` に合わせる。ピンチ必須・高度なスクリーンリーダー図読解は Out。ズーム／パンは **閲覧操作のみ**であり Document 編集イベントを送らない（Preview 厳密 RO 維持）。ズーム UI は Webview 内ローカル DOM／既存 NodeView スコープに閉じ、信頼できない CSS／HTML の新規素通し経路を作らない（AD-008 セキュリティ不変）。中央寄せ実装がタイトル全文可視（7b）を悪化させないこと（受け入れで自然サイズ＋Fit＋ズーム＋タイトルを確認）。

8. **初期化・テーマ切替・ELK 登録の隔離**（`mermaid-theme-crash-fix` / `mermaid-redux-elk-fidelity` AD-012）: `mermaid.initialize`、テーマ更新、および ELK ローダ登録処理は `try-catch` で隔離し、Mermaid / layout-elk 内部エラーが Webview 全体のメッセージングや描画を停止させないようにする。

9. **テーマ切替再描画**（`preview-mode-quality` AD-005 / `mermaid-redux-elk-fidelity`）: §1 `themeUpdated` 受信時、Webview は redux kind マップに従い `mermaid.initialize(...)` を更新し、表示中の全 Mermaid NodeView を debounce 後に再 render する。再 render 後は当該ブロックのビューポートを **scale 1（自然サイズ）に戻す**（上記 7c・自動 contain はしない）。本処理も上記「隔離」に従う。

10. **Mermaid SVG sanitize**（`fix-mermaid-dark-visibility` / `mermaid-contrast-readable` P0）: NodeView の `.mermaid-preview` へ注入する前に DOMPurify でサニタイズする。**`foreignObject` シェルだけでなく、その内部のラベル用 HTML（例: `div` / `span` / テキスト）を保持する**。そのため DOMPurify に **`HTML_INTEGRATION_POINTS: { foreignobject: true }`**（または同等）を必須とする。`ADD_TAGS: ['foreignObject']` のみでは子 HTML が除去され空シェルになり得るため不十分。可読性に必要な style / presentation は XSS 面を広げない範囲で最小限許可してよい（AD-002）。`<script>` / `on*` 等の危険要素は除去し続ける（§9）。`securityLevel: 'strict'` は不変。

11. **CSP 下 presentation CSS（nonce 再注入優先）**（`mermaid-redux-elk-fidelity` AD-002 / AD-003）: Mermaid が SVG 内に埋め込む presentation CSS は Custom Editor Webview の CSP（`style-src` に `'unsafe-inline'` なし）により無効化され得る。**優先手段:** Mermaid `render` 結果に含まれる presentation `<style>` を抽出し、**Host が発行する同一 nonce** を付与して Webview に再注入する（セレクタは `.mermaid-preview` / 当該図スコープに閉じる）。ユーザー入力や Mermaid ソース由来の任意 CSS 文字列を素通ししない。DOMPurify / 既存サニタイズ契約と衝突する場合は **style 本文の危険構文を落としたうえで** nonce 付き再注入を優先し、不足分のみ最小フォールバックで補う。`fix-mermaid-edge-styles` 由来の静的 Host CSS（`stroke: var(--vscode-foreground)` 等）は再注入が効く前提で **縮小または撤廃**する。残す場合は「本物 CSS 欠落時の安全網」に限定し、redux 配色を上書きして見た目を壊さないこと。**島ライト強制 CSS は撤廃**済み。`#editor` や広い Preview 面の背景は変更しない。`style-src` への `'unsafe-inline'` 追加および CSP の意図的緩和は行わない（§9）。

12. **ELK レイアウト（登録・オプトイン・遅延ロード）**（`mermaid-redux-elk-fidelity` AD-005–AD-007）: オープンな `@mermaid-js/layout-elk` を依存追加し、Webview 起動時または初回 ELK 要求時に `mermaid.registerLayoutLoaders(...)` する。パッケージ（および ELK 本体）は **動的 import / コード分割**し、初期 Webview バンドルを不用意に肥大化させない。グローバル `mermaid.initialize` で全図に `layout: 'elk'` を **強制しない**。既定レイアウトは Mermaid オープン既定（dagre 系）のままとし、図が frontmatter / `%%{init}%%` 等で `layout: elk`（および互換の flowchart ELK 指定）を要求したときのみ ELK を用いる。登録・ロード失敗時は当該図単位のエラー表示＋既存 try-catch 隔離（Webview 全体は止めない）。未対応 diagram kind は既存レイアウトのまま（ELK 全 kind 同等品質は非保証）。

13. **表示層限定・受け入れ**（`mermaid-redux-elk-fidelity` AD-009 / AD-011 / `mermaid-readable-viewport` / `mermaid-default-preview-parity` / `mermaid-label-metrics`）: 変更は Mermaid 表示層（Webview / `media` バンドル / NodeView / テーマ・レイアウトヘルパー / Host `getHtml` nonce 経路 / ビューポート UI）に限定し、`docJson` / `markdownText` / serialize / dirty / Host 画像 rewrite / Marp / 三点モード同期に触れない。**受け入れ条件:** (a) kind→`redux`/`redux-dark` マップ、(b) nonce 再注入（または同等）で presentation が CSP 下で効き、flowchart エッジが黒塗りブロブにならず stroke が可視、(c) `layout: elk` 指定図で ELK ローダ登録後に描画成功、(d) グローバル強制 ELK なし、(e) HIP / `securityLevel: 'strict'` / ソース併記 / Preview RO / `'unsafe-inline'` なし回帰、(f) グローバル `themeVariables.fontSize` が **`'16px'`**（測定用 Host nonce CSS も `font-size: 16px`・同一 `font-family`・`line-height: 1 !important`・`var(--vscode-...)` なし・CSS scale を密度の主手段にしない）、(f2) ラベル `font-family` が Mermaid default 相当（`"trebuchet ms", verdana, arial, sans-serif`）かつ `line-height: 1`（`line-height: 1 !important` で `1.5` 上書き・エディタ `1.6` 非継承）、(g) タイトル全文可視、(h) 初期表示・再 render・テーマ切替後は **scale 1（自然サイズ）**・**自動 contain なし**、(i) 図がビューポートより小さい軸は中央寄せ；はみ出すときは縮小せずスクロール、(i2) **Fit ボタン押下時のみ**枠内 contain（従来どおり）、(j) ズーム原点はビューポート中央、(k) ズームイン後に 16px 図が読める、(l) パン／スクロールで枠外細部に到達（パン後ずれは次の Fit で中央に戻る）、(m) 再 render／テーマ切替時は scale 1 に戻す（自動 re-fit しない）、(n) ズーム UI のキーボード到達と `aria-label`、(o) Default Preview 非対象。構文エラーは既存 `.mermaid-error` 契約を維持。Chart 拡張依存・Chart 専用アイコンパック一式・ピクセル完全一致は Out。

#### 例外系

1. 悪意ある入力はサニタイズし、スクリプト実行を行わない（RK-003）
2. Mermaid / `@mermaid-js/layout-elk` パッケージ更新による見た目変化・SVG クラス名・API 変更は許容（RK-007 — lockfile 固定推奨）。sanitize allowlist が再び不足し得る（`mermaid-contrast-readable` RK-005 / `fix-mermaid-edge-styles` RK-003 / `mermaid-redux-elk-fidelity` RK-005）。タイトル・ラベル欠落が再発し得る（`mermaid-readable-viewport` RK-006 — HIP / nonce 回帰維持）
3. frontmatter 内 `config.theme` / `config.layout` / `themeVariables`（`fontSize` 含む）がグローバル kind マップ・既定レイアウト・既定密度と異なる場合、当該図のみ意図的に別配色・別レイアウト・別密度となる（Mermaid 仕様 — `preview-mode-quality` RK-004 / `mermaid-redux-elk-fidelity` AD-013 / `mermaid-readable-viewport`）。ダーク面＋明示 `theme: default` 等のコントラスト差はユーザー意図として許容
4. 文書内 Mermaid ブロックが多数ある場合、テーマ切替の一括再描画で短時間 CPU 負荷が上がり得る（debounce + 表示中 NodeView のみ — RK-004 系 / `preview-mode-quality` RK-002）。巨大 SVG＋高ズームで Webview CPU／メモリ負荷が上がり得る（`mermaid-readable-viewport` RK-003 — 図単位状態に閉じる）
5. Mermaid テーマ／レイアウト／表示密度／ビューポートのマッピングは VS Code ネイティブ Markdown Preview・Mermaid Snap・Mermaid Chart とのピクセル一致を保証しない（`preview-mode-quality` RK-001 / `mermaid-snap-style-with-source` RK-002 / `mermaid-redux-elk-fidelity` / `mermaid-readable-viewport`）
6. sanitize でラベル HTML / presentation が欠落していれば黒塗り・不可読は残り得る（`mermaid-contrast-readable` RK-001 — P0 HIP 必須）。再注入と DOMPurify の相互作用で一部 presentation が落ちる／二重定義で競合し得る — 実装時に sanitize 前後を確認し、静的 Host CSS 安全網の要否を決める（`mermaid-redux-elk-fidelity` RK-002）。不足時は最小の属性／タグ許可を security レビュー付きで検討
7. Preview でソース表示により長いフェンスが画面を占有し得る（表示層のみ・許容 — `mermaid-snap-style-with-source` RK-004）
8. flowchart 以外（sequence / class 等）で CSP 由来の描画崩れや ELK 非対応が残る可能性。必須受け入れは flowchart 等 ELK 対応 kind での `layout: elk` 成功および presentation 再注入後のエッジ可視；他 kind は発見次第拡張（`fix-mermaid-edge-styles` RK-004 / `mermaid-redux-elk-fidelity` RK-004）
9. redux / redux-dark でも VS Code 面とのコントラスト不足が残る可能性。受け入れは「識別できる」— Chart／Snap ピクセル一致は非保証（`mermaid-redux-elk-fidelity` RK-003）
10. `@mermaid-js/layout-elk` / elkjs はバンドル肥大し得る。遅延ロードしても初回 ELK 図や VSIX 実サイズが増える（`mermaid-redux-elk-fidelity` RK-001）。グローバル強制 ELK は行わないため、何も書かない図は dagre 系既定のまま（RK-006 — README / 仕様で `layout: elk` を明示）
11. 16px＋hug→wrap＋自然サイズ（scale 1）で図がビューポートより大きくなり、狭いビューポートではスクロールが増え得る。全体把握は Fit ボタンで opt-in。自然サイズ既定＋Fit 任意を仕様・README で明示しないと「読めない／はみ出す」誤認が起き得る（`mermaid-label-metrics` / 継承 `mermaid-default-preview-parity` RK-001 / `mermaid-readable-viewport` RK-001）
12. Fit／ズーム transform の組み合わせでタイトル余白／viewBox 修正が再発し得る。中央寄せ実装がタイトルクリップを悪化させないこと。受け入れでタイトル＋ズーム＋自然サイズ＋Fit を見る（`mermaid-readable-viewport` RK-002 / `mermaid-default-preview-parity` AD-012 / `mermaid-label-metrics`）
13. Preview RO 面でドラッグパンがテキスト選択／スクロールと競合し得る。パン開始条件（例: 中ボタン／修飾キー／専用ハンドル）は実装時に確定する（`mermaid-readable-viewport` RK-004 / `mermaid-default-preview-parity` AD-014 — ⚠️ Spec Gaps）
14. 中央寄せとパン／ズーム状態の組み合わせで、Fit 以外の操作後に「中央からずれた」見え方が起き得る。契約上は次の Fit で中央に戻す。再 render／テーマ切替は scale 1（中央寄せ含む）に戻す（`mermaid-label-metrics` / 継承 `mermaid-default-preview-parity` RK-002 / AD-007）

### Non-Goals

- Mermaid ビジュアルダイアグラムエディタ（backlog）および図ソースの WYSIWYG 図形編集
- オフライン以外での外部レンダリング API 呼び出し
- VS Code ネイティブ Markdown Preview / Mermaid Snap / Mermaid Chart との配色・レイアウト **ピクセル完全一致**
- Mermaid Snap / 標準 Preview / Mermaid Chart の**ソースコード・API・アセット取り込み**および Chart 拡張依存・フォークパッケージ（観察のみ可 — オープンな `mermaid` + `@mermaid-js/layout-elk` に限定）
- Chart 専用アイコンパック一式・Chart ライブエディタ既定 ELK 寄せのグローバル強制・専用テーマピッカー UI
- **Default Preview（`native-preview`）への Mermaid ビューポート UI 埋め込み・別 Webview 化**
- グローバル `mermaid.initialize` による全図 `layout: 'elk'` 強制（オプトインのみ — §5 正常系 12）
- CSS `transform: scale(...)` / `zoom` 等を **表示密度の主手段**とすること（主手段は `themeVariables.fontSize: '16px'` — §5 正常系 7a）。※閲覧用ビューポート変換（7c）は本 Non-Goal の対象外
- 初期表示・再 render・テーマ切替後の **自動 contain（fit-to-viewport）**（既定は scale 1。Fit ボタン押下時のみ contain — §5 正常系 7c）
- CSP `style-src` への `'unsafe-inline'` 追加および CSP の意図的緩和（§9）
- 独自パレットの全面設計・`highContrast` 専用パレット（Out）
- `#editor` 等の広い面の背景色変更
- 三点モード / Marp / 画像 URI / serialize / dirty 契約の変更
- ユーザー向け密度スライダー／設定 UI（本タスク Out — 固定 `'16px'` のみ）
- ビューポート状態のセッション永続・設定保存（MVP Out）
- ピンチ必須・高度なスクリーンリーダー図読解

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-031–037、TC-130–132（Preview モードでは `.mermaid-source` 非表示・Markdown では図下ソース併記）、TC-152（Mermaid SVG `foreignObject` シェル保持 — 回帰維持）、TC-082（表示層が Document を変えない回帰）。frontmatter 描画・テーマ切替再描画（TC-013 拡張）・Preview コントラスト: 後続 TC（`preview-mode-quality`）
- [doc/test/mermaid/testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) — HIP 付き sanitize 回帰、kind→`redux`/`redux-dark` マップ、Host 同一 nonce presentation 再注入、`layout: elk` オプトイン／遅延ロード、グローバル強制 ELK なし、Visual 図下ソース併記・Preview `.mermaid-source` 非表示（厳密 RO）、`themeVariables.fontSize: '16px'`、ラベル `font-family: "trebuchet ms", verdana, arial, sans-serif`・`line-height: 1`（`line-height: 1 !important`、測定用 Host nonce CSS 同値）、タイトル全文可視、自然サイズ（scale 1）／Fit 押下時のみ contain／中央寄せ／ズーム／パン／スクロール／`aria-label`、Default Preview 非対象

### Spec Gaps

- ⚠️ パン開始条件（中ボタン／修飾キー／専用ハンドル等）の具体ジェスチャは実装時確定（`mermaid-readable-viewport` RK-004 / `mermaid-default-preview-parity` AD-014）。契約上は「枠内パン／ドラッグが可能」まで
- それ以外（`fontSize: '16px'`・ラベル `font-family` / `line-height: 1`・`flowchart.padding: 2`・測定 nonce 同値・タイトル可視・自然サイズ／Fit のみ contain／中央寄せ／ズーム原点中央／パン／スクロール・scale 1 リセット・a11y・Default Preview 非対象・密度≠ビューポート変換）は `mermaid-label-metrics` および Requirements Brief `mermaid-default-preview-parity` AD-001–AD-015 で確定

---

## §6 Marp プレビュー

### 概要

Marp 形式スライドのプレビューを提供する（UD-003, AD-008）。**二系統**で共存する:

1. **Marp Preview パネル** — サイドまたはパネル（`showMarpPreview` コマンド / `MarpPreviewManager`）。従来どおり独立 UI
2. **Preview モード内 Marp 描画** — §1 に従い、三点 **Preview** かつ `isMarpDocument(markdownText)` 時に同一 Custom Editor Webview の `#preview-marp-root` へ Host 生成 HTML を RO 注入

編集は Markdown / Raw 側のみ。Marp 描画パイプライン（`isMarpDocument` → `marp.render` → `sanitizeHtml` / `sanitizeCss`）は **Host 側で共用**し、Webview 内で Marp JS を実行しない。

**用語の区別（必須）:**

| 名称 | 節 | 意味 |
|------|-----|------|
| **三点 Preview** | §1 | Custom Editor 内の読み取り専用モード。非 Marp は TipTap RO、**Marp 検出時は `#preview-marp-root` にスライド RO 表示** |
| **Marp Preview パネル** | §6（本節） | Marp スライド用のサイド/パネル表示。**三点 Preview とは別 UI インスタンス**。自動更新・手動オープンは従来どおり |

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `documentContent` | `string` | はい | — | — | front matter + 本文（Document 正本 `markdownText`）。TipTap `docJson` は Marp 描画に使わない |
| `previewTrigger` | コマンド / 自動 / Preview 切入 | はい | — | — | ドキュメント変更・Preview モード切入で更新 |
| `isMarpDocument` | `(markdown: string) => boolean` | はい | — | — | 共有ユーティリティ。`src/commands/marp-preview.ts` から export または `src/utils/` へ移行 |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功（パネル） | スライド HTML プレビュー | テーマは front matter から |
| 成功（Preview 内） | `previewMarpHtml` で `#preview-marp-root` 更新 | §1 postMessage |
| パース失敗 | プレビュー内エラー表示 | Output に記録。Document は変更しない |
| 非 Marp 文書（パネル） | プレビュー内に「No Marp slides detected」ガイダンス表示 | Marp front matter / スライド区切り未検出時 |
| 非 Marp 文書（Preview 内） | §1 非 Marp 分岐 — TipTap RO へフォールバック | Marp コンテナ非表示 |

### Preconditions

- Marp 用 Webview / Panel が利用可能であること（Custom Editor 三点 Preview とは別インスタンスでも可）
- Custom Editor Preview 用 Webview は Host 生成 HTML のみ受け取る（`enableScripts: false` 相当の信頼境界 — Marp パネルと同等）
- Marp Preview パネル（`MarpPreviewManager`）は `enableScripts: false` を維持し、`localResourceRoots` を拡張 `media/` および対象 `.md` のワークスペースルート（ワークスペース外の単体 `.md` は親ディレクトリ）に限定すること（`getAllowedImageRoots` 共用。ルート外への拡大は禁止 — `RK-005`）。`untitled:` スキームの文書ではローカル画像ルートを混入させない
- `wrapPreviewHtml` の CSP は `default-src 'none'; style-src 'unsafe-inline'; img-src ${webview.cspSource} data: https:; font-src data: ${webview.cspSource}` とし、`img-src` への `${webview.cspSource}` 追加によるローカル画像描画と最小権限を両立する（`script-src` なし — `issue-31-test-review` AD-004）

### Behavior

#### 正常系

1. YAML front matter をパースし Marp テーマを適用する
2. 本文変更（Document 更新）に追随して **パネル** プレビューを更新する（`MarpPreviewManager` 自動更新継続）
3. `showMarpPreview` コマンド実行時は、`MarkdownEditorProvider` 管理下の開いている `MarkdownDocument` バッファ（`markdownText`）を優先参照して初回描画し、Custom Editor で未開の場合のみ `vscode.workspace.textDocuments` / `vscode.workspace.fs.readFile` を参照する（未保存編集中の最新内容を即時反映 — `issue-31-test-review` AD-006）
4. **Preview モード**かつ Marp 検出時: 同一 `markdownText` から Host で再描画し `previewMarpHtml` を送信。スライド UX は **縦スクロール一覧**（ページ送り UI なし）
5. ファイル RO / 三点いずれのモードでも Marp Preview **パネル**は表示できる
6. 三点 Preview と Marp Preview **パネル**は **共存**する。Preview 切入でパネルを自動オープンしない
7. Marp 出力 HTML 内の `<img src>` は Host が §9 と同規則で `asWebviewUri` rewrite する。その際 `vscode.Uri.file(localUri.fsPath)` によるスキーム破棄を行わず、対象ドキュメントの URI スキーム/authority（`file` / `vscode-remote`）を保持したまま `vscode.Uri.joinPath` 等で解決する（`issue-31-test-review` AD-005）。`untitled:` スキームの文書でも `MarkdownDocument` メモリバッファがあればスライド描画を行う（ローカル相対画像は未保存のため解決しない）
8. **`isMarpDocument()`** は Preview 切入時と `markdownText` 更新の両方で再評価する

#### 例外系

1. レンダリング失敗時も `.md` ソース / Document は変更しない
2. Marp スライドが検出されない文書では、**パネル**に **「No Marp slides detected」** とガイダンスを表示する
3. **`isMarpDocument()` 偽陽性**（YAML front matter + 本文 `---` 等）で非 Marp 文書が Preview 時に Marp 描画になるリスクあり（RK-013 — 既存検出ロール維持）

### Non-Goals

- Marp WYSIWYG 編集（backlog）
- スライド PDF / 画像エクスポート
- Preview 内 Marp のページ送り UI
- §6 Marp Preview パネルの廃止（Intent Out — パネル存続）
- Rich Editor（Markdown モード）での Marp スライド WYSIWYG 表示

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-038–042（パネル共存）、TC-124–142（Preview 内 Marp 分岐・`isMarpDocument` 共用・TC-077 更新）

### Spec Gaps

- なし（Preview 内 Marp 兼用・パネル共存・共用パイプラインは Requirements Brief `preview-rich-embed` AD-003–006 で確定）

---

## §7 画像貼付・リッチ画像編集

### 概要

クリップボードからの画像貼り付け、および OS（Finder / Explorer）やファイルツリーからの画像ファイル（png/jpg/gif/svg/webp）ドラッグ＆ドロップにより、設定 `md-wysiwyg-editor.image.saveDirectory`（既定 `'img'`）および `md-wysiwyg-editor.image.fileNameTemplate`（既定 `'image-${seq:4}'`）に従ってローカル保存し、**常にドキュメント相対パス**（例: `img/image-0001.ext`、`../../assets/img/foo.png` — `UD-002=A`）を挿入する（AD-009, AD-020, AD-030, AD-031, UD-007）。**保存時・表示時・HTML エクスポート時**は `file:` スキームで symlink 実パス検証を併用する。**表示時**の画像 URI 解決（`src/utils/image-uri-rewrite.ts`）は Extension Host が `allowedRoot`（ワークスペース内は最長一致 WorkspaceFolder ルート、単体ファイルは `.md` 親ディレクトリ、`untitled:` は拒否）の真の子孫に対する論理 URI/パス境界検証および `file:` 実パス境界検証（`resolveRealPathWithinRoot` + ホイスト済み `fs.realpathSync(allowedRoot)` + `hasAllowedDisplayImageExtension(realTarget)`、`ENOENT` ルートはモック互換維持）の上で行い、Webview には `asWebviewUri` 済み URL のみ渡す（`vscode-remote:` は論理検証のみ — §9, RK-043）。serialize / ディスク出力は **常にドキュメント相対パス**を維持する（`preview-rich-embed` / `image-rich-editing` AD-002 / `tier1-enhancements`）。
さらに、任意オプトインのリネームプロンプト（`md-wysiwyg-editor.image.promptForFilename`、既定 `false` — `UD-001=A`）を Extension Host 側 `showInputBox` で提供する。Visual モードで画像をクリック選択した際、**ドラッグリサイズハンドルおよびサイズプリセット（`25%` / `50%` / `75%` / `100%`）・配置切替（`left` \| `center` \| `right` \| `null`）・Alt テキスト編集**を備えたミニポップオーバー UI を提供し、`width` または `align` 指定時は決定的な HTML `<img src="..." alt="..." width="..." align="..." />`、ともに未指定（`null`）時は標準 Markdown `![alt](...)` で双方向往復（Round-trip）する。Preview モードクリック時および Visual モードの拡大アクション/ダブルクリック時には **Lightbox モーダル拡大表示**を提供する（`image-rich-editing` AD-001〜AD-005）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `clipboardOrDropImage` | `image/*` バイナリ / `FileList` | はい | 1 バイト | 実用上限未定（backlog） | クリップボード paste またはドラッグ＆ドロップ（`png` / `jpg`(`jpeg`) / `gif` / `svg` / `webp` — `image-rich-editing` AD-004）。複数ファイル同時ドロップ時は順次処理 |
| `md-wysiwyg-editor.image.saveDirectory` | `string`（`scope: "resource"`） | 任意 | 1 文字 | — | 既定 `'img'`。許可トークン: `${filename}`（拡張子除く `.md` ベース名、サニタイズ済み）、`${workspaceFolder}`（ワークスペース内文書のみ展開、単体ファイルは親ディレクトリへフォールバック）、`${year}` / `${month}` / `${day}`。絶対 OS パス（`C:\...`, `/etc/...`）・`..` による `allowedRoot` 逸脱・`\`・NUL・スキーム・`.git` セグメント・予約デバイス名は拒否し既定 `'img'` へフォールバック |
| `md-wysiwyg-editor.image.fileNameTemplate` | `string`（`scope: "resource"`） | 任意 | 1 文字 | 120 文字（展開後ベース名上限） | 既定 `'image-${seq:4}'`（既存 `image-0001.ext` 完全互換）。許可トークン: `${seq}` / `${seq:N}`（`N` は `1`〜`8` にクランプ、既定 `4`）、`${date}`（`YYYYMMDD`）、`${time}`（`HHmmss`）、`${timestamp}`（`YYYYMMDD-HHmmss`）、`${docname}`（サニタイズ済み `.md` 名）、`${name}`（D&D 元ファイル名ベース、paste 時は `'image'`）。拡張子はテンプレートで指定・偽装させず、常に MIME / 検証済み許可リストから付与 |
| `md-wysiwyg-editor.image.promptForFilename` | `boolean`（`scope: "resource"`） | 任意 | — | — | 既定 `false`（`UD-001=A`）。`true` 時のみ単一 paste / 単一 D&D で Host `vscode.window.showInputBox` を表示。複数ファイル同時 D&D では常にスキップしてテンプレート＋連番で保存 |
| `renameInput`（プロンプト有効時） | `string \| undefined` | 任意 | 1 UTF-16 文字 | 120 UTF-16 文字 | 初期値はテンプレート展開後の拡張子除くベース名。`/`、`\`、`..`、NUL、`<>:"\|?*`、制御文字、Windows 予約デバイス名（`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`、拡張子有無不問）、末尾 `.` / 空白、空文字を拒否。`undefined` / `Escape` はサイレント中断 |
| `sequenceNumber` | 整数 | 自動 | 1 | `10^8 - 1`（表示幅 `N ∈ [1, 8]`、超過桁は切り詰めない） | `${seq}` / `${seq:N}` のゼロ埋め連番（既定 4 桁）。`${seq}` 非含有テンプレートで同名衝突時は `-2`, `-3`, ... を自動付与して非上書き保証（UD-007） |
| `targetMdUri` | `vscode.Uri` | はい | — | — | `file` または `vscode-remote` スキームの保存済み `.md`。`vscode.Uri.joinPath` と `vscode.workspace.fs` でスキーム/authority を保全。`untitled:` は拒否（`issue-31-test-review` AD-005） |
| `imageSrc` / `originalSrc` | `string` | 任意 | — | — | Document / シリアライズ用の**ドキュメント相対パス**（例: `img/image-0001.png`、`../../assets/img/foo.png` または外部 `https:` URL — `UD-002=A`）。表示投影時および `imageInserted` メッセージでは Host（`postDisplayMessage` → `applyDisplayUriRewrite`）が `displaySrc`（`webview.asWebviewUri` 済み）と `relativePath`（ドキュメント相対）を分離保持し、Webview は `src: displaySrc`・`originalSrc: relativePath` として扱う。シリアライズ時は常に `originalSrc` を最優先し Webview URI を漏洩させない |
| `imageAlt` (`alt`) | `string \| null` | 任意 | 空文字可 | — | ミニポップオーバーのインライン入力欄から編集可能。`<img />` 出力時は空文字でも `alt=""` として保持、特殊文字は HTML エスケープ（`image-rich-editing` AD-002, AD-003） |
| `imageWidth` (`width`) | `string \| null` | 任意 | `32` (`32px`) / `'25%'` | 親コンテナ幅 / `'100%'` | ドラッグリサイズ時（px 整数値文字列、例: `'320'` または `'320px'`）またはプリセット選択時（`'25%'` \| `'50%'` \| `'75%'`）。`100% (Reset)` 選択時および初期値は `null`。CSP 厳守のため DOM ではインライン `style` を使わず HTML `width` 属性（および `data-width`）で描画する（`image-rich-editing` AD-001, AD-003, RK-025） |
| `imageAlign` (`align`) | `'left' \| 'center' \| 'right' \| null` | 任意 | — | — | 既定値 `null`。同一配置の再クリックで `null` にトグル解除。CSP 厳守のため DOM ではインライン `style` を使わず `data-align` / `align` 属性と `media/editor.css` のセレクタで描画する（`image-rich-editing` AD-001, AD-003） |
| `lightboxTrigger` | クリック / ダブルクリック / Zoom ボタン | 任意 | — | — | Preview モード（非 Marp・Marp とも）はシングルクリック、Visual モード（非 RO）はダブルクリックまたはミニポップオーバー Zoom ボタン（RO 時はクリック/ダブルクリック）で Lightbox を開く（`image-rich-editing` AD-005, RK-028） |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功（paste / D&D ドロップ） | 検証済み保存先（既定 `img/`）へテンプレート展開名で保存 + `imageInserted`（`relativePath` = ドキュメント相対、`displaySrc` = Host `asWebviewUri` 済み表示 URI）送信 + TipTap 挿入（`src: displaySrc`, `originalSrc: relativePath`）＋`epoch: updateEpoch` 付き `update` 送信 | 上書きなし（UD-007）。`${seq}` なし衝突時は `-2`, `-3`, ... 自動付与。HTML→GFM 変換後の同一セッションでも更新破棄されない（`issue-31-test-review` AD-004）。複数画像ドロップ時はプロンプトをスキップしファイルリスト順に順次採番・挿入（`UD-001=A`） |
| 成功（リネームプロンプト・キャンセル） | ファイル書込・画像ノード挿入なし、サイレント中断 | エラー通知・`dirty` 変更なし（`UD-001=A`） |
| 不正な `saveDirectory` / テンプレート値 | 例外・モーダル連発なしで既定 `'img'` / `'image-${seq:4}'` へフォールバックし `OutputChannel` に概要ログ記録 | `.vscode/settings.json` 由来の `..` 逸脱・絶対パス・`.git` 等を無害化（AD-030, RK-041） |
| symlink 逸脱（`file:` スキーム） | 画像保存（`handleImagePaste`）・表示投影（`image-uri-rewrite.ts`）・HTML エクスポート（`export-document.ts`）で拒否（保存時は通知 + Output、表示投影は rewrite せず、エクスポート時は該当 `<img>` 非埋め込み） | `resolveRealPathWithinRootAsync` / `resolveRealPathWithinRoot`（`src/utils/path-security.ts`）で `allowedRoot` 外への脱出・非画像拡張子への symlink・symlink 先上書きを防止（`image-uri-rewrite.ts` は `ENOENT` ルート/欠落ターゲットに対するモック互換を保持しつつ dangling symlink および親ディレクトリ symlink 逸脱を拒否 — AD-031, RK-043） |
| 成功（表示投影） | TipTap `image.src`（Markdown 由来・HTML `<img>` 由来とも）および Marp HTML `<img src>` が webview URI | Host rewrite。Document / serialize は常にドキュメント相対パス（例: `img/image-0001.ext`, `../../assets/img/foo.png`）のまま維持（Webview URI 漏洩厳禁 — RK-026, RK-042） |
| 成功（サイズ・配置・Alt 変更） | 1 トランザクションで TipTap `image` 属性更新、DOM（`width` / `data-align` / `align`）および Markdown/HTML シリアライズに反映 | Undo / Redo 1 段で復元可。`width` と `align` がともに `null` なら `![alt](src)`、いずれかが非 `null` なら `<img src="..." alt="..." width="..." align="..." />` で出力（`image-rich-editing` AD-002, AD-003） |
| 成功（Lightbox 表示・閉鎖） | `#image-lightbox` モーダルに解決済み `src` と `alt` キャプションを拡大表示。`Escape` / 背景クリック / `×` ボタンで閉鎖 | 閲覧専用操作。Document 更新や `dirty` 変更は一切行わない（`image-rich-editing` AD-005） |
| URI 解決不可 | broken image 表示 + Output debug ログ | ユーザー通知なし。`allowedRoot` 外・非 `https:` 絶対パス・ドットファイル・`.git`・予約名・二重エンコード逸脱は rewrite しない |
| 未保存新規 doc（paste / D&D） | 拒否、「Save document first」通知 | URI 未確定（`untitled:` scheme 等） |
| RO 中 / Preview モード中（編集・挿入） | paste・D&D 挿入・リサイズハンドル・ミニポップオーバー無効 | §4, §1。ただし Lightbox 拡大閲覧は Preview / RO でも利用可能（`image-rich-editing` AD-005） |
| FS 書込失敗 | 通知、挿入なし | 権限・ディスク容量 |
| 非画像 paste / 非画像ファイル D&D | 無視（通常 paste / 通常 D&D へ委譲）。ただし OS ファイルドロップ時の Webview 画面遷移は `preventDefault()` で確実に防止 | `image-rich-editing` AD-004, RK-027 |

### Preconditions

- 挿入・編集操作（paste、D&D、リサイズ、配置変更、Alt 編集）は編集モード（Visual / Source かつ非 RO）であること
- 対象 `.md` がディスク上の保存済みパス（`file` または `vscode-remote` スキーム）を持つこと（未保存新規 `untitled:` doc への paste / D&D は「Save document first」で拒否し、`getAllowedImageRoots` に無効 URI を混入させない — `issue-31-test-review` AD-005）
- 検証済み保存先ディレクトリ（既定 `img/`）が存在しない場合は `allowedRoot` 境界＋symlink 検証（`file:`）完了後に作成する

### Behavior

#### 正常系

1. **クリップボード貼付・ドラッグ＆ドロップ挿入・保存先/命名テンプレート（`image-rich-editing` AD-004 / `tier1-enhancements` AD-030, AD-031, `UD-001=A`, `UD-002=A`）:**
   - paste イベントまたは drop イベント（`dataTransfer.files`）で `image/*`（`png`, `jpg`/`jpeg`, `gif`, `svg`, `webp`）を検出する。
   - OS やファイルツリーからのファイルドロップ時は、`dragover` / `drop` イベントで `preventDefault()` を呼び出し、Webview 自体が画像ファイルへ画面遷移する事故を防止する（RK-027）。エディタ内の既存ノード移動やテキスト選択ドロップ等、ファイルを含まない通常の D&D は阻害しない。
   - **保存先ディレクトリ解決（`md-wysiwyg-editor.image.saveDirectory`）:** 既定 `'img'`。許可トークン（`${filename}`, `${workspaceFolder}`, `${year}`, `${month}`, `${day}`）を展開後、正規化して `allowedRoot` の真の子孫であることを検証する（絶対 OS パス・`..` ルート逸脱・`\`・NUL・スキーム・`.git`・予約デバイス名は拒否して `'img'` へフォールバック）。`${workspaceFolder}` はワークスペース内文書のみ展開し、単体ファイルは親ディレクトリへフォールバックする。
   - **命名テンプレート解決と非上書き保証（`md-wysiwyg-editor.image.fileNameTemplate`）:** 既定 `'image-${seq:4}'`（既存 `image-0001.ext` と完全互換）。許可トークン（`${seq}` / `${seq:N}`（`N` は `1..8` クランプ、既定 `4`）、`${date}`, `${time}`, `${timestamp}`, `${docname}`, `${name}`）を展開する。`${seq}` 連番計算（`getNextImageSequence`）ではテンプレートのリテラル部分の正規表現メタ文字（`$.+([` 等）を必ずエスケープし、バックトラックフリーな単一 `(\d+)` キャプチャで構成する（ReDoS / 無効 RegExp 回避）。`${seq}` を含まないテンプレートで同名衝突した場合は `-2`, `-3`, ... を自動付与し、既存画像・symlink 先を絶対に上書きしない（UD-007）。
   - **任意リネームプロンプト（`md-wysiwyg-editor.image.promptForFilename` — `UD-001=A`）:** 既定 `false`（テンプレート即時保存）。`true` の場合のみ、単一 paste / 単一 D&D で Extension Host の `vscode.window.showInputBox` を開く（複数ファイル同時 D&D は連続モーダル回避のため常にスキップ）。初期値は展開後ベース名、`validateInput` で禁止文字・パス区切り・`..`・NUL・予約デバイス名・制御文字・末尾 `.`/空白・120 文字超・空文字を拒否する。拡張子は入力値に依らず MIME / 検証済み許可リストから確定付与する。キャンセル（`undefined` / `Escape`）時は書込・挿入を行わず静かに中断する。
   - **リンク形式は常にドキュメント相対（`UD-002=A`）:** 保存先が `${workspaceFolder}/assets/img` かつ文書が `docs/guide/page.md` のような階層構造であっても、挿入する Markdown リンクは常にドキュメント相対（`../../assets/img/foo.png`）とする（ワークスペースルート相対 `/assets/...` モードは設けない）。
   - **URI スキーム保全と symlink 書込防御:** `vscode.Uri.joinPath` と `vscode.workspace.fs` でスキーム/authority（`file` / `vscode-remote`）を保全する。`scheme === 'file'` では書込・`createDirectory` 前に共通ヘルパー（`resolveRealPathWithinRoot`）で保存先ディレクトリ（未作成時は最寄りの既存親ディレクトリ）および `allowedRoot` の `fs.promises.realpath` を検証し、`allowedRoot` 外を指す symlink ディレクトリ配下への作成・書込および既存 symlink ターゲットへの上書きを拒否する。`scheme === 'vscode-remote'` では Node `fs.realpath` がリモート FS に適用できないため、論理 URI 境界検証＋`vscode.workspace.fs` のみを適用する（§9 / RK-043）。
   - **`imageInserted` `displaySrc` 契約:** Host の `handleImagePaste`（`markdown-editor-provider.ts:1714-1717`）は保存後に `this.postDisplayMessage(document, panel.webview, { type: 'imageInserted', relativePath })` を呼び、`applyDisplayUriRewrite`（`preview-projection.ts:39-43`）が `displaySrc: rewriteImageSrcForDisplay(message.relativePath, mdUri, webview)` を自動付与する。Webview（`media/editor.ts:6665-6676`）は `src: message.displaySrc || message.relativePath` と `originalSrc: message.relativePath` を画像ノードへ設定し、直後の `vscode.postMessage({ type: 'update', docJson, epoch })` に **現在の `epoch: updateEpoch` を必須付与**する（HTML→GFM 表変換後のセッションでも更新が Host に破棄されない — `issue-31-test-review` AD-004）。カスタム `saveDirectory` 運用時も、`relativePath` は常にドキュメント相対・`displaySrc` は `allowedRoot` 境界内の `asWebviewUri` 済み URI である契約を維持する。
2. **Host 側 URI Rewrite・`isSafeImagePath` 一般化・相対パス保護（AD-001, AD-002 / `issue-31-test-review` AD-005 / `tier1-enhancements` AD-030, AD-031）:**
   - **表示投影時（Host）:** `.md` の親ディレクトリ URI 基準（`vscode.Uri.joinPath` 等。`file://` 文字列ハードコード禁止）で実ファイル URI を組み立て、`isSafeImagePath` および `allowedRoot` 真の子孫境界検証（§9）を通過した場合のみ `webview.asWebviewUri` して TipTap `docJson` 内 `image.src`（標準 Markdown 画像および HTML `<img />` 由来の両方）および Marp 出力 HTML 内 `<img src>` を書き換える（`file:` / `vscode-remote:` 共通、`untitled:` 拒否）。
   - **`isSafeImagePath` の後方互換一般化:** `isSafeImagePath(_mdUri, imageRelativePath, options?: { allowedRootPath?: string; docDirPath?: string })` とし、`options` 省略時は従来どおり `img/` プレフィックス必須の後方互換モードで動作させる（既存 `TC-051` / `TC-126` / `TC-177` / `TC-I31-031` を非破壊維持）。`options` 指定時は `allowedRootPath` の真の子孫（ルート自身不可）であることを検証し、カスタム保存先（例: `assets/img/foo.png`, `../../assets/img/foo.png`）を安全に受理する。
   - **表示投影時の symlink 防御:** HTML エクスポート（`src/commands/export-document.ts`）および表示投影（`src/utils/image-uri-rewrite.ts`）はいずれも `resolveRealPathWithinRoot` に呼び出しスコープ単位でホイストした `realpath(allowedRoot)`（表示投影は `rewriteImageUrisInDocJson` / `rewriteImageUrisInHtml` ごとの `RealRootCache` による `fs.realpathSync(allowedRoot)` 1 回取得）を渡し、`hasAllowedDisplayImageExtension(resolved.realTarget)` を必須化している。表示投影の `isFileTargetSafeOnDisk` では `allowedRoot` の `realpathSync` が `ENOENT` の場合のみモックユニットテスト互換のため許可し（その他のエラーは fail-closed）、存在しない対象も `lstatSync` で dangling symlink を拒否したうえで最寄り既存親ディレクトリの `realpath` 境界（`isSameRealPath` / `isRealPathWithinRoot`）を検証する（`vscode-remote:` は非対象 — RK-043）。
   - **`docUpdated` / Preview 投影 / Marp 再描画**の各タイミングで画像 URI を再解決する。`docJson` に `'"image"'` を含まない場合は `rewriteImageUrisInDocJson` を高速スキップする（§22）。
   - **Markdown モード（Rich Editor）** も Host rewrite 済み `docJson` を投影する。paste / D&D 直後は上記 `imageInserted` により表示用 URI を即時投影しつつ `originalSrc` にはドキュメント相対パスを維持する。
   - **`https:` / `data:`** 画像は Webview が直接解決（CSP 既存どおり — 挙動変更なし）。
   - **シリアライズ時の相対パス復元（`cleanImageSrc` / `originalSrc` 契約）:** `src/serializers/markdown-serializer.ts:407-429` において、**`originalSrc`（非 `WEBVIEW_IMG_ORIGIN_RE`）が存在する場合は常に最優先で採用**する不変条件を維持し、カスタム `saveDirectory` 配下（`assets/...`, `../../shared/...` 等）の主経路とする。`originalSrc` 欠落時（HTML コピペ等）かつ `src` が `WEBVIEW_IMG_ORIGIN_RE` に一致する場合は、URL デコード後に `imgMatch`（`/(?:^|\/)(img\/[^?#]+)/` — `markdown-serializer.ts:420`）と `isSafeImagePath('file:///ws/doc.md', imgMatch[1])` を通過した `img/` 相対パスのみ復元し、デコード失敗または不一致時は `''` を返して（任意の Webview URL パス断片へフォールバックせず）OS 絶対パスおよび `vscode-webview://` / `vscode-webview-resource://` / `vscode-resource` / `vscode-cdn` URL のディスク `.md` / Source モード漏洩を防止する（RK-026, RK-042）。
3. **画像ノードモデルと CSP 安全描画（AD-001）:**
   - TipTap `image` ノード属性として `src`, `originalSrc`, `alt` (`string | null`), `title` (`string | null`), `width` (`string | null`), `align` (`'left' | 'center' | 'right' | null`) を保持する。
   - Webview の厳格 CSP（`style-src` に `'unsafe-inline'` 禁止 — §9）を遵守するため、DOM 上でインライン `style` 属性は一切出力しない。幅は HTML 標準の `<img width="...">` 属性（および `data-width`）、配置はラッパー要素または `<img>` の `data-align="left|center|right"` / `align` 属性と `media/editor.css` の属性セレクタで描画する（RK-025）。
4. **リサイズハンドル・サイズプリセット・配置・Alt 編集ミニポップオーバー UI（AD-003）:**
   - Visual（`markdown`）モードかつ非 Readonly 時に画像をクリック選択すると、選択枠、ドラッグリサイズハンドル、およびミニポップオーバーツールバーを表示する。
   - **ドラッグリサイズ:** ハンドルドラッグ中はアスペクト比を維持しつつ `<img width="...">` 属性の直接更新でプレビュー幅（最小 `32px`〜最大親コンテナ幅）を更新し、`pointerup` 時に 1 回の ProseMirror トランザクションとして `width` 属性を確定する（Undo / Redo 1 段で復元可能）。
   - **サイズプリセット:** `25%` / `50%` / `75%` / `100% (Reset)` ボタンを提供する。`100% (Reset)` 選択時は `width: null` にリセットする。
   - **配置切替:** `Align Left` (`left`) / `Align Center` (`center`) / `Align Right` (`right`) トグルボタンを提供する。現在と同じ配置を再クリックすると `align: null` に解除する。
   - **Alt テキスト編集:** ミニポップオーバー内の入力欄で `alt` 属性を編集し、`Enter` または適用ボタンで確定、`Escape` でキャンセルする。
   - **拡大表示（Zoom）ボタン:** クリックで Lightbox モーダルを起動する。
5. **Markdown `![alt](src)` ⇄ HTML `<img />` 決定的往復シリアライズ（AD-002）:**
   - `width` と `align` がともに `null`（未指定）の場合は、標準 Markdown 記法 `![alt](src)`（`title` がある場合は `![alt](src "title")`）として出力する。
   - `width` または `align` のいずれかが非 `null` の場合は、属性順序を `src` → `alt` → `title`（存在時）→ `width`（存在時）→ `align`（存在時）に固定した単一 HTML タグ `<img src="img/..." alt="..." width="..." align="..." />`（未指定の `title`/`width`/`align` は省略、`alt` は空文字でも `alt=""` として保持、属性値は HTML エスケープ）として決定的に出力する（§8）。
   - 読込（パース）時は標準 Markdown `![alt](src)` と HTML `<img ...>` タグ（ブロック HTML / インライン HTML）の双方から `src`, `alt`, `title`, `width`, `align`（既存の `style="width: ..."` がある場合は `width` 属性へ正規化抽出）を TipTap `image` ノードへ復元する。
6. **Lightbox 画像拡大モーダル表示（AD-005）:**
   - **Preview（`preview`）モード（非 Marp および Marp 内の画像）:** 画像（`<img>`）のシングルクリックで Lightbox モーダル（`#image-lightbox`）を起動する。
   - **Visual（`markdown`）モード:** シングルクリックは画像選択（ミニポップオーバー表示）とし、画像の **ダブルクリック** またはミニポップオーバーの **Zoom ボタン** で Lightbox モーダルを起動する（Readonly 時は Visual 面でもクリックまたはダブルクリックで Lightbox を起動し、編集 UI は表示しない — RK-028）。
   - **モーダル UI と閉鎖操作:** 画面全体を覆うオーバーレイ（`role="dialog"`, `aria-modal="true"`, `aria-label="Image Preview"`）に解決済み `src` を最大ビューポートサイズ（`max-width: 90vw; max-height: 85vh; object-fit: contain`）で表示し、下部に `alt` キャプションを表示する。背景クリック、閉じる（`×`）ボタンクリック、または `Escape` キー押下（Lightbox オープン中は最優先で消費）で閉じる。Lightbox 操作は Document や `dirty` 状態を変更しない。

#### 例外系

1. 未保存新規 `.md`（`untitled:` scheme 等）への paste または画像ファイル D&D は拒否し、**「Save document first」** を通知する
2. ファイル移動時のパス自動更新は行わない（UD-007）
3. 参照されなくなった画像（孤児）は削除しない（RK-005 — backlog）
4. HTML `<img />` に `onerror` / `onload` 等のイベントハンドラや `javascript:` URI が含まれる場合はサニタイザで除去する（§9）

### Non-Goals

- 画像ファイル自体のバイナリ編集（トリミング / 回転 / フィルタ / 色調補正 / 圧縮再エンコード）
- 外部 URL（S3 / Imgur 等）への自動アップロード
- 孤児画像の自動削除（backlog）
- **`allowedRoot` 外**のローカル画像パス解決およびワークスペースルート相対リンク（`/assets/...`）出力（`UD-002=A` により常にドキュメント相対）
- Webview 内での file パス解決（Host 経由のみ）

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-043–051、TC-124–129（画像 URI Host rewrite・serialize 相対パス・TC-060 系 regression）
- [doc/test/testspec-image-rich-editing.md](../test/testspec-image-rich-editing.md) — 画像サイズ変更（ドラッグリサイズ・プリセット `25%`/`50%`/`75%`/`100%`）・配置切替（`left`/`center`/`right`/`null`）・Alt 編集の CSP 安全描画と `![alt](src)` ⇄ `<img src="img/..." alt="..." width="..." align="..." />` 決定的往復シリアライズ（Webview URI 非漏洩）、画像ファイル D&D 挿入（`webp` 含む・遷移抑止・未保存/RO ガード）、Lightbox モーダル拡大表示（`image-rich-editing`）
- [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) — `saveDirectory` / `fileNameTemplate` / `promptForFilename`（`UD-001=A`）、ドキュメント相対リンク固定（`UD-002=A`）、`isSafeImagePath` 一般化・symlink 防御（`file:` vs `vscode-remote:` 非対称性）、`cleanImageSrc` / `originalSrc` / `imageInserted.displaySrc` 契約（`tier1-enhancements`）

---

## §8 シリアライズ・保存

### 概要

内部モデル（`MarkdownDocument`）とディスク `.md` の双方向変換。決定的出力で Git diff 可読性を確保する（AD-004, AD-013）。Raw モードからの反映も同一正本・同一保存経路を用いる（§1）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `internalDoc` | ドキュメントモデル | はい | — | — | §1–§7 の統合正本（`MarkdownDocument`） |
| `rawSourceEdit` | `string` | 任意 | — | — | Raw モードからのソース。パース成功時のみ Document へ反映 |
| `stringifyOptions`（`SerializeOptions`） | 設定オブジェクト | はい | — | — | 下記 6 項目（既存 `table.pipeAlignment` + #8 新規 5 項目）。行長・インデント・空行規則を固定し、`resolveSerializeOptions` 純粋ヘルパーで許可リスト正規化（AD-029） |
| `md-wysiwyg-editor.format.bullet` | `'-' \| '*' \| '+'`（`scope: "resource"`） | 任意 | — | — | 既定 `'-'`（既存互換）。箇条書きマーカー |
| `md-wysiwyg-editor.format.emphasis` | `'*' \| '_'`（`scope: "resource"`） | 任意 | — | — | 既定 `'*'`（既存互換）。斜体マーカー |
| `md-wysiwyg-editor.format.strong` | `'**' \| '__'`（`scope: "resource"`） | 任意 | — | — | 既定 `'**'`（既存互換）。Settings UI の可読性を優先し、`mdast-util-to-markdown` 渡し時に `'*' \| '_'` へ変換 |
| `md-wysiwyg-editor.format.rule` | `'-' \| '*' \| '_'`（`scope: "resource"`） | 任意 | — | — | 既定 `'-'`（出力 `---` / `***` / `___`）。水平線マーカー |
| `md-wysiwyg-editor.format.listItemIndent` | `'one' \| 'tab' \| 'mixed'`（`scope: "resource"`） | 任意 | — | — | 既定 `'one'`（既存互換）。リスト項目インデント |
| `isRawParseFailed` | `boolean` | 自動 | — | — | true の間は save 拒否 |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功 | 決定的な UTF-8 Markdown 文字列、ディスク更新、`dirty` 解除 | round-trip 可能が望ましい。全 `SerializeOptions` 既定値は既存出力とバイト完全互換 |
| `md-wysiwyg-editor.format.*` 設定変更 | `onDidChangeConfiguration` で `_savedSerializedMarkdownText` と `_lastSerializedCache` を無効化し、次回編集・シリアライズから新記法を適用 | **設定変更単独では `_markdownText` / `_isDirty` を変更しない**（予期せぬ dirty タブ・Git 差分防止 — AD-029） |
| 不正な `md-wysiwyg-editor.format.*` 設定値（`.vscode/settings.json` 等） | 例外・モーダル通知なしで各既定値へ静かにフォールバック | `resolveSerializeOptions` の許可リスト正規化（AD-029, RK-041） |
| 変換失敗（stringify） | エラー、保存中断、`dirty` 維持 | Output に概要（全文は出さない） |
| Raw パース失敗中 | **save ブロック**、Document 未更新 | §1 例外系 2。通知 + Output |

### Preconditions

- normalize パスは保存前の単一経路に集約されること（AD-013）
- `isRawParseFailed === false` であること（失敗中は save 不可）

### Behavior

#### 正常系

1. オープン時: `.md` → parse → `MarkdownDocument`
2. Markdown モード編集: TipTap モデル → Document 更新（`MarkdownDocument.updateDoc` は変更前モデル `previous` を同一 `SerializeOptions` でシリアライズした文字列と新規 `serialized` を比較して実質差分を判定し、一致時は `_doc` のみ更新して `_markdownText` / `_isDirty` / `_editStack` を不変とし、無断フォーマット書き換えや誤 `dirty` 化を防ぐ — §1 / AD-021） →（必要時）Raw 面へ投影
3. Raw モード編集: ソース文字列 → パース成功時のみ Document 更新 → Markdown / Preview 面へ投影
4. 保存時: Document → stringify（固定オプション）→ `.md`
5. HTML 表・許可 HTML は raw HTML ノードまたは同等手段で保持する
6. 同一内容に対し、連続保存で byte-identical 出力を目指す（アーキテクチャ AD-013）
7. **モード切替だけでは本節の保存処理を起動しない**（§1）。**Default Preview** はモード切替ではないが、Document が dirty のときは次項のゲートで本節の save 経路を経由する
8. **Default Preview dirty ゲート（§1 / §10）:** Document が dirty のときのみ Host が `showWarningMessage`（文言: `Document has unsaved changes. Save before opening the Markdown Preview?`。**Save** / **Cancel** 二択。「Don't Save で開く」は提供しない。文言に `to the side` を含めない）。Cancel またはダイアログ閉じはプレビュー非オープン。Save 選択時は既存 Custom Editor save（`MarkdownDocument` / provider）を待ち、**成功時のみ** `markdown.showPreview`（同一グループ補償 — §10）を実行する。save 失敗（本節の stringify 失敗・Raw パース失敗ブロック含む）時は ErrorMessage + Output（`MD WYSIWYG Editor`）、プレビュー非オープン。clean 時はダイアログなしで即開く。**`showPreviewToSide` へのフォールバックはしない**
9. **画像参照とリッチ画像属性の決定的往復（§7 / `image-rich-editing` AD-002 / `issue-31-test-review` AD-004 / `tier1-enhancements` AD-030）:**
   - serialize / ディスク出力の `src` は **常にドキュメント相対パス**（例: `img/image-0001.png`、`../../assets/img/foo.png` または外部 `https:` URL — `UD-002=A`）。`imageInserted` による即時挿入でも `originalSrc`（ドキュメント相対パス）と `displaySrc`（表示用 URI）を分離し、`epoch: updateEpoch` 付き `update` で `MarkdownDocument` へ反映する。Host の `asWebviewUri` rewrite は表示投影のみで Document 正本を変更せず、`vscode-webview-resource:` 等の Webview URI は絶対に出力しない（§7 / §9 / RK-026, RK-042）。
   - **`cleanImageSrc` / `originalSrc` 不変条件（`markdown-serializer.ts:407-429`）:** `originalSrc`（非 `WEBVIEW_IMG_ORIGIN_RE`）が存在する場合は常に最優先で採用し、カスタム `saveDirectory` パスを無劣化保持する。`originalSrc` 欠落時（HTML コピペ等）かつ `src` が `WEBVIEW_IMG_ORIGIN_RE` に一致する場合は、URL デコード後に `imgMatch`（`img/` 限定 — `markdown-serializer.ts:420`）と `isSafeImagePath('file:///ws/doc.md', imgMatch[1])` を通過した場合のみ復元し、それ以外は `''` を返して OS 絶対パス・Webview URI の漏洩を防止する。
   - `width` と `align` がともに `null`（未指定 / 100% リセット）の場合は、標準 Markdown `![alt](src)`（`title` 存在時は `![alt](src "title")`）として出力する。
   - `width` または `align` のいずれかが非 `null` の場合は、属性順序を `src` → `alt` → `title`（存在時）→ `width`（存在時）→ `align`（存在時）に固定した `<img src="..." alt="..." width="..." align="..." />`（`alt` は空文字でも `alt=""` を維持、属性値は HTML エスケープ）として決定的に出力する。
   - パース時は標準 Markdown `![alt](src)` と HTML `<img>` タグ（ブロック / インライン）の双方から `src`, `alt`, `title`, `width`, `align`（および `style="width: ..."` の `width` 正規化）を TipTap `image` ノードへ復元する。
10. **GFM 書式ノードの往復（§2 In）:** 次を parse ↔ stringify で保持する（micromark/mdast の strikethrough・task-list を **direct dependency** として追加。既存 `gfm-table` は維持）
   - 取り消し線: 入力 `~~` および HTML `<del>` / `<s>` → モデル `strike` → 出力 **常に** `~~text~~`（`<del>`/`<s>` は出さない）
   - 見出し h1–h6: 既存スキーマどおり往復
   - インラインコード: `` `code` `` mark ↔ 出力。フェンスコードブロックとは別経路
   - 引用: GFM `>`。ブロック子（heading, list, taskList, codeBlock, 入れ子 blockquote）を落とさない（paragraph-only フィルタは禁止）
   - タスクリスト: `- [ ]` / `- [x]`（出力のチェックは小文字 `x`）。入力 `[X]` は `[x]` に正規化。`1. [ ]` は unordered タスクリストへ正規化（番号非保持）
   - 水平線: mdast `thematicBreak` ↔ `opts.rule`（既定 `'-'` → `---`、`'*'` → `***`、`'_'` → `___`）。前後空行は決定的整形に従う
11. **複合 mark:** strike+bold / strike+italic 等は意味を保持。ネスト順の入れ替わりは許容（見た目同等なら byte 一致は要求しない）
12. **非対象 GFM 拡張:** footnotes / GitHub Alerts / autolink-literal / tagfilter の新規有効化はしない（§2 Out）
13. **表の列アライメント往復（§3 / `table-rich-editing` AD-002）:**
    - **GFM パイプ表 (`tableFormat: 'gfm'`)**: mdast `table.align` 配列（`'left' | 'center' | 'right' | null`）と TipTap 各列の `textAlign` 属性を双方向マッピングし、デリミタ行を `:---`（left）、`:---:`（center）、`---:`（right）、`---`（null）として出力・整形する（`src/utils/table-formatter.ts` の Aligned / Compact 両モードでコロン記号を保持）。
    - **HTML 表 (`tableFormat: 'html'`)**: パース時は `<th/td align="...">` または既存の `style="text-align: ..."` から `textAlign` を抽出し、シリアライズ時は `<th align="center">` / `<td align="right">` 形式で永続化する。
14. **エクスポート Dirty ゲート連携（§13 / `issue-31-test-review` AD-006 / C-1）:** `exportDocument` / `exportHtml` / `exportPdf` / `exportDocx` / `exportPptx` の全 5 エクスポートコマンド実行時、対象が `MarkdownEditorProvider` 管理下の dirty な `MarkdownDocument`（または dirty な `TextDocument`）である場合は、§13 の保存確認ゲート（Save / Cancel、Cancel または保存失敗時は中断）を経由し、本節の save 経路でディスクと整合を取る。
15. **出力 Markdown 記法統一設定と `_lastSerializedCache` フルオプションキー化（#8 / AD-029）:**
    - `md-wysiwyg-editor.format.{bullet,emphasis,strong,rule,listItemIndent}`（`scope: "resource"`、新規 npm 依存ゼロ）を `AD-017` と同一パターンで `onDidChangeConfiguration`（`event.affectsConfiguration('md-wysiwyg-editor.format', document.uri)`）購読し、開いている `MarkdownDocument` へ反映する。設定変更単独では `_markdownText` / `_isDirty` を変更せず、次回編集・シリアライズから適用する。
    - `src/providers/markdown-document.ts:347-361` の `_lastSerializedCache` は従来の `(doc, alignment)` のみではなく、**全 `SerializeOptions` フィールドの正規化キー文字列**（`tablePipeAlignment`, `bullet`, `emphasis`, `strong`, `rule`, `listItemIndent` を固定順で直列化）と `doc` の組でキー化する。設定変更（`format` / `table`）および override 変更時は `_lastSerializedCache` と `_savedSerializedMarkdownText` を両方確実に無効化する（RK-045）。
    - 未要求オプション（`format.fence`, `bulletOrdered`, `incrementListMarker` 等）は YAGNI により追加せず、`fences: true` を維持する。

#### 例外系

1. パース不能部分は raw 保持を優先し、失敗時はユーザーに通知する
2. Raw パース失敗時は Document を壊さず、失敗解消まで save を拒否する（§1）。Default Preview の Save ゲートも同一契約を尊重する
3. `.vscode/settings.json` 等から不正値（未知文字列、非文字列、オブジェクト等）が渡された場合も `resolveSerializeOptions` が例外なく各既定値へフォールバックする（untrusted workspace 安全動作）

### Non-Goals

- 他エディタとの完全な Markdown 相互変換（RK-002）
- Raw 失敗中の「強制保存（Document 無視で Raw バッファをそのまま書く）」オプション（MVP 非採用）
- 複合 mark のネスト順の byte-identical 保証（§2 Behavior）
- Default Preview 時のサイレント自動保存、または Don't Save で未保存バッファのまま標準 Preview を開くこと
- markdownlint の完全な任意ルールエンジン内蔵
- 未要求の `mdast-util-to-markdown` オプション（`format.fence`, `bulletOrdered`, `incrementListMarker`）の追加

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-052–056、Raw パース失敗 TC、および GFM 書式往復追記 TC（`gfm-format-toolbar`）
- Default Preview dirty Save/Cancel ゲート: [doc/test/testspec-native-preview-side-and-default-raw.md](../test/testspec-native-preview-side-and-default-raw.md)
- 表の列アライメント（GFM/HTML）往復シリアライズ: [doc/test/testspec-table-rich-editing.md](../test/testspec-table-rich-editing.md)
- 画像の `![alt](src)` ⇄ `<img src="img/..." alt="..." width="..." align="..." />` 決定的往復シリアライズと相対パス保護: [doc/test/testspec-image-rich-editing.md](../test/testspec-image-rich-editing.md)
- `MarkdownDocument.updateDoc` の `previous` シリアライズ比較による実質差分判定（誤 dirty・無断整形防止）: [doc/test/testspec-auto-sync-dirty-fix.md](../test/testspec-auto-sync-dirty-fix.md)
- #8 出力 Markdown 記法統一設定・`resolveSerializeOptions` フォールバック・`_lastSerializedCache` フルオプションキー化・`cleanImageSrc` / `originalSrc` カスタムフォルダ往復: [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md)

---

## §9 セキュリティ

### 概要

信頼できない `.md` / HTML / Mermaid ソースおよび `.vscode/settings.json` 等のワークスペース設定に対する防御（AD-010, AD-030, AD-031, RK-003）。**画像保存・URI 解決**は Extension Host のみが行い、`allowedRoot`（ワークスペース内は最長一致 WorkspaceFolder ルート、単体ファイルは `.md` 親ディレクトリ、`untitled:` は拒否）の真の子孫境界＋symlink 防御（`file:` スキーム）に限定する（既定保存先 `img/`）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `untrustedHtml` | `string` | 任意 | — | — | 外部ファイル取込 |
| `webviewCsp` | CSP 文字列 | はい | — | — | `default-src 'none'` 基調 |
| `imageSrc` | `string` | 任意 | — | — | ドキュメント相対パス。`isSafeImagePath(_mdUri, imageRelativePath, options?)` 検証後に Host が `asWebviewUri`（`options` 省略時は後方互換で `img/` 必須、指定時は `allowedRootPath` 真の子孫必須） |
| `tier1Config` | `format.*` / `image.*` / `toc.*` 設定値 | 任意 | — | `renameInput`: 120 UTF-16 文字 | `.vscode/settings.json` 由来の信頼できない入力として扱い、Host 純粋関数で許可リスト正規化・範囲クランプ・危険セグメント拒否を実施（AD-029, AD-030, AD-032, RK-041） |
| `markdownPreviewConfig` | `markdown.preview.*` 設定値 | 任意 | `fontSize`: `8`, `lineHeight`: `1.0` | `fontFamily`: 512 文字, `fontSize`: `64`, `lineHeight`: `4.0` | `.vscode/settings.json` 等の信頼できないワークスペース設定を含みうる入力。Host 側で厳格サニタイズ・数値クランプ後に nonce `<style id="md-preview-typography">` へ反映（`markdown.styles` は対象外 — AD-027, RK-036） |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功 | サニタイズ済み HTML / SVG 表示 | 許可タグリスト適用 |
| 成功（画像 URI） | webview URI へ rewrite 済み `src` | `allowedRoot` 真の子孫・画像拡張子許可リスト内・非ドットファイルのみ（`file:` スキームでは保存・表示投影 `image-uri-rewrite.ts`・HTML エクスポートすべてで symlink 実パス検証および `hasAllowedDisplayImageExtension(realTarget)` を適用。`vscode-remote:` は論理境界検証のみ — RK-043） |
| 成功（`markdown.preview.*` 反映） | サニタイズ済みフォント名・クランプ済み数値のみを CSP 同一 `nonce` 付き `<style id="md-preview-typography">`（および検証済み `previewTypographyUpdated`）へ反映 | `'unsafe-inline'`・DOM インライン `style` 属性不使用 |
| 拒否 | 危険要素除去 | `<script>`, `on*` 属性等 |
| `markdown.preview.*` / `format.*` / `image.*` / `toc.*` 不正値拒否・クランプ | `fontFamily` は既定サンセリフ、`format.*` / `toc.*` は各既定値または `[1, 6]` クランプ、`image.saveDirectory` は既定 `'img'`、`image.fileNameTemplate` は既定 `'image-${seq:4}'` へフォールバック | 例外・モーダル連発なしで安全に無害化＋`OutputChannel` 概要ログ（RK-036, RK-041） |
| 画像 URI / 保存先 / symlink 拒否 | rewrite しない（broken image）または保存拒否 | `allowedRoot` 外（`..`・`%2e%2e`・`%252e%252e` 等）・ルート自身・絶対パス・`\`・NUL・スキーム・`//`・不正 `%`・許可外拡張子・ドットファイル・`.git`・Windows 予約名・末尾 `.`/空白・symlink 逸脱（`file:`）・`untitled:` |

### Preconditions

- `localResourceRoots` は Custom Editor および Marp Preview パネルとも拡張 `media/` と対象 `.md` のワークスペースルート（ワークスペース外単体ファイルは親ディレクトリ）に限定（`getAllowedImageRoots` 共用。ルート外への拡大は禁止）。`untitled:` スキームの文書にはローカル画像ルートを混入させない（AD-005）
- Extension Host 上で HTML を実行しない
- Webview 内で相対 file パスを直接解決しない（Host rewrite 必須 — §7）

### Behavior

#### 正常系

1. Webview に厳格 CSP を設定する（nonce 付き script/style）。Custom Editor の `style-src` は `${webview.cspSource} 'nonce-${nonce}'` を維持し、**`'unsafe-inline'` を追加しない**。Mermaid presentation は Host 同一 nonce 付きの render 結果 `<style>` 再注入を優先し、静的 Host CSS は欠落時の最小安全網に限定する（§5 正常系 11 / `mermaid-redux-elk-fidelity`）。`markdown.preview.*` タイポグラフィ同期も Host 同一 nonce 付きの `<style id="md-preview-typography" nonce="${nonce}">` による `:root` CSS カスタムプロパティ定義に限定し、DOM 要素へのインライン `style` 属性付与は一切行わない（§1 / AD-027）。表の列アライメント描画および画像のサイズ・配置描画もインライン `style` 属性に依存せず、HTML `width` / `align` / `data-align` 属性と `media/editor.css` のセレクタで描画する（§3 / §7 / `table-rich-editing` AD-001 / `image-rich-editing` AD-001, RK-025）。`img-src ${webview.cspSource} data: https: file:` は `getHtml` のまま維持。CSP / `localResourceRoots` / `on*` 除去の緩和は行わない
2. 表示前に HTML をサニタイズする（表・画像・基本書式・Mermaid SVG を許可）。**許可タグに `del` / `s` を含める**（§2 取り消し線の HTML 混在入力を落とさない）。**表セル（`th` / `td`）の許可属性に `align` および `data-align` を含める**（§3 列アライメントの保持・描画 — `table-rich-editing` AD-001, AD-002）。**画像（`img`）の許可属性に `src`, `alt`, `title`, `width`, `height`, `align`, `data-align` を含める**（§7 リッチ画像の保持・描画 — `image-rich-editing` AD-002。`onerror` / `onload` 等のイベントハンドラや `javascript:` URI は除去）。クリップボードから HTML `<table>` をスマートペーストする際も、`<script>` や `on*` 等の危険属性を除去し、安全なテキスト・`<br />`・アライメント属性のみを抽出する（§3 / `table-rich-editing` AD-005）。下線・highlight（`mark`）は許可追加しない。`input` checkbox は既存許可のまま
3. **Mermaid SVG sanitize**（Webview NodeView）: Mermaid が出力した SVG を DOMPurify でサニタイズする際、**`HTML_INTEGRATION_POINTS: { foreignobject: true }`（または同等）により `foreignObject` シェルだけでなくラベル用 HTML 子を保持する**（§5 正常系 10 / `mermaid-contrast-readable` P0）。presentation `<style>` 再注入経路ではユーザー／ソース由来の任意 CSS を素通しせず、危険構文を落としたうえで Host 同一 nonce を付与する（§5 正常系 11）。`<script>` / イベントハンドラ属性等は除去し続ける。`securityLevel: 'strict'` は不変。allowlist / style 再注入の変更は XSS 面を広げない最小とし、実装後 security レビュー対象（AD-002 / `mermaid-redux-elk-fidelity` AD-008）
4. **画像保存先の境界検証（AD-030, AD-031）:** 画像保存先は `allowedRoot` の真の子孫かつ検証済み `md-wysiwyg-editor.image.saveDirectory`（既定 `'img'`）に限定する（クリップボード貼付・ドラッグ＆ドロップ共通。MIME タイプ `image/png`, `image/jpeg`, `image/gif`, `image/svg+xml`, `image/webp` を検証 — `image-rich-editing` AD-004）。絶対 OS パス・`..` ルート逸脱・`\`・NUL・スキーム・`.git`・Windows 予約デバイス名（`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`）・セグメント末尾 `.`/空白は拒否して既定 `'img'` へフォールバックし、リネーム入力も同等の厳格バリデーションを通過したもののみ受理する。
5. **画像 URI rewrite と symlink 防御（Host — `issue-31-test-review` AD-005 / `tier1-enhancements` AD-030, AD-031）:**
   - `.md` の親ディレクトリ URI 基準（`vscode.Uri.joinPath` / `allowedRoot.with({ path })` のスキーム/authority 保全演算。`file://` ハードコード禁止）で正規化 URI を組み立て、**`allowedRoot` の真の子孫**（`normTarget.startsWith(normRoot + '/')`、ルート自身不可）であることを必須とする。
   - **拒否対象（`isSafeImagePath` 一般化）:** 空文字、NUL、バックスラッシュ `\`、プロトコルスキーム（`^[a-z][a-z0-9+.-]*:`）、プロトコル相対 `//`、不正 `%` エンコード、生/デコード後 `..` および二重 URL エンコードされたトラバーサル（例: `%252e%252e` を含む多段エンコードによる逸脱）、許可外拡張子（許可リスト: `.png`/`.jpg`/`.jpeg`/`.gif`/`.svg`/`.webp`/`.avif`/`.bmp`/`.ico`）、ドットファイル（`.png`）、`.git` セグメント（大文字小文字非依存）、Windows 予約デバイス名（拡張子有無不問）、セグメント末尾の `.` または空白、`untitled:` スキーム。既存 `isSafeImagePath(_mdUri, imageRelativePath)`（`options` 省略）は `img/` プレフィックス必須の後方互換を維持する。
   - **symlink 防御（`src/utils/path-security.ts` 共通ヘルパー）と既知制約:** `export-document.ts`、`image-uri-rewrite.ts`、および `markdown-editor-provider.ts` の画像保存（書込前）で `resolveRealPathWithinRoot` / `resolveRealPathWithinRootAsync` を共用する。
     - `scheme === 'file'`: (a) 保存時（`handleImagePaste`）は保存先ディレクトリ（未作成時は最寄りの既存親ディレクトリ）および `allowedRoot` を `resolveRealPathWithinRootAsync`（`allowMissingLeaf: true`、dangling symlink は `lstat` で拒否）で検証し、さらに書込対象ファイルに対し `lstat` で symlink ターゲット上書きを拒否する。(b) HTML エクスポート時（`export-document.ts`）は `resolveRealPathWithinRoot` にスコープ単位でホイストした `cachedRealBase` を渡し、`hasAllowedDisplayImageExtension(resolved.realTarget)` を必須化する。(c) 表示投影時（`src/utils/image-uri-rewrite.ts`）は `resolveRealPathWithinRoot` に呼び出しスコープ単位でホイストした `fs.realpathSync(allowedRoot)`（`RealRootCache`）を渡し、`hasAllowedDisplayImageExtension(resolved.realTarget)` を必須化する（`ENOENT` の不在ルートはモック互換維持、非 `ENOENT` エラー・dangling symlink・親ディレクトリ symlink 逸脱は fail-closed 拒否）。(d) **`win32` パス比較:** `src/utils/path-security.ts` は `isSameRealPath` および `isRealPathWithinRoot`（いずれも `normalizeForComparison` 経由）で `win32` の大文字小文字非依存比較を行う。
     - `scheme === 'vscode-remote'`: **既知の非対称性** — Node `fs.realpath` はリモート FS に適用できないため、`vscode.workspace.fs`＋論理 URI 境界検証のみ適用する（リモートサーバー側の symlink 逸脱検出はプラットフォーム制約上対象外 — RK-043）。
   - TipTap `docJson` の `image` ノード書き換え時（および `imageInserted` の `displaySrc` 解決時）は `originalSrc` / `relativePath` に元のドキュメント相対パスを保持し、保存時の Webview URI 漏洩を防止する（RK-042）。対象: TipTap `docJson` 内 `image.src`（Markdown `![alt](src)` 由来および HTML `<img src="..." />` 由来の両方）、Marp 出力 HTML 内 `<img src>`。
6. **`https:` / `data:`** は CSP 上 Webview が直接解決（既存どおり — rewrite 不要）
7. Marp Preview **パネル**の CSP（`enableScripts: false` 維持）は、`style-src 'unsafe-inline'`（Marp スタイル用）・`img-src ${webview.cspSource} data: https:`・`font-src data: ${webview.cspSource}` とし、許可ルート配下の `asWebviewUri` 画像のみ描画を許可する（`script-src` なし、ルート外への露出禁止）
8. **`img/` 内 SVG** は CSP + サニタイズ経路を通す（Mermaid SVG とは別経路 — RK-015）
9. **OS ファイルドロップ時の遷移抑止:** Webview ルートでのファイル `dragover` / `drop` イベントに対して `preventDefault()` を適用し、ドロップされたローカルファイルへの Webview ナビゲーションを防止する（`image-rich-editing` AD-004, RK-027）
10. **外部プロセス起動のコマンドインジェクション防止（`issue-31-test-review` AD-007）:** PlantUML（§12）・Pandoc / Marp CLI（§13）の外部プロセス起動はすべて `shell: false`（引数配列渡し）を厳守し、ドキュメント本文やパス経由のシェルインジェクションを防止する。OutputChannel ログにも秘密情報やファイル全文を出力しない
11. **`markdown.preview.*` 設定の Host サニタイズ・クランプと `media/editor.css` `#hex` ゼロ契約（`default-preview-style-alignment` AD-001, AD-002, AD-006 / TC-013）:**
    - 信頼できないワークスペース設定（`.vscode/settings.json`）に由来しうる `markdown.preview.fontFamily` / `fontSize` / `lineHeight` は Extension Host の純粋ユーティリティ（`src/utils/`）で検証・正規化する。
    - `fontFamily` は `{`, `}`, `;`, `<`, `>`, `\`, `@`, `/*`, `*/`, 改行文字（`\r`, `\n`）, `url(`, `expression(`（大文字小文字非依存）等の CSS 構文破壊・外部読込トークンを含む文字列および上限 512 文字を超える文字列を拒否し、未設定・空文字・拒否時は安全な Default Preview 準拠サンセリフスタックへフォールバックする。
    - `fontSize` は `Number.isFinite` を満たす数値を `[8, 64]`（px、既定 `14`）へ、`lineHeight` は `Number.isFinite` を満たす数値を `[1.0, 4.0]`（倍率、既定 `1.6`）へクランプする。任意外部 CSS を読み込む `markdown.styles` は対象外とする。
    - Webview への伝達は初期 HTML の `<style id="md-preview-typography" nonce="${nonce}">` および検証済み最小構造体のみの `previewTypographyUpdated` postMessage（生の Workspace 設定オブジェクト送信禁止）に限定し、Webview は `#md-preview-typography` の `textContent` のみを書き換える。
    - `media/editor.css` には 16 進カラーリテラル（`#xxxxxx` / `#xxx`）を一切記述せず（TC-013 準拠）、`var(--vscode-*)` とテーマクラス別の `rgba(...)` トークンのみで配色・罫線を構成する。

#### 例外系

1. サニタイズによりレイアウトが変わる場合がある（許容 — RK-002 とトレードオフ）

### Non-Goals

- ネットワーク経由のリモートコンテンツ取得
- 秘密情報の収集・外部送信
- CSP や `localResourceRoots` の緩和
- `markdown.styles` による任意外部 CSS ファイル・リモートスタイルシートの読込（CSP 保護）
- 下線・highlight 用タグの許可追加
- **`allowedRoot` 外**の相対パス・ルート自身・symlink 逸脱先の URI 解決または書込
- Webview 側での file URI 組み立て

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-013（`media/editor.css` `#hex` リテラルゼロ）、TC-057–061、TC-126–127（`isSafeImagePath` / `localResourceRoots` regression）、TC-152（Mermaid SVG `foreignObject` 保持 — 回帰）。HIP / ラベル HTML 残存・可読性: 後続 TC（`mermaid-contrast-readable`）
- [doc/test/testspec-image-rich-editing.md](../test/testspec-image-rich-editing.md) — HTML `<img />` サニタイズ（`width`/`align`/`data-align` 許可・`onerror` 等除去）、CSP 準拠描画（インライン `style` 不使用）、HTML `<img src="img/...">` に対する `isSafeImagePath` 検証と Webview URI 非漏洩（`image-rich-editing`）
- [doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md) — `TC-DPSA-003`–`011`, `023`（`markdown.preview.*` の CSS インジェクション拒否・数値クランプ、CSP 同一 `nonce` `<style id="md-preview-typography">`・`'unsafe-inline'` 不使用、`media/editor.css` の `#hex` リテラルゼロ TC-013 準拠、`default-preview-style-alignment`）
- [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) — `isSafeImagePath` 一般化・二重エンコード/`.git`/予約名/ドットファイル/末尾ドット拒否、symlink 防御（`file:` vs `vscode-remote:` 非対称性）、`format.*`/`image.*`/`toc.*` 不正設定フォールバック（`tier1-enhancements`）

---

## §10 ログ・共存・配布

### 概要

障害可観測性と VS Code 標準 Markdown エディタとの共存（AD-014, AD-015）。

### Behavior

#### 正常系

1. Output チャンネル `MD WYSIWYG Editor` にシリアライズエラー・描画失敗を記録する（ファイル全文は含めない）
2. README に `workbench.editorAssociations` 設定例を記載し、本拡張を `.md` デフォルトにする手順を示す
3. `Reopen Editor With…` でビルトイン Markdown エディタへ切替可能とする（AD-014）
4. **エディタ切替の非強制（Pattern A 自動復帰・通知の廃止）:** Custom Editor（`md-wysiwyg-editor.wysiwyg`）は `package.json` で `priority: "option"` として登録し、通常の `.md` ファイルを開く際はユーザーの既定エディタ（VS Code 標準テキストエディタまたはユーザー自身の `workbench.editorAssociations` 設定）を尊重する
   - Custom Editor が dispose されてビルトインエディタ等へ切り替わった際、自動再オープンや復元通知ダイアログは表示しない（`md-wysiwyg-editor.autoRestoreOnBuiltinSwitch` 設定は廃止）
   - 判定ヘルパー `isBuiltinSwitchToSameMdFile` は `TabInputWebview` および `markdown.preview` 系 / 派生 IDE 固有 `viewType` を明示除外する純粋関数として維持する
   - **Default Preview 非干渉:** `markdown.showPreview` による標準 Markdown Preview タブのオープンは Custom Editor を dispose せず、Pattern A の「ビルトイン Text への切替」と誤判定しない
   - **手動モード維持:** `md-wysiwyg-editor.defaultMode` は新規オープン時の初期モードとしてのみ適用し、タブフォーカス復帰（`onDidChangeViewState`）や設定変更（`onDidChangeConfiguration`）で開いているタブの手動モードを上書きしない
5. コマンド `md-wysiwyg-editor.openWithWysiwyg`: 引数 URI またはアクティブ `.md` に対し `vscode.openWith`（viewType `md-wysiwyg-editor.wysiwyg`）を実行。ビルトイン Markdown エディタの editor/title に表示（`resourceExtname == .md` かつ Custom Editor 非アクティブ時）
6. **拡張更新後の手動リロード:** コマンド `md-wysiwyg-editor.reloadExtension`。確認ダイアログ後に `workbench.action.reloadWindow` を実行する
   - **editor/title** に `$(refresh)` アイコン（`resourceExtname == .md` — WYSIWYG / ビルトインいずれの `.md` 表示中も表示）。Cursor Preview / Markdown 切替で Webview バーが消えてもリロード可能
   - Cursor 組み込み Preview / Markdown トグルの**内部**には挿入不可（API 非提供）。タイトルバー navigation グループの先頭（`navigation@0`）に配置
7. **標準 Markdown Preview を同一タブグループで開く:** 公開コマンド `md-wysiwyg-editor.showNativeMarkdownPreview`（`package.json` command title: `Open VS Code Markdown Preview` または同等・Side 表現なし）
   - **製品内別名（AD-004）:** `md-wysiwyg-editor.showNativeMarkdownPreviewToSide` は正本と **同一ハンドラ**（既存製品契約の継続）。contributes / activationEvents / テストは正本 ID を主、製品内別名も登録
   - Host がアクティブな WYSIWYG Custom Editor の `TabInputCustom.uri` を解決する（Marp コマンドと同系。`activeTextEditor` 前提にしない）。既存 `resolvePreviewUri` / `openTextDocument` 前処理は維持
   - **一次オープン API:** `vscode.commands.executeCommand('markdown.showPreview', uri)`。**`markdown.showPreviewToSide` は成功パスから外し、失敗時フォールバックにも使わない**
   - **Host 同一グループ補償（必須）:** ビルトイン `markdown.showPreview` は `activeTextEditor?.viewColumn || ViewColumn.One` を使うため、WYSIWYG Custom Editor フォーカス時（`activeTextEditor === undefined`）に列 1 へ誤配置しうる。Host はオープン**前**に `tabGroups.activeTabGroup.viewColumn` とアクティブタブ index を記録し、オープン**後**に安定コマンド `moveActiveEditor`（`by: 'group'` 必須、続いて `by: 'tab'` は preferred）で同グループへ移す（公開 `TabGroups` に tab move API がないため。同等の安定 API でも可）。Custom Editor を `showTextDocument` で前面化して `activeTextEditor` を捏造する手法は **禁止**（Pattern A / dispose リスク）
   - **配置契約:** **必須**は「アクティブ WYSIWYG と同じ editor group に Preview が開く（Beside の新規グループを作らない）」。**推奨（best-effort）**は `moveActiveEditor`（`by: 'tab'`、1-based preferred ≈ `activeIndex + 2`）による「現在タブのすぐ右」。exact index が API / タイミングで不可でも同グループ内配置を成功とみなし、Beside へフォールバックしない（RK-018）
   - `moveActiveEditor`（`by: 'group'`）失敗時は同グループ必須を優先できずスキップをログする。`by: 'tab'` 失敗時は既に同グループ適用済みなら成功とみなしログする。Beside 復帰はしない（RK-019）
   - Webview **Default Preview** ボタンおよび Command Palette から実行可能（`package.json` contributes + activationEvents）
   - dirty / Save / Cancel / save 成功ゲートは §8 Behavior 正常系 8 に従う
   - **Marp 非干渉:** Default Preview オープンで §6 Marp Preview パネルを閉じない・自動オープンしない。三点 Preview（Editor Preview）内 Marp 分岐は変更しない。Marp 文書を標準 Preview で開いてもスライド UI にはならない
   - 標準 Preview は **保存済みディスク内容**（または VS Code が URI 経由で読む内容）を表示する。未保存バッファのライブ同期は Non-Goal（§1）
   - `markdown.showPreview` / `moveActiveEditor` が派生 IDE（Cursor / Windsurf / Antigravity / VSCodium）等で欠如・失敗した場合でもクラッシュさせず、ErrorMessage + Output で明示する（`markdown.showPreviewToSide` へのサイレントフォールバック禁止 — `issue-31-test-review` AD-007）
8. **派生 IDE ワークベンチショートカット非干渉と Custom Editor 検索ショートカット境界の是正（`search-broken-fix` AD-028 / 旧 `issue-31-test-review` AD-007 改訂）:**
   - **Workbench キーバインド境界:** `package.json` `contributes.keybindings` に登録する `md-wysiwyg-editor.find`（`Cmd+F` / `Ctrl+F`）および `md-wysiwyg-editor.replace`（macOS: `Opt+Cmd+F` / Win・Linux: `Ctrl+H`）は、`when` 句で `activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg'`（推奨・標準: `activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen`）を必須とし、通常の Text Editor・他エディタ・統合ターミナル・Quick Open の標準検索と競合させない。
   - **Webview 内検索ショートカットスコープの是正:** Webview は隔離 `<iframe>` であるため、IDE サイドバー等にフォーカスがある場合はそもそも Webview に `keydown` が届かない。一方、Webview 内ではファイルオープン直後・モード切替直後・Preview（TipTap RO / Marp）・Readonly Visual クリック時に `document.activeElement` / `event.target` が `document.body` / `document.documentElement` / `#mode-toolbar` / `#editor-workspace` 等になるため、旧 `issue-31-test-review` AD-007 の「`document.body` 等での `Cmd+F` / `Cmd+H` 非消費」制限は撤回し、§11 `FindWidget` の起動ショートカット（`Cmd/Ctrl+F`, `Opt+Cmd+F`, `Cmd/Ctrl+H`）は専用モーダル／ポップオーバー入力欄を除く **Webview ドキュメント全体** で有効とする。
   - **派生 IDE 固有ショートカット（`Cmd+K` 等）の保護維持:** §15 Source モードのリンク挿入ショートカット `Cmd+K` / `Ctrl+K` は引き続き `<textarea id="raw-editor">` フォーカス時に厳格限定して消費し、`document.body` 等では派生 IDE（Cursor `Cmd+K`/`Cmd+L`、Windsurf 等）のショートカットを横取りしない。

#### 設定

`md-wysiwyg-editor.autoRestoreOnBuiltinSwitch` は廃止（エディタ切替を強制しない）。初期モードは `md-wysiwyg-editor.defaultMode`（`visual` / `source` / `preview`、新規オープン時のみ適用）を使用する。

### Non-Goals

- IDE タイトルバーの Preview / Markdown トグル自体の非表示・上書き（VS Code / Cursor API 非提供）
- Default Preview 用 editor/title アイコンの追加（本タスク）
- 標準 Preview の Custom Editor Webview 埋め込み、および 4 つ目の `editorMode`（§1 Non-Goals）
- Default Preview 失敗時の `markdown.showPreviewToSide` フォールバック（§1 Non-Goals）
- 隣接タブ index の厳密保証（best-effort のみ — §10 正常系 7）

### Related Tests

- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-062–064, TC-083–085
- Default Preview コマンド・同一グループ補償・Pattern A 非干渉・Marp 非干渉: [doc/test/testspec-native-preview-side-and-default-raw.md](../test/testspec-native-preview-side-and-default-raw.md)

---

## 共通 Non-Goals（MVP）

| 項目 | 参照 |
|------|------|
| Marp WYSIWYG 編集 | Intent Out / [backlog](backlog.md) |
| Mermaid ビジュアルエディタ | 同上 |
| ワークスペース全体 Readonly | UD-005 Phase 2 / backlog |
| 画像パス自動更新（ファイル移動時） | UD-007 |
| 孤児画像の自動削除 | RK-005 / backlog |
| 大ファイル仮想スクロール | RK-004 / backlog |
| UI i18n（英語以外） | backlog |
| Markdown LSP 完全連携 | RK-008 / backlog |
| Preview / Markdown / Raw の同時分割表示 | §1 Non-Goals |
| モード別の別 viewType / 別 Custom Editor | §1 Non-Goals / AD-016 |
| **4 つ目の `editorMode` / Default Preview の mode 化** | §1 / §10 Non-Goals（`native-preview-side-and-default-raw`） |
| Default Preview の `showPreviewToSide` フォールバック / Beside 新規グループ | §1 / §10 Non-Goals（`default-preview-same-tab-group`） |
| 隣接タブ index の厳密保証 | §1 / §10 Non-Goals（best-effort — RK-018） |
| 標準 Markdown Preview の同一 Webview 埋め込み | §1 Non-Goals |
| 未保存バッファの標準 Preview ライブ同期 | §1 Non-Goals / AD-013 |
| Raw パース失敗中の強制ディスク書き込み | §8 Non-Goals |
| 画像挿入ボタン・下線・highlight・脚注・GitHub Alerts | §2 Non-Goals / `gfm-format-toolbar` Scope Out |
| 書式ツールバーの `package.json` keybindings 追加 | §2 Non-Goals |
| **`allowedRoot` 外**ローカル画像パスの URI 解決 | §7 / §9 / RK-014 |
| セクション自動採番（`1.` / `1.1.`） | §15 / §22 / `UD-005=A`（Phase 2 送り） |
| ワークスペースルート相対画像リンク（`/assets/...`） | §7 / §22 / `UD-002=A` |
| markdownlint 完全ルールエンジン内蔵 | §8 / §22 Non-Goals |
| Preview 内 Marp ページ送り UI | §1 / §6 Non-Goals |
| §6 Marp Preview パネル廃止 | Intent Out — パネル存続 |
| CSP / `localResourceRoots` 緩和 | §9 Non-Goals |
| Preview 切入時 Marp パネル自動オープン | §1 Non-Goals |

---

## §11 検索・置換機能（Find & Replace Widget）

### 概要

テキストエディタ（Source / Raw）、ビジュアルエディタ（Visual / Markdown）、プレビュー画面（Preview / Marp）の各面において、VS Code 標準エディタと同等の操作感を持つ検索・置換ウィジェット（`#find-widget`）を提供する。Workbench コマンド＆キーバインド（Host → Webview `openFind` `postMessage`）と Webview 内広範ショートカットスコープの連携により、ファイルオープン直後・タブ/モード切替直後・Preview / Readonly を含む全状態から確実に起動でき、置換直後の残存件数即時同期・Visual 編集中ハイライト追随・Marp 非同期描画追随を保証する（AD-028）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `workbenchCommand` | `'md-wysiwyg-editor.find' \| 'md-wysiwyg-editor.replace'` | 任意 | — | — | コマンドパレットまたは `contributes.keybindings`（`when`: `activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen`）から起動。`activationEvents` に `onCommand:md-wysiwyg-editor.find` / `onCommand:md-wysiwyg-editor.replace` を明示登録 |
| `openFindMessage` | `{ type: 'openFind'; showReplace: boolean }` | 任意 | — | — | Host → Webview `postMessage`。アクティブな Custom Editor WebviewPanel（`webviewPanel.active === true`）へ送信（`find` → `showReplace: false`、`replace` → `showReplace: true`） |
| `findQuery` | `string` | 任意 | 0 文字 | — | 検索キーワード。空文字時はハイライトをクリアし `#find-count` に `No results` を表示 |
| `replaceText` | `string` | 任意 | 0 文字 | — | 置換後文字列（Visual / Source かつ非 Readonly 時のみ有効。空文字による一致削除を許容） |
| `matchCase` | `boolean` | いいえ | — | — | 大文字・小文字を区別（既定: `false`） |
| `matchWholeWord` | `boolean` | いいえ | — | — | 単語単位で一致（既定: `false`） |
| `useRegex` | `boolean` | いいえ | — | — | 正規表現を使用（既定: `false`） |

### Outputs & Failure Returns

| 条件 | 戻り値 / 表示 | 備考 |
|------|--------------|------|
| 成功（検索起動: `md-wysiwyg-editor.find` / `Cmd+F` / `Ctrl+F`） | `#find-widget` 表示、`#find-input` にフォーカス＆全選択 | エディタ／プレビュー面に非空の選択テキストがあれば初期クエリとして自動セットし即時検索 |
| 成功（置換起動: `md-wysiwyg-editor.replace` / `Opt+Cmd+F` / `Ctrl+H` / `Cmd+H`） | Visual / Source かつ非 Readonly 時は置換行（`#replace-row`）を展開して `#find-widget` を開く | `editorMode === 'preview'` または `readonly === true` 時は置換 UI 非表示のまま検索のみで開く |
| アクティブ対象パネル不在時の Workbench `find` / `replace` 実行 | 例外・エラー通知なしの安全な no-op | Custom Editor 未オープンまたは非アクティブ時 |
| 一致あり（検索 / 前後移動 / 編集中追随） | ハイライト＋`#find-count` に `X of Y`（1-based `current` / `total`）表示＋移動時のスクロール | Visual: ProseMirror `Decoration`、Source: `#raw-search-backdrop` + `selectionRange`、Marp: `<mark>` |
| 一致なし / 空クエリ | ハイライト解除＋`#find-count` に `No results` 表示、前後移動・置換は no-op | `SearchResult { current: 0, total: 0 }` に対応 |
| 成功（単一置換 `replace()` / 全置換 `replaceAll()`） | 各モード編集経路で Document・Undo 履歴に同期し、**実行直後に変更後ドキュメントを再評価して `#find-count` を残存一致数（残存あり: `X of Y` / 残存 0 件: `No results`）へ即時同期更新** | ハイライトも残存一致に合わせて即時更新（古い件数表示を残さない） |
| 不正な正規表現（`useRegex === true` かつ構文不正） | `#find-input` エラー装飾（`.input-error`）＋`#find-count` に `Invalid regex` 表示、一致 0 件としてハイライト解除 | 例外でクラッシュしない |

### Preconditions

- Custom Editor（`md-wysiwyg-editor.wysiwyg`）上で `.md` が開かれ Webview がロード済みであること（対象アクティブパネル不在時の Workbench コマンド実行は安全に no-op）。
- 置換 UI の表示および `replace()` / `replaceAll()` の実行は、`editorMode` が `'markdown'` または `'raw'` であり、かつファイル単位 `readonly === false` であることを前提とする。

### Behavior

#### 1. Workbench → Webview 検索・置換起動契約（コマンド・キーバインド・`postMessage`）

- **公開コマンド（`contributes.commands` & `activationEvents`）**:
  - `md-wysiwyg-editor.find`（`title: "Find"`, `category: "MD WYSIWYG Editor"`）: 現在アクティブな Custom Editor パネル（`webviewPanel.active === true`）に対し `postMessage({ type: 'openFind', showReplace: false })` を送信する。
  - `md-wysiwyg-editor.replace`（`title: "Replace"`, `category: "MD WYSIWYG Editor"`）: 現在アクティブな Custom Editor パネル（`webviewPanel.active === true`）に対し `postMessage({ type: 'openFind', showReplace: true })` を送信する。
  - アクティブな対象 Custom Editor パネルが存在しない場合、両コマンドとも例外やエラー通知を出さず安全に no-op とする。
- **キーバインド（`contributes.keybindings`）**:
  - Webview は隔離 `<iframe>` であり、ファイルオープン直後・タブ切替直後・Workbench 側コンテナにフォーカスがある状態では Webview 内に `keydown` が届かないため、Workbench キーバインドから Host 経由で起動できる契約を正本とする:
    - `md-wysiwyg-editor.find`: `key: "ctrl+f"`, `mac: "cmd+f"`, `when: "activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen"`（`activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg'` 必須）
    - `md-wysiwyg-editor.replace`: `key: "ctrl+h"`, `mac: "alt+cmd+f"`, `when: "activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen"`（macOS 標準の `Opt+Cmd+F` と Win/Linux 標準の `Ctrl+H` に対応）
- **Webview `openFind` 受信動作**:
  - `openFind`（`{ showReplace: boolean }`）受信時、現在の `editorMode`・`previewSurface`・`readonly` に応じた `SearchAdapter` とコンテキストを最新化し、現在面の選択テキストがあれば `initialQuery` として引き継いだ上で `#find-widget` を開いて `#find-input` にフォーカス・全選択する（`showReplace: true` かつ編集可能時のみ置換行を展開）。
- **ツールバー方針（最小変更・YAGNI）**:
  - `#mode-toolbar` への検索ボタン追加は行わず、上記 Workbench キーバインド・コマンドパレット・Webview 内ショートカットを正規起動導線として一貫させる。

#### 2. Webview 内 UI & ショートカットスコープ契約（旧 AD-007 制限の是正）

- **配置・UI 表示要素**:
  - エディタ画面右上（モードツールバー直下）にフロート表示（`#find-widget`）。VS Code テーマ変数に対応。
  - 検索ボックス（`#find-input`）、置換トグルボタン（`#find-toggle-replace`）、オプションボタン（`[Aa]` `matchCase` / `[\b]` `matchWholeWord` / `[.*]` `useRegex`）、マッチ件数（`#find-count`: `X of Y` / `No results` / `Invalid regex`）、前へ/次へボタン、閉じるボタン。
  - 置換行（`#replace-row`: 置換ボックス `#replace-input`、置換実行ボタン、全置換実行ボタン — Preview / Readonly 時は非表示）。
- **Webview 内起動ショートカット**:
  - `Cmd+F` / `Ctrl+F`（`!altKey`）: 検索ウィジェットを開く／フォーカス。選択テキストがあれば検索ボックスに入力。
  - `Opt+Cmd+F`（macOS 標準置換: `metaKey && altKey` かつ `key.toLowerCase() === 'f'` または物理キー `code === 'KeyF'` — Option 修飾による `'ƒ'` 等の文字入力を抑止して捕捉）および `Cmd+H` / `Ctrl+H`: 置換バーを展開して開く（Visual / Source かつ非 Readonly 時）。Preview / Readonly 時は検索のみで開く。
- **Webview 内ショートカット有効スコープ（是正）**:
  - Webview は隔離 `<iframe>` であるため、IDE サイドバー等にフォーカスがある場合はそもそも Webview に `keydown` が届かない。一方、Webview 内ではファイルオープン直後・モード切替直後・Preview（非 Marp TipTap RO / `#preview-marp-root`）・Readonly Visual クリック時に `document.activeElement` / `event.target` が `document.body`, `document.documentElement`, `#mode-toolbar`, `#editor-workspace`, `#editor-main`, `#outline-panel`, `#raw-editor-container`, `#preview-marp-root`, `#editor`, `#raw-editor`, `#find-widget` 等になる。
  - したがって Webview 内の検索・置換起動ショートカット（`Cmd/Ctrl+F`, `Opt+Cmd+F`, `Cmd/Ctrl+H`）は、`#link-input-bar`・`#image-popover` 等の別ポップオーバー内 `<input>` 編集中（および `#image-lightbox` モーダル表示中）を除く **Webview ドキュメント全体**（少なくとも `#editor`, `#raw-editor`, `#find-widget`, `#preview-marp-root`, `#editor-workspace`, `#mode-toolbar`, `document.body`, `document.documentElement` をすべて含む広範スコープ）で有効とし、オープン直後・モード切替直後・Preview / Readonly でも確実に `#find-widget` が開く仕様とする。
- **ウィジェット操作ショートカット**:
  - `Escape`: `#find-widget` オープン中にウィジェットを閉じ、ハイライトをクリアして直前のエディタ・プレビュー面にフォーカスを戻す（`#image-lightbox` オープン中は §7 正常系 6 に従い Lightbox 閉鎖を最優先）。
  - `#find-input` での `Enter` / `Shift+Enter`: 次の一致へジャンプ／前の一致へジャンプ。
  - `#replace-input` での `Enter`: 現在の一致を置換して次へ移動。
  - `#replace-input` での `Cmd+Alt+Enter` / `Ctrl+Alt+Enter`（または修飾付き `Enter`）: すべての一致を一括置換。

#### 3. モード別の振る舞い契約

| モード | 検索ハイライト | 移動・スクロール | 置換動作 |
|---|---|---|---|
| **Visual (`markdown`)** | ProseMirror `Decoration` によるインラインハイライト（`.find-highlight`, `.find-highlight-current`）。DOM 構造を改変しない | 該当ノードの `from`/`to` へキャレット移動 ＋ `scrollIntoView` | `tr.insertText(replaceText, from, to)`。1つのトランザクション（1 Undo 記録ポイント）として Undo 履歴・Document と完全連動。全置換は末尾から逆順適用 |
| **Source (`raw`)** | `textarea.value` のインデックス検索＋`#raw-search-backdrop` 内の `<mark>` 描画 | `setSelectionRange` で選択 ＋ スクロール同期 | `textarea` テキスト置換後に `input` イベントを発火（Host・Undo 履歴へ同期）。全置換は末尾から逆順適用 |
| **Preview (`preview`)** | 非 Marp (`previewSurface === "tiptap"`): TipTap RO デコレーション。<br>Marp (`previewSurface === "marp"`): `#preview-marp-root` 内 DOM `<mark>`（`.find-highlight`, `.find-highlight-current`） | `scrollIntoView` で該当要素へジャンプ | 不可（置換 UI は完全非表示、`replace` / `replaceAll` は no-op） |

#### 4. 内部同期契約（置換後件数・Visual `docChanged`・Marp 非同期描画・モード切替）

1. **置換実行直後の一致件数・ハイライト即時同期**:
   - `replace()`（単一置換）および `replaceAll()`（一括置換）の実行直後に、変更後のドキュメントに対して現在の検索クエリ・オプションで残存一致を即時再評価（または最新 `SearchResult { current, total }` を反映）し、`#find-count` の表示を残存一致数（一致が残る場合は `X of Y`、0 件になった場合は `No results`）およびハイライト表示へ即座に同期更新する。
2. **Visual モード編集中（`docChanged`）のハイライト・件数維持**:
   - Visual モードで本文編集トランザクション（`tr.docChanged`）が発生した際も、開いている検索クエリ（`term`）およびオプション設定（`matchCase`, `matchWholeWord`, `useRegex`）を失わずに最新 `doc` 上で一致位置と ProseMirror `Decoration` を再計算・維持し、`#find-widget` オープン中は `#find-count` 表示も最新一致数へ追随させる。
3. **Marp Preview 非同期レンダリング反映時のアダプタ同期**:
   - Preview モードにおいて Host から `previewMarpHtml` を非同期受信して `previewSurface = "marp"` へ切り替わった際（および `#preview-marp-root` の HTML 再描画時、ならびに非 Marp `previewSurface = "tiptap"` への切替時）にも、`FindWidget` の検索アダプタ（`MarpSearchAdapter` ⇄ `TipTapSearchAdapter`）を即座に同期更新し、`#find-widget` が開いて検索クエリが入力されていれば自動的に再検索・ハイライト適用・`#find-count` 更新を実行する。
4. **モード切替・Readonly 切替時の追随**:
   - `editorMode` 切替時は現在の検索クエリ・オプションを維持しつつ切替先モードのアダプタで自動的に再検索およびハイライト再生成を行い、`readonlyChanged` 受信時は置換 UI の表示/非表示を即時更新する。

#### 5. 例外系 & ガード条件

- `readonly === true` または `editorMode === 'preview'` の場合、置換トグルボタンおよび置換行（`#replace-row`）は非表示とし、置換起動コマンド／ショートカット実行時も検索のみで開く。
- 無効な正規表現が入力された場合、JavaScript エラーでクラッシュさせず、入力枠の警告表示（`.input-error`）と `#find-count` の `Invalid regex` 表示を行い、検索結果を 0 件として安全に処理する。
- §15 Source モードの `Cmd+K` / `Ctrl+K` 等、派生 IDE のグローバルショートカットと衝突しうる編集ショートカットは引き続き `#raw-editor` フォーカス限定を維持する（§10 正常系 8）。

### Non-Goals

- `#mode-toolbar` への検索ボタン UI 追加（最小変更・YAGNI 原則に基づき、Workbench キーバインド／コマンド＋Webview ショートカットで統一）
- 複数ファイルを跨ぐワークスペース横断検索・置換（VS Code 標準 Search ビューの責務）
- Preview モードまたはファイル Readonly 状態での置換実行
- 正規表現キャプチャグループ（`$1`, `$2` 等）の置換展開構文（`replaceText` はリテラル文字列として扱う）

### Related Tests

- [doc/test/testspec-search-broken-fix.md](../test/testspec-search-broken-fix.md) — **新規作成対象（後続 `spec-test-design`）**: Workbench `md-wysiwyg-editor.find` / `replace` コマンド＆キーバインドと `openFind` `{ showReplace }` postMessage（アクティブパネル不在時 no-op 含む）、Webview 広範ショートカットスコープ（`document.body`, `#mode-toolbar`, `#editor-workspace`, Preview, Readonly, macOS `Opt+Cmd+F` `KeyF`）、`replace()` / `replaceAll()` 直後の `#find-count` 残存件数即時同期、Visual `docChanged` 時のクエリ・`matchCase` 保持と `Decoration` 再計算、Marp Preview 非同期 `previewMarpHtml`（`previewSurface = "marp"`）時のアダプタ同期・再検索
- [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) — TC-170–176, TC-179–180（検索・置換ウィジェット基本操作・正規表現耐性・RO/Preview ガード）
- [doc/test/testspec-issue-31-test-review.md](../test/testspec-issue-31-test-review.md) — `TC-I31-018`（JSDOM `FindWidget` 実ランタイム検証）、`TC-I31-037`（`contributes.commands` と `activationEvents` の全件一致 — `find` / `replace` 追加後も全 18 件一致）、`TC-I31-040`（ショートカットスコープ検証 — `document.body` での `Cmd+K` 非消費は維持し、`document.body` での `Cmd+F` / `Cmd+H` は本仕様是正に伴い `FindWidget` 起動へ更新）

### Spec Gaps

- なし（Workbench コマンド／キーバインド／`openFind` 契約、Webview 内ショートカット広範スコープ是正・`Opt+Cmd+F` 対応、置換後 `#find-count` 即時同期、Visual `docChanged` ハイライト追随、Marp 非同期描画アダプタ同期は本節および §1 / §10 / AD-028 で確定）

---

## §12 PlantUML レンダリング（ローカル実行・アプローチ B）

### 概要

Markdown 内の ````plantuml ... ```` コードブロックを、ローカルの PlantUML 実行環境（Java / `plantuml.jar` / `plantuml` コマンド）を用いて SVG に非同期レンダリングし、Webview 上に図として表示する（アプローチ B）。
機密情報保護のため外部公開サーバーへの図ソース送信は行わない（AD-PLANTUML-001）。
ローカルに PlantUML 実行環境が存在しない場合は、ユーザーの編集作業を妨げないよう **図プレビュー領域を非表示（通常のフェンスブロック扱い）** とし、エラーダイアログ等を出さずに静かにフォールバックする（AD-PLANTUML-002）。

### Inputs & Types

| 入力 | 型 | 必須 | 備考 |
|------|-----|------|------|
| `plantumlSource` | `string` | はい | ````plantuml```` フェンス内のテキスト |
| `jarPath` | `string` | 任意 | 設定 `md-wysiwyg-editor.plantuml.jarPath`（未指定時は環境変数 `PLANTUML_JAR` または PATH 探索） |
| `customCommand` | `string` | 任意 | 設定 `md-wysiwyg-editor.plantuml.command`（未指定時は `plantuml` または `java`） |

### Outputs & Failure Returns

| 条件 | 戻り値 / 表示 | 備考 |
|------|--------------|------|
| 成功（実行環境あり＋構文正常） | ブロック内に SVG 図描画（Markdown では図下にソース併記、Preview では図のみ表示） | DOMPurify サニタイズ後に描画 |
| 実行環境なし（未検出） | **図プレビュー領域を非表示**（通常のコードブロックとして表示） | エラーダイアログは出さない（ユーザー要件）。Output に debug 記録のみ |
| 構文エラー / プロセス失敗 | エラーメッセージ枠（`.plantuml-error`）または図プレビュー非表示 | Document 正本は一切破壊しない |
| レンダリングタイムアウト（5秒超過） | プロセス強制 kill ＋ タイムアウト警告 | Webview やエディタをフリーズさせない |

### Behavior

1. **ローカル環境探索**:
   - Extension Host 起動時およびレンダリング要求時に、指定された jar パス、PATH 上の `plantuml`、または `java -jar` の存在を確認する。
2. **非同期レンダリング**:
   - Webview から debounce（約 400ms）後にソースが Extension Host へ送信される。
   - Extension Host の `PlantUmlRenderer` が `child_process.spawn` を使用して標準入力経由でソースを渡し、SVG 出力を受け取る。
   - キャッシュ機構: ソース文字列のハッシュ値によりレンダリング結果をメモリキャッシュし、重複実行を抑制する。
3. **安全な SVG 描画 & サニタイズ**:
   - 受信した SVG は Webview 内で DOMPurify（Mermaid と同様、`foreignObject` / テキスト要素を安全に許可しつつ `<script>` やイベントハンドラを除去）を通じてサニタイズされた上で DOM に挿入される。
4. **モード別表示**:
   - **Visual (`markdown`) モード**: 図（`.plantuml-preview`）の下にソースコードエディタ（`.plantuml-source`）を表示し、編集可能。
   - **Preview (`preview`) モード**: 図のみを表示し、ソースは非表示（`display: none`）。編集イベントは送らない（厳密 RO）。
   - **Raw (`raw`) モード**: 通常のテキスト。
5. **NodeView 誤 dirty 防止ガード（`auto-sync-dirty-fix` / AD-021）**:
   - `plantuml` NodeView には `mermaid` NodeView と同等の `ignoreMutation`（`code` 要素外の DOM 変更を無視）および `stopEvent`（`code` 要素外のイベントを抑止）を付与し、非同期 SVG 描画等の DOM 更新がエディタ本文変更として誤認され `dirty` 化することを防止する。

---

## §13 ドキュメントエクスポート機能（HTML / PDF / DOCX / PPTX 変換）

### 概要

編集中のドキュメントを、共有や提出、印刷に適した各種フォーマット（スタンドアロン HTML、PDF、DOCX、PPTX）に変換・出力する機能を提供する。`MarkdownDocument` を正本とし、全 5 エクスポートコマンド（`exportDocument`, `exportHtml`, `exportPdf`, `exportDocx`, `exportPptx`）で Custom Editor の未保存バッファおよび Dirty Save Check・URI スキーム保全・外部 CLI 安全性（`shell: false`、ローカル優先探索、タイムアウト）を一貫して保証する（`issue-31-test-review` AD-005, AD-006, AD-007, C-1）。

### Inputs & Types

| 入力 | 型 | 必須 | 最小 | 最大 | 備考 |
|------|-----|------|------|------|------|
| `targetUri` | `vscode.Uri` | はい | — | — | 引数 URI、またはアクティブ Custom Editor / Text Editor の URI。`file` / `vscode-remote` / `untitled` スキームを考慮し `vscode.Uri` 演算（`joinPath` / `with`）と `vscode.workspace.fs` で処理 |
| `exportFormat` | `'html' \| 'pdf' \| 'docx' \| 'pptx'` | はい | — | — | `exportDocument` は QuickPick で選択、個別コマンドは形式固定 |
| `saveUri` | `vscode.Uri` | 保存先指定時 | — | — | `showSaveDialog` で選択（通常 PDF 印刷フォールバック除く） |
| `documentSource` | `string` | 自動取得 | 0 B | — | `MarkdownEditorProvider` 管理下の開いている `MarkdownDocument.markdownText` を最優先参照し、未開時のみ `vscode.workspace.textDocuments` → `vscode.workspace.fs.readFile` を参照（AD-006） |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 成功（HTML / Marp PDF / DOCX / PPTX） | 指定 `saveUri` へファイル出力 + `InformationMessage` | HTML は `Open in Browser` アクション付き |
| 成功（通常 PDF フォールバック） | 一時 HTML をブラウザで開き印刷手順を `InformationMessage` 通知 | `os.tmpdir()` に出力 |
| 対象ファイルなし | Warning（`Open a Markdown file first to export.`） | 処理中断 |
| Dirty Gate キャンセル / 保存失敗 | エクスポート中断（出力ファイル生成なし） | 保存失敗時は ErrorMessage + Output |
| ダイアログキャンセル（QuickPick / SaveDialog） | 無害に中断（出力なし） | — |
| 外部 CLI 未導入 / オフライン / タイムアウト | Warning または ErrorMessage + Output（Marp CLI / Pandoc） | クライアント・Host をクラッシュさせない（AD-007, RK-002） |
| 非 Marp 文書で `exportPptx` | InformationMessage 通知で中断 | `marp: true` フロントマター必須 |

### Preconditions

- アクティブな `.md`（Custom Editor または Text Editor）が解決できること
- 外部 CLI（Pandoc / `@marp-team/marp-cli`）へファイルを渡す場合、対象がディスク上に保存済みのローカルアクセス可能ファイルであること（`untitled:` や未保存状態では Dirty Save Check または案内通知で安全に中断）
- 外部プロセス起動はすべて `shell: false`（引数配列渡し）とすること（AD-007 / §9）

### サポートフォーマットと変換パイプライン

| 形式 | 対象ドキュメント | 実現パイプライン | 外部依存 |
|---|---|---|---|
| **HTML** | 全 Markdown 文書 | スタンドアロン HTML 生成。エディタスタイル、ローカル画像（Base64 埋め込み）、Mermaid / PlantUML SVG を 1 ファイルに自己完結化 | なし（内蔵） |
| **PDF** | 全 Markdown / Marp | ① 通常文書: Webview 印刷ダイアログ（Print to PDF）連携。<br>② Marp 文書: `@marp-team/marp-cli` による高精度スライド PDF 出力 | Chrome / Chromium（Marp 時） |
| **DOCX** | 全 Markdown 文書 | Pandoc コマンド連携（`pandoc -f markdown -t docx`） | Pandoc |
| **PPTX** | Marp スライド文書 | `@marp-team/marp-cli` による PowerPoint プレゼンテーション（`--pptx`）出力 | Marp CLI + Chrome |

### Behavior

#### 正常系

1. **コマンドと操作導線:** コマンドパレットおよびエディタタイトルメニューから `md-wysiwyg-editor.exportDocument`（QuickPick 選択）または各個別コマンド（`exportHtml`, `exportPdf`, `exportDocx`, `exportPptx`）を起動できる。
2. **Custom Editor バッファ優先参照（AD-006 / D-3）:** `getDocumentText` および全 5 コマンドは、まず `MarkdownEditorProvider` 管理下の開いている `MarkdownDocument`（`markdownText`, `isDirty`）を参照し、Custom Editor で編集中の最新本文をエクスポート対象とする。
3. **全 5 コマンドの Dirty Gate（C-1 / D-3 / `TC-EXP-008`）:** 対象ドキュメントが未保存（`MarkdownDocument.isDirty` または `TextDocument.isDirty`）である場合、HTML・通常 PDF・Marp PDF・DOCX・PPTX のいずれにおいてもエクスポート前に保存確認ゲート（Save / Cancel）を提示し、Save 成功後のみエクスポートを実行する。
4. **URI スキーム保全（AD-005 / D-1）:** デフォルト保存先 URI（`.html` / `.pdf` / `.docx` / `.pptx`）の生成やファイル入出力は `vscode.Uri.file(uri.fsPath)` 固定を廃し、スキーム/authority（`file` / `vscode-remote`）を保持する `vscode.Uri` 演算および `vscode.workspace.fs` を使用する。
5. **Marp CLI 探索・タイムアウト・`shell: false`（AD-007 / RK-002）:** Marp PDF / PPTX 実行時は、即座に `npx -y` によるネットワーク取得へフォールバックする前にローカル実行ファイル（ワークスペース `node_modules/.bin/marp` および PATH 上の `marp`）を優先探索し、タイムアウト制御および「オフラインまたは CLI 未導入」の明瞭なエラー通知を備える。Pandoc / Marp CLI の起動はすべて `shell: false` を維持する。

#### 例外系

1. Dirty Gate で Cancel または保存失敗（Raw パース失敗・シリアライズ失敗含む）時はエクスポートを実行せず中断する。
2. `untitled:` スキームで未保存のまま外部 CLI（Pandoc / Marp CLI）を実行しようとした場合はクラッシュせず保存案内・エラー通知で中断する（内蔵 HTML 出力・通常印刷用 HTML はメモリバッファから生成可）。
3. Pandoc / Marp CLI の未導入・オフライン・タイムアウト・非ゼロ終了時は ErrorMessage/Warning + Output ログを出力する。

### Non-Goals

- Custom Editor バッファから外部 CLI 用の一時 `.md` ファイルを暗黙生成して未保存のまま CLI エクスポートを強行すること（Dirty Gate で保存整合を優先）
- 外部ネットワーク経由のドキュメント変換 API 送信

### Related Tests

- [doc/test/export/testspec-document-export.md](../test/export/testspec-document-export.md) — HTML/PDF/DOCX/PPTX 変換、Dirty Save Gate（`TC-EXP-008`）、Custom Editor バッファ参照、Marp CLI ローカル優先探索・タイムアウト、`shell: false`、URI スキーム保全

---

## §14 数式レンダリング（KaTeX）

### 概要

LaTeX 構文の数式記法（````math ... ```` コードブロックおよび `$$ ... $$`）を、KaTeX を用いてリアルタイムに高品質な数式としてレンダリングする。

### Inputs & Types

| 入力 | 型 | 必須 | 備考 |
|------|-----|------|------|
| `mathSource` | `string` | はい | LaTeX 記法の数式コード |
| `displayMode` | `boolean` | いいえ | ブロック数式時は `true`（既定） |

### Outputs & Failure Returns

| 条件 | 戻り値 / 表示 | 備考 |
|------|--------------|------|
| 成功（構文正常） | 数式プレビュー描画（Visual では図下ソース併記、Preview では数式のみ表示） | KaTeX レンダリング結果を DOMPurify サニタイズ後に挿入 |
| 構文エラー | 赤いエラー表示（`.katex-error`） | `throwOnError: false` でエラーを安全に捕捉しエディタをクラッシュさせない |

### Behavior

1. **NodeView 構成**:
   - `language === 'math'` または `language === 'latex'` のフェンスブロックを数式ノードとして扱う。
   - **Visual (`markdown`) モード**: 数式プレビュー（`.math-preview`）の下にソースコードエディタ（`.math-source`）を併記。
   - **Preview (`preview`) モード**: 数式プレビューのみ表示、ソースは非表示（`display: none`）。
   - **Raw (`raw`) モード**: 通常のテキスト。
2. **高速・安全レンダリング**:
   - `katex.renderToString` によりクライアントサイドで直接 HTML/MathML を生成。
   - 入力変更に対して debounce（約 200ms）を適用。
3. **NodeView 誤 dirty 防止ガード（`auto-sync-dirty-fix` / AD-021）**:
   - `math` NodeView には `mermaid` NodeView と同等の `ignoreMutation`（`code` 要素外の DOM 変更を無視）および `stopEvent`（`code` 要素外のイベントを抑止）を付与し、KaTeX 描画時の DOM 更新がエディタ本文変更として誤認され `dirty` 化することを防止する。

---

## §15 Markdown 編集支援（エディタ入力アシスト）

### 概要

Source モード（Raw エディタ）およびエディタ全般における Markdown 記法の入力・編集体験を向上させる支援機能群（AD-018）。リストの自動継続、書式トグルショートカット、スマート URL ペースト、目次（TOC）自動生成を提供する。

### 1. リスト編集支援（List Editing）

- **IME 変換保護**: Visual / Source 両モードにおいて `compositionstart`〜`compositionend`（および `isComposing === true` / `keyCode === 229`）の変換確定 `Enter` 等はリスト自動継続・インデント等のショートカットを発火させず、変換確定単位で Undo 記録ポイントを形成する。
- **自動リスト継続**: 箇条書き（`- `, `* `, `+ `）または番号付きリスト（`1. `, `2. ` 等）の行で `Enter` を押下した際、次の行へ自動的に同一種別のリストマーカーを挿入する。番号付きリストの場合は番号を自動的にインクリメント（+1）する。
- **リスト終了**: マーカーのみ（本文が空）の行で `Enter` を押下した場合、現在の行のマーカーを削除し、リストを終了して通常の空行とする。
- **インデント・アウトデント**: リスト行で `Tab` を押下した場合は 2 スペース分のインデント（ネスト深化）を行い、`Shift + Tab` を押下した場合はインデントを解除（アウトデント）する。
- **タスクリストのトグル**: ショートカットキー `Alt + C` を押下することで、カーソル行のタスクリストマーカー（`- [ ]` と `- [x]`）を相互にトグル切り替えする。

### 2. 書式ショートカットキー（Formatting Shortcuts）

Source モード（`<textarea id="raw-editor">`）において、`<textarea id="raw-editor">` にフォーカスがある場合に限定して選択テキストに対するマークアップのトグル操作を提供する（派生 IDE のワークベンチグローバルショートカット — 例: Cursor `Cmd+K`/`Cmd+L` — をフォーカス外で横取りしない — `issue-31-test-review` AD-007）。
- `Ctrl+B` / `Cmd+B`: 太字（`**text**`）トグル
- `Ctrl+I` / `Cmd+I`: 斜体（`*text*`）トグル
- `Alt+S`: 取り消し線（`~~text~~`）トグル
- `Ctrl+M` / `Cmd+M`: インライン数式（`$text$`）トグル
- `Ctrl+K` / `Cmd+K`（`raw-editor` フォーカス時のみ）: リンク構文（`[text]()`）挿入。選択テキストをラベルにして `()` 内にカーソルを配置する（URL の自動リンク変換はスマート URL ペーストを使用）

### 3. スマート URL ペースト（Smart Link Paste）および表スマートペースト連携

Source モードおよび Visual モードにおいて、文字列を選択した状態でクリップボードの URL（`http://` または `https://`）を貼り付け（Paste）した場合、選択テキストをそのまま置換するのではなく、選択テキストをラベルとして `[選択テキスト](URL)` に自動変換して挿入する。
また、クリップボードから複数行・複数列の TSV または HTML `<table>` を貼り付けた場合は、§3 のスマートペースト契約（`table-rich-editing` AD-005）に従い、自動的に Markdown テーブルとして挿入・整形する（コードブロック / インラインコード内・Readonly 時は除外）。

### 4. 目次（Table of Contents: TOC）生成・更新（AD-018, AD-032）

- **TOC 挿入・更新**: ツールバーの `TOC` ボタンまたは Visual スラッシュメニュー `/toc` から、ドキュメント内の見出しを解析し、Markdown リンク形式の階層化目次ブロックを生成・更新する（保存時の暗黙書き換えは行わない）。
- **TOC コメントタグ管理**: 目次は `<!-- TOC -->` と `<!-- /TOC -->` のコメントブロック内に生成される。既存ブロックがあれば最新の見出し構造へ更新し、なければ先頭（YAML フロントマターがある場合はフロントマター直後、CRLF 維持）へ新規挿入する。
- **対象見出しレベル範囲設定（`scope: "resource"`）**:
  - `md-wysiwyg-editor.toc.minLevel`: 整数 `1..6`（既定 `1`）。
  - `md-wysiwyg-editor.toc.maxLevel`: 整数 `1..6`（既定 `6`）。
  - 非有限値・範囲外・非整数は既定値へフォールバックまたは `[1, 6]` にクランプし、`minLevel > maxLevel` 時は例外を出さず **`maxLevel = minLevel`** に決定的にクランプする。
  - フィルタ後の見出しが 0 件の場合は `<!-- TOC -->\n<!-- /TOC -->` を出力する（`Math.min` の `Infinity` 回避、インデント段数 `>= 0`）。
- **除外コメント（`UD-003=A`）**:
  - `<!-- omit from toc -->` および `<!-- omit in toc -->`（大文字小文字非依存・前後空白許容）を、見出しの**同一行末尾**および**直前の非空行**の両方で認識し、該当見出しを **TOC 生成のみ** から除外する。
  - CommonMark コードフェンス内のコメントは除外トリガーとして認識しない。
  - **Outline パネル（§18）および `export-document.ts:209` の H1 タイトル抽出には影響させない**（全見出しを表示・抽出）。
- **プラットフォーム別スラッグ方式（`md-wysiwyg-editor.toc.slugStyle`, `scope: "resource"`）**:
  - 値域: `'github' | 'gitlab'`（既定 `'github'`、未知値は `'github'` へフォールバック）。
  - **現行 `_` 処理の検証結果と仕様契約:** 現行 `cleanHeadingForToc`（`src/utils/editor-assist.ts:298`）は `.replace(/[*_~`]/g, '')`、現行 `slugifyHeading`（`src/utils/editor-assist.ts:309`）は `.replace(/[^\p{L}\p{N}\s-]/gu, '')` で `_` をすべて削除している。既存ユニットテスト（`editor-assist.test.ts:153-198`, `document-outline.test.ts:106-140`, `link-navigation.test.ts:120-124`）は `_` 除去を前提とした期待値を含まないため、`github` / `gitlab` 両方式では**強調記法（`_italic_`）等の Markdown 装飾のみを除去し、識別子内のリテラル `_`（例: `foo_bar`）を保持**する（`Home Page` → `home-page`、`**Important** \`Code\` Note` → `important-code-note`、`日本語のセクション` → `日本語のセクション` の既存期待値は維持）。
  - **`github`（既定）:** 小文字化・トリム、`[^\p{L}\p{N}\s_-]` 除去、空白列 `\s+` を `-` へ変換。重複は `-1`, `-2`, ...。
  - **`gitlab`:** 小文字化・トリム、`[^\p{L}\p{N}\s_-]` 除去、空白列と連続 `-`（`[\s-]+`）を単一 `-` へ圧縮、先頭・末尾の `-` をトリム。重複は `-1`, `-2`, ...。
- **重複スラッグ衝突バグの修正（単射性保証 — AD-032）:**
  - 現行 `src/utils/editor-assist.ts:364-370` の `slugCounts` 方式は、`# Foo`（`foo`）→ `# Foo 1`（`foo-1`）→ `# Foo`（`count=1` → **`foo-1` 衝突**）という実在バグを持つ。
  - 修正契約: `usedSlugs = new Set<string>()` を用い、ベーススラッグが既に集合にあれば `let n = 1; while (usedSlugs.has(`${base}-${n}`)) n++; slug = `${base}-${n}`;` で未使用の最小連番を選択して `usedSlugs.add(slug)` する。これにより任意の見出し列に対して**全件重複ゼロ（単射性）**を数学的に保証する。
- **1 パス走査（性能・重複削減 — AD-034）:** `updateOrInsertTableOfContents` は全行分割＋`stepCodeFenceState` 走査の二重実行を統合し、1 パス O(N) で見出し抽出（TOC 生成）と既存 `<!-- TOC -->` マーカー位置検出を行う。

### 5. 見出しレベル上げ下げ（Promote / Demote Heading — AD-033, `UD-004=A`）

- **純粋関数**: `src/utils/editor-assist.ts` に `shiftHeadingLevels(markdown, startOffset, endOffset, delta: -1 | 1)` を追加し、Source モード（純粋関数適用）および Visual モード（TipTap トランザクション、`setHeading` / `updateAttributes`）の双方で同一契約を実装する。
- **操作対象範囲（`UD-004=A`）**: カーソル行の見出し 1 つ、または選択範囲内に含まれる見出し行のみを変更する（配下セクションのサブ見出しへのカスケード変更は行わない）。
- **境界クランプ・no-op**: レベルは常に `[1, 6]` にクランプする。対象見出しが存在しない場合、または全対象見出しがすでに境界（Promote `delta=-1` での H1、Demote `delta=+1` での H6）にある場合は **no-op** とし、ドキュメント更新・`isDirty` 化・Undo 履歴追加を行わない。
- **非破壊保護**: YAML フロントマターおよび CommonMark コードフェンス内の `# ` 行は絶対に変更しない（既存 `stepCodeFenceState` を共用）。1 操作＝1 Undo 記録ポイントで復元可能（AD-022）。
- **ショートカット・UI 接続（グローバル `package.json` `contributes.keybindings` 非追加）**:
  - **Promote（`delta = -1`、例: `##` → `#`）:** `Alt+Shift+[`（macOS: `Option+Shift+[`、物理キー `event.code === 'BracketLeft'`、`!event.ctrlKey && !event.metaKey`）
  - **Demote（`delta = +1`、例: `#` → `##`）:** `Alt+Shift+]`（macOS: `Option+Shift+]`、物理キー `event.code === 'BracketRight'`、`!event.ctrlKey && !event.metaKey`）
  - 適用スコープ: Webview 内エディタフォーカス時（`#raw-editor` および Visual TipTap）のみ。Readonly / Preview / IME 変換中（`isComposing` / `keyCode === 229`）/ `event.repeat` / ポップオーバー入力欄（`#find-widget`, `#link-input-bar`, `#image-popover`, `#outline-panel`）内は無効。併せて Visual `#toolbar` 見出し群または同等 UI アクションからも呼び出せる。
- **既存キーバインド競合検証表**:

| 候補 / 既存ショートカット | 衝突先・理由 | 採否 |
|---|---|---|
| `Cmd/Ctrl+[` / `]` | VS Code 標準インデント / アウトデントと競合 | 不採用 |
| `Cmd+Alt+[` / `]`（macOS）、`Ctrl+Shift+[` / `]`（Win/Linux） | VS Code 標準 Fold / Unfold Region と競合 | 不採用 |
| `Alt+ArrowUp` / `Alt+ArrowDown` | §3 表行移動および VS Code 行移動と競合 | 不採用 |
| `Alt+Shift+ArrowUp` / `ArrowDown` | VS Code 行コピーおよび §3 `Shift+Alt+ArrowDown` 行複製と競合 | 不採用 |
| `Shift+Alt+H` | VS Code 標準 Call Hierarchy と競合 | 不採用 |
| `Ctrl+Alt+[` / `]` | Windows/Linux 欧州配列等の AltGr 入力と競合しうる | 不採用 |
| `Alt+Shift+T` | §3 Source モード表パイプ整列トグル | 別キー（非競合） |
| `Alt+C` / `Alt+S` / `Ctrl+B,I,M,K` | §15 既存編集支援ショートカット | 別キー（非競合） |
| `Mod-Alt-1..6` | §2 TipTap StarterKit 見出し直接指定 | 別キー（非競合） |
| `Cmd/Ctrl+F`, `Opt+Cmd+F`, `Cmd/Ctrl+H`, `Cmd/Ctrl+C` | `package.json` グローバル登録（§11, §21） | 別キー（非競合） |
| **`Alt+Shift+[` / `Alt+Shift+]`**（`event.code === 'BracketLeft' \| 'BracketRight'`） | VS Code・Cursor・§2・§3・§11・§15・§21・AltGr すべて非競合。macOS Option 記号（`”` / `’`）は `event.code` + `preventDefault()` で無害化（`Alt+Shift+T` / `Opt+Cmd+F` 同型） | **採用** |

- **セクション自動採番（`1.` / `1.1.`）:** `UD-005=A` により **Phase 2 送り（Tier 1 スコープ外）**。

### Related Tests

- [doc/test/testspec-table-format-and-editor-assist.md](../test/testspec-table-format-and-editor-assist.md) — `TC-AST-001`–`009`（リスト継続・インデント・ショートカット・スマート URL ペースト・基本 TOC）
- [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) — `toc.minLevel`/`maxLevel` クランプ、`omit from toc` / `omit in toc`（TOC 限定）、GitHub / GitLab スラッグ（`_` 保持確認）、`usedSlugs` 重複衝突修正、`shiftHeadingLevels`（`UD-004=A` 非カスケード・クランプ・フェンス保護・no-op・`Alt+Shift+[/]`）（`tier1-enhancements`）

---

## §16 CSV ⇄ Markdown 表相互変換および Backlog 形式コピー＆ペースト（table-csv-and-backlog-conversion）

### 概要

Markdownファイル（`.md`）の編集体験を維持したまま、表計算ツール（Excel / スプレッドシート等）との間でCSV/TSVの相互変換、およびBacklog記法（Wiki・課題）との間でBacklog形式コピー＆ペースト連携を提供する。

### 1. CSV/TSV ⇄ Markdown 表形式の相互変換

- **CSV/TSV → Markdown 表形式**:
  - RFC 4180準拠。カンマ（`,`）およびタブ（`\t`）の出現頻度から区切り文字を自動判定。
  - セル内のカンマ、タブ、改行、二重引用符（`""` エスケープ）を適切にパースし、Markdownテーブルへ変換。
  - 変換後は既存の `table-formatter` ルールに沿ってアライメントおよびパディングを自動整形。
  - **スマートペースト連携（§3 / `table-rich-editing` AD-005）**: クリップボードからの直接貼り付け（Paste）時にも、2行×2列以上の有効な TSV（または HTML `<table>`）と判定された場合は本変換および `table-formatter` を通して Visual / Source モードへ自動テーブル挿入を行う。
- **Markdown 表形式 → CSV/TSV**:
  - Markdownテーブルのパイプ構文（エスケープパイプ `\|` を考慮）を各行・各セルへ分解。
  - カンマや改行、ダブルクォートを含むセルは `"` で囲み、内部の `"` は `""` にエスケープして出力。
- **提供コマンド**:
  - `md-wysiwyg-editor.convertCsvToMarkdownTable`: 選択中のCSV/TSVテキストをMarkdown表に置換。
  - `md-wysiwyg-editor.convertMarkdownTableToCsv`: カーソル位置のMarkdown表をCSVテキストに置換。
  - `md-wysiwyg-editor.copyTableAsCsv`: カーソル位置のMarkdown表をCSV形式テキストとしてクリップボードにコピー。

### 2. Backlog 形式コピー＆ペースト連携

- **Markdown → Backlog形式でコピー (`copyAsBacklog`)**:
  - エディタの選択範囲（またはテーブル内にカーソルがある場合はそのテーブル、未選択時はドキュメント全体）をBacklog記法へ変換し、クリップボードに格納する。
  - **表形式の変換**:
    - ヘッダ行末尾に `|h` を付与。デリミタ行（`| --- |`）は除去。
    - 各列のアライメント（§3 で設定・保持された左寄せ `:---` / 中央 `:---:` / 右寄せ `---:`）を各データセルの `LEFT:` / `CENTER:` / `RIGHT:` 接頭辞に変換。
  - **ドキュメント記法の変換**:
    - 見出し: `#` → `*`、`##` → `**`、`###` → `***`
    - 箇条書き: `-` / `*` のインデント階層 → `-`、`--`、`---`
    - 番号付きリスト: `1.` のインデント階層 → `+`、`++`、`+++`
    - コードブロック: ````lang ... ```` → `{code:lang} ... {/code}`
    - 引用: `> text` → `>>\ntext\n<<`
    - 文字装飾: `**bold**` → `''bold''`、`~~strike~~` → `%%strike%%`
    - リンク: `[title](url)` → `[[title>url]]`
- **Backlog形式 → Markdown形式で貼り付け (`pasteBacklogAsMarkdown`)**:
  - クリップボード内のBacklogテキストを読み取り、Markdown構文に逆変換してエディタのカーソル位置（または選択範囲）へ挿入する。
  - Backlogテーブル（`|h` 行、`LEFT:` / `CENTER:` / `RIGHT:` 接頭辞）をGFM Markdownテーブル（デリミタ行 `|:---|` / `|:---:|` / `|---:|` を含む）へ展開し、Visual モードでも §3 の列アライメント（`textAlign`）として描画・保持する。
  - Backlog記法（見出し、リスト、コード、装飾、引用、リンク）をMarkdown記法へ自動復元。

### 3. エディタ UI / コンテキストメニュー統合・Custom Editor フォーカス時契約（`UD-001` Option A）

### Inputs & Types

| 入力 | 型 | 必須 | 備考 |
|------|-----|------|------|
| `commandId` | 5 コマンド列挙 | はい | `convertCsvToMarkdownTable`, `convertMarkdownTableToCsv`, `copyTableAsCsv`, `copyAsBacklog`, `pasteBacklogAsMarkdown` |
| `activeTextEditor` | `vscode.TextEditor \| undefined` | Text Editor 時必須 | Text Editor フォーカス専用として動作 |
| `clipboardText` | `string` | `pasteBacklogAsMarkdown` 時 | 空文字/空白のみは Warning 通知して中断 |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| Text Editor アクティブ（正常） | エディタ置換またはクリップボード書き込み＋`InformationMessage` | `copyTableAsCsv` / `copyAsBacklog` は通知表示 |
| Custom Editor アクティブ（`activeTextEditor === undefined`） | 無言終了（silent no-op）せず **案内通知（`InformationMessage` / `WarningMessage`）を表示**（任意: `copyAsBacklog` のみ開いている `MarkdownDocument` 全体出力フォールバックを許容） | Text Editor フォーカス専用契約をユーザーへ明示（`UD-001` Option A） |
| 選択なし / 表なし / クリップボード空 | `WarningMessage` 通知して安全に中断 | — |

### Preconditions

- テキストエディタ（`vscode.window.activeTextEditor`）にフォーカスがあること（`menus.editor/context` の `when` 句は Text Editor コンテキストに整合）。
- Visual モードでの表貼り付けは §3 / §15 のスマートペースト（TSV / HTML `<table>`）を使用する。

### Behavior

- テキストエディタのコンテキストメニュー（右クリック）に変換・コピー・ペースト項目を配置（コマンドパレットからも実行可能）。
- Custom Editor（`md-wysiwyg-editor.wysiwyg`）がアクティブな状態でコマンドパレット等から上記 5 コマンドが実行された場合は、無言で何もしない状態（silent no-op）を廃止し、Text Editor（または Reopen Editor With…）での利用を案内する通知を表示する（ただし `copyAsBacklog` は開いている `MarkdownDocument` 全体の Backlog 変換コピーへのフォールバックを許容する — `UD-001` Option A）。

### Non-Goals

- Custom Editor（Visual / Source Webview）と Extension Host 間に双方向カーソル/選択範囲取得 `postMessage` ブリッジを新設し、5 コマンドすべてを Custom Editor 上で直接実行すること（`UD-001` Option A により不採用）

### Related Tests

- [doc/test/testspec-table-csv-and-backlog-conversion.md](../test/testspec-table-csv-and-backlog-conversion.md) — CSV/TSV・Backlog 変換ロジックおよび `registerTableCsvBacklogCommands` 実行テスト（Text Editor 正常系 + Custom Editor フォーカス時の案内通知）

---

## §17 行番号表示および文字数・単語数ステータス表示（line-numbers-and-document-stats）

### 概要

Source モード（Raw エディタ）での論理行番号表示と、VS Code 右下ステータスバー（`vscode.StatusBarItem`）への現在行/列・総行数・文字数・単語数（日本語 CJK＋英語混在対応・選択範囲集計）表示を提供する（AD-023）。すべて表示層のみで完結させ、`MarkdownDocument` 正本・`isDirty`・Undo 履歴には一切干渉しない。

### Inputs & Types

| 入力 | 型 | 必須 | 備考 |
|---|---|---|---|
| `markdownText` | `string` | はい | `MarkdownDocument.markdownText` 正本 |
| `cursorStatus` | Webview → Host postMessage | 任意 | `{ type: 'cursorStatus', mode: EditorMode, line: number, column?: number, selectedText?: string }` |

### Behavior

1. **Source モード左ガター（`#raw-line-numbers`）**:
   - `#raw-editor-container` 内で `#raw-line-numbers`（左ガター）と `#raw-editor-main`（`#raw-search-backdrop` + `#raw-editor`）に分離し、検索ハイライト背景の座標ズレを防ぐ。
   - 論理行番号（1-based）を表示し、`#raw-editor` の `scrollTop` と垂直スクロールを同期する。現在カーソル行に `.active-line` クラスを付与する。
2. **文字数・単語数・行/列カウント（`src/utils/document-stats.ts`）**:
   - `charCount`: 改行（`\r`, `\n`）を除外した Unicode コードポイント数。
   - `wordCount`: CJK 文字（ひらがな・カタカナ・漢字・ハングル）は 1 文字 = 1 語、非 CJK は連続語構成文字を 1 語として合算。
   - `lineCount`: 空文字は `1`、それ以外は改行区切りの論理行数。
   - `selectedText` が非空の場合は `selectedCharCount` / `selectedWordCount` も併せて集計する。
3. **VS Code ステータスバー表示（`StatusBarItem`）**:
   - Source (`raw`): `Ln X, Col Y | ... chars | ... words`
   - Visual (`markdown`): `Ln X / Total | ... chars | ... words`（現在ブロックのテキスト/比率から対応行を推定）
   - Preview (`preview`): `Total lines | ... chars | ... words`
   - 選択範囲がある場合は文字数に `(... sel)` を併記する。
   - アクティブパネル切替・パネル破棄・通常テキストエディタへのフォーカス移動時は非表示（`hide()`）とする。
4. **誤 dirty 非発生**:
   - `cursorStatus` 受信は `MarkdownDocument.updateDoc` / `isDirty` / Undo スタックを変更しない。

### Non-Goals

- Visual モード左ガターへの行番号列表示（表・図を含む WYSIWYG 表現のため、ステータスバーの `Ln X / Total` のみとする）
- ステータスバー項目クリックによる Go to Line ダイアログ実装

### Related Tests

- [doc/test/testspec-line-numbers-and-stats.md](../test/testspec-line-numbers-and-stats.md) — `TC-STATS-001`–`010`

---

## §18 見出しアウトラインパネル（document-outline）

### 概要

長文 Markdown ドキュメントの見出し構造（H1〜H6）を左サイドパネル（`#outline-panel`）に階層表示し、Visual / Preview / Source の全モードでクリックジャンプおよび現在見出しハイライトを提供する（AD-024）。表示層のみで完結させ、Readonly 時も利用可能とし、`MarkdownDocument` 正本や `isDirty` には一切干渉しない。

### Behavior

1. **開閉トグル（`Outline` ボタン）**:
   - `#mode-toolbar` に非モードアクションボタン `Outline`（`data-action="toggle-outline"`、`data-mode` なし）を配置し、押下で `#outline-panel` を開閉する（`aria-pressed` 同期、`editorMode` 不変）。
   - パネル内閉じるボタン（`#outline-close-btn`）でも閉じられる。
2. **見出し抽出と階層表示（`extractOutlineHeadings`）**:
   - 既存の TOC 生成（§15 / `src/utils/editor-assist.ts`）と同一規則で YAML フロントマター・コードフェンスを除外し、H1〜H6 の `{ level, text, slug, line, index }` を抽出する。
   - `extractOutlineHeadings(markdown, options?)` は後方互換のオプショナル第 2 引数（`minLevel`, `maxLevel`, `slugStyle`, `respectOmitComment`）を受け付け、省略時は既定 `minLevel: 1, maxLevel: 6, slugStyle: 'github', respectOmitComment: false` とする。
   - **`<!-- omit from toc -->` / `<!-- omit in toc -->` 除外コメントは TOC 生成のみに適用する（`UD-003=A`）。** Outline パネルでは `respectOmitComment: false`（既定）を維持して**全見出しを表示**し、`src/commands/export-document.ts:209` の H1 タイトル抽出も引数未指定のため一切影響を受けない。
   - スラッグ生成は `usedSlugs` Set による単射性修正および `_` 保持契約（§15.4）を共用する。Outline パネルはアンカー整合のため任意で `slugStyle`（`md-wysiwyg-editor.toc.slugStyle`）を参照してよい。
   - `data-level` 属性（`1`〜`6`）と外部 CSS でインデント表示し、見出し 0 件時は `No headings` を表示する。
3. **クリックジャンプと現在位置追従**:
   - **Source (`raw`)**: `findLineStartOffset` で対象見出し行先頭へカーソル移動・スクロールし、行番号ガターおよびステータスバーを更新する。
   - **Visual (`markdown`) / Preview (`preview`)**: `#editor`（Marp 時は `#preview-marp-root`）内の対応見出し要素へ `scrollIntoView` する。
   - スクロールおよび編集追従でアクティブ項目（`.outline-item.active`）を更新する。

### Non-Goals

- アウトライン上でのドラッグ＆ドロップによる見出し並び替え
- VS Code 標準エクスプローラ Outline ビューへの独自ツリープロバイダ登録

### Related Tests

- [doc/test/testspec-document-outline.md](../test/testspec-document-outline.md) — `TC-OUT-001`–`009`
- [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) — `omit from toc` 付き見出しが Outline に全件表示されること（`UD-003=A`）、`usedSlugs` 重複衝突修正、`export-document.ts:209` H1 抽出互換（`tier1-enhancements`）

---

## §19 リンクのクリック遷移およびミニポップオーバー（link-navigation-and-popover）

### 概要

Visual / Preview モード上のリンク（`<a href>`）に対する安全な遷移と編集用ミニポップオーバー（`#link-popover`）を提供する（AD-025）。危険スキームは Host / Webview 双方で厳格にブロックし、遷移操作は `isDirty` を変更しない。

### Behavior

1. **操作モード別の振る舞い**:
   - **Preview モード / Readonly 時**: リンクの通常クリックで遷移する。
   - **Visual モード（非 RO）**: `Cmd/Ctrl+Click` で直接遷移、通常クリックで `#link-popover`（URL プレビュー / Open / Edit / Unlink）を表示する。
2. **遷移種別とセキュリティ境界（§9 / AD-010）**:
   - **同一文書アンカー（`#slug`）**: Webview 内で該当見出しへスクロール（§18 見出し抽出と共用）。
   - **外部 URL**: `https:` / `http:` / `mailto:` のみ許可し、Host 経由で `vscode.env.openExternal` を呼ぶ。
   - **相対ファイルリンク**: Host 側で `vscode.Uri.joinPath` により `file` / `vscode-remote` スキームを保全解決し、存在確認後に `vscode.open` で開く（`untitled:` または未存在時は Warning 通知）。
   - **危険スキーム**: `javascript:`, `data:`, `file:`, `vbscript:`, `command:`, プロトコル相対 `//...`, 制御文字を含む URL はブロックし Warning 通知＋ログ記録する。
3. **Undo / Dirty 整合**:
   - `Edit` / `Unlink` は 1 操作＝1 Undo 記録ポイントとして Host に同期する（AD-022）。遷移操作のみでは `isDirty` を変更しない。

### Related Tests

- [doc/test/testspec-link-navigation.md](../test/testspec-link-navigation.md) — `TC-LINK-001`–`010`

---

## §20 スラッシュコマンドメニュー（slash-command-menu）

### 概要

Visual モード（非 Readonly）において、行頭または空白直後の `/` 入力でフローティング候補メニュー（`#slash-menu`）を表示し、キーワード絞り込みとキーボード操作のみで各種ブロック（見出し・リスト・表・コード・Mermaid・PlantUML・KaTeX 数式・引用・水平線・TOC）を挿入できる（AD-026）。

### Behavior

1. **起動トリガーとガード**:
   - **Visual モード（`editorMode === 'markdown'`）かつ非 Readonly** のみ有効。
   - 行頭または空白文字直後の `/[a-zA-Z0-9_-]*` に一致した場合のみ起動する。URL 途中（`https://...`）や語中（`a/b`）では起動しない。
   - IME 変換中（`isComposing === true`）、`codeBlock` 内、`code` インラインマーク内、および範囲選択中は起動しない。
2. **対応ブロック（14 項目）**:
   - Heading 1–3, Bullet List, Ordered List, Task List, Table, Code Block, Mermaid Diagram, PlantUML Diagram, Math Block (KaTeX), Blockquote, Horizontal Rule, Table of Contents。
3. **キーボード操作と Undo 整合**:
   - `/` に続くキーワードでリアルタイム絞り込み、`ArrowUp` / `ArrowDown` で選択移動、`Enter` / `Tab` で確定、`Escape` で閉じる。
   - 確定時はトリガー文字列（`/...`）を削除して対象ブロックを挿入し、1 操作＝1 Undo 記録ポイントとして Host に同期する（AD-022）。

### Related Tests

- [doc/test/testspec-slash-commands.md](../test/testspec-slash-commands.md) — `TC-SLASH-001`–`009`

---

## §21 クリップボードコピーおよび選択コンテキストメニュー（clipboard-copy）

### 概要

Visual（`markdown`）・Source（`raw`）・Preview（TipTap RO / Marp）の全モードにおいて、OS 標準ショートカット（macOS `Cmd+C` / Windows・Linux `Ctrl+C`）による **デフォルト書式付きコピー**（HTML + plain text）と、文字選択後の右クリックメニューからの **書式無しコピー（Copy as Plain Text）** を確実に提供する。

### Inputs & Commands

| 識別子 | 種別 | 契約 |
|---|---|---|
| `md-wysiwyg-editor.copy` | Workbench コマンド / keybinding | `ctrl+c`（mac: `cmd+c`）、`when: "activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen"`。アクティブパネルへ `requestCopy { plainTextOnly: false }` を送信 |
| `md-wysiwyg-editor.copyPlainText` | Workbench コマンド | アクティブパネルへ `requestCopy { plainTextOnly: true }` を送信 |
| `requestCopy` | Host → Webview `postMessage` | `{ type: 'requestCopy'; plainTextOnly: boolean }`。アクティブパネル不在・破棄時は安全な no-op |
| `copyText` | Webview → Host `postMessage` | `{ type: 'copyText'; text: string }`。非空文字列のみ `vscode.env.clipboard.writeText(text)` へ書き込み |

### Behavior

1. **デフォルト書式付きコピー（`Cmd/Ctrl+C` / 右クリック `Copy`）**:
   - `<input>` / `<textarea>`（`#raw-editor`, `#find-input`, `#replace-input`, `#link-url-input` 等）フォーカス時は選択文字列をプレーンテキストとしてコピーする。
   - Visual / Preview（TipTap RO / Marp）では `window.getSelection()` から HTML とプレーンテキストを生成し、`navigator.clipboard.write([new ClipboardItem({ 'text/plain', 'text/html' })])` で書式付き書き込みを行う。Webview 権限制約や非対応環境で失敗した場合は Host 経由 `copyText`（プレーンテキスト）へ自動フォールバックする。
   - **先頭行の書式保持**: `range.cloneContents()` が `<li>` 途中や見出し・インライン要素（`<h2>`, `<strong>` 等）の途中開始により親タグを欠落させた場合、`range.commonAncestorContainer` から `#editor` / `.ProseMirror` / `#preview-marp-root` の手前まで書式タグを遡ってラップし、二重ラップを避けつつ先頭行の書式（`<ul>`/`<ol>`/`<li>`/`<h2>`/`<strong>` 等）を保持する。
   - IME 変換中（`isComposing` / `keyCode === 229`）、`Alt` / `Shift` 併用、および選択テキストが空の場合は消費せず何もしない（クリップボードを上書きしない）。
2. **書式無しコピー（`Copy as Plain Text`）と右クリックメニュー**:
   - 文字選択中にテーブルセル外（または Readonly / Preview / Source）で右クリックすると `#selection-context-menu`（`Copy` / `Copy as Plain Text`）を表示する。選択が空のときは表示しない。
   - Visual モード非 RO でテーブルセル（`td, th`）上を右クリックしたときは `#table-context-menu` 先頭に `Copy` / `Copy as Plain Text` を表示し、選択テキストがある場合はキャレット移動による選択解除を行わない。
   - メニューは `mousedown` で `preventDefault()` して選択範囲を保護し、クリック・`Escape`・`resize`・`scroll` で閉じる。
   - `Copy as Plain Text` は Host 経由 `copyText` によりプレーンテキストのみを確実に書き込む。
3. **箇条書きのプレーンテキスト正規化**:
   - 選択範囲に `<li>` が含まれる場合、`<li>` 内 `<p>` およびリスト項目間の二重改行を単一 `\n` に整える（ネストしたリストおよび 1 行目途中からの選択を含む）。
   - リスト外（通常段落）から開始した選択では段落境界の空行（`\n\n`）を維持する。
4. **Preview ガード**:
   - `attachPreviewGuard()` は `event.key.toLowerCase()` に加え物理キー `event.code === 'KeyC' | 'KeyA' | 'KeyF'` を素通しする。

### Related Tests

- [doc/test/testspec-clipboard-copy.md](../test/testspec-clipboard-copy.md) — `TC-COPY-001`–`016`

---

## §22 Tier 1 強化・不変条件・性能契約（tier1-enhancements）

### 概要

Git 管理下で技術ドキュメントを編集するチーム向けの Tier 1 強化 3 機能（#8 出力 Markdown 記法統一設定 §8、#4 画像保存先/命名カスタマイズ・安全境界検証・symlink 防御 §7/§9、#6 TOC オプション拡充・見出しレベル上げ下げ §15/§18）の横断契約、解決済みユーザー決定（`UD-001`〜`UD-005`）、数学的/安全不変条件・PBT 検証対象、および実測ベースの性能・コード規模ベースラインを定義する（AD-029〜AD-034）。

### Inputs & Types

新規追加する VS Code 設定（全 11 項目、`scope: "resource"`、新規 npm 依存ゼロ、`engines.vscode: ^1.123.0` 維持）:

| 設定キー | 型 / 値域 | 必須 | 既定値 | 備考 / 影響節 |
|---|---|---|---|---|
| `md-wysiwyg-editor.format.bullet` | `'-' \| '*' \| '+'` | 任意 | `'-'` | §8（AD-029） |
| `md-wysiwyg-editor.format.emphasis` | `'*' \| '_'` | 任意 | `'*'` | §8（AD-029） |
| `md-wysiwyg-editor.format.strong` | `'**' \| '__'` | 任意 | `'**'` | §8（`toMarkdown` 渡し時に `'*' \| '_'` 変換） |
| `md-wysiwyg-editor.format.rule` | `'-' \| '*' \| '_'` | 任意 | `'-'` | §8（AD-029） |
| `md-wysiwyg-editor.format.listItemIndent` | `'one' \| 'tab' \| 'mixed'` | 任意 | `'one'` | §8（AD-029） |
| `md-wysiwyg-editor.image.saveDirectory` | `string`（トークン可） | 任意 | `'img'` | §7, §9（AD-030。不正値は `'img'` フォールバック） |
| `md-wysiwyg-editor.image.fileNameTemplate` | `string`（トークン可） | 任意 | `'image-${seq:4}'` | §7, §9（`${seq:N}` の `N ∈ [1, 8]`、拡張子固定） |
| `md-wysiwyg-editor.image.promptForFilename` | `boolean` | 任意 | `false` | §7（**`UD-001=A`**: 単一貼付/D&D のみ、複数 D&D スキップ） |
| `md-wysiwyg-editor.toc.minLevel` | 整数 `1..6` | 任意 | `1` | §15（AD-032。範囲外クランプ） |
| `md-wysiwyg-editor.toc.maxLevel` | 整数 `1..6` | 任意 | `6` | §15（`minLevel > maxLevel` 時は `maxLevel = minLevel`） |
| `md-wysiwyg-editor.toc.slugStyle` | `'github' \| 'gitlab'` | 任意 | `'github'` | §15, §18（未知値は `'github'` フォールバック） |

**解決済み User Decisions（`UD-001`〜`UD-005` すべて A）:**

| ID | 決定内容 |
|---|---|
| `UD-001` | `md-wysiwyg-editor.image.promptForFilename` 既定 `false`（ON 時のみ単一貼付/D&D で `showInputBox`、複数 D&D はスキップ） |
| `UD-002` | 画像リンクは**常にドキュメント相対**（`../../assets/img/foo.png` 等）。`image.pathStyle` / `rootRelative` 設定は追加しない |
| `UD-003` | `<!-- omit from toc -->` / `<!-- omit in toc -->` は **TOC 生成のみ**から除外（Outline §18・`export-document.ts:209` H1 抽出は非影響） |
| `UD-004` | 見出し Promote/Demote はカーソル行の見出し 1 つ／選択範囲内の見出しのみ（非カスケード）、`[1, 6]` クランプ、境界時 no-op |
| `UD-005` | セクション自動採番（`1.` / `1.1.`）は **Phase 2 送り**（Tier 1 スコープ外） |

### Outputs & Failure Returns

| 条件 | 戻り値 / ステータス | 備考 |
|------|-------------------|------|
| 全既定値でのアップグレード | 既存挙動・出力 Markdown・画像保存先・TOC とバイト完全互換 | 既存ユーザーへの無断差分ゼロ（AD-029〜AD-032） |
| 不正設定・不正テンプレート・symlink 逸脱 | 例外・モーダル連発なしで安全な既定フォールバック／拒否＋`OutputChannel` 概要ログ | パス全文・本文・秘密値はログ出力しない（AD-015, AD-030） |
| マイクロベンチマーク計測 | 5 KB / 100 KB / 500 KB コーパスでの変更前後 p50/p95 ms・`heapUsed` を実測記録 | 未計測の「100 倍高速化」等の虚偽主張は禁止（AD-034） |

### Preconditions

- 既存 `engines.vscode: ^1.123.0`、Webview CSP（`'unsafe-inline'` 不使用、nonce 維持、DOM インライン `style` 禁止）、新規 npm 依存ゼロを厳守すること
- 既存 `src/test/helpers/pbt.ts` / `src/test/suite/unit/properties.test.ts` を再利用すること（`properties.test.ts:521-541` の stateful ラン間状態リセット漏れを先に是正すること — RK-046）

### Behavior

#### 1. 数学的・安全不変条件（Provable vs PBT 反例探索）

| 機能 / 対象 | 証明可能な不変条件（構築/型/代数で保証） | PBT ファジングによる反例探索対象 |
|---|---|---|
| **#8 Markdown 出力記法**（§8） | (1) `resolveSerializeOptions` 全域性・許可リスト閉包（例外ゼロ）<br>(2) `_lastSerializedCache` キーは全 `SerializeOptions` に対する単射（stale 返却ゼロ）<br>(3) 同一 `(doc, opts)` の決定性（byte-identical）<br>(4) 設定変更単独で `isDirty` 不変 | (1) 全オプション組合せでの 2 回往復収束 `serialize(parse(s)) === s`（`emphasis: '_'`+`strong: '__'`、`bullet: '*'`+`rule: '*'`、`listItemIndent: 'tab'`+taskList 含む）<br>(2) 記法変更時の AST 意味保全<br>(3) 敵対的 JSON 設定値に対するフォールバック全域性 |
| **#4 画像保存・命名・境界検証**（§7, §9） | (1) 受理パスは `allowedRoot` の真の子孫・許可拡張子・非ドットファイル（ルート自身不可）<br>(2) `file`/`vscode-remote` スキーム/authority 保全、`untitled:` 拒否<br>(3) `file:` 画像保存（書込前）・表示投影（`image-uri-rewrite.ts`、ホイスト済み `fs.realpathSync(allowedRoot)`＋`ENOENT` モック互換）・HTML エクスポート（読取前）での `realpath` 境界閉包＋`hasAllowedDisplayImageExtension(realTarget)` 検証（`path-security.ts` は `isSameRealPath` / `isRealPathWithinRoot` で `win32` 大文字小文字非依存比較）<br>(4) `.git` / Windows 予約デバイス名 / `\` / NUL / 末尾 `.`・空白の拒否<br>(5) 衝突時 `-2`, `-3`, ... 自動サフィックスによる非上書き<br>(6) `vscode-webview://`・OS 絶対パス非漏洩（`originalSrc` 最優先 + 欠落時は `img/` 安全復元のみ・不一致時 `''`） | (1) `..` / `%2e%2e` / `%252e%252e` / 混在スラッシュ / `//` / `C:\` / `.png` / `CON.png` / `.git/a.png` 回避ファジング<br>(2) 任意リネーム・`${name}` 文字列の単一セグメント安全化・120 文字上限・拡張子保全<br>(3) 正規表現メタ文字（`$.+([`）含むテンプレートの連番抽出非クラッシュ・狭義単調増加<br>(4) カスタムフォルダ（空白・日本語・`../../shared/`）での `rewriteImageSrcForDisplay` → `serializeMarkdown` ドキュメント相対パス保全 |
| **#6 TOC・見出し操作**（§15, §18） | (1) `minLevel, maxLevel ∈ [1, 6]` かつ `minLevel <= maxLevel`（クランプ）<br>(2) インデント段数 `>= 0`（例外ゼロ）<br>(3) **`usedSlugs` Set によるスラッグ単射性（全件重複ゼロ）**<br>(4) 見出し 0 件時 `<!-- TOC -->\n<!-- /TOC -->`（`Infinity` 回避）<br>(5) Promote/Demote 結果レベル `∈ [1, 6]`、フロントマター/コードフェンス不変、境界時 no-op<br>(6) 全走査の線形時間終了性 O(N) | (1) 重複・類似（`# Foo` / `# Foo 1` / `# Foo`）・CJK・記号・`_` 含有・空化見出し列での重複ゼロ＋禁止文字ゼロ<br>(2) ランダム文書（frontmatter/CRLF/フェンス内偽 TOC・偽見出し/`omit from toc`）× ランダム設定での TOC 更新冪等性<br>(3) GitHub / GitLab スラッグ決定性<br>(4) Promote/Demote 逆元性（`h ∈ [2, 6]` で `demote(promote(h)) === h`、`h ∈ [1, 5]` で `promote(demote(h)) === h`）とフェンス非破壊 |
| **既存接触モジュール・PBT ハーネス** | `MarkdownDocument` 履歴長 `∈ [0, MAX_UNDO_HISTORY]`、fallback doc 保存絶対拒否、`stepCodeFenceState` 状態遷移閉包 | `properties.test.ts:521-541` の stateful テスト各 run 独立初期化是正、`pbt.ts` 数値シュリンク拡張、`Missing`/`Partial` 項目（`editor-assist.ts` 全体、`isSafeImagePath` 本体、`rewriteImageSrcForDisplay`、`resolveRealPathWithinRoot`、隣接 `<del>`、CSV/Backlog 未カバー境界、`document-stats` 全角英数、`is-marp-document` 行末コメント、`yaml-frontmatter` CRLF 等）の PBT 拡充 |

#### 2. 性能・コード削減の正直なベースラインと検証目標（AD-034）

- **過大要求の明確な否認:** Phase B（`39b6859`）と Phase D（`48d9089`）完了済みであり、remark/unified・ProseMirror・VS Code FS IPC が支配的なため**エンドツーエンド 100 倍高速化は成立しない**。また `HEAD 48d9089` 実測の手書き本番コードは 41 ファイル・20,374 行（`src/` 38 ファイル 11,255 行、`media/` 手書き 3 ファイル 9,119 行；別途 `src/test/` 67 ファイル 23,749 行）であり、**機能・テスト契約を壊さずにリポジトリ全体の 50%（約 10,187 行）を削除することは不可能**である。未計測・非現実的な主張は行わない。
- **実測ベースのピンポイント最適化対象:**
  1. `src/utils/image-uri-rewrite.ts:211-220` `rewriteImageUrisInDocJson`: `docJson.includes('"image"')` 高速スキップ（画像 0 件文書での `JSON.parse` / 再帰走査 / `JSON.stringify` 回避）。
  2. `src/utils/editor-assist.ts:450-510` `updateOrInsertTableOfContents`: 1 パス O(N) 化（2 回分割・2 回フェンス走査統合、約 25〜35 行削減見込み）。
  3. `realpath(allowedRoot)` ホイスト: HTML エクスポート（`export-document.ts` の `cachedRealBase`）および表示投影（`image-uri-rewrite.ts` の `RealRootCache`）での呼び出しスコープ単位 1 回取得。
  4. `src/serializers/markdown-serializer.ts:231-234` `tableContentFingerprint`: 大表での再帰コピー負荷をプロファイル計測し、ボトルネック確認時のみ最適化。
  5. `export-document.ts` / `markdown-editor-provider.ts` 間での `resolveRealPathWithinRoot` 共通化（重複排除）。
- **マイクロベンチマーク計測計画:** コンパイル済み `out/` を Node で直接実行し（`process.hrtime.bigint()` + `process.memoryUsage().heapUsed`）、5 KB / 100 KB / 500 KB（`LARGE_FILE_THRESHOLD_BYTES`）コーパスで (a) `parseMarkdown` + `serializeMarkdown`（aligned/compact・大表）、(b) `extractOutlineHeadings` + `updateOrInsertTableOfContents`（500 見出し）、(c) `rewriteImageUrisInDocJson`（画像 0 件 / 100 件）+ `isSafeImagePath`（10,000 回）の変更前後 p50/p95 ms を実測報告する。
- **モノリス肥大化抑止:** 新規ロジックは `src/utils/` の純粋関数（および symlink 実パス検証用 Node `fs` 分離モジュール）へ集約し、`markdown-editor-provider.ts`（1,939 行）・`media/editor.ts`（6,776 行）への変更は薄い配線のみに留める。

### Non-Goals

- 提案一覧 #1, #2, #3, #5, #7, #9
- セクション番号の自動採番（`1.` / `1.1.` — `UD-005=A` により Phase 2 送り）
- ワークスペースルート相対画像リンク（`/assets/...` — `UD-002=A` により不採用）
- markdownlint の完全な任意ルールエンジン内蔵
- 既存機能・テスト契約の破壊的削除および虚偽の 100x 高速化 / 50% 削除主張
- 新規 npm 依存パッケージの追加、`engines.vscode` 引き上げ、Webview CSP 緩和

### Related Tests

- [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) — **作成済**: #8 / #4 / #6 全契約、不変条件・PBT 反例探索・既存バグ PBT 回帰監査項目、および 5 KB / 100 KB / 500 KB 実測ベンチマーク手順（`tier1-enhancements`）

### Spec Gaps

- なし（`UD-001`〜`UD-005` 全件 resolved、`slugStyle` の `_` 処理・重複スラッグ衝突修正・`_lastSerializedCache` フルキー化・`cleanImageSrc`/`originalSrc`/`displaySrc` 契約・`vscode-remote` 非対称性・`Alt+Shift+[/]` 競合検証・性能/削減ベースラインすべて確定）

---

| ID | 内容 | 本仕様での扱い |
|----|------|---------------|
| RK-001 | HTML 混在による Git diff 可読性低下 | AD-013 で緩和。レビューはプレビュー推奨 |
| RK-002 | 非標準 MD のポータビリティ | UD-001 承知のトレードオフ |
| RK-003 | XSS / 悪意ある HTML | §9 必須 |
| RK-004 | 大規模ファイル・多数 Mermaid の性能 | 500 KB 警告、最適化は backlog |
| RK-005 | 孤児画像蓄積 | UD-007、自動削除は backlog |
| RK-006 | GFM 表と HTML 表の混在 | スタイルガイド推奨 |
| RK-007 | Mermaid/Marp バージョン差異 | lockfile 固定推奨 |
| RK-008 | Custom Editor と LSP 競合 | MVP 非対応、backlog |
| RK-009 | stack 未確定時の CI 不明確 | AD-001 完了（`.cursor/stack.md` active 化） |
| RK-010 | 番号付きタスク記法 `1. [ ]` の番号喪失 | unordered タスクへ正規化（§2 / §8）。GFM 往復優先 |
| RK-011 | 複合 mark のネスト順入れ替わり | 意味保持・byte 一致非要求（§2 / §8） |
| RK-012 | 引用の非 paragraph 子保持による初回保存 diff | データ保全側。paragraph-only フィルタ廃止（§2 / §8） |
| RK-013 | `isMarpDocument()` 偽陽性で非 Marp が Preview 時 Marp 描画 | 既存検出ロール維持（§6） |
| RK-014 | `allowedRoot` 外の手書き相対パスは引き続き非表示 | paste 経路（§7）および `allowedRoot` 内ドキュメント相対参照が主用途（既定 `img/`） |
| RK-015 | 画像ディレクトリ内 SVG の XSS | CSP + サニタイズ（§9）。Mermaid SVG とは別 |
| RK-016 | Preview Marp 再描画の性能 | Document 更新のたび Host `marp.render` — debounce は backlog（RK-004 同様） |
| RK-017 | TC-077「三点 Preview ≠ Marp Preview」の意味更新 | 別 UI インスタンスは残るが Preview でも Marp 描画可（§1 / §6） |
| RK-018 | `markdown.showPreview` はタブ index / 「すぐ右隣」を指定できない。Preview シングルトン再利用で毎回新規タブにならない場合がある | 必須は同一 group（`moveActiveEditor` `by: 'group'`）。隣接は同コマンド `by: 'tab'` の best-effort（§10）。Beside フォールバック禁止 |
| RK-019 | Custom Editor フォーカス時、補償なしの `showPreview` は列 1 誤配置になりうる。公開 `TabGroups` に tab move API がない | Host の open 前記録 + open 後 `moveActiveEditor` を必須化（§10）。`by: 'group'` 失敗はスキップをログ、`by: 'tab'` 失敗は同グループ適用済みなら成功扱い。Beside 復帰しない |
| RK-020 | 公開コマンド ID がドキュメント・外部手順と乖離する | 正本は `md-wysiwyg-editor.showNativeMarkdownPreview`。製品内別名 `…ToSide` は同一ハンドラ（§10 / AD-004）。概要表・package.json と同期する |
| RK-021 | 貢献 ID と利用者設定・キーバインドが食い違う | 正本 ID は概要表 / `package.json`。初期製品のため旧 ID 互換・設定マイグレーションは実装しない。利用者向け Breaking / 再設定案内は出さない |
| RK-022 | TSV スマートペーストとタブインデントされたプログラムコードの境界ケース | 行頭のみのタブ（インデント）ではなく、非空トークン間にタブ区切りが存在し、2行以上かつ全有効行が2列以上で列数が概ね一致することを TSV スマートペースト判定の必須条件とする（§3 / `table-rich-editing` AD-005, RK-001） |
| RK-023 | HTML 表内の `style="text-align: ..."` 属性と Webview 厳格 CSP の相互作用 | パース時に `textAlign` モデル属性へ正規化し、Webview DOM では `data-align` / `align` 属性＋外部 CSS（`media/editor.css`）で描画することで CSP 違反を起こさずに中央/右寄せを反映する（§3, §9 / `table-rich-editing` AD-001, AD-002, RK-002） |
| RK-024 | 大規模スプレッドシート貼り付け時のパフォーマンス | 既存のソフト上限（100行 × 20列 — §3）の警告表示（保存は許可）をそのまま適用し、DOM フリーズを防ぐ（`table-rich-editing` RK-003） |
| RK-025 | CSP `style-src` 制約と画像ドラッグリサイズ中のプレビュー描画 | Webview の CSP でインライン `style` 属性が禁止されているため、ドラッグ中も `<img width="320">` 属性の直接更新と外部 CSS（`media/editor.css`）で行い、CSP 違反を回避する（§7, §9 / `image-rich-editing` AD-001, RK-001） |
| RK-026 | HTML `<img>` シリアライズ時の Webview URI 混入リスク | TipTap モデル上の表示用 `src`（`vscode-webview-resource:` 等）が誤って `<img src="...">` として出力されないよう、`originalSrc` 属性または Host 側の逆変換・正規化経路を必ず通し、`img/image-NNNN.ext` への復元を保証する（§7, §8 / `image-rich-editing` AD-002, RK-002） |
| RK-027 | OS ファイルドロップ時の Webview 画面遷移事故 | エディタルート全体でファイルの `dragover` / `drop` イベントに対して `preventDefault()` を適用し、VS Code Webview 自体がドロップされた画像ファイルへ画面遷移することを防止する（§7, §9 / `image-rich-editing` AD-004, RK-003） |
| RK-028 | Visual モードでのクリック選択と Lightbox 起動の操作競合 | Preview モード（および Visual モードの Readonly 時）はシングルクリック、Visual モード（非 RO）はダブルクリックまたはミニポップオーバーの Zoom ボタンで Lightbox を開く役割分担とする（§7 / `image-rich-editing` AD-005, RK-004） |
| RK-029 | VS Code Remote (`vscode-remote`) 上の外部 CLI 実行境界不整合 | `vscode.workspace.fs` でファイル読込できても Remote 環境側に `plantuml` / `java` / `pandoc` / `marp` / Chromium が未導入の場合がある。検出失敗時は無害なフォールバック（PlantUML 非表示、Export は明示エラー通知）を必須とする（§12, §13 / `issue-31-test-review` RK-001） |
| RK-030 | Export PDF/PPTX (`npx -y @marp-team/marp-cli`) のオフライン/プロキシ失敗・遅延 | ローカル導入済み `marp` バイナリ優先探索・タイムアウト制御・「オフラインまたは CLI 未導入」エラー通知で緩和する（§13 / `issue-31-test-review` AD-007, RK-002） |
| RK-031 | 派生 IDE（Cursor / Windsurf / Antigravity / VSCodium）の自動 E2E テスト不可 | `@vscode/test-electron` は公式 VS Code バイナリのみを起動対象とするため、派生 IDE 固有挙動は IDE プロファイルモックの単体テストとリリース前手動スモークチェックリスト（`doc/operations/operations.md`）で担保する（`issue-31-test-review` RK-004） |
| RK-032 | `MarpPreviewManager` への `localResourceRoots` 追加に伴うファイル露出境界 | 対象 `.md` の `allowedRoot`（ワークスペース内は最長一致 WorkspaceFolder ルート、単体ファイルは `.md` 親ディレクトリ、`untitled:` は空配列）に厳格限定し、ルート外への拡大を禁止、かつ `isSafeImagePath` / `resolveRealPathWithinRoot`（`file:`）と併用する（§6, §9 / `issue-31-test-review` AD-004 / `tier1-enhancements` AD-030, AD-031） |
| RK-033 | 外部ツール書き込み途中の不完全ファイル読込（truncate → write 途中） | `reloadFromDisk()` での `readFile` / `parseMarkdown` 失敗時は既存 `MarkdownDocument` 正本を破壊せず `logError` に留め、モーダルエラーを連発せず次の変更イベントで自然回復させる（§1 / `auto-sync-dirty-fix` RK-001） |
| RK-034 | 外部変更とユーザー入力のミリ秒単位競合 | `!isDirty` 確認から `readFile` 完了までの非同期区間の編集開始に備え、`readFile` 後の反映直前にも `if (this._isDirty) return;` を再チェックしてデータ損失を防ぐ（§1 / `auto-sync-dirty-fix` AD-006, RK-002） |
| RK-035 | `vscode-remote` 環境での `FileSystemWatcher` イベント遅延・重複発火 | URI 単位 `250ms` デバウンス（AD-004）および内容一致 no-op スキップ（AD-005）で吸収する（§1 / `auto-sync-dirty-fix` RK-003） |
| RK-036 | 信頼できないワークスペース設定（`.vscode/settings.json`）経由の `markdown.preview.fontFamily` CSS インジェクション | Host 側での構文破壊・外部読込トークン拒否、上限 512 文字、`fontSize` `[8, 64]` / `lineHeight` `[1.0, 4.0]` クランプ、および CSP `nonce` `<style id="md-preview-typography">`（`'unsafe-inline'` 不使用）により無害化する（§1, §9 / `default-preview-style-alignment` RK-001） |
| RK-037 | `#editor .ProseMirror` タイポグラフィ変更による Mermaid / PlantUML / KaTeX / コードブロックへの継承干渉 | UI クローム・`#raw-editor`・`#preview-marp-root` 非干渉、`code`/`pre` の `var(--vscode-editor-font-family)` 維持、および `.mermaid-preview`（`16px`・Mermaid default フォント・`line-height: 1 !important`）明示保護により分離する（§1, §2, §5 / `default-preview-style-alignment` RK-002） |
| RK-038 | ProseMirror 表 DOM の `width: auto` 化と横スクロール・セル選択 `.selectedCell`・右クリックメニューの相互作用 | `table` 要素は `display: table; width: auto; max-width: 100%;` を維持（`display: block` 禁止）し、大表の横スクロールは外側の `.tableWrapper` の `overflow-x: auto` で吸収する（§3 / `default-preview-style-alignment` AD-007, RK-003） |
| RK-039 | サードパーティ製 VS Code テーマでの境界線コントラスト不足と `#hex` 禁止（TC-013）の両立 | `body.vscode-light` / `.vscode-dark` / `.vscode-high-contrast` クラス別の `rgba(...)` + `var(--vscode-contrastBorder)` トークン（`--md-wysiwyg-border-subtle`, `--md-wysiwyg-border-strong`, `--md-wysiwyg-table-header-bg`）で `#hex` ゼロのまま最低コントラストを担保する（§1, §2, §3, §9 / `default-preview-style-alignment` AD-006, RK-004） |
| RK-040 | Webview `<iframe>` フォーカス境界による検索ショートカット不達・macOS `Opt+Cmd+F` 特殊文字化（`'ƒ'`）・Workbench キーバインド競合 | Workbench 側は `when: "activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen"` 付き `md-wysiwyg-editor.find` / `replace` → `openFind` postMessage で橋渡しし、Webview 側は専用ポップオーバー `<input>` を除く Webview 全体スコープ＋物理キー `code === 'KeyF'` 判定で確実に捕捉する（§1, §10, §11 / `search-broken-fix` AD-028） |
| RK-041 | 信頼できないワークスペース `.vscode/settings.json` による `format.*` / `image.*` / `toc.*` 誘導攻撃（`../../../../tmp`、`.git/hooks`、不正文字列、範囲外レベル等） | Host 純粋関数の許可リスト正規化・`[1, 6]` クランプ・`.git`/予約デバイス名/ドットファイル/`..`/二重エンコード拒否・`allowedRoot` 真の子孫検証・`file:` `realpath` 検証で無害化（§7, §8, §9, §15, §22 / AD-029〜AD-032） |
| RK-042 | カスタム画像フォルダ導入時の `cleanImageSrc` フォールバック（`imgMatch` 固定: `markdown-serializer.ts:420`）による Webview URI / OS 絶対パス漏洩 | `originalSrc`（非 `WEBVIEW_IMG_ORIGIN_RE`）最優先をカスタムフォルダの主経路とし、`originalSrc` 欠落かつ Webview origin 一致時のフォールバックはデコード後 `img/` 限定＋`isSafeImagePath` 通過時のみ復元、それ以外は `''` を返して OS 絶対パス・Webview URI 漏洩を防止。リンクは常にドキュメント相対固定（`UD-002=A`）（§7, §8 / AD-030） |
| RK-043 | symlink 防御の `vscode-remote` 非対称性 | `file:` は共通ヘルパー（`src/utils/path-security.ts`、`isSameRealPath` / `isRealPathWithinRoot` による `win32` 大文字小文字非依存比較）で保存前 `resolveRealPathWithinRootAsync`＋`lstat` 上書き拒否、表示投影（`image-uri-rewrite.ts`）および HTML エクスポート時 `resolveRealPathWithinRoot`（スコープ単位 `realpath(allowedRoot)` ホイスト＋`hasAllowedDisplayImageExtension(realTarget)`、表示投影は `ENOENT` ルートのみモック互換維持）を適用。`vscode-remote:` は Node `fs.realpath` 適用不可のため論理 URI 境界検証のみ（§7, §9 / AD-031） |
| RK-044 | GitHub / GitLab スラッグにおける `_` 処理変更および `extractOutlineHeadings` 変更の Outline / Export 波及 | 既存ユニットテストが `_` 除去を前提としないことを確認済み（`foo_bar` 等の識別子 `_` を保持しつつ強調 `_italic_` を除去）。`extractOutlineHeadings(markdown, options?)` 後方互換維持により `export-document.ts:209` と Outline 全件表示（`UD-003=A`）を保護（§15, §18 / AD-032） |
| RK-045 | `MarkdownDocument._lastSerializedCache`（`markdown-document.ts:347-361`）の `(doc, alignment)` 固定キーによる stale 記法返却 | 全 `SerializeOptions` フィールドの正規化キー文字列でキー化し、`format` / `table` 設定変更・override 変更時に `_savedSerializedMarkdownText` と同時無効化（§8 / AD-029） |
| RK-046 | `properties.test.ts:521-541` の stateful `MarkdownDocument` テストにおけるラン間状態リセット漏れおよび `pbt.ts` シュリンカー制約 | `doc` / `modelHistory` を `assertProperty` 各 run 内で独立初期化し、必要に応じて数値シュリンクを追加（§22 / AD-034） |

---

## Related Tests

| ドキュメント | 状態 |
|-------------|------|
| [doc/test/testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) | **作成済** — TC-001–184（Custom Editor 基盤・三点モード・表・Readonly・Marp・画像・保存・セキュリティ・共存・検索置換）。Preview モードでは `.mermaid-source` 非表示（`display: none`）、Visual では図下ソース併記。`TC-159` ID 衝突解消（`TC-184` 分離）・初期モード `Visual` 同期・`Mocha` / `mshiono.vsc-md-editor` 是正済（`issue-31-test-review` C-2, C-3, C-6） |
| [doc/test/testspec-default-editor-mode-config.md](../test/testspec-default-editor-mode-config.md) | **作成済** — TC-MODE-001–011（`md-wysiwyg-editor.defaultMode` 初期モード設定・既定 `visual` → `markdown`） |
| [doc/test/testspec-native-preview-side-and-default-raw.md](../test/testspec-native-preview-side-and-default-raw.md) | **作成済** — Default Preview・dirty ゲート・Pattern A 非干渉・三点往復・表示ラベル・同一グループ補償（`moveActiveEditor`）。初期モード表記を現行仕様（`DEFAULT_EDITOR_MODE = 'markdown'` / `defaultMode` 既定 `visual`）へ同期済（`issue-31-test-review` C-3, C-6） |
| [doc/test/mermaid/testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) | **作成済** — HIP 付き sanitize、kind→`redux`/`redux-dark` マップ、Host 同一 nonce presentation 再注入、`layout: elk` オプトイン／遅延ロード、グローバル強制 ELK なし、Visual 図下ソース併記・Preview `.mermaid-source` 非表示、`fontSize: '16px'`、ラベル `font-family` / `line-height: 1`、自然サイズ（scale 1）／Fit／ズーム／パン／タイトル全文可視 |
| [doc/test/testspec-table-format-and-editor-assist.md](../test/testspec-table-format-and-editor-assist.md) | **作成済** — TC-TAB-001–019, TC-AST-001–009（Aligned/Compact 表フォーマット・`md-wysiwyg-editor.table.pipeAlignment` ライブ反映・Source モード上部バー/`Alt+Shift+T` セッション内トグル・スコープ付き永続化・マルチパネル同期・空セル `direction: 'stay'`・入力支援） |
| [doc/test/testspec-table-csv-and-backlog-conversion.md](../test/testspec-table-csv-and-backlog-conversion.md) | **作成済** — CSV ⇄ Markdown 表相互変換・Backlog 形式コピー＆ペースト・Text Editor 専用 + Custom Editor 通知契約（§16 / `UD-001` Option A） |
| [doc/test/testspec-table-rich-editing.md](../test/testspec-table-rich-editing.md) | **作成済** — TC-TRE-001–017 Green（`table-rich-editing`: 列アライメント・行/列移動と複製・Table メニュー/コンテキストメニュー/ショートカット・TSV/HTML `<table>` スマートペースト、§3, §8, §9, §15, §16） |
| [doc/test/testspec-image-rich-editing.md](../test/testspec-image-rich-editing.md) | **作成済** — TC-IRE-001〜（`image-rich-editing`: リサイズ・プリセット・配置・Alt 編集・`![alt](src)` ⇄ `<img />` 往復・Webview URI 非漏洩・画像 D&D・Lightbox、§7, §8, §9） |
| [doc/test/export/testspec-document-export.md](../test/export/testspec-document-export.md) | **作成済** — HTML/PDF/DOCX/PPTX エクスポート、Dirty Save Gate（`TC-EXP-008`）、Custom Editor バッファ参照・CLI 安全性（§13） |
| [doc/test/math/testspec-katex-math.md](../test/math/testspec-katex-math.md) | **作成済** — KaTeX 数式レンダリング（§14） |
| [doc/test/plantuml/testspec-plantuml.md](../test/plantuml/testspec-plantuml.md) | **作成済** — PlantUML ローカル実行・フォールバック・タイムアウト（§12、`TC-PUML-006` タイムアウト実待機テスト是正済 / `TC-I31-025`） |
| [doc/test/testspec-issue-31-test-review.md](../test/testspec-issue-31-test-review.md) | **作成済** — `TC-I31-001`–`042` 実装・Green 実測済（`issue-31-test-review`: 4層テスト刷新・Provider ライフサイクル・`vscode-remote:`/`untitled:`・`imageInserted` `epoch`・Marp CSP/バッファ・Export Dirty Gate・Readonly バッジ・Switch Guard・`activationEvents`・`^1.85.0`/派生 IDE・`UD-001` Option A） |
| [doc/test/testspec-auto-sync-dirty-fix.md](../test/testspec-auto-sync-dirty-fix.md) | **作成済** — 誤 dirty 防止（`updateDoc` `previous` シリアライズ比較・`math`/`plantuml` NodeView ガード・`Link` 重複解消・no-op `update` 抑止）および外部ファイル変更自動同期（`FileSystemWatcher` 250ms デバウンス・自己保存 500ms 抑止・`!isDirty` ガード・`reloadFromDisk()` 全モード同期・不完全読込保護、§1, §8, §12, §14） |
| [doc/test/testspec-undo-redo.md](../test/testspec-undo-redo.md) | **作成済** — TC-UNDO-001–014（単一正本 `MarkdownDocument` Undo/Redo・最大100段・英語単語/文節＆日本語 IME 確定記録ポイント・`Ctrl+Z`/`Cmd+Z` 両対応・カーソル復元・保存地点 `isDirty` 連動、§1, §2, §15） |
| [doc/test/testspec-line-numbers-and-stats.md](../test/testspec-line-numbers-and-stats.md) | **作成済** — `TC-STATS-001`–`010`（Source 行番号ガター・文字数/単語数/選択集計・`StatusBarItem`・誤 dirty 非発生、§17） |
| [doc/test/testspec-document-outline.md](../test/testspec-document-outline.md) | **作成済** — `TC-OUT-001`–`009`（見出しアウトライン抽出・開閉トグル・全モードジャンプ・Readonly 許可、§18） |
| [doc/test/testspec-link-navigation.md](../test/testspec-link-navigation.md) | **作成済** — `TC-LINK-001`–`010`（リンク分類・スキーム検証・相対パス解決・`#link-popover`・修飾クリック遷移、§19） |
| [doc/test/testspec-slash-commands.md](../test/testspec-slash-commands.md) | **作成済** — `TC-SLASH-001`–`009`（`/` トリガー検出・絞り込み・ブロック挿入・RO/IME/コード内ガード、§20） |
| [doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md) | **作成済** — `TC-DPSA-001`–`023`（Visual / Preview 共通 Default Preview 準拠タイポグラフィ・H1〜H6・`li > p` 余白・`markdown.preview.*` Host サニタイズ/クランプ＆nonce `<style id="md-preview-typography">`＆`previewTypographyUpdated` 同期・`width: auto` ハイブリッド表・`#hex` ゼロ TC-013 準拠・UI クローム/Raw/図表非干渉、§1, §2, §3, §9） |
| [doc/test/testspec-search-broken-fix.md](../test/testspec-search-broken-fix.md) | **作成済** — `TC-SBF-001`–`019`（Workbench `find`/`replace` → `openFind`、広範ショートカット、Marp 再検索） |
| [doc/test/testspec-clipboard-copy.md](../test/testspec-clipboard-copy.md) | **作成済** — `TC-COPY-001`–`016`（`Cmd/Ctrl+C` 書式付きコピー、右クリック書式無しコピー、箇条書き空行除去、先頭行書式保持、全モード・Host ルーティング検証、§21） |
| [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) | **作成済** — #8 出力 Markdown 記法統一・`_lastSerializedCache` フルキー化、#4 画像保存先/命名・リネームプロンプト（`UD-001=A`）・ドキュメント相対固定（`UD-002=A`）・`isSafeImagePath` 一般化・symlink 防御（`file:` vs `vscode-remote:`）、#6 TOC 範囲/`omit`（`UD-003=A`）/GitHub・GitLab スラッグ/`usedSlugs` 重複修正・見出し Promote/Demote（`UD-004=A`・`Alt+Shift+[/]`）、PBT 拡充・不変条件・実測ベンチマーク（§7, §8, §9, §15, §18, §22） |
| MVP 外項目 | [doc/requirements/backlog.md](backlog.md) |

---

## Spec Gaps（resolved）

以下は Advisor defaults により解決済み。詳細は各 § および [testspec-vsc-md-wysiwyg.md](../test/testspec-vsc-md-wysiwyg.md) を参照。

| 項目 | 解決内容 | 参照 TC |
|------|---------|---------|
| 表の行/列数上限 | ソフト上限 **100 行 × 20 列**。超過時 UI 警告、保存は許可 | TC-021–023 |
| 未保存新規 `.md` への画像 paste | paste 拒否 + **「Save document first」** 通知 | TC-050 |
| GFM パイプ表オープン時変換 | per-table `tableFormat` で永続化。初回編集時の自動 HTML 変換は廃止。形式切替は Table メニュー明示操作のみ | TC-019、`table-gfm-html-mode` |
| 表の永続化形式 | per-table `tableFormat`（`gfm` \| `html`）。新規挿入デフォルト GFM。セッション `insertTableFormat` は再起動で `gfm` にリセット | `table-gfm-html-mode` |
| 非 Marp 文書の Marp プレビュー | **「No Marp slides detected」** ガイダンス表示 | TC-042 |
| RO 未保存ワークスペース | 保存済み WS は `workspaceState` 永続化；未保存 WS はセッション内のみ | TC-027, TC-030 |
| 三点モード・正本・dirty | 同一 Custom Editor、初期モードは設定 `md-wysiwyg-editor.defaultMode`（未設定時 **Visual** / `markdown`）、正本 `MarkdownDocument`、モード切替でディスク非書込。三点往復可 | TC-070–074、`TC-MODE-001–011` |
| Default Preview（非モード） | mode-toolbar 先頭 `Default Preview`（`data-action="native-preview"`）。表示順: Visual \| Source \| Preview \| Default Preview（セグメント + 単独 + アクション）。面不変。dirty→Save/Cancel。一次 API `markdown.showPreview` + Host 同一グループ補償（`moveActiveEditor`）。コマンド `md-wysiwyg-editor.showNativeMarkdownPreview`（製品内別名 `…ToSide` は同一ハンドラ）。Pattern A / Marp 非干渉。Beside フォールバック Out。4th mode Out | TC-004/005/017/018/021（`native-preview-side-and-default-raw` / `default-preview-same-tab-group`） |
| Raw パース失敗 | Document 非破壊 + 通知 + 失敗中 save ブロック | TC-078–079 |
| Preview vs Marp Preview | §1 三点 Preview（Marp 検出時は同一 Webview 内 RO 描画可）と §6 Marp Preview **パネル**（別 UI インスタンス）を明示 | TC-077（意味更新 — RK-017） |
| Preview 厳密 RO・三者同期 | Preview 入力不可、Raw↔Markdown↔Preview が Document 経由で一致。表示層（Marp HTML / 画像 rewrite / Mermaid CSS）は正本非変更 | TC-080–082 |
| GFM 書式ツールバー | §2 In（strike / H3–H6 / inline code / quote / task / HR）往復、Out（画像ボタン・下線・highlight・脚注・Alerts）、RO/モード既存ガード、sanitize `del`/`s` | 後続 TC（`gfm-format-toolbar`） |
| 画像 URI Host 解決 | `img/` 配下のみ `isSafeImagePath` + `asWebviewUri`（`file` / `vscode-remote` 共に対応、`untitled:` 拒否）。`imageInserted` は表示用 URI と相対パスを分離し `epoch` 付き `update` で反映。serialize は相対パス維持 | TC-124–129、`testspec-image-rich-editing.md` |
| Preview Mermaid ソース非表示 | Markdown（Visual）モードでは図（`.mermaid-preview`）の下に `.mermaid-source` を併記し、Preview モードでは `body[data-mode='preview'] .mermaid-source { display: none; }` によりソース領域を非表示（厳密 RO） | TC-130–132、[testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| Preview 内 Marp 描画 | `isMarpDocument` 共用、`#preview-marp-root`、`previewMarpHtml`、§6 パネル共存 | TC-133–142 |
| Preview 可読性 CSS（更新済） | Preview RO 制御（`opacity: 1`、図ソース非表示、書式ツールバー非表示）は `body[data-mode='preview']` スコープで維持。本文タイポグラフィ・見出し・余白・表は `default-preview-style-alignment` で `#editor .ProseMirror`（Visual / Preview 共通）へ拡張 | TC-146–148、[doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md) |
| Mermaid frontmatter / VS Code テーマ | フェンス全文 render、kind マップ `light`→`redux` / `dark`\|`highContrast`→`redux-dark`、try-catch 隔離、`themeVariables` への `var(--vscode-...)` 禁止、グローバル `fontSize: '16px'`（`mermaid-default-preview-parity`）、`themeUpdated` 再描画。classic `default`/`dark` および全 kind 強制 `default` は撤回（`mermaid-redux-elk-fidelity`） | `mermaid-theme-crash-fix` / `fix-mermaid-edge-styles` / `mermaid-redux-elk-fidelity` / `mermaid-readable-viewport` / `mermaid-default-preview-parity` |
| Mermaid コントラスト可読 | redux 系テーママップ＋ Host 同一 nonce による presentation `<style>` 再注入、HIP 付き sanitize（ラベル HTML 保持）、`dark`/`highContrast` でノード・ラベル・エッジ識別。島ライト撤回。静的 Host CSS は安全網に縮小。広い面背景不変。strict + DOMPurify 維持 | [testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| Mermaid presentation CSP（nonce 再注入） | render 結果 `<style>` に Host 同一 nonce を付与して再注入。任意ユーザー CSS 素通しなし。`style-src` に `'unsafe-inline'` なし。静的 Host CSS エッジフォールバックは縮小／撤廃。flowchart エッジ黒ブロブ／欠線解消 | [testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| Mermaid ELK オプトイン | `@mermaid-js/layout-elk` 登録＋遅延ロード。frontmatter / `%%{init}%%` の `layout: elk` 時のみ ELK。グローバル強制なし。登録失敗は図単位エラー。Chart 依存 Out | [testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| Mermaid 表示密度 | グローバル `themeVariables.fontSize: '16px'`（旧 `'12px'` / `'8px'` / `'13px'` 置換）。ラベル `font-family: "trebuchet ms", verdana, arial, sans-serif`・`line-height: 1`（`line-height: 1 !important` で `1.5` 上書き・エディタ `1.6` 非継承）、`flowchart.padding: 2`。測定用 Host nonce CSS も `font-size` / `font-family` / `line-height` 同値。`var(--vscode-...)` 禁止。CSS scale は密度の主手段にしない。per-diagram frontmatter 上書き可。redux / nonce / ELK / strict / HIP 不変 | [testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| Mermaid 可読ビューポート | タイトル全文可視。Editor Preview / Rich Editor のみ: 初期・再 render・テーマ切替後は scale 1（自然サイズ・自動 contain なし）・小さい軸は中央寄せ・はみ出しはスクロール・Fit 押下時のみ contain・ズーム原点中央・ズームイン／アウト・パン／スクロール・a11y `aria-label`。密度（fontSize）とビューポート変換は別契約。Default Preview 埋め込みなし。セッション永続なし | [testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| 表リッチ編集（列アライメント・行列移動と行複製・スマートペースト） | 列アライメント（`left` \| `center` \| `right` \| `null`）の CSP 安全描画（`data-align` / `align` 属性＋外部 CSS）および GFM（`:---`, `:---:`, `---:`）/ HTML（`<th/td align="...">`）往復シリアライズ・Table Formatter 統合。行・列移動（`moveRowUp` / `moveRowDown` / `moveColumnLeft` / `moveColumnRight`）および行複製（`duplicateRow`）の 1 トランザクション実行・ヘッダ境界正規化・端 no-op・Table メニュー / コンテキストメニュー / ショートカット（`Alt+矢印`, `Shift+Alt+ArrowDown`）統合。TSV（2行×2列以上・コードブロック等ガード）および HTML `<table>` の Visual / Source スマートペースト | [doc/test/testspec-table-rich-editing.md](../test/testspec-table-rich-editing.md)（`table-rich-editing`） |
| リッチ画像編集（サイズ・配置・Alt・D&D・Lightbox） | 画像選択時のドラッグリサイズ（最小 `32px`・アスペクト比維持）およびサイズプリセット（`25%`/`50%`/`75%`/`100%`）・配置（`left`/`center`/`right`/`null`）・Alt 編集ミニポップオーバー UI。CSP 安全描画（HTML `width` / `align` / `data-align` 属性＋外部 CSS、インライン `style` 不使用）。`width`/`align` 未指定時は `![alt](src)`、指定時は `<img src="img/..." alt="..." width="..." align="..." />` で決定的に双方向往復し Webview URI 非漏洩を保証。OS / ファイルツリーからの画像 D&D 挿入（`webp` 追加・遷移抑止・未保存/RO ガード）。Preview シングルクリック / Visual ダブルクリックまたは Zoom ボタンによる Lightbox 拡大モーダル表示 | [doc/test/testspec-image-rich-editing.md](../test/testspec-image-rich-editing.md)（`image-rich-editing`） |
| CSV/TSV・Backlog 変換 5 コマンドの提供範囲 | **Text Editor フォーカス専用**とし、Custom Editor アクティブ時にコマンドパレット等から実行された場合は無言終了せず案内通知を表示（`copyAsBacklog` のみ `MarkdownDocument` 全体出力フォールバック許容、`UD-001` Option A）。Visual 表貼り付けはスマートペースト（§3 / §15）で対応 | [doc/test/testspec-table-csv-and-backlog-conversion.md](../test/testspec-table-csv-and-backlog-conversion.md) |
| 誤 dirty 防止と外部ファイル変更自動同期（`auto-sync-dirty-fix`） | Host `MarkdownDocument.updateDoc` は変更前モデル `previous` の同一 `SerializeOptions` シリアライズ結果と比較して実質差分を判定（一致時は `_isDirty` / `_markdownText` / `_editStack` 不変）。Webview は `math`/`plantuml` NodeView に `ignoreMutation`/`stopEvent` 付与、`StarterKit` `link: false` で `Link` 重複排除、前回同期 `docJson` 一致時の `update` 送信抑止。外部変更はドキュメント単位 `FileSystemWatcher`（`file`/`vscode-remote`、`RelativePattern`、250ms デバウンス、自己保存後 500ms 抑止＋内容一致スキップ）で検知し、`!isDirty` 時のみ `reloadFromDisk()` で Undo スタックをリセットしつつ `_onDidContentChange` 経由で全表示面を同期し `isDirty === false` を維持 | [doc/test/testspec-auto-sync-dirty-fix.md](../test/testspec-auto-sync-dirty-fix.md) |
| 単一正本 Undo / Redo（`undo-redo`） | `MarkdownDocument` を唯一の履歴正本（最大 100 段・保存地点復帰で `isDirty === false`）とし、TipTap `undoRedo: false`・Source 独自スタック廃止。`UndoGroupTracker` により英語単語/文節境界・800ms アイドル・削除種別・カーソル移動・IME `compositionend` 確定単位・構造コマンド単位で `undoGroupId` を発行し、`MarkdownDocument` で同一グループをインプレース結合。`Ctrl+Z`/`Cmd+Z` 両対応、最小差分適用＋カーソル復元 | [doc/test/testspec-undo-redo.md](../test/testspec-undo-redo.md) |
| Default Preview 準拠タイポグラフィ・設定連動・ハイブリッド表スタイル（`default-preview-style-alignment`） | `#editor .ProseMirror` スコープで Visual / 非 Marp Preview の本文・H1〜H6 スケール・H1/H2 下線・`p` / `li > p` 余白・`code`/`pre`/`blockquote`/`a`/`hr` を Default Preview 基準に統一（Raw 等幅・UI クローム・Marp・Mermaid/PlantUML/KaTeX 非干渉）。`markdown.preview.fontFamily`（構文破壊トークン拒否・512文字上限）/ `fontSize`（`[8, 64]` px）/ `lineHeight`（`[1.0, 4.0]`）を Host で検証し nonce `<style id="md-preview-typography">` と `previewTypographyUpdated` で同期（`'unsafe-inline'`・`markdown.styles` 不使用）。表は `display: table; width: auto; max-width: 100%`・`.tableWrapper` 横スクロール・`th > p, td > p` マージン 0・`6px 13px` 余白・縦横グリッド線＋強調 `th` 下線/薄背景とし、`.vscode-light`/`.vscode-dark`/`.vscode-high-contrast` `rgba(...)` トークンで `#hex` ゼロ（TC-013）を厳守 | [doc/test/testspec-default-preview-style-alignment.md](../test/testspec-default-preview-style-alignment.md)（`TC-DPSA-001`–`023`） |
| 検索・置換の起動導線とライブ同期是正（`search-broken-fix`） | Custom Editor アクティブ時の Workbench コマンド `md-wysiwyg-editor.find`（`Cmd/Ctrl+F`）および `md-wysiwyg-editor.replace`（macOS: `Opt+Cmd+F` / Win・Linux: `Ctrl+H`、`when: activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen`）からアクティブパネルへ `openFind` `{ showReplace: boolean }` postMessage を送信（不在時 no-op、`#mode-toolbar` への検索ボタン追加は行わない）。Webview 内では旧 `issue-31-test-review` AD-007 の過狭フォーカス制限を撤回し、専用ポップオーバー `<input>` を除く Webview 全体（`document.body` / `#mode-toolbar` / `#editor-workspace` / Preview / Readonly 等）で `Cmd/Ctrl+F`・`Opt+Cmd+F`（`code === 'KeyF'` 対応）・`Cmd/Ctrl+H` を有効化（`Cmd/Ctrl+K` の `#raw-editor` 限定は維持）。併せて `replace()` / `replaceAll()` 直後の `#find-count` 残存件数即時同期、Visual `docChanged` 時のクエリ・`matchCase` 等保持による `Decoration` 再計算、Marp Preview 非同期 `previewMarpHtml`（`previewSurface = "marp"`）時のアダプタ同期・再検索を契約化 | [doc/test/testspec-search-broken-fix.md](../test/testspec-search-broken-fix.md)、`TC-170`–`180`、`TC-I31-018`/`037`/`040` |
| Tier 1 強化（`tier1-enhancements` / `UD-001`〜`UD-005` 全 A） | (1) `md-wysiwyg-editor.image.promptForFilename` 既定 `false`（単一貼付/D&D のみ、複数 D&D スキップ）、(2) 画像リンクは常にドキュメント相対（`rootRelative` 設定なし）、(3) `<!-- omit from toc -->` / `<!-- omit in toc -->` は TOC 生成のみ除外（Outline・`export-document.ts:209` 非影響）、(4) 見出し Promote/Demote はカーソル行/選択内のみ（非カスケード、`[1, 6]` クランプ、境界 no-op、`Alt+Shift+[/]` Webview 限定）、(5) セクション自動採番は Phase 2 送り。併せて `usedSlugs` Set 衝突修正、`_lastSerializedCache` フルオプションキー化、`cleanImageSrc`/`originalSrc`/`imageInserted.displaySrc` 契約、GitHub/GitLab スラッグ `_` 保持、`vscode-remote` symlink 非対称性、不変条件・PBT・実測ベンチマーク方針を確定 | [doc/test/testspec-tier1-enhancements.md](../test/testspec-tier1-enhancements.md) |

---

## 改訂履歴

| 日付 | 節 | 変更内容 |
|------|-----|---------|
| 2026-08-29 | 全体 | 初版。Requirements Brief `vsc-md-wysiwyg` に基づく MVP 仕様 |
| 2026-08-29 | §3, §4, §6, §7, Spec Gaps | Advisor defaults で Spec Gaps 解決。testspec-vsc-md-wysiwyg 連携 |
| 2026-08-29 | 概要, AD-*, §1, §2, §4, §6, §8, Non-Goals, Spec Gaps | Preview / Markdown / Raw 三点モード・相互同期・dirty/save・ファイル RO 全編集面ロック・Marp 区別・Raw パース失敗時 save ブロックを契約化（AD-016）。viewType `vsc-md-editor.wysiwyg` を明示 |
| 2026-08-30 | §1 三点モード | Preview 厳密 RO・三者同期モデル・モード切替時 Document 再投影を契約化 |
| 2026-08-30 | §10 | Pattern A（IDE タイトルバー切替検知）・`autoRestoreOnBuiltinSwitch`・`openWithWysiwyg` コマンドを追加 |
| 2026-08-30 | §10 | `reloadExtension` コマンド（拡張更新後の手動ウィンドウリロード）を追加 |
| 2026-08-30 | AD-005, §3, Spec Gaps, Related Tests | GFM / HTML 二形式表編集。per-table `tableFormat`、Table メニュー（挿入・行/列操作・変換・セッションデフォルト）、初回編集時自動 GFM→HTML 変換廃止。Requirements Brief `table-gfm-html-mode` |
| 2026-08-30 | §3 | Table メニューに **Delete table** を追加（カーソルが表内のときのみ有効） |
| 2026-08-31 | §3 | GFM 表セル内改行を `<br />`（または同等 hard break）で永続化し、Markdown↔Raw で単一改行として往復する契約を追加。`convertToGfm` の flatten はブロックリッチ除去とし、セル内改行は保持。HTML リッチセル仕様は不変（`gfm-table-linebreak-fix` / ユーザー決定 A） |
| 2026-08-31 | §1 三点モード, §10 | mode-toolbar 表示ラベルを `Preview` / `Edit Rich Editor` / `Edit Raw Text` と契約化。mode id（`preview` \| `markdown` \| `raw`）は不変（`mode-toolbar-labels`） |
| 2026-08-31 | 概要, AD-003, §2, §4, §8, §9, Non-Goals, RK-*, Spec Gaps, Related Tests | Edit Rich Editor 書式ツールバーの GFM 充足（strike `~~`、H3–H6、inline code、blockquote 子保持、task list、HR）。Scope Out（画像ボタン・下線・highlight・脚注・Alerts）。sanitize `del`/`s`。Requirements Brief `gfm-format-toolbar` AD-001–AD-015 を契約化 |
| 2026-08-31 | 概要, AD-008, AD-009, §1, §5, §6, §7, §8, §9, Non-Goals, RK-013–017, Spec Gaps, Related Tests | Preview リッチ表示（`preview-rich-embed`）: Host 画像 URI rewrite（`img/` のみ）、Preview Mermaid ソース非表示、Preview 内 Marp 描画（`#preview-marp-root` / `previewMarpHtml` / `isMarpDocument` 共用）、§6 パネル共存、serialize 相対パス維持。Requirements Brief AD-001–AD-012 |
| 2026-09-03 | §1, §5, Spec Gaps, Related Tests, 改訂履歴 | Preview 品質改善（`preview-mode-quality`）: §1 Preview 可読性 CSS（`body[data-mode='preview']` スコープ、`line-height`、opacity/コントラスト、`--vscode-*` トークン）、`themeUpdated` postMessage 契約。§5 Mermaid フェンス全文 render（frontmatter 非 strip）、`theme: 'base'` + VS Code `themeVariables`、テーマ切替再描画。Marp 分岐・三点同期は不変。Requirements Brief AD-001–AD-010 |
| 2026-09-03 | §5, Spec Gaps, 改訂履歴 | Mermaid テーマ初期化クラッシュ修正（`mermaid-theme-crash-fix`）: VS Code kind から Mermaid ビルトインテーマ（dark/default）へのマップ採用、`themeVariables` での `var(...)` 指定を廃止。Mermaid 初期化・テーマ切替を try-catch で隔離し Webview クラッシュを防止 |
| 2026-09-05 | AD-016, §1, §8, §10, 共通 Non-Goals, Spec Gaps, Related Tests, 改訂履歴 | 初期 `editorMode` を **raw** に変更。mode-toolbar に非モード **Side Preview**（`markdown.showPreviewToSide`、コマンド `vsc-md-editor.showNativeMarkdownPreviewToSide`）。dirty 時 Save/Cancel ゲート。Pattern A / Marp 非干渉。三点 Preview 維持・4th mode / 埋め込みは Non-Goals。三点往復受け入れ。Requirements Brief `native-preview-side-and-default-raw` AD-001–AD-014 |
| 2026-09-05 | §1 mode-toolbar, AD-016, §8, §10, Spec Gaps, Related Tests, README, 改訂履歴 | 表示ラベルを **Default Preview** \| **Editor Preview** \| **Edit Rich Editor** \| **Edit Raw Text** に更新（左→右）。`preview`→Editor Preview。Default Preview は非モード（`data-action=native-preview-to-side`、4th `editorMode` ではない）。セパレータ任意・四ボタン同等優先。Related Tests の testspec 状態を作成済に修正（`toolbar-default-editor-preview-labels`） |
| 2026-09-05 | §5, §9, 改訂履歴 | Mermaid NodeView の SVG sanitize で flowchart `foreignObject` とラベル用安全な子を保持する契約を追加（`fix-mermaid-dark-visibility` / TC-152）。`script` / `on*` 除去・`securityLevel: 'strict'` は不変 |
| 2026-09-05 | §1, §5, §9, Spec Gaps, Related Tests, 改訂履歴 | Mermaid ダーク可読性（`mermaid-contrast-readable`）: UD-001=B 島のみライトキャンバス＋ライト系テーマ。sanitize に `HTML_INTEGRATION_POINTS: { foreignobject: true }` 必須（P0）。広い面背景は不変。`securityLevel: 'strict'` / DOMPurify 維持。Requirements Brief AD-001–AD-010 |
| 2026-09-05 | 概要, AD-007, §1, §5, Spec Gaps, Related Tests, 改訂履歴 | Mermaid Snap 風見た目＋ソース併記（`mermaid-snap-style-with-source`）: 旧「Preview ソース非表示」撤回。Preview / Markdown とも図下に `.mermaid-source` 表示（Preview は厳密 RO）。全 kind → `theme: 'default'`＋島ライトキャンバス。HIP / `securityLevel: 'strict'` / DOMPurify 維持。Requirements Brief AD-001–AD-013 |
| 2026-09-06 | §1, §8, §10, 共通 Non-Goals, RK-018–020, Spec Gaps, Related Tests, README, 改訂履歴 | Default Preview を同一タブグループへ（`default-preview-same-tab-group`）: 一次 API `markdown.showPreview`、Host の open 前記録 + open 後 `tabGroups.move` 補償（preferred index `activeIndex+1` best-effort）。`showPreviewToSide` フォールバック禁止。公開コマンド `vsc-md-editor.showNativeMarkdownPreview`（旧 `…ToSide` はエイリアス）。ラベル / `data-action=native-preview` / `openNativePreview` / dirty 警告から Side 表現を除去。非モード・dirty Save/Cancel・Pattern A / Marp 非干渉は維持。Requirements Brief AD-001–AD-010 |
| 2026-09-06 | §1, §10, RK-018–019, Spec Gaps, Related Tests, 改訂履歴 | Doc sync（`default-preview-same-tab-group`）: 同一グループ補償の具体メカニズムを安定 `moveActiveEditor`（`by: 'group'` MUST / `by: 'tab'` preferred best-effort）に置換。旧 `tabGroups.move` / `move(..., { index })`・Preview タブ first-match 特定の記述を除去。振る舞い契約（`showPreview`・ToSide フォールバック禁止・同 group MUST・隣接 best-effort）は不変。Related Tests「要更新」残渣を解消 |
| 2026-09-06 | 概要, AD-007, §1, §5, §9, Spec Gaps, Related Tests, 改訂履歴 | Mermaid エッジ CSP フォールバック＋標準テーママップ復帰（`fix-mermaid-edge-styles`）: 島ライト強制・全 kind `theme: 'default'` を撤回。kind マップ `light`→`default` / `dark`\|`highContrast`→`dark`。`themeVariables` への `var(--vscode-...)` 再導入禁止。Host 同一 nonce 付き presentation CSS（`fill: none` / stroke）で CSP 下のエッジ黒ブロブを解消。`style-src` に `'unsafe-inline'` なし。ソース併記・Preview RO・`securityLevel: 'strict'`・HIP / DOMPurify 不変。Chart / ELK Out。Requirements Brief AD-001–AD-013 |
| 2026-09-06 | 概要, AD-007, §5, §9, Spec Gaps, Related Tests, 改訂履歴 | Mermaid redux テーマ＋ ELK オプトイン＋ presentation nonce 再注入（`mermaid-redux-elk-fidelity`）: kind マップ `light`→`redux` / `dark`\|`highContrast`→`redux-dark`。render 結果 `<style>` の Host 同一 nonce 再注入を優先し、静的 Host CSS エッジフォールバックを縮小／撤廃。`@mermaid-js/layout-elk` 登録＋遅延ロード、frontmatter / `%%{init}%%` の `layout: elk` 時のみ ELK（グローバル強制なし）。旧「ELK Out」撤回。Chart 依存・ピクセル一致・`'unsafe-inline'`・HIP / strict / ソース併記 / Preview RO は不変。Requirements Brief AD-001–AD-015 |
| 2026-09-06 | 概要, AD-007, §5, Spec Gaps, Related Tests, 改訂履歴 | Mermaid 表示密度（`mermaid-display-density`）: グローバル `themeVariables.fontSize: '13px'`（Mermaid 既定 ~16px よりやや小さく）。`var(--vscode-...)` 禁止。CSS `scale`/`zoom` は主手段にしない。per-diagram frontmatter 上書き可。redux kind マップ・nonce 再注入・ELK オプトイン・strict / HIP / ソース併記は不変 |
| 2026-09-06 | 概要, AD-007, §5, Spec Gaps, Related Tests, 改訂履歴 | Mermaid 可読ビューポート（`mermaid-readable-viewport`）: グローバル `fontSize` を `'8px'` に置換（旧 `'13px'`）。密度（fontSize）と閲覧用ビューポート変換（fit／ズーム／パン／スクロール）を分離。タイトル全文可視。Editor Preview / Rich Editor の Mermaid NodeView のみ（Default Preview 埋め込みなし）。再 render 時 re-fit・a11y `aria-label`。redux / nonce / ELK / strict / HIP / ソース併記は不変。Requirements Brief AD-001–AD-013 |
| 2026-09-06 | 概要, AD-007, §5, Related Tests, 改訂履歴 | Mermaid 密度・タイトル可視 polish: グローバル `fontSize` を `'8px'` → `'10px'`。表示層 `ensureTitleVisible` で `getComputedTextLength`＋`text-anchor` を考慮し viewBox 左右パッドを拡大（左欠け解消）。ビューポート CSS overflow/padding 追随。redux / fit／ズーム／パン契約は不変 |
| 2026-09-06 | §5 正常系 7b, 改訂履歴 | Mermaid タイトル左揃え polish: 表示層でタイトルが図コンテンツ左端より左にはみ出す場合は位置を右へシフト（title left ≥ diagram left）。viewBox 再計算。fontSize 10px / ズーム・パン契約は不変 |
| 2026-09-06 | 概要, AD-007, §5, Related Tests, 改訂履歴 | Mermaid ノード寸法 polish（product choice B）: グローバル `fontSize` を `'10px'` → `'12px'`。flowchart `wrappingWidth: 200`・`padding: 15`（Default 風 hug→wrap）。CSP 下で `mermaid.render` 測定前に Host 同一 nonce の密度 CSS を適用。redux / ビューポート / nonce 再注入 / ELK / strict / HIP は不変 |
| 2026-09-19 | §10 Non-Goals | 公開手順の分離対応（`marketplace-publish-doc`） |
| 2026-09-19 | doc-reorg layout | パス移設／分割（WHAT → `doc/requirements/systemspec.md`、AD-* → `doc/design/architecture.md`）。契約内容不変 |
| 2026-09-26 | 概要, §5, Spec Gaps, Related Tests, 改訂履歴 | Mermaid 既定 Preview 寄せ（`mermaid-default-preview-parity`）: グローバル `fontSize` を `'12px'` → `'16px'`。測定用 Host nonce CSS も `font-size: 16px`（測定と描画の食い違い防止）。flowchart hug→wrap（`wrappingWidth: 200` / `padding: 15`）維持。初期 fit／Fit／re-fit 後の中央寄せ・ズーム原点中央・パン後ずれは次 Fit／re-fit で中央復帰。密度主手段は fontSize（CSS scale 代替禁止）。ズーム／パン／Fit／a11y 維持。Default Preview 埋め込みなし。strict / HIP / nonce / ELK / ソース併記 / Preview RO / redux 不変。ピクセル完全一致・密度スライダーは Non-Goal。Requirements Brief AD-001–AD-015 |
| 2026-09-26 | 概要, AD-007, §5, Spec Gaps, Related Tests, 改訂履歴 | Mermaid ラベル計測・自然サイズ（`mermaid-label-metrics`）: ラベル `font-family` を Mermaid default 相当（`"trebuchet ms", verdana, arial, sans-serif`）、`line-height: 1.2`（エディタ 1.6 非継承）。測定用 Host nonce CSS も `font-size` / `font-family` / `line-height` 同値。`fontSize: '16px'`・flowchart `wrappingWidth: 200` / `padding: 15` 維持。初期・再 render・テーマ切替後は scale 1（自然サイズ・自動 contain 撤回）。小さい軸は中央寄せ・はみ出しはスクロール。Fit 押下時のみ枠内 contain。ズームイン／アウト・パン・スクロール・`aria-label`・ズーム原点中央は維持。redux / strict / HIP / ELK / ソース併記 / Preview RO 不変 |
| 2026-09-29 | §5 7a/7c, 改訂履歴 | ノード内余白を `padding: 6` に縮小。初期・再 render・テーマ切替・Fit は枠内 contain（scale は 1 超を許容し、小さい図は枠の短辺まで拡大）。四辺同時の一致は縦横比が違うため非目標。ズーム／パンは維持 |
| 2026-09-29 | §5 7a, 改訂履歴 | ラベル下空き: Mermaid createText の inline `line-height: 1.5` を測定／表示とも `line-height: 1 !important` で上書き。`flowchart.padding` を `2` に。測定と描画の一致を維持 |
| 2026-09-29 | 概要, §10, RK-020–021, 改訂履歴 | 利用者向け Breaking / 再設定案内を削除（初期製品のため migration messaging 不要）。概要の現行 ID 表は維持。RK-021 緩和を README/deployment 再設定手順参照から「正本 ID 同期・マイグレーション非実装」に更新 |
| 2026-09-29 | 概要, §1, §10, RK-020–021, Spec Gaps, 改訂履歴 | 製品リネーム（`rename-md-wysiwyg`）: 貢献 ID プレフィックスを `md-wysiwyg-editor` に同期。viewType `md-wysiwyg-editor.wysiwyg`、コマンド／設定 `md-wysiwyg-editor.*`、Extension ID `mshiono.vsc-md-editor`（`package.json` `publisher.name` 正本。旧誤記 `mshiono.md-wysiwyg-editor` を訂正）、repo `https://github.com/m-shiono/md-wysiwyg-editor.git`。製品内 `showNativeMarkdownPreviewToSide` は同一ハンドラ継続（AD-004）。CSP／サニタイズ境界は不変（AD-008）。Requirements Brief AD-001–AD-010 |
| 2026-10-03 | Non-Goals, Related Tests, 改訂履歴 | doc 整理: `backlog.md` への参照リンク更新 |
| 2026-10-03 | 概要, §10 Non-Goals, 改訂履歴 | doc 整理: Marketplace 記述全廃。識別子統一方針（package.json name のみ vsc-md-editor、他は md-wysiwyg-editor 統一）を記録 |
| 2026-10-17 | §1 Preconditions, 改訂履歴 | SCM 差分フォールバック（`scm-diff-fallback`）: `package.json` の `contributes.customEditors[0].selector` を `scheme: "file"`, `scheme: "untitled"`, `scheme: "vscode-remote"` に限定し、`git:` 等の仮想スキーム（Source Control diff）では VS Code 標準テキスト Diff Editor にフォールバックする契約を明記 |
| 2026-10-18 | §1 Preconditions, 改訂履歴 | SCM 差分フォールバック方式を `configurationDefaults` に移行（`scm-diff-config-defaults`）: `openCustomDocument` の throw 方式を撤回（VS Code が予期せぬエラーを表示するため）。`package.json` の `contributes.configurationDefaults` に `workbench.diffEditorAssociations`（`"*.md": "default"`）および `workbench.editorAssociations`（`"{git}:/**/*.md": "default"`）を定義し、標準テキスト Diff Editor への安全・確実な自動フォールバックを契約化 |
| 2026-10-18 | §1 mode-toolbar, 改訂履歴 | mode-toolbar UIの整理・コンパクト化（案1・パターン2）: 編集モードを Visual (markdown) / Source (raw) のセグメントコントロールに集約し、Preview (preview) および Default Preview (native-preview) を分離配置。表示ラベル短縮。三点モード id や Document 同期契約は不変 |
| 2026-10-19 | §1, §5, Spec Gaps, Related Tests, 改訂履歴 | Preview Mermaid ソース非表示化: Preview モード（`preview`）では `body[data-mode='preview'] .mermaid-source { display: none; }` により `.mermaid-source` を非表示とし、図のみを表示。Visual（`markdown`）モードでは図下ソース併記を維持 |
| 2026-10-19 | §3, Spec Gaps, Related Tests, 改訂履歴 | 表の右クリックコンテキストメニュー追加（`table-context-menu`）: Visual（`markdown`）モードの表セル（`td`/`th`）右クリック時に、ポインター位置に対象セル操作（行/列の追加・削除、表削除）のコンテキストメニューを表示する仕様を契約化（UD-1 A / UD-2 A）。ツールバー機能は維持。Readonly / Visual 以外では非表示 |
| 2026-10-21 | §11, 改訂履歴 | 検索・置換機能追加（`search-replace-widget`）: Visual・Source・Preview の各面で VS Code 標準準拠の検索・置換ウィジェットを提供。ProseMirror Decoration によるハイライト、Undo 統合置換、正規表現/単語単位/大文字小文字区別オプション、キーバインド（Cmd+F / Cmd+H / Escape / Enter）を契約化 |
| 2026-10-22 | §12, §13, 改訂履歴 | PlantUML 表示サポート（`plantuml-support`）およびドキュメントエクスポート機能（`document-export`）の仕様追加。PlantUML はローカル Java/CLI 実行（アプローチ B）、未検出時は図非表示の安全縮退を契約化。エクスポートはスタンドアロン HTML、PDF、DOCX、PPTX のパイプラインを定義 |
| 2026-10-22 | §14, 改訂履歴 | 数式レンダリング（`katex-math-rendering`）の仕様追加。LaTeX 構文（math / latex フェンス）を KaTeX でリアルタイム描画。三点モード（Visual: 図+ソース / Preview: 図のみ）を契約化 |
| 2026-10-23 | §3, §15, 改訂履歴 | 表フォーマット切替（Aligned vs Compact）およびエディタ入力支援（`table-format-and-editor-assist`）: GFM パイプ表の区切り文字固定長整列／最小空白パディングの切替（設定 `md-wysiwyg-editor.table.pipeAlignment` および Table メニュー）、全角文字幅（CJK）対応、Source モードでの Tab / Shift+Tab 表自動整列およびセル移動・新行挿入、リスト編集支援（Enter 継続・終了、Tab インデント）、書式トグルショートカット、スマート URL ペースト、目次（TOC）自動生成・同期を契約化 |
| 2026-10-24 | §16, 改訂履歴 | CSV ⇄ Markdown 表相互変換および Backlog 形式コピー＆ペースト（`table-csv-and-backlog-conversion`）: RFC 4180準拠のCSV/TSV相互変換（カンマ/タブ自動判別、改行・ダブルクォートエスケープ）、Backlog 表記法（`|h`、`LEFT:` / `CENTER:` / `RIGHT:`）およびドキュメント記法（見出し、リスト、コード、装飾、引用、リンク）のBacklog形式コピー＆Markdown形式ペーストを契約化 |
| 2026-10-28 | §1, 改訂履歴 | デフォルトエディタモード設定（`default-editor-mode-config`）: 設定 `md-wysiwyg-editor.defaultMode`（`source` / `visual` / `preview`、デフォルト `visual`）により、Markdown オープン時の初期エディタモードのカスタマイズを契約化。未設定時デフォルトを Visual（`markdown`）に更新 |
| 2026-10-31 | §3, §8, §9, §15, §16, RK-022–024, Spec Gaps, Related Tests, 改訂履歴 | 表リッチ編集（`table-rich-editing`）: 列アライメント（`left` \| `center` \| `right` \| `null`）の CSP 安全描画（`data-align` / `align` 属性＋外部 CSS）と GFM/HTML 双方向往復・Table Formatter 統合、行/列移動と行複製（`moveRowUp` / `moveRowDown` / `duplicateRow` / `moveColumnLeft` / `moveColumnRight`）および Table メニュー・右クリックコンテキストメニュー・表内ショートカット（`Alt+矢印` / `Shift+Alt+ArrowDown`）統合、TSV / HTML `<table>` スマートペースト（Visual / Source 両対応、誤変換防止ガード付き）を契約化。Requirements Brief `table-rich-editing` AD-001〜AD-005 |
| 2026-11-01 | §7, §8, §9, RK-025–028, Spec Gaps, Related Tests, 改訂履歴 | リッチ画像編集（`image-rich-editing`）: 画像選択時のドラッグリサイズ・サイズプリセット（`25%`/`50%`/`75%`/`100%`）・配置切替（`left`/`center`/`right`/`null`）・Alt 編集ミニポップオーバー UI、CSP 安全描画（HTML `width` / `align` / `data-align` 属性＋外部 CSS、インライン `style` 禁止）、`![alt](src)` ⇄ `<img src="img/..." alt="..." width="..." align="..." />` の決定的往復シリアライズと相対パス保護（Webview URI 非漏洩）、OS / ファイルツリーからの画像ファイル D&D 挿入（`webp` 追加・遷移抑止・未保存/RO ガード）、および Lightbox モーダル拡大表示を契約化。Requirements Brief `image-rich-editing` AD-001〜AD-005 |
| 2026-11-15 | 概要, §1, §4, §5, §6, §7, §8, §9, §10, §11, §13, §15, §16, RK-029–032, Related Tests, Spec Gaps, 改訂履歴 | 品質・互換性・三者整合修復（`issue-31-test-review`）: `AD-004`（`imageInserted` 表示URI/相対パス分離 + `update` `epoch` 必須付与、`MarpPreviewManager` `img/` 限定 `localResourceRoots` + `${cspSource}` `img-src`）、`AD-005`（`vscode-remote` / `untitled:` URI スキーム保全と `isSafeImagePath` 徹底、`file://` ハードコード廃止）、`AD-006`（Export 5種 / Marp Preview の `MarkdownDocument` 優先参照・全5種 Dirty Gate、`updateReadonlyBadge` `(Readonly)` 除去冪等化、`editor-switch-guard` `markdown.preview` 除外、`activationEvents` `toggleReadonly`/`showMarpPreview` 補完）、`AD-007`（`@types/vscode: ^1.85.0` API 下限、派生 IDE 非干渉・`FindWidget`/`raw-editor` フォーカス限定ショートカット、Marp CLI ローカル優先探索・タイムアウト、`shell: false` 厳守）、`UD-001` Option A（CSV/Backlog 5 コマンドの Text Editor 専用化＋Custom Editor 実行時案内通知）、および `C-2`〜`C-6`（`openCustomDocument` 安全読込、初期モード `Visual` 統一、Extension ID `mshiono.vsc-md-editor` 訂正、Related Tests 重複/未作成誤記修復、Mermaid `padding: 2` / `line-height: 1` / Preview ソース非表示表記統一）を反映 |
| 2026-11-15 | Related Tests, 改訂履歴 | `issue-31-test-review` の testspec 作成・既存 testspec 是正・テスト実装完了（`TC-I31-001`–`042` / `TC-184` / `TC-PUML-006` / C-2, C-3, C-5, C-6 反映）に伴い、Related Tests 表を `**作成済**`・同期済へ更新 |
| 2026-11-23 | §1, §8, §12, §14, RK-033–035, Related Tests, Spec Gaps, 改訂履歴 | 誤 dirty 防止と外部ファイル変更自動同期（`auto-sync-dirty-fix`）: Host `MarkdownDocument.updateDoc` での `previous` シリアライズ比較による実質差分判定、Webview `math`/`plantuml` NodeView `ignoreMutation`/`stopEvent` ガード・`StarterKit` `link: false` 重複排除・no-op `update` 送信抑止、およびドキュメント単位 `FileSystemWatcher`（`file`/`vscode-remote`、250ms デバウンス、自己保存 500ms 抑止＋内容一致スキップ、`!isDirty` ガード、`reloadFromDisk()` による Undo リセットと全モード同期・不完全読込非破壊ログ）を契約化。Requirements Brief `auto-sync-dirty-fix` AD-001–AD-007 |
| 2026-11-27 | §1, §2, §15, Related Tests, Spec Gaps, 改訂履歴 | 単一正本 Undo / Redo（`undo-redo`）: `MarkdownDocument` 単一履歴（上限 100 段・保存地点 `isDirty` 復帰）へ一本化し、TipTap `undoRedo: false`・Source 独自スタックを廃止。英語単語/文節境界・800ms アイドル・削除種別・カーソル移動・日本語 IME `compositionend` 確定単位・構造コマンド単位の `undoGroupId` コアレッシング、OS 非依存 `Ctrl+Z` / `Cmd+Z`・Redo 対応、直列メッセージキュー、ProseMirror 最小差分＋カーソル復元、IME `Enter` 保護を契約化 |
| 2026-11-28 | §17, Related Tests, 改訂履歴 | 行番号表示および文字数・単語数ステータス表示（`line-numbers-and-document-stats`）: Source モード左ガター（`#raw-line-numbers`）＋スクロール同期＋現在行ハイライト、および VS Code 右下 `StatusBarItem` への現在行/列・総行数・文字数・単語数（CJK+英語・選択範囲併記）表示を追加 |
| 2026-11-28 | §18, Related Tests, 改訂履歴 | 見出しアウトラインパネル（`document-outline`）: `#mode-toolbar` の `Outline` トグル、H1〜H6 階層ツリー表示、Visual/Preview/Source 全モードでのクリックジャンプ・現在位置ハイライトを追加 |
| 2026-11-28 | §19, Related Tests, 改訂履歴 | リンクのクリック遷移およびミニポップオーバー（`link-navigation-and-popover`）: Preview/RO 通常クリック遷移、Visual `Cmd/Ctrl+Click` 遷移＆通常クリック `#link-popover`（Open/Edit/Unlink）、`https`/`http`/`mailto`/アンカー/相対ファイル許可・危険スキームブロックを追加 |
| 2026-11-28 | §20, Related Tests, 改訂履歴 | スラッシュコマンドメニュー（`slash-command-menu`）: Visual モード専用 `/` トリガー、14 ブロック挿入（Mermaid/PlantUML/KaTeX/Table/TOC 等）、キーワード絞り込み、RO/IME/コード内ガードを追加 |
| 2026-12-05 | §1, §2, §3, §9, RK-036–039, Related Tests, Spec Gaps, 改訂履歴 | Default Preview 準拠タイポグラフィ・`markdown.preview.*` 設定同期・ハイブリッド表スタイル（`default-preview-style-alignment`）: 旧「Markdown モードのスタイル不変」制約を更新し、`#editor .ProseMirror` スコープで Visual / 非 Marp Preview の本文タイポグラフィ・H1〜H6 スケール・H1/H2 下線・`p` / `li > p` マージンリセット・`code`/`pre`/`blockquote`/`a`/`hr` を統一（Raw 等幅・UI クローム・Marp・Mermaid/PlantUML/KaTeX 非干渉、Preview RO 表示制御維持）。`markdown.preview.fontFamily` / `fontSize` / `lineHeight` の Host 側サニタイズ/クランプ（512文字上限、`[8, 64]` px、`[1.0, 4.0]`）＋CSP 同一 `nonce` `<style id="md-preview-typography">`＋`previewTypographyUpdated` postMessage ライブ同期を契約化（`'unsafe-inline'`・`markdown.styles` 不使用）。表の `width: 100%` 強制を廃止し `display: table; width: auto; max-width: 100%`・`th > p, td > p` マージン 0・`6px 13px` / `1.45`・縦横グリッド線＋強調 `th` 下線/薄背景へ改善。テーマ別 `rgba(...)` + `var(--vscode-*)` トークンで `media/editor.css` `#hex` ゼロ（TC-013）を継続。Requirements Brief `default-preview-style-alignment` AD-001–AD-008 / UD-001–UD-003 を反映 |
| 2026-12-08 | §1, §2, §10, §11, RK-040, Related Tests, Spec Gaps, 改訂履歴 | 検索・置換機能不全の修正仕様化（`search-broken-fix` / AD-028）: (1) Workbench コマンド `md-wysiwyg-editor.find`（`Cmd/Ctrl+F`）および `md-wysiwyg-editor.replace`（macOS: `Opt+Cmd+F` / Win・Linux: `Ctrl+H`、`when: activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen`、`activationEvents` 全 18 コマンド登録）と Host → アクティブ Webview `openFind` `{ showReplace: boolean }` postMessage（パネル不在時 no-op、`#mode-toolbar` 検索ボタン非追加）を定義。(2) 旧 `issue-31-test-review` AD-007 の過狭フォーカス制限を是正し、Webview 内検索・置換起動ショートカット（`Cmd/Ctrl+F`, `Opt+Cmd+F` `code === 'KeyF'`, `Cmd/Ctrl+H`）を専用ポップオーバー `<input>` 以外の Webview ドキュメント全体（`document.body`, `#mode-toolbar`, `#editor-workspace`, Preview, Readonly 等）で有効化（§15 `Cmd/Ctrl+K` の `#raw-editor` 限定は維持）。(3) `replace()` / `replaceAll()` 直後の `#find-count` 残存件数即時同期、Visual 編集中（`docChanged`）のクエリ・`matchCase` 等維持による `Decoration` 再計算、Marp Preview 非同期 `previewMarpHtml`（`previewSurface = "marp"`）反映時の `SearchAdapter` 同期・再検索を明確化 |
| 2026-12-20 | §21, Related Tests, 改訂履歴 | クリップボードコピー＆選択コンテキストメニュー（`clipboard-copy`）: `md-wysiwyg-editor.copy`（`ctrl+c`/`cmd+c`）/ `copyPlainText` コマンド登録（全 20 コマンド）、`requestCopy` / `copyText` postMessage ブリッジ、デフォルト書式付きコピー（`ClipboardItem` + 先頭行祖先タグ保持 + Host フォールバック）、右クリックメニュー（`#selection-context-menu` / `#table-context-menu` 統合・選択保持）、箇条書き plain text コピーの余分な空改行除去（ネスト・1行目途中開始対応）、Preview ガード `event.code` 補完を契約化 |
| 2026-12-29 | §1, §3, §15, §16, Related Tests, Spec Gaps, 改訂履歴 | Source モード表パイプ整列（`tablePipeAlignment`）のライブ反映・上部バー切替・`Alt+Shift+T` トグル契約化（`event.repeat` ガード・無変更 `Tab` 抑止・空セル配置・マルチパネル同期・永続更新スコープ解決）。併せて実装と乖離していたドキュメント誤記・残骸を是正（§1 コマンド数 18→20、§3 `csv-converter.ts`・Related Tests リンク整備、§15 `Alt+C` 単一行・`Cmd+K` `[text]()`・TOC 保存時自動同期削除、§16 未実装ショートカット記述削除、Spec Gaps の「後続作成」削除） |
| 2027-01-01 | §7, §8, §9, §15, §18, §22, 共通 Non-Goals, RK-014/032/041–046, Related Tests, Spec Gaps, 改訂履歴 | Tier 1 強化（`tier1-enhancements` / AD-029〜AD-034、`UD-001`〜`UD-005` 全 A）: #8 出力 Markdown 記法設定 5 項目（`format.{bullet,emphasis,strong,rule,listItemIndent}`、`strong` 変換・`resolveSerializeOptions`・`_lastSerializedCache` フルオプションキー化・設定変更非 dirty）、#4 画像保存先/命名テンプレート・任意リネームプロンプト（`promptForFilename` 既定 `false`、複数 D&D スキップ）・ドキュメント相対リンク固定・`isSafeImagePath` 後方互換一般化（`allowedRoot` 真の子孫、`.git`/予約名/ドットファイル/末尾ドット/二重エンコード拒否）・symlink 防御共通化（`file:` vs `vscode-remote:` 非対称性）・`cleanImageSrc`/`originalSrc`/`imageInserted.displaySrc` 契約、#6 TOC 範囲/`omit` コメント（TOC 限定・Outline/Export 非影響）/GitHub・GitLab スラッグ（`_` 保持確認）/`usedSlugs` 重複衝突バグ修正・1 パス化・見出し Promote/Demote（`shiftHeadingLevels`、非カスケード、`[1, 6]` クランプ、境界 no-op、`Alt+Shift+[/]` Webview 限定、競合検証表）、セクション自動採番 Phase 2 送り、ならびに不変条件・PBT 監査（`properties.test.ts:521-541` リセット欠陥含む）・正直な性能/コード規模ベースライン（§22）を契約化 |
| 2027-01-01 | §7, §8, §9, §22, RK-042/043, Related Tests, Spec Gaps | review-agent Nit 是正（`tier1-enhancements`）: `${timestamp}` を `YYYYMMDD-HHmmss` に固定、§22 の誤った `RK-007` 参照を削除（`AD-034` のみ参照）、`testspec-tier1-enhancements.md` の古い「未作成」表記を「作成済」へ更新、`cleanImageSrc` フォールバック記述と行番号を実装（`markdown-serializer.ts:407-429` / `:420`: `originalSrc` 主経路・`img/` 限定復元・不一致時 `''`）に整合、`image-uri-rewrite.ts` 表示投影の `file:` `realpath` 未実施および `path-security.ts:93` の `win32` 大文字小文字区別 `===` 比較を明記 |
| 2027-01-01 | §7, §9, §22, RK-043 | 実装同期（`tier1-enhancements`）: `image-uri-rewrite.ts` の `file:` 表示投影 `realpath` symlink 境界検証（`resolveRealPathWithinRoot`＋ホイスト済み `fs.realpathSync(allowedRoot)`＋`hasAllowedDisplayImageExtension(realTarget)`、`ENOENT` モック互換維持）および `path-security.ts` の `isSameRealPath` / `isRealPathWithinRoot` による `win32` 大文字小文字非依存比較を反映 |

