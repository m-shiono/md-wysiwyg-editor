# Test Specification: default-preview-style-alignment（Default Preview 準拠タイポグラフィ・設定連動・ハイブリッド表スタイル）

## 概要

- **対象:** Visual（`markdown`）および非 Marp Preview（`preview`）の `#editor .ProseMirror` 表示層における VS Code 標準 `Default Preview` 準拠タイポグラフィ（本文・H1〜H6・段落/リスト `li > p`・コード/引用/リンク/水平線）の統一、`markdown.preview.fontFamily` / `fontSize` / `lineHeight` の Host サニタイズ・数値クランプおよび CSP 同一 `nonce` `<style id="md-preview-typography">` / `previewTypographyUpdated` による安全な初期反映・ライブ追随、`width: auto` 自然幅＋セル内 `<p>` リセット＋縦横グリッド線＆強調 `th` のハイブリッド表スタイル、ならびに UI クローム・Source（`raw`）・Marp・Mermaid/PlantUML/KaTeX・`MarkdownDocument` 正本への非干渉と `media/editor.css` `#hex` ゼロ（TC-013）維持
- **対応仕様:** [doc/requirements/systemspec.md](../requirements/systemspec.md) §1（Visual・Preview 本文タイポグラフィ統一と `markdown.preview.*` 設定同期 / postMessage `previewTypographyUpdated`）、§2（Default Preview 準拠の本文・見出し・余白・要素タイポグラフィ）、§3（表の表示スタイル・レイアウト契約）、§9（`markdown.preview.*` 設定の Host サニタイズ・クランプと `media/editor.css` `#hex` ゼロ契約）
- **設計:** [doc/design/architecture.md](../design/architecture.md) AD-027
- **要件:** `temporary/requirements-brief-default-preview-style-alignment.md`（AD-001〜AD-008, UD-001〜UD-003, RK-001〜RK-005）
- **テストコード:** `src/test/suite/unit/default-preview-style-alignment.test.ts`（および既存 `src/test/suite/unit/preview-mode-quality.test.ts` の TC-146/148 同期）
- **作成日:** 2026-12-05

---

## Spec Digest

### Inputs & Types

| 引数 / 入力 | 型 | 最小 | 最大 | 備考 |
|------------|-----|------|------|------|
| `markdown.preview.fontFamily` (`raw.fontFamily`) | `unknown`（期待 `string`） | 1 文字（trim 後） | `512` 文字（trim 後） | `vscode.workspace.getConfiguration('markdown.preview', document.uri)`。`{`, `}`, `;`, `<`, `>`, `\`, `@`, `/*`, `*/`, 改行/制御文字（`\r`, `\n`, `\x00-\x1f`, `\x7f`）, `url(`, `expression(`（大文字小文字・空白非依存）を含む文字列、空/空白のみ、非文字列、512 文字超は拒否し `DEFAULT_PREVIEW_FONT_FAMILY`（`-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif`）へフォールバック（§1, §9, AD-001） |
| `markdown.preview.fontSize` (`raw.fontSize`) | `unknown`（期待 `number`） | `8` (`px`) | `64` (`px`) | `Number.isFinite` を満たす数値を `[8, 64]` へクランプ。未設定・`NaN`・`±Infinity`・非数値は既定 `14`（`14px`）（§1, §9, AD-001） |
| `markdown.preview.lineHeight` (`raw.lineHeight`) | `unknown`（期待 `number`） | `1.0` | `4.0` | `Number.isFinite` を満たす数値を `[1.0, 4.0]`（単位なし倍率）へクランプ。未設定・`NaN`・`±Infinity`・非数値は既定 `1.6`（§1, §9, AD-001） |
| `cspNonce` | `string` | 1 文字 | — | Host `getHtml` が発行する CSP `nonce`。`<style id="md-preview-typography" nonce="${nonce}">` に同一値を付与（§1, §9, AD-002） |
| `previewTypographyUpdated` | Host → Webview `postMessage` | — | — | `{ type: 'previewTypographyUpdated'; fontFamily: string; fontSize: number; lineHeight: number }`。Host でサニタイズ・クランプ済みの最小構造体のみ送信（§1, §9, AD-002） |
| `editorMode` | `'preview' \| 'markdown' \| 'raw'` | — | — | `#editor .ProseMirror` タイポグラフィ・表スタイルは `markdown`（Visual）と非 Marp `preview`（Preview）に共通適用。`raw`（Source）は従来の等幅エディタ表示を維持（§1, UD-001, AD-003） |
| VS Code テーマクラス | `body.vscode-light` / `body.vscode-dark` / `body.vscode-high-contrast`（+ `.vscode-high-contrast-light`） | — | — | `rgba(...)` と `var(--vscode-*)`（HC は `var(--vscode-contrastBorder)` 優先）のみで `--md-wysiwyg-border-subtle`, `--md-wysiwyg-border-strong`, `--md-wysiwyg-table-header-bg` を定義（`#hex` 禁止 — §1, §2, §3, §9, AD-006） |

### Outputs & Failure Returns

| 条件 | 戻り値 / 状態 | 仕様根拠 |
|------|--------------|---------|
| `resolvePreviewTypography()`（未設定 / 空入力） | `{ fontFamily: DEFAULT_PREVIEW_FONT_FAMILY, fontSize: 14, lineHeight: 1.6 }` | §1 Inputs, AD-001 |
| `fontFamily` に CSS 構文破壊・外部読込トークン / 制御文字 / 512 文字超 / 空空白 / 非文字列 | 例外・モーダルなしで `DEFAULT_PREVIEW_FONT_FAMILY` を返す | §1 Outputs, §9 正常系 11, RK-036 |
| `fontSize` / `lineHeight` が範囲外または非有限値 | `fontSize` は `[8, 64]`（非有限は `14`）、`lineHeight` は `[1.0, 4.0]`（非有限は `1.6`）を返す | §1 Inputs/Outputs, §9, AD-001 |
| `buildPreviewTypographyCssText` / `buildPreviewTypographyStyleTag` | `:root` に `--md-wysiwyg-font-family`, `--md-wysiwyg-font-size` (`px`), `--md-wysiwyg-line-height` を定義した CSS 文字列および `<style id="md-preview-typography" nonce="...">` を返す | §1, §9, AD-002 |
| Custom Editor 初期 HTML 生成（`getHtml`） | CSP `style-src ${webview.cspSource} 'nonce-${nonce}'`（`'unsafe-inline'` なし）を維持し、同一 `nonce` の `<style id="md-preview-typography" nonce="${nonce}">` を出力。`markdown.styles` は読み込まない | §1, §9, AD-001, AD-002 |
| `onDidChangeConfiguration` で `markdown.preview` 変更 | 対象ドキュメントのパネルへ正規化済み `previewTypographyUpdated` を送信。Webview は `#md-preview-typography` の `textContent` のみ更新（DOM インライン `style` 属性不使用）。パネル dispose 後は送信しない | §1, §9, AD-002 |
| タイポグラフィ初期反映・動的同期後の `MarkdownDocument` | `markdownText` / `docJson` / `serializeMarkdown` / `isDirty` / Undo スタックすべて不変 | §1 三者同期, AD-008 |
| Visual / 非 Marp Preview の `#editor .ProseMirror` 描画 | 共通の本文タイポグラフィ、H1〜H6 スケール（`2em`〜`0.85em`, `line-height: 1.25`, `:first-child` 上余白 `0`, H1/H2 下線）、`p` / `li > p` 余白リセット、`code`/`pre` 等幅維持、`display: table; width: auto; max-width: 100%` ハイブリッド表（`th > p, td > p` マージン `0`、縦横グリッド線＋強調 `th`）で描画 | §1, §2, §3, AD-003〜AD-007 |
| UI クローム・Source・Marp・Mermaid/PlantUML/KaTeX | 本文フォント・行間（`1.6`）を継承・波及させない。Mermaid ラベル計測（`16px`・Mermaid default フォント・`line-height: 1 !important`・`margin: 0 !important`）と Preview 専用 RO 制御（`opacity: 1`、図ソース非表示、`#toolbar` 非表示）を維持 | §1, §5, RK-037, AD-003 |

### Preconditions & Assumptions

- Webview CSP は `default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'` を厳守し、`'unsafe-inline'` および DOM 要素へのインライン `style` 属性付与は禁止である（§9）。
- 純粋ユーティリティは `src/utils/preview-typography.ts` に配置し、Node 単体テスト（`npm run test:unit`）から直接呼び出して決定的に検証できること（`.cursor/stack.md` / AD-008）。
- 表 DOM は TipTap / ProseMirror の `.tableWrapper > table` 構造を前提とし、セル選択 `.selectedCell` や `#table-context-menu` の座標計算を壊さないよう `table` 自体は `display: table` を維持する（RK-038）。

### Complexity Budget

- `sanitizePreviewFontFamily` / `clampPreviewFontSize` / `clampPreviewLineHeight` / `buildPreviewTypographyCssText`: 入力上限 `512` 文字に対する定数回走査・正規表現判定であり時間計算量 $O(L)$（$L \le 512$、実質 $O(1)$）、空間計算量 $O(1)$。再帰処理なし。

### Spec Gaps

- なし（`doc/requirements/systemspec.md` §1, §2, §3, §9、`doc/design/architecture.md` AD-027、および `temporary/requirements-brief-default-preview-style-alignment.md` AD-001〜AD-008 で全トークン名・クランプ範囲・セレクタ契約が確定済み）。

---

## Test Matrix

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|----|----------|------------|----------|-------|----------|-----------|----------|
| TC-DPSA-001 | Happy | typography-defaults | P0 | `resolvePreviewTypography()`（引数なし、`{}`、`{ fontFamily: undefined, fontSize: undefined, lineHeight: undefined }`） | `{ fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif', fontSize: 14, lineHeight: 1.6 }` を返す | Default Preview 準拠の既定値フォールバックを固定 | §1 Inputs, AD-001 |
| TC-DPSA-002 | Happy | typography-valid-custom | P0 | `resolvePreviewTypography({ fontFamily: '  Inter, "Noto Sans JP", sans-serif  ', fontSize: 16, lineHeight: 1.8 })` | `{ fontFamily: 'Inter, "Noto Sans JP", sans-serif', fontSize: 16, lineHeight: 1.8 }`（前後空白は trim され、有効なカンマ・引用符付きフォントスタックは保持） | 正常なユーザー設定値がそのまま反映されること | §1 Inputs, UD-003 |
| TC-DPSA-003 | Boundary | font-size-clamp-and-invalid | P0 | `clampPreviewFontSize` に `-5`, `0`, `7`, `7.9`（`< 8`）、`8`（下限）、`14`（既定）、`64`（上限）、`64.1`, `65`, `128`, `200`（`> 64`）、および `NaN`, `Infinity`, `-Infinity`, `"14"`, `null`, `undefined`, `{}` を渡す | `< 8` → `8`、`8` → `8`、`14` → `14`、`64` → `64`、`> 64`（`128` 含む）→ `64`、非有限/非数値 → `14` | `fontSize` の `[8, 64]` px クランプ境界と非数値フォールバック検証 | §1 Inputs, §9, AD-001 |
| TC-DPSA-004 | Boundary | line-height-clamp-and-invalid | P0 | `clampPreviewLineHeight` に `-1`, `0`, `0.5`, `0.8`, `0.99`（`< 1.0`）、`1.0`（下限）、`1.6`（既定）、`4.0`（上限）、`4.01`, `5`, `10`（`> 4.0`）、および `NaN`, `Infinity`, `-Infinity`, `"1.6"`, `null`, `undefined` を渡す | `< 1.0`（`0.8` 含む）→ `1.0`、`1.0` → `1.0`、`1.6` → `1.6`、`4.0` → `4.0`、`> 4.0`（`5` 含む）→ `4.0`、非有限/非数値 → `1.6` | `lineHeight` の `[1.0, 4.0]` クランプ境界と非数値フォールバック検証 | §1 Inputs, §9, AD-001 |
| TC-DPSA-005 | Corner | font-family-css-injection | P0 | `sanitizePreviewFontFamily` に `Arial; color: red`、`Arial } body { display:none`、`</style><script>alert(1)</script>`、`Arial \22`、`@import "evil.css"`、`url(https://evil.example/x.woff)` / `URL ( //evil )`、`expression(alert(1))` / `EXPRESSION(1)`、`Arial /* x */`、`"Arial\nbody{}"`、`"Arial\r\nx"`、`"Arial\u0000"` を渡す | すべて拒否され `DEFAULT_PREVIEW_FONT_FAMILY` を返し、危険文字・外部読込構文が出力に一切残らない | 信頼できない `.vscode/settings.json` からの CSS インジェクション・`<style>` 脱出防止（RK-036） | §1 Outputs, §9 正常系 11, AD-001 |
| TC-DPSA-006 | Boundary | font-family-empty-and-length-512 | P1 | `sanitizePreviewFontFamily` に `""`、`"   \t  "`、`null`、`123`、`'A'.repeat(512)`（上限ちょうど）、`'A'.repeat(513)`（上限 +1）を渡す | `""`・空白のみ・`null`・`123`・513 文字は `DEFAULT_PREVIEW_FONT_FAMILY` へフォールバック。512 文字ちょうどは `'A'.repeat(512)` を保持 | 空文字・空白・最大長 512 文字の off-by-one 境界検証 | §1 Inputs, §9, AD-001 |
| TC-DPSA-007 | Happy | nonce-style-css-generation | P0 | `buildPreviewTypographyCssText({ fontFamily: 'Inter, sans-serif', fontSize: 15, lineHeight: 1.75 })` および `buildPreviewTypographyStyleTag(..., 'nonceAbc123')`（ならびに未正規化 `{ fontFamily: 'x;y', fontSize: 999, lineHeight: 0.2 }` 入力時） | `:root` に `--md-wysiwyg-font-family: Inter, sans-serif;`、`--md-wysiwyg-font-size: 15px;`、`--md-wysiwyg-line-height: 1.75;` を含む CSS と `<style id="md-preview-typography" nonce="nonceAbc123">...</style>` を返す。未正規化入力時も内部で再正規化（既定フォント / `64px` / `1`）される | `<style id="md-preview-typography">` の生成形式と多層防御の担保 | §1, §9, AD-002 |
| TC-DPSA-008 | Structural | outbound-message-contract | P0 | `src/webviews/messages.ts` の `WebviewOutboundMessage` 定義および `buildPreviewTypographyUpdatedMessage({ fontFamily: 'Meiryo', fontSize: 15, lineHeight: 1.7 })` の戻り値を検査 | `type: 'previewTypographyUpdated'` が定義され、生成メッセージは `{ type: 'previewTypographyUpdated', fontFamily: 'Meiryo', fontSize: 15, lineHeight: 1.7 }` の 4 プロパティのみを持つ（`html` や生の `WorkspaceConfiguration` を含まない） | Host → Webview メッセージ型の最小構造体契約 | §1 postMessage, §9, AD-002 |
| TC-DPSA-009 | Happy | host-initial-html-nonce-and-csp | P0 | `markdown.preview` 設定モック（`fontFamily: 'Georgia; /*evil*/'`, `fontSize: 18`, `lineHeight: 2.0`、`markdown.styles: ['https://evil.example/s.css']`）下で `MarkdownEditorProvider` が Webview 初期 HTML を生成 | `<meta http-equiv="Content-Security-Policy">` の `style-src` に `'unsafe-inline'` がなく、CSP と同一 `nonce` を持つ `<style id="md-preview-typography" nonce="...">` が `<head>` に出力され、サニタイズ済み既定フォント・`--md-wysiwyg-font-size: 18px`・`--md-wysiwyg-line-height: 2` を含む。`markdown.styles` の `<link>` は含まれない | 初期 HTML の CSP 同一 nonce 注入と `markdown.styles` 非読込保護 | §1, §9 正常系 1/11, AD-001, AD-002 |
| TC-DPSA-010 | Happy | host-config-change-sync-and-dispose | P0 | パネル開放中に (1) `affectsConfiguration('markdown.preview', doc.uri) === true`（`fontFamily: 'Verdana, sans-serif'`, `fontSize: 20`, `lineHeight: 1.9`）を発火、(2) 無関係設定 `editor.tabSize` を発火、(3) `webviewPanel.dispose()` 後に再度 `markdown.preview` 変更を発火 | (1) パネルへ `{ type: 'previewTypographyUpdated', fontFamily: 'Verdana, sans-serif', fontSize: 20, lineHeight: 1.9 }` が送信される。(2) 無関係設定では送信されない。(3) パネル破棄後は送信されない | 設定変更時のライブ同期とパネル破棄時のリスナーリーク防止 | §1 Outputs/Behavior, AD-002 |
| TC-DPSA-011 | Happy | webview-handler-textcontent-no-inline-style | P0 | `media/editor.ts` の `previewTypographyUpdated` ハンドラ（および DOM 反映ヘルパ）に `{ type: 'previewTypographyUpdated', fontFamily: 'Verdana, sans-serif', fontSize: 18, lineHeight: 1.8 }` を渡す | `#md-preview-typography` の `textContent` のみが新しい `:root` CSS カスタムプロパティ定義に書き換わり、`body` / `#editor` / `.ProseMirror` にインライン `style` 属性が付与されない | CSP 違反を起こさない動的スタイル更新の保証 | §1, §9, AD-001, AD-002 |
| TC-DPSA-012 | Corner | typography-sync-preserves-document-clean | P1 | clean な `MarkdownDocument`（`isDirty === false`, `canUndo === false`）を開いた状態で `markdown.preview.*` 設定変更同期を実行 | `document.markdownText`、`document.docJson`、`serializeMarkdown(document.doc)`、`document.isDirty === false`、`document.canUndo === false` がすべて不変 | 表示層のタイポグラフィ同期が正本・dirty・Undo に副作用を与えないこと | §1 三者同期, AD-008 |
| TC-DPSA-013 | Happy | prosemirror-unified-base-typography | P0 | `media/editor.css` の `#editor .ProseMirror` ルールおよび `body[data-mode=...]` ルールを検査 | `#editor .ProseMirror` に `font-family: var(--md-wysiwyg-font-family, ...)`、`font-size: var(--md-wysiwyg-font-size, 14px)`、`line-height: var(--md-wysiwyg-line-height, 1.6)` が定義され、Visual（`markdown`）と非 Marp Preview（`preview`）の両方に共通適用される（`body[data-mode='preview']` 直下の `line-height: 1.6` による UI 波及はない） | Visual ↔ Preview モード切替時の視覚ジャンプ解消 | §1, §2, UD-001, AD-003 |
| TC-DPSA-014 | Structural | ui-chrome-raw-marp-non-interference | P0 | `media/editor.css` の `#mode-toolbar`, `#toolbar`, `#outline-panel`, `#find-widget`, `#table-context-menu`, `#link-input-bar`, `.image-popover`, `.link-popover`, `.slash-menu`、`#raw-editor` / `#raw-line-numbers` / `#raw-search-backdrop`、`#preview-marp-root`、および `body[data-mode='preview']` ルールを検査 | `#raw-editor` 系は `var(--vscode-editor-font-family)`・`var(--vscode-editor-font-size)`・`line-height: 1.5` を維持し、UI クロームおよび `#preview-marp-root` は `--md-wysiwyg-font-*` / `--md-wysiwyg-line-height` を参照しない。Preview RO 制御（`body[data-mode='preview'] #editor .ProseMirror` の `opacity: 1`、`#toolbar` / `.mermaid-source` / `.plantuml-source` / `.math-source` 非表示）は維持される | Source エディタ・UI クローム・Marp への非干渉と Preview RO 契約維持 | §1, AD-003 |
| TC-DPSA-015 | Corner | mermaid-plantuml-math-isolation | P0 | `media/editor.css` の `.mermaid-preview`（`.nodeLabel`, `.edgeLabel`, `foreignObject div/span/p` 等）・`.plantuml-preview`・`.math-preview` ルールおよび `media/editor.ts` の測定 CSS を検査 | `.mermaid-preview` ラベル群が `font-family: "trebuchet ms", verdana, arial, sans-serif`、`line-height: 1 !important`、`margin: 0 !important`、`padding: 0 !important` を保持し、`#editor .ProseMirror` の本文フォント・行間・`p` マージンが Mermaid ラベル計測に干渉しない | Mermaid `foreignObject` ラベル見切れ・計測ズレ回帰防止 | §1, §5, RK-037, AD-003 |
| TC-DPSA-016 | Happy | heading-scale-h1-h6-and-first-child | P0 | `media/editor.css` の `#editor .ProseMirror` 内 `h1`〜`h6` および先頭要素（`:first-child`）ルールを検査 | サイズ比率 `h1: 2em`, `h2: 1.5em`, `h3: 1.25em`, `h4: 1em`, `h5: 0.875em`, `h6: 0.85em`（`h6` は `color: var(--vscode-descriptionForeground)`）。全見出し共通で `font-weight: 600`, `line-height: 1.25`, `margin-top: 1.5em`（先頭要素 `:first-child` は `margin-top: 0`）。`h1`・`h2` に `padding-bottom: 0.3em` と `1px solid var(--md-wysiwyg-border-subtle)` の下線が設定されている | Default Preview 準拠の見出しスケール・余白・テーマ対応下線 | §2 Behavior 2, AD-004, AD-006 |
| TC-DPSA-017 | Happy | paragraph-and-list-tight-margin | P0 | `media/editor.css` の `#editor .ProseMirror` 内 `p`、`ul`/`ol`、入れ子リスト、`li > p`、`li > p + p`、`li + li`、`taskList` ルールを検査 | `p` に下マージン（`0 0 1em` 等）、`ul, ol` に `margin: 0 0 1em`・`padding-left: 2em`（入れ子リストは `margin-bottom: 0`、`taskList` は `padding-left: 0` 維持）。`li > p`（および `taskItem` 内 `p`）の上下マージンが `0` にリセットされ、`li > p + p` に `margin-top: 0.5em`、`li + li` に `margin-top: 0.25em` が設定されている | TipTap の `<li><p>` 生成によるリスト項目の縦間延び解消 | §2 Behavior 3, AD-005 |
| TC-DPSA-018 | Happy | code-pre-blockquote-link-hr-rhythm | P1 | `media/editor.css` の `#editor .ProseMirror` 内 `code`, `pre`, `pre code`, `blockquote`, `a`, `a:hover`, `hr` ルールを検査 | `code` と `pre` は `font-family: var(--vscode-editor-font-family)` を明示し、`code` は `font-size: 0.875em`・`padding: 0.2em 0.4em`・`background: var(--vscode-textCodeBlock-background)`、`pre` は `padding: 16px`・`line-height: 1.45`・ボーダー付き、`pre code` は背景/パディング `0` リセット。`blockquote` は左ボーダー＋下マージン、`a` は `var(--vscode-textLink-foreground)` かつ `a:hover` で `var(--vscode-textLink-activeForeground)` + `underline`、`hr` は `--md-wysiwyg-border-*` を使用 | コード等幅維持と引用・リンク・水平線の Default Preview 基準統一 | §2 Behavior 4, AD-005, AD-006 |
| TC-DPSA-019 | Happy | table-natural-width-and-wrapper | P0 | `media/editor.css` の `#editor .ProseMirror table`（および `.ProseMirror table`）と `.tableWrapper` ルールを検査 | `table` に `width: 100%` 強制がなく、`display: table`（`display: block` ではない）、`width: auto`、`max-width: 100%`、`border-collapse: collapse`、`border-spacing: 0` が設定され、外側の `.tableWrapper` に `overflow-x: auto` が設定されている | 自然な表横幅と大表横スクロール・ProseMirror セル選択互換の両立 | §3 表の表示スタイル 1, UD-002, AD-007, RK-038 |
| TC-DPSA-020 | Happy | table-cell-paragraph-reset-and-padding | P0 | `media/editor.css` の表セル（`th`, `td`）およびセル内段落（`th > p, td > p`、`th > p + p, td > p + p`）ルールを検査 | `th > p, td > p` の `margin: 0` リセット、複数段落 HTML セル用 `th > p + p, td > p + p` の `margin-top: 0.4em`、および `th, td` のコンパクトな `padding: 6px 13px`・`line-height: 1.45` が設定されている | セル内 `<p>` マージン重なりによる表の縦間延び解消と複数段落 HTML セル配慮 | §3 表の表示スタイル 2, AD-007 |
| TC-DPSA-021 | Happy | table-hybrid-grid-borders-and-header | P0 | `media/editor.css` の `th, td` 罫線、`th` ヘッダスタイル、および列アライメント（`data-align` / `align`）セレクタを検査 | 全セル `th, td` に縦横グリッド線 `border: 1px solid var(--md-wysiwyg-border-subtle)`、`th` に `font-weight: 600`・背景 `var(--md-wysiwyg-table-header-bg)`・強調下線 `border-bottom: 2px solid var(--md-wysiwyg-border-strong)` が設定され、列アライメント属性セレクタ（`left`/`center`/`right`）が維持されている | 縦横グリッド＋強調ヘッダのハイブリッド表スタイルと既存列揃え互換 | §3 表の表示スタイル 3, UD-002, AD-007 |
| TC-DPSA-022 | Structural | theme-resilient-border-tokens | P0 | `media/editor.css` の `:root` および `body.vscode-light` / `body.vscode-dark` / `body.vscode-high-contrast`（および `.vscode-high-contrast-light`）トークン定義を検査 | Light / Dark / High Contrast 各テーマクラスで `--md-wysiwyg-border-subtle`、`--md-wysiwyg-border-strong`、`--md-wysiwyg-table-header-bg` が `rgba(...)` と `var(--vscode-*)`（High Contrast は `var(--vscode-contrastBorder)` 優先）のみで定義されている | 薄い `--vscode-panel-border` テーマでも全テーマで罫線コントラストを確保 | §1, §2, §3, AD-006, RK-039 |
| TC-DPSA-023 | Corner | zero-hardcoded-hex-colors | P0 | `media/editor.css` 全文を `/#[0-9a-fA-F]{3,8}\b/` で走査 | マッチ件数が **0 件**（16 進カラーリテラルが 1 箇所も存在しない） | 既存の TC-013（ハードコード `#hex` 禁止）契約の回帰防止 | §1, §9 正常系 11, AD-006, TC-013 |

### Category Coverage

| Category | Covered | N/A Reason |
|----------|---------|------------|
| Happy Path | TC-DPSA-001, TC-DPSA-002, TC-DPSA-007, TC-DPSA-009, TC-DPSA-010, TC-DPSA-011, TC-DPSA-013, TC-DPSA-016, TC-DPSA-017, TC-DPSA-018, TC-DPSA-019, TC-DPSA-020, TC-DPSA-021 | — |
| Boundary | TC-DPSA-003, TC-DPSA-004, TC-DPSA-006 | — |
| Structural | TC-DPSA-008, TC-DPSA-014, TC-DPSA-022 | — |
| Corner | TC-DPSA-005, TC-DPSA-012, TC-DPSA-015, TC-DPSA-023 | — |
| Stress | — | 設定値上限 512 文字に対する $O(1)$ サニタイズと静的 CSS セレクタ適用のみであり、高負荷アルゴリズムや深い再帰は存在しないため N/A（512/513 文字上限は TC-DPSA-006 でカバー） |

### Complexity Notes

- `src/utils/preview-typography.ts`: 最大 512 文字の単一文字列検査と有限数比較のみのため $O(1)$。
- `onDidChangeConfiguration`: `affectsConfiguration('markdown.preview', document.uri)` ガードにより関係する開いているパネル数 $O(P)$ のみへ最小 `postMessage` を送出。

---

## 実行方針

| 優先度 | CI | 備考 |
|-------|-----|------|
| P0, P1 | 通常 PR で実行（`npm run test:unit`） | `src/test/suite/unit/default-preview-style-alignment.test.ts`（`unit-entry.ts` に登録）および `src/test/suite/unit/preview-mode-quality.test.ts`（TC-146/148 同期） |
| P2 | 該当なし | — |

---

## Trace Results

> 以下は `src/test/suite/unit/default-preview-style-alignment.test.ts` および `src/test/suite/unit/preview-mode-quality.test.ts`（`npm run test:unit` 全 554 件 passing、うち対象 `TC-DPSA|TC-146|TC-147|TC-148` 26 passing）による実行トレース（P0 + P1、2026-12-06）。

### TC-DPSA-001〜007 (P0/P1): `src/utils/preview-typography.ts` 純粋関数の正規化・クランプ・サニタイズ・CSS 生成

| Step | State / Action | Value |
|------|----------------|-------|
| Input 1 | 未設定 `{}` | `resolvePreviewTypography({})` → `{ fontFamily: DEFAULT_PREVIEW_FONT_FAMILY, fontSize: 14, lineHeight: 1.6 }`（TC-DPSA-001） |
| Input 2 | カスタム有効値 | `{ fontFamily: '  Inter, "Noto Sans JP", sans-serif  ', fontSize: 16, lineHeight: 1.8 }` → trim 済み保持（TC-DPSA-002） |
| Input 3 | `fontSize` 境界・異常値 | `7` → `8`, `8` → `8`, `64` → `64`, `128` → `64`, `NaN`/`"14"` → `14`（TC-DPSA-003） |
| Input 4 | `lineHeight` 境界・異常値 | `0.8` → `1.0`, `1.0` → `1.0`, `4.0` → `4.0`, `5` → `4.0`, `NaN`/`"1.6"` → `1.6`（TC-DPSA-004） |
| Input 5 | `fontFamily` インジェクション / 長さ境界 | `;`, `{`, `}`, `<`, `>`, `\`, `@import`, `url(`, `expression(`, `/*`, `\n`, 513 文字 → `DEFAULT_PREVIEW_FONT_FAMILY`；512 文字 `'A'.repeat(512)` → 保持（TC-DPSA-005, 006） |
| Output | `<style>` 生成 | `<style id="md-preview-typography" nonce="nonceAbc123">:root { --md-wysiwyg-font-family: ...; --md-wysiwyg-font-size: 15px; --md-wysiwyg-line-height: 1.75; }</style>`（TC-DPSA-007） |

**Result:** ✅ Pass (2026-12-06, npm run test:unit)

---

### TC-DPSA-008〜012 (P0/P1): Host 初期注入・`previewTypographyUpdated` 同期・Webview 反映・Document 非干渉

| Step | State / Action | Value |
|------|----------------|-------|
| Input | Custom Editor オープン | `getConfiguration('markdown.preview', uri)` 読取 → `resolvePreviewTypography` |
| 1 | `getHtml` | CSP `style-src` に `'unsafe-inline'` なし、同一 `nonce` の `<style id="md-preview-typography" nonce="...">` を出力、`markdown.styles` 無視（TC-DPSA-009） |
| 2 | `onDidChangeConfiguration` | `markdown.preview` 変更時のみ 4 プロパティ構造体 `previewTypographyUpdated` を送信、dispose 後は非送信（TC-DPSA-008, 010） |
| 3 | Webview 受信 | `#md-preview-typography.textContent` のみ書き換え、インライン `style` 属性付与なし（TC-DPSA-011） |
| Output | Document 状態 | `markdownText` / `docJson` / `isDirty === false` / Undo 履歴すべて不変（TC-DPSA-012） |

**Result:** ✅ Pass (2026-12-06, npm run test:unit)

---

### TC-DPSA-013〜018 (P0/P1): `#editor .ProseMirror` 統一タイポグラフィ・非干渉スコープ・H1〜H6・余白リズム

| Step | State / Action | Value |
|------|----------------|-------|
| Input | `media/editor.css` | `#editor .ProseMirror` および周辺コンポーネント CSS |
| 1 | ベースタイポグラフィ | `#editor .ProseMirror` が `--md-wysiwyg-font-family` / `--md-wysiwyg-font-size` (`14px`) / `--md-wysiwyg-line-height` (`1.6`) を参照し Visual / Preview 共通適用（TC-DPSA-013） |
| 2 | 非干渉保護 | `#raw-editor` 等幅維持、UI クローム・`#preview-marp-root` 非参照、Preview RO `opacity: 1` / ソース非表示維持、`.mermaid-preview` `line-height: 1 !important`・`margin: 0 !important` 維持（TC-DPSA-014, 015） |
| 3 | 見出し・段落・リスト・コード | H1〜H6（`2em`〜`0.85em`, `line-height: 1.25`, `:first-child` `margin-top: 0`, H1/H2 下線）、`p` 下余白、`li > p { margin: 0 }`、`code`/`pre` 等幅維持、`a:hover` 下線、`hr` トークン罫線（TC-DPSA-016, 017, 018） |
| Output | 描画整合 | Default Preview 親和性と既存機能（Raw / UI / Mermaid）保護を両立 |

**Result:** ✅ Pass (2026-12-06, npm run test:unit)

---

### TC-DPSA-019〜023 (P0): ハイブリッド表スタイル・テーマ別ボーダートークン・`#hex` ゼロ

| Step | State / Action | Value |
|------|----------------|-------|
| Input | `media/editor.css` 表・テーマ定義 | `.tableWrapper`, `table`, `th`, `td`, `.vscode-light`/`.vscode-dark`/`.vscode-high-contrast` |
| 1 | 表レイアウト | `display: table; width: auto; max-width: 100%; border-collapse: collapse; border-spacing: 0;`（`width: 100%` / `display: block` なし）、`.tableWrapper` に `overflow-x: auto`（TC-DPSA-019） |
| 2 | セル余白・罫線・ヘッダ | `th > p, td > p { margin: 0 }`、`p + p { margin-top: 0.4em }`、`padding: 6px 13px`、`line-height: 1.45`、全周 `1px solid var(--md-wysiwyg-border-subtle)`、`th` 背景＋`2px solid var(--md-wysiwyg-border-strong)`、列揃え維持（TC-DPSA-020, 021） |
| 3 | テーマトークン & `#hex` 検査 | Light / Dark / HC で `rgba(...)` + `var(--vscode-*)` 定義、`/#[0-9a-fA-F]{3,8}\b/` マッチ 0 件（TC-DPSA-022, 023） |
| Output | セキュリティ・可読性整合 | 全テーマでの視認性と TC-013 `#hex` ゼロ契約を完全に満たす |

**Result:** ✅ Pass (2026-12-06, npm run test:unit)

---

### Summary

| ID | Priority | Result | Notes |
|----|----------|--------|-------|
| TC-DPSA-001〜005, 007〜011, 013〜017, 019〜023 | P0 | ✅ Pass (2026-12-06, npm run test:unit) | 20 件（`default-preview-style-alignment.test.ts` 全 554 件 Green） |
| TC-DPSA-006, 012, 018 | P1 | ✅ Pass (2026-12-06, npm run test:unit) | 3 件（`default-preview-style-alignment.test.ts` / `preview-mode-quality.test.ts` 全 554 件 Green） |

---

## Self-Check Report

### A. Input & Constraints
- [x] **最小値 / 空の入力:** 未設定 `{}`（TC-DPSA-001）、空文字 `""`・空白のみ（TC-DPSA-006）、`fontSize` 下限 `8` / `0`、`lineHeight` 下限 `1.0` / `0`（TC-DPSA-003, 004）、先頭要素 `:first-child` 余白 `0`（TC-DPSA-016）をカバー
- [x] **最大値 / オーバーフロー:** `fontSize` 上限 `64` / 超過 `128`（TC-DPSA-003）、`lineHeight` 上限 `4.0` / 超過 `5`（TC-DPSA-004）、`fontFamily` 最大長 `512` / `513` 文字（TC-DPSA-006）、`Infinity`（TC-DPSA-003, 004）をカバー
- [x] **符号・型:** 負数（`-5`, `-1`）、小数（`7.9`, `0.8`, `1.6`, `4.01`）、`NaN`、文字列型数値 `"14"`、`null`、`undefined`、オブジェクト型をカバー（TC-DPSA-003, 004, 006）

### B. Structural Patterns
- [x] **全要素同一 / 偏り:** `'A'.repeat(512)` 連続文字（TC-DPSA-006）、単一段落セル vs 複数段落 HTML セル `p + p`（TC-DPSA-020）、単一段落リスト vs 複数段落リスト `li > p + p`（TC-DPSA-017）をカバー
- [x] **順序・ソート:** 見出し階層 H1〜H6 の単調減少サイズ比率（`2em` → `1.5em` → `1.25em` → `1em` → `0.875em` → `0.85em`）（TC-DPSA-016）をカバー
- [x] **非連結・サイクル:** スコープ分離（`#editor .ProseMirror` vs UI クローム / `#raw-editor` / `#preview-marp-root` / `.mermaid-preview`）および表示層→Document 非干渉（TC-DPSA-012, 014, 015）をカバー

### C. Corner & Failure
- [x] **解が存在しない場合 / 拒否・フォールバック:** CSS インジェクション文字列・タグ脱出・`url()`・`@import`・改行混入時の既定値フォールバック（TC-DPSA-005）、`markdown.styles` 外部 CSS 無視（TC-DPSA-009）、`#hex` 混入禁止（TC-DPSA-023）をカバー
- [x] **先頭・末尾のアクセス:** `#editor .ProseMirror > :first-child` の `margin-top: 0`（TC-DPSA-016）、`512` vs `513` 文字境界（TC-DPSA-006）、パネル破棄前後のイベント発火境界（TC-DPSA-010）をカバー

### D. Complexity & Resources
- [x] **時間計算量:** 最大 512 文字の $O(1)$ 検証のみでパフォーマンス劣化なし（TC-DPSA-006）
- [x] **スタック深度 / リソース解放:** 再帰なし。`onDidChangeConfiguration` 購読のパネル破棄時クリーンアップ・送信抑止を検証（TC-DPSA-010）

### E. API / Worker（該当時）
- [x] N/A（ローカル VS Code Custom Editor 拡張機能であり HTTP API / Worker 非該当。Host ↔ Webview `postMessage` 契約は TC-DPSA-008〜011 で検証）

### Uncovered / Spec Gaps
- なし（`TC-DPSA-001`〜`023` 全 23 件を `src/test/suite/unit/default-preview-style-alignment.test.ts` に実装し、`npm run test:unit` 全 554 件 Green を確認済み）。

---

## 改訂履歴

| 日付 | 変更内容 |
|------|---------|
| 2026-12-06 | Trace Results を `✅ Pass（2026-12-06、default-preview-style-alignment.test.ts / preview-mode-quality.test.ts 実行通過）` へ更新（`TC-DPSA-001`〜`023` 全 23 件 Green） |
| 2026-12-06 | `testspec-implementation`: TC-DPSA-001〜023 単体テスト実装・`unit-entry.ts` 登録・TC-146/148 同期・TDD Red 実行記録を追記 |
| 2026-12-05 | 初版作成（test-agent / spec-test-design） |
