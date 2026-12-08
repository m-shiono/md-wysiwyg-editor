# Test Specification: search-broken-fix（検索・置換の Workbench 起動ブリッジ・ショートカットスコープ是正・ライブ同期）

## 概要

- **対象:** Custom Editor（`md-wysiwyg-editor.wysiwyg`）における検索・置換ウィジェット（`#find-widget`）の起動不能・ショートカット不達・置換後件数未更新・Visual 編集中ハイライト消滅・Marp 非同期描画時アダプタ未同期の 5 大不具合修正および振る舞い検証仕様
- **feature-slug:** `search-broken-fix`
- **対応仕様:** [doc/requirements/systemspec.md](../requirements/systemspec.md) §1（`extensionActivation` 全 18 コマンド・postMessage `openFind`）、§2（Non-Goals 書式 keybindings 非追加の §11 例外明記）、§10（正常系 8 派生 IDE 非干渉と Custom Editor 検索ショートカット境界是正）、§11（検索・置換機能 Find & Replace Widget）、RK-040
- **設計:** [doc/design/architecture.md](../design/architecture.md) AD-028
- **テストコード（想定配置 — 後続 `testspec-implementation` で作成・更新）:**
  - `src/test/suite/unit/search-broken-fix.test.ts`（新規単体 + JSDOM スイート、`src/test/unit-entry.ts` 登録）
  - 既存連動スイート: `src/test/suite/unit/issue-31-compat-and-security.test.ts`（`TC-I31-037`, `TC-I31-040`）、`src/test/suite/unit/gfm-format-toolbar.test.ts`（`TC-122`）、`src/test/suite/unit/table-rich-editing.test.ts`（`TC-TRE-011`）
- **作成日:** 2026-12-08

---

## Repro Digest（回帰観点サマリ）

| # | 症状 | 根本原因 | 最小再現手順（≤ 3 ステップ） | 期待（修正後） | 実際（修正前） | systemspec 根拠 |
|---|------|----------|------------------------------|----------------|----------------|-----------------|
| 1 | ファイルオープン直後・タブ切替直後に `Cmd/Ctrl+F` や置換ショートカットを押しても `#find-widget` が開かない | Webview は隔離 `<iframe>` であり Workbench 側にフォーカスがある間は Webview に `keydown` が届かず、`package.json` に `md-wysiwyg-editor.find` / `replace` コマンド・`keybindings`・`openFind` ブリッジが存在しなかった | 1. `.md` を Custom Editor で開く（エディタ内未クリック）<br>2. `Cmd/Ctrl+F`（またはコマンドパレット `Find` / `Replace`）を実行 | Host がアクティブパネルへ `openFind` `{ showReplace }` を送信し `#find-widget` が開く | Webview にキーイベントが届かず無反応（コマンドも未登録） | §1 Inputs/postMessage, §10 正常系 8, §11.1, AD-028 |
| 2 | Webview 内でもオープン直後・モード切替ボタン押下直後・Preview / Readonly クリック後に `Cmd/Ctrl+F`・`Opt+Cmd+F` が効かない | 旧 `issue-31-test-review` AD-007 により `FIND_SHORTCUT_SCOPE_SELECTOR` が `#editor, #raw-editor, #find-widget, #preview-marp-root` のみに過狭制限され、`document.body` / `#mode-toolbar` / `#editor-workspace` 等を弾いていた。さらに macOS `Opt+Cmd+F`（`event.key === 'ƒ'`, `code === 'KeyF'`）未対応だった | 1. Webview で `#mode-toolbar` ボタンをクリック（または `document.body` フォーカス）<br>2. `Cmd+F` または macOS `Opt+Cmd+F` を押下 | 専用ポップオーバー `<input>` を除く Webview 全体で捕捉され `#find-widget`（`Opt+Cmd+F` 時は置換展開）が開く | `isShortcutInEditorScope` が `false` を返し無反応、または `Opt+Cmd+F` で `'ƒ'` が入力される | §10 正常系 8, §11.2, RK-040, AD-028 |
| 3 | `Replace` / `Replace All` を実行しても `#find-count` の件数表示が古いまま更新されない | `FindWidget.replace()` / `replaceAll()` が `this.adapter.replace(...)` / `replaceAll(...)` を呼ぶだけで `this.updateCount(...)`（再検索結果の件数反映）を行っていなかった | 1. `"foo foo foo"` で `"foo"` を検索（`1 of 3`）<br>2. `"bar"` で `Replace` または `Replace All` を実行 | 単一置換直後に `1 of 2`（残存件数）、全置換直後に `No results`（`0/0`）へ即時更新 | テキスト置換後も `#find-count` が `1 of 3` のまま残存 | §11 Outputs, §11.4.1, AD-028 |
| 4 | Visual モードで検索ハイライト表示中に本文を 1 文字でも編集するとハイライトがすべて消える | `TipTapSearchAdapter` が `SearchAndReplace` Extension の `options.searchTerm` / `matchCase` / `matchWholeWord` / `useRegex` を同期しておらず、`tr.docChanged` 時の `buildRegex("")` が `null` を返していた | 1. Visual モードで単語を検索し `.find-highlight` を表示<br>2. エディタ本文に任意の 1 文字を入力（`tr.docChanged`） | クエリと検索オプション（`matchCase` 等）を維持したまま最新 `doc` 上で `Decoration` と `#find-count` が再計算される | 初回 `tr.docChanged` で `results: []`, `DecorationSet.empty` になりハイライトが全消滅 | §11.3, §11.4.2, AD-028 |
| 5 | Marp 文書を Preview モードで表示した際、スライド内の文字列が検索にヒットしない／再描画で消える | Preview 切替直後は `previewSurface === "tiptap"` で初期化され、その後 Host から非同期 `previewMarpHtml` を受信して `previewSurface = "marp"` に切り替わった際に `updateFindWidgetAdapter`・再検索が呼ばれていなかった | 1. Marp `.md` を Preview モードへ切替<br>2. `previewMarpHtml` 描画反映前または反映後にスライド内テキストを検索 | `previewSurface = "marp"` 反映時に `MarpSearchAdapter` へ同期更新され、`#preview-marp-root` 上で自動再検索・`<mark>` ハイライト・件数更新される | 非表示の `#editor`（TipTap）を検索し続け `No results` になる、または再描画で `<mark>` が消失 | §1 Preview 分岐, §11.3, §11.4.3, AD-028 |

---

## Spec Digest

### Inputs & Types

| 引数 / 入力 | 型 | 最小 | 最大 | 備考 |
|---|---|---|---|---|
| `workbenchCommand` | `'md-wysiwyg-editor.find' \| 'md-wysiwyg-editor.replace'` | — | — | `package.json` `contributes.commands`（全 18 コマンド）および `activationEvents`（`onCommand:md-wysiwyg-editor.find` / `replace`）に登録。`contributes.keybindings` は `when: "activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen"` でスコープ限定（§1, §10 正常系 8, §11.1） |
| `openFindMessage` | `{ type: 'openFind'; showReplace: boolean }` | — | — | Host → アクティブ Custom Editor `WebviewPanel`（`webviewPanel.active === true`）への型付き `postMessage`。`find` は `showReplace: false`、`replace` は `showReplace: true`（§1 postMessage, §11 Inputs） |
| `webviewKeyEvent` | `KeyboardEvent` | — | — | `Cmd/Ctrl+F`（`!altKey`）、`Cmd/Ctrl+H`、macOS `Opt+Cmd+F`（`metaKey && altKey && (key.toLowerCase() === 'f' \|\| code === 'KeyF')`）、`Escape`、`#find-input` `Enter`/`Shift+Enter`、`#replace-input` `Enter`/修飾+`Enter`（§11.2, RK-040） |
| `shortcutTarget` | `EventTarget \| Element` | — | — | 有効範囲: `document.body`, `document.documentElement`, `#mode-toolbar`, `#editor-workspace`, `#outline-panel`, `#editor-main`, `#raw-editor-container`, `#preview-marp-root`, `#editor`, `#raw-editor`, `#find-widget` 等 Webview 全体。除外: `#link-input-bar` / `#image-popover` 等の専用ポップオーバー内 `<input>` および `#image-lightbox` モーダル表示中。なお `Cmd/Ctrl+K` は `#raw-editor` 限定を維持（§10 正常系 8, §11.2, §15.2） |
| `findQuery` (`term`) | `string` | 0 文字 | — | 空文字時はハイライト全解除＋`#find-count` に `"No results"` 表示（§11 Inputs/Outputs） |
| `replaceText` | `string` | 0 文字 | — | 空文字 `""`（一致削除）およびリテラル文字列（`$1` 等のキャプチャ展開は Non-Goal — §11 Inputs / Non-Goals） |
| `searchOptions` | `{ matchCase: boolean; matchWholeWord: boolean; useRegex: boolean }` | — | — | 既定はすべて `false`。Visual `docChanged`・モード切替・Marp 再描画時も保持される（§11 Inputs, §11.4） |
| `editorContext` | `{ editorMode: 'preview' \| 'markdown' \| 'raw'; previewSurface: 'tiptap' \| 'marp'; readonly: boolean }` | — | — | `editorMode === 'preview'` または `readonly === true` のとき置換 UI は抑止・置換操作は no-op（§11 Preconditions / 3 / 5） |

### Outputs & Failure Returns

| 条件 | 戻り値 / 表示 / 副作用 | 仕様根拠 |
|---|---|---|
| アクティブ Custom Editor 存在時に `md-wysiwyg-editor.find` / `replace` 実行 | アクティブパネル（`webviewPanel.active === true`）のみへ `{ type: 'openFind', showReplace: false \| true }` を `postMessage` 送信（非アクティブパネルへは非送信） | §1 postMessage, §11.1, AD-028 |
| アクティブ対象パネル不在・破棄後に `md-wysiwyg-editor.find` / `replace` 実行 | 例外 throw なし、エラー/警告通知なしの安全な no-op | §1 postMessage, §11 Outputs / 1, AD-028 |
| Webview が `openFind` `{ showReplace: false }` 受信（全モード） | Visual / Source / Preview（TipTap RO / Marp）すべてで最新アダプタを同期し、選択テキストがあれば `initialQuery` に引き継いで `#find-widget` を表示、`#find-input` にフォーカス＆全選択 | §11 Outputs / 1, AD-028 |
| Webview が `openFind` `{ showReplace: true }`（または置換ショートカット）受信 | Visual / Source かつ `readonly === false` 時は `#replace-row` を展開して表示；`editorMode === 'preview'` または `readonly === true` 時は `#find-toggle-replace`・`#replace-row` を非表示に抑止し検索のみで開く | §11 Outputs / 1 / 2 / 5, AD-028 |
| Webview 内広範スコープでの `Cmd/Ctrl+F` / `Cmd/Ctrl+H` / `Opt+Cmd+F`（`code === 'KeyF'`） | `preventDefault()` で既定動作（`'ƒ'` 文字入力等）を抑止し `#find-widget` を起動。一方、`#raw-editor` 外での `Cmd/Ctrl+K` は `defaultPrevented === false` で非消費を維持 | §10 正常系 8, §11.2, §15.2, RK-040 |
| `FindWidget.replace()` / `replaceAll()` 実行直後 | ドキュメントと Undo 履歴を更新し、直後に残存一致を再評価して `#find-count`（残存あり: `"X of Y"` / 残存 0 件 `0/0`: `"No results"`）とハイライトを即時同期 | §11 Outputs, §11.4.1, AD-028 |
| Visual モード編集中（`tr.docChanged`） | 現在のクエリ・`matchCase`・`matchWholeWord`・`useRegex` を保持したまま最新 `doc` で ProseMirror `Decoration` を再計算・維持し、ウィジェット表示中は `#find-count` も最新件数に追随 | §11.3, §11.4.2, AD-028 |
| Preview モードで `previewMarpHtml` 非同期受信（`previewSurface = "marp"` 切替・再描画） | `FindWidget` のアダプタを `MarpSearchAdapter`（`#preview-marp-root`）へ即時同期し、オープン中かつクエリ非空なら自動再検索・`<mark>` 再付与・`#find-count` 更新を実行 | §11.3, §11.4.3, AD-028 |
| 不正な正規表現（`useRegex === true`） | 例外でクラッシュせず `#find-input.input-error` 付与＋`#find-count` に `"Invalid regex"` 表示＋ハイライトクリア | §11 Outputs / 5 |

### Preconditions & Assumptions

- Webview CSP は `default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'`（`'unsafe-inline'` 禁止 — §9）を維持し、`#find-widget` およびハイライト（`.find-highlight`, `.find-highlight-current`）はクラス切り替えと既存 CSS で描画する。
- `#mode-toolbar` に検索起動ボタンは追加しない（§11 Non-Goals）。
- Webview DOM・TipTap・`FindWidget` の振る舞い検証は `bootEditorWebviewInJsdom` / `mountJsdomGlobals` による実ランタイム実行で行い、`package.json` マニフェスト契約と `MarkdownEditorProvider` / `registerCommands` の `postMessage` ブリッジは強化版 `vscode` モックで直接検証する（`.cursor/stack.md` / `tests-vscode-extension.mdc`）。

### Complexity Budget

- 文字列検索・ハイライト再計算（`RawSearchAdapter` / `TipTapSearchAdapter` / `MarpSearchAdapter`）: ドキュメント文字数を $N$、一致件数を $M$（$M \le N$）として 1 回の検索・`docChanged` 再計算・一括逆順置換ともに時間計算量 $O(N + M)$、空間計算量 $O(M)$。推奨ファイル上限 500 KB 未満（§1 Inputs / RK-004）に対して数ミリ秒以内で完結し、再帰深度の問題はない。

### Spec Gaps

- なし（`doc/requirements/systemspec.md` §1, §2, §10, §11, RK-040 および `doc/design/architecture.md` AD-028 でコマンド ID・`when` 句・`openFind` ペイロード・ショートカット除外境界・内部同期契約がすべて確定済み）。

---

## Test Matrix

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| `TC-SBF-001` | Structural | manifest-commands-keybindings-activation | P0 | `package.json` の `contributes.commands`、`contributes.keybindings`、`activationEvents`、および `src/providers/markdown-editor-provider.ts` の `#mode-toolbar` HTML を検査 | ① `contributes.commands` に `md-wysiwyg-editor.find`（`title: "Find"`, `category: "MD WYSIWYG Editor"`）と `md-wysiwyg-editor.replace`（`title: "Replace"`, `category: "MD WYSIWYG Editor"`）が存在し、全 18 コマンドすべてに対応する `onCommand:<id>` が `activationEvents` に列挙されている。<br>② `contributes.keybindings` に `md-wysiwyg-editor.find`（`key: "ctrl+f"`, `mac: "cmd+f"`）と `md-wysiwyg-editor.replace`（`key: "ctrl+h"`, `mac: "alt+cmd+f"`）のみが登録され、双方の `when` 句に `activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg'`（標準: `activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen`）が設定されている。<br>③ `#mode-toolbar` 内に検索ボタンは追加されていない | Regression: Workbench キーバインド/コマンド導線の定義・他エディタ非干渉・Non-Goal 遵守を固定 | §1 Inputs, §10 正常系 8, §11.1, §11 Non-Goals, AD-028 |
| `TC-SBF-002` | Structural | outbound-openfind-message-contract | P0 | `src/webviews/messages.ts` の `WebviewOutboundMessage` 型契約および Host 送信 `openFind` ペイロード（`showReplace: false \| true`）を検証 | `{ type: 'openFind'; showReplace: boolean }` が `WebviewOutboundMessage` として型安全に定義され、余分な設定オブジェクトや未検証 HTML を含まない最小構造体である | Host → Webview `openFind` メッセージ契約の型整合担保 | §1 postMessage, §11 Inputs, AD-028 |
| `TC-SBF-003` | Happy | host-command-posts-openfind-to-active-panel | P0 | 強化版 `vscode` モック下で 2 つの Custom Editor パネル（Panel A: `active = false`、Panel B: `active = true`）を `MarkdownEditorProvider` に解決した状態で、`vscode.commands.executeCommand('md-wysiwyg-editor.find')` および `vscode.commands.executeCommand('md-wysiwyg-editor.replace')` を実行 | アクティブな Panel B の `webview.postedMessages` にのみ順に `{ type: 'openFind', showReplace: false }` と `{ type: 'openFind', showReplace: true }` が送信され、非アクティブな Panel A には `openFind` が送信されない | Regression: Workbench コマンドから現在アクティブな Custom Editor パネルのみへ正確に `openFind` を送信すること | §1 postMessage, §11.1, AD-028 |
| `TC-SBF-004` | Corner | host-command-no-active-panel-noop | P0 | ① パネル未オープン初期状態、② 開いている全パネルが `active = false`（通常 Text Editor フォーカス時）、③ アクティブだったパネルが `dispose()` された後の 3 状態で `md-wysiwyg-editor.find` と `md-wysiwyg-editor.replace` を実行 | いずれの状態でも例外を throw せず、エラー/警告メッセージ通知も発生せず、破棄済みパネルへの `postMessage` 送信も行わない安全な no-op となる | アクティブパネル不在時・パネル破棄後の安全性とリスナー解放検証 | §1 postMessage, §11 Outputs / 1, AD-028 |
| `TC-SBF-005` | Happy | webview-openfind-visual-source-find-and-replace | P0 | JSDOM Webview で Visual（`editorMode: 'markdown'`, `readonly: false`）および Source（`editorMode: 'raw'`, `readonly: false`）の各モードにて、(a) `{ type: 'openFind', showReplace: false }`（選択テキスト `"targetWord"` あり／なし）、(b) `{ type: 'openFind', showReplace: true }` を Host から送信 | (a) 両モードで `#find-widget` が表示（`.hidden` 解除）され、`#find-input` にフォーカスし、選択テキストがある場合は `#find-input.value === "targetWord"` が自動入力されて検索結果件数が `#find-count` に反映される。<br>(b) 両モードで `#find-widget` が表示され、置換行 `#replace-row` が展開（`.hidden` 解除、`#find-toggle-replace` `aria-expanded === "true"`）される | Regression: `openFind` 受信により Visual / Source 両モードで検索・置換が確実に開くこと | §11 Outputs, §11.1, AD-028 |
| `TC-SBF-006` | Corner | webview-openfind-preview-and-readonly-suppresses-replace | P0 | JSDOM Webview で ① 非 Marp Preview（`editorMode: 'preview'`, `previewSurface: 'tiptap'`）、② Marp Preview（`editorMode: 'preview'`, `previewSurface: 'marp'`）、③ Readonly Visual（`editorMode: 'markdown'`, `readonly: true`）、④ Readonly Source（`editorMode: 'raw'`, `readonly: true`）の各状態に `{ type: 'openFind', showReplace: false }` および `{ type: 'openFind', showReplace: true }` を送信 | ①〜④ すべてで `#find-widget` は開いて本文/スライド検索が動作するが、`showReplace: true` 受信時も含め `#find-toggle-replace`（`display: 'none'`）および `#replace-row`（`.hidden` 維持）が非表示に抑止され、置換 UI は開かない | Preview（TipTap RO / Marp）および Readonly 時の `openFind` 検索起動保証と置換 UI 抑止ガード | §11 Outputs / Preconditions / 1 / 5, AD-028 |
| `TC-SBF-007` | Happy | webview-shortcut-unfocused-and-chrome-targets | P0 | JSDOM Webview で `event.target`（および `document.activeElement`）が `document.body`、`document.documentElement`、`#mode-toolbar`、`#editor-workspace`、`#outline-panel`、`#raw-editor-container`、Preview `#editor`（TipTap RO）、`#preview-marp-root`、Readonly `#editor` の各要素にある状態で `Cmd+F`（`metaKey: true, key: 'f'`）および `Ctrl+F`（`ctrlKey: true, key: 'f'`）を発火 | 全ターゲットで `event.defaultPrevented === true` となり、`#find-widget` が表示されて `#find-input` にフォーカスする | Regression: オープン直後（`document.body`）・モード切替直後（`#mode-toolbar`）・Preview/Readonly クリック後に `Cmd/Ctrl+F` が無反応になる不具合（旧 AD-007 過狭スコープ）の解消 | §10 正常系 8, §11.2, RK-040, AD-028 |
| `TC-SBF-008` | Happy | webview-replace-shortcut-ctrl-h-and-macos-opt-cmd-f-keyf | P0 | JSDOM Webview で `document.body` および `#editor` をターゲットに以下を発火:<br>① Visual 非 RO で `Ctrl+H`（`ctrlKey: true, key: 'h'`）および `Cmd+H`（`metaKey: true, key: 'h'`）<br>② Visual 非 RO で macOS `Opt+Cmd+F` 通常キー（`metaKey: true, altKey: true, key: 'f', code: 'KeyF'`）<br>③ Visual 非 RO で macOS `Opt+Cmd+F` 特殊文字化キー（`metaKey: true, altKey: true, key: 'ƒ', code: 'KeyF'`）<br>④ Preview または `readonly: true` で `Opt+Cmd+F`（`metaKey: true, altKey: true, key: 'ƒ', code: 'KeyF'`） | ①〜③ すべてで `event.defaultPrevented === true`（`'ƒ'` 文字入力抑止）となり、`#find-widget` が `#replace-row` 展開状態で開く。<br>④ でも `event.defaultPrevented === true` で捕捉され、`#find-widget` が検索のみ（`#replace-row` 非表示）で開く | Regression: `Cmd/Ctrl+H` の広範スコープ対応および macOS `Opt+Cmd+F` での `event.key === 'ƒ'` 特殊文字化耐性（物理キー `code === 'KeyF'` 判定）の担保 | §10 正常系 8, §11.2, RK-040, AD-028 |
| `TC-SBF-009` | Corner | webview-shortcut-popover-input-and-lightbox-exclusion | P1 | JSDOM Webview で ① `#link-input-bar` 内の `<input id="link-url-input">` フォーカス中、② 画像ポップオーバー内の Alt 編集 `<input>` フォーカス中に `Cmd/Ctrl+F`・`Opt+Cmd+F` を発火、③ `#image-lightbox` と `#find-widget` が両方関わる状態で Lightbox オープン中に `Escape`（および検索ショートカット）を発火 | ①② 専用ポップオーバー `<input>` 編集中は検索ショートカットで `#find-widget` へフォーカスを奪わない。<br>③ Lightbox オープン中の `Escape` は Lightbox 閉鎖を最優先で消費し、モーダル表示中の操作と競合しない | 広範スコープ化に伴う別ポップオーバー `<input>` 編集および Lightbox モーダルとの競合防止 | §7 正常系 6, §11.2, AD-028 |
| `TC-SBF-010` | Corner | webview-cmd-k-remains-strictly-raw-editor-scoped | P0 | JSDOM Webview で ① `document.body`、`#mode-toolbar`、`#editor-workspace`、`#editor`（Visual/Preview/Raw）で `Cmd+K`（`metaKey: true, key: 'k'`）および `Ctrl+K` を発火、② Source モード `#raw-editor` にフォーカスし `"link"` を選択して `Cmd+K` を発火 | ① `#raw-editor` 以外の全ターゲットでは `event.defaultPrevented === false`（派生 IDE Cursor `Cmd+K` 等を横取りしない）。<br>② `#raw-editor` フォーカス時のみ `event.defaultPrevented === true` となり `[link](url)` 記法へ変換される | Regression: 検索ショートカット広範化後も §15 `Cmd/Ctrl+K` の `#raw-editor` 限定保護が厳格に維持されること | §10 正常系 8, §11.5, §15.2, AD-028 |
| `TC-SBF-011` | Happy | replace-single-updates-find-count-immediately-raw-and-visual | P0 | 本文 `"foo bar foo baz foo"`（3 件一致）に対し、Source（`RawSearchAdapter`）および Visual（`TipTapSearchAdapter` / Webview）の双方で `FindWidget` を開いてクエリ `"foo"`・置換文字列 `"qux"` を設定（初期 `#find-count` === `"1 of 3"`）し、`replace()`（ボタン押下および `#replace-input` `Enter`）を 3 回連続実行 | ・1 回目直後: 残存 2 件となり `#find-count.textContent` が即座に `"X of 2"`（例: `"1 of 2"` / `"2 of 2"`）へ更新される。<br>・2 回目直後: 残存 1 件となり `"1 of 1"` へ即時更新される。<br>・3 回目直後: 残存 0 件（`SearchResult { current: 0, total: 0 }`）となり `"No results"` へ即時更新され、ハイライトが 0 件になる | Regression: 単一置換 `replace()` 後に `#find-count` が置換前件数（`"1 of 3"`）のまま残る不具合の再発防止 | §11 Outputs, §11.4.1, AD-028 |
| `TC-SBF-012` | Happy | replace-all-updates-find-count-to-zero-immediately-raw-and-visual | P0 | 本文 `"Alpha beta alpha ALPHA"`（`matchCase: false` で `"alpha"` 3 件一致、初期 `#find-count` === `"1 of 3"`）に対し、Source（`RawSearchAdapter`）および Visual（`TipTapSearchAdapter` / Webview）の双方で置換文字列 `"Gamma"` を設定し、`replaceAll()`（ボタン押下および `#replace-input` 修飾+`Enter`）を実行 | 両モードとも本文の全 3 件が `"Gamma"` に一括置換された直後、`#find-count.textContent` が即座に `"No results"`（残存 `0/0`）へ更新され、`#raw-search-backdrop` の `<mark>` および Visual ProseMirror `.find-highlight` デコレーションが即座に 0 件へクリアされる | Regression: 一括置換 `replaceAll()` 後に `#find-count` が `"1 of 3"` のまま残存する不具合の再発防止 | §11 Outputs, §11.4.1, AD-028 |
| `TC-SBF-013` | Boundary | replace-empty-deletion-and-self-containing-replacement | P1 | ① 空文字削除: `"drop me and me"` でクエリ `"me"`、置換文字列 `""`（0 文字）として `replace()` → `replaceAll()` を実行。<br>② 自己包含置換: `"cat and cat"` でクエリ `"cat"`、置換文字列 `"catalog"`（クエリを部分文字列として含む）として `replace()` および `replaceAll()` を実行 | ① 空文字置換で一致語が削除され、`#find-count` が `"1 of 2"` → `"1 of 1"` → `"No results"` へ即時遷移する。<br>② 無限ループせず 1 パスで置換が完了し、置換後ドキュメントに対する再評価件数およびハイライト位置が実際の残存/再一致数と矛盾なく一致する | `replaceText = ""` 最小長境界および置換後文字列がクエリを含むケースでの無限ループ防止・件数整合 | §11 Inputs, §11.4.1 |
| `TC-SBF-014` | Happy | visual-docchanged-preserves-decorations-and-updates-count | P0 | JSDOM + TipTap Visual モードで `"apple banana apple"` を表示し、`#find-widget` で `"apple"` を検索（`.find-highlight` 2 個、`#find-count` === `"1 of 2"`）した状態で、ウィジェットを開いたまま TipTap 本文を編集（`tr.docChanged`）:<br>① 先頭に `"head "` を挿入（位置シフト）<br>② 末尾に `" apple"` を追記（一致 2 → 3 件）<br>③ `"apple"` をすべて削除し `"banana"` のみに変更（一致 3 → 0 件）<br>④ 再度 `"apple"` を入力（一致 0 → 1 件） | ① 既存の `.find-highlight` 2 個が消滅せずシフト後の `"apple"` 位置を正確にハイライトし、`#find-count` は `"X of 2"` を維持。<br>② `.find-highlight` が 3 個に増え、`#find-count` が `"X of 3"` に更新される。<br>③ `.find-highlight` が 0 個、`#find-count` が `"No results"` になる。<br>④ 0 件状態からの追加入力でも `.find-highlight` 1 個と `"1 of 1"` が自動復活する | Regression: Visual 編集中（`tr.docChanged`）に `SearchAndReplace` プラグインのクエリ未同期でハイライトが即消滅する不具合の再発防止 | §11.3, §11.4.2, AD-028 |
| `TC-SBF-015` | Boundary | visual-docchanged-preserves-search-options-case-word-regex | P1 | JSDOM + TipTap Visual モードで `#find-widget` の検索オプションを有効にしたまま本文編集（`tr.docChanged`）を実行:<br>① クエリ `"Word"`, `matchCase: true` で本文に `" word Word"` を追記<br>② クエリ `"word"`, `matchWholeWord: true` で本文に `" subword word"` を追記<br>③ クエリ `"w[o0]rd"`, `useRegex: true` で本文に `" w0rd"` を追記 | ① 大文字小文字区別が維持され `"Word"` のみがハイライト・カウントされる（小文字 `"word"` は非一致）。<br>② 単語単位一致が維持され `"subword"` は除外されたまま独立 `"word"` のみがハイライトされる。<br>③ 正規表現オプションが維持され `"w0rd"` が新規一致としてハイライトされる | Visual `docChanged` 再計算時に `term` だけでなく `matchCase` / `matchWholeWord` / `useRegex` 全オプションが保持されることの検証 | §11.4.2, AD-028 |
| `TC-SBF-016` | Happy | marp-async-preview-html-syncs-adapter-and-reruns-search | P0 | JSDOM Webview で Marp Preview の非同期描画フローを実行:<br>① Preview モード切替直後（`previewSurface === 'tiptap'`）に `#find-widget` を開いて `"SlideKey"` を入力（初期 `"No results"`）→ 直後に Host から `{ type: 'previewMarpHtml', html: '<section><h1>SlideKey 1</h1><p>SlideKey 2</p></section>' }` を非同期受信<br>② Preview モードで `previewMarpHtml` 受信後（`previewSurface === 'marp'`）に `{ type: 'openFind', showReplace: false }`（または `Cmd+F`）で `"SlideKey"` を検索<br>③ `#find-widget` オープン中に `"SlideKey"` を 3 箇所含む新しい `previewMarpHtml` を再受信 | ① `previewMarpHtml` 受信時に `FindWidget` アダプタが `MarpSearchAdapter` へ同期更新されて自動再検索が走り、`#preview-marp-root` 内に `mark.find-highlight` 2 個と `#find-count` === `"1 of 2"` が即時反映される。<br>② 非表示 `#editor` ではなく `#preview-marp-root` が検索され `mark.find-highlight` 2 個・`"1 of 2"` となる。<br>③ 再描画後の新スライド HTML に対してもハイライトが再適用され `mark.find-highlight` 3 個・`"1 of 3"` に同期される | Regression: `previewMarpHtml` 非同期到着（`previewSurface = "marp"` 切替・更新）時に検索アダプタが TipTap のまま取り残される不具合の再発防止 | §1 Preview 分岐, §6, §11.3, §11.4.3, AD-028 |
| `TC-SBF-017` | Corner | marp-to-non-marp-and-mode-switch-adapter-transition | P1 | `TC-SBF-016` の Marp Preview 検索中（`#find-widget` オープン、クエリ `"SharedTerm"`）から:<br>① Visual（`markdown`）→ Source（`raw`）→ 非 Marp Preview（`previewSurface = 'tiptap'`）へ順次モード/サーフェス切替<br>② Visual モードで `readonlyChanged`（`readonly: true` → `false`）を受信 | ① 各切替で旧アダプタのハイライトがクリアされ、切替先アダプタ（`TipTapSearchAdapter` / `RawSearchAdapter`）で同一クエリ `"SharedTerm"`・同一オプションのまま自動再検索・ハイライト・`#find-count` 更新が行われる。<br>② `readonly: true` で置換 UI が即隠れ、`false` で復帰する | 3 モード＋2 Preview サーフェス間の双方向アダプタ遷移と Readonly 動的追随の整合検証 | §11.4.3, §11.4.4, AD-028 |
| `TC-SBF-018` | Boundary | unicode-cjk-emoji-and-first-last-offset-search-replace | P1 | 先頭（index 0）と末尾（最終文字）に一致があり、日本語（CJK）とサロゲートペア絵文字を含む `"🎯検索テスト middle 検索テスト🎯"` に対し、Visual および Source モードで `"🎯"` と `"検索テスト"` を検索・前後ラップ移動・`"✅"` へ置換 | 先頭および末尾の一致がオフバイワンなく全件検出され、サロゲートペア絵文字や日本語を含む置換でも文字化けせず `#find-count` が残存件数へ即時更新される | 先頭/末尾境界および Unicode（CJK・サロゲートペア絵文字）におけるオフセット・置換整合 | §11.3, §11.4.1 |
| `TC-SBF-019` | Corner | visual-replace-all-single-undo-step-and-search-non-dirty | P1 | ① clean 状態（`isDirty === false`）の Visual / Source / Preview 各モードで `openFind` → 検索ハイライト表示 → `next()` / `previous()` → `Escape` 閉鎖を実行（置換なし）。<br>② Visual モードで 3 件一致する語を `replaceAll()` で一括置換 | ① 検索・ハイライト付与/解除・ジャンプ・閉鎖のみでは `update` / `updateRaw` による実質差分が発生せず `MarkdownDocument.isDirty === false` が維持される。<br>② Visual `replaceAll()` は単一 ProseMirror トランザクション（1 Undo 記録ポイント）として同期され、1 回の Undo で全 3 箇所が置換前に戻る | 検索デコレーションによる誤 `dirty` 防止（AD-021）および一括置換の単一 Undo 記録ポイント整合（AD-022） | §1 正常系 6, §11.3, AD-021, AD-022 |

### Category Coverage

| Category | Covered | N/A Reason |
|---|---|---|
| Happy Path | `TC-SBF-003`, `TC-SBF-005`, `TC-SBF-007`, `TC-SBF-008`, `TC-SBF-011`, `TC-SBF-012`, `TC-SBF-014`, `TC-SBF-016` | — |
| Boundary | `TC-SBF-013`, `TC-SBF-015`, `TC-SBF-018` | 空クエリ `""` / 不正 Regex 境界は既存 `TC-179` / `TC-I31-018a` と併せて網羅 |
| Structural | `TC-SBF-001`, `TC-SBF-002` | — |
| Corner | `TC-SBF-004`, `TC-SBF-006`, `TC-SBF-009`, `TC-SBF-010`, `TC-SBF-017`, `TC-SBF-019` | — |
| Stress | — | `FindWidget` 検索・置換は単一開いているドキュメント（推奨 < 500 KB）に対する $O(N)$ 正規表現走査であり、大ファイルオープン性能は既存 P2 `TC-066` でカバーされるため個別 P2 追加は N/A |

### Complexity Notes

- `TipTapSearchAdapter` / `SearchAndReplace` の `tr.docChanged` 再計算は、`searchTerm` が非空（検索アクティブ）のときのみ $O(N)$ でテキストノードを走査し、検索未起動・空クエリ時は $O(1)$ で早期リターンするため通常タイピング性能に影響しない。
- `RawSearchAdapter.replaceAll` / `TipTapSearchAdapter.replaceAll` は一致配列を末尾から逆順（`i = matches.length - 1` → `0`）に処理するため、オフセット再計算なしの 1 パス $O(N + M)$ で完結する。

---

## 実行方針

| 優先度 | CI / 実行コマンド | 備考 |
|---|---|---|
| P0, P1 | `npm run test:unit`（通常 PR で常時実行） | `src/test/suite/unit/search-broken-fix.test.ts`（`test_single`: `npm run test:unit -- --grep 'TC-SBF-'`） |
| 既存連動 TC | `npm run test:unit -- --grep 'TC-I31-018\|TC-I31-037\|TC-I31-040\|TC-122\|TC-TRE-011'` | `testspec-issue-31-test-review.md` / `testspec-vsc-md-wysiwyg.md` / `testspec-table-rich-editing.md` の整合更新分 |
| P2 | 該当なし | — |
| 品質ゲート | `npm run typecheck && npm run lint && npm run test` | `.cursor/stack.md` Quality コマンド |

---

## Trace Results

P0 + P1 テストケースの実行検証結果（`src/test/suite/unit/search-broken-fix.test.ts` — `npm run test:unit` 実行確認済み）。

### TC-SBF-001〜004 (P0): Workbench コマンド・`package.json` マニフェスト・`openFind` Host → アクティブパネル送信 & 不在時 no-op

| Step | State / Action | Value |
|---|---|---|
| Input | `package.json` 検査 + Panel A (`active=false`), Panel B (`active=true`) オープン状態で `md-wysiwyg-editor.find` / `replace` 実行 | コマンド ID `md-wysiwyg-editor.find`, `md-wysiwyg-editor.replace` |
| 1 | マニフェスト検証 (`TC-SBF-001`, `002`) | `contributes.commands` 18 件 = `activationEvents` `onCommand:*` 18 件、`contributes.keybindings` 2 件（`when: activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen`）、`#mode-toolbar` 検索ボタン 0 件、`WebviewOutboundMessage` に `{ type: 'openFind', showReplace: boolean }` |
| 2 | アクティブパネル送信 (`TC-SBF-003`) | Panel B のみ `{ type: 'openFind', showReplace: false }` → `{ type: 'openFind', showReplace: true }` を受信、Panel A は未受信 |
| 3 | パネル不在 / 非アクティブ / `dispose()` 後 (`TC-SBF-004`) | 例外なし・通知なし・送信なしの安全な no-op |
| Output | 修正前 Fail → 修正後 Pass | 修正前はコマンド/keybindings/`openFind` 未定義で Fail；実装後に全件 Pass |

**Result:** ✅ Pass（2026-12-08 実測 — `npm run test:unit`）

---

### TC-SBF-005〜006 (P0): Webview `openFind` `{ showReplace: false | true }` 全モード受信 & Preview/Readonly 置換抑止

| Step | State / Action | Value |
|---|---|---|
| Input | Visual / Source / Preview (TipTap RO) / Preview (Marp) / Readonly 各状態の Webview に `openFind` `{ showReplace: false \| true }` を配信 | `harness.sendHostMessage({ type: 'openFind', showReplace })` |
| 1 | Visual / Source 非 RO + `showReplace: false` (`TC-SBF-005`) | `#find-widget` 表示、`#find-input` フォーカス、選択語があれば初期クエリに反映し検索実行 |
| 2 | Visual / Source 非 RO + `showReplace: true` (`TC-SBF-005`) | `#find-widget` 表示＋`#replace-row` 展開（`.hidden` 解除、`aria-expanded="true"`） |
| 3 | Preview (TipTap / Marp) または `readonly: true` + `showReplace: true` (`TC-SBF-006`) | `#find-widget` は検索モードで開くが、`#find-toggle-replace` 非表示・`#replace-row.hidden` のまま置換 UI を抑止 |
| Output | 修正前 Fail → 修正後 Pass | 修正前は Webview に `case 'openFind':` ハンドラが存在せず `#find-widget.hidden` のまま Fail；実装後に全件 Pass |

**Result:** ✅ Pass（2026-12-08 実測 — `npm run test:unit`）

---

### TC-SBF-007〜010 (P0/P1): Webview 広範ショートカットスコープ・macOS `Opt+Cmd+F` (`KeyF`)・ポップオーバー除外・`Cmd/Ctrl+K` 保護維持

| Step | State / Action | Value |
|---|---|---|
| Input | `document.body`, `document.documentElement`, `#mode-toolbar`, `#editor-workspace`, Preview, Readonly, ポップオーバー `<input>`, `#raw-editor` でキーイベント発火 | `Cmd/Ctrl+F`, `Cmd/Ctrl+H`, `Opt+Cmd+F` (`key: 'ƒ', code: 'KeyF'`), `Cmd/Ctrl+K` |
| 1 | 未フォーカス・UI クローム上の `Cmd/Ctrl+F` (`TC-SBF-007`) | 全ターゲットで `defaultPrevented === true`、`#find-widget` オープン |
| 2 | `Cmd/Ctrl+H` & macOS `Opt+Cmd+F` (`key: 'f'` / `key: 'ƒ', code: 'KeyF'`) (`TC-SBF-008`) | `defaultPrevented === true`、Visual/Source 非 RO では `#replace-row` 展開、Preview/RO では検索のみでオープン |
| 3 | `#link-url-input` / 画像 Alt `<input>` / `#image-lightbox` (`TC-SBF-009`) | ポップオーバー入力中は横取りせず、Lightbox 中の `Escape` は Lightbox 閉鎖を優先 |
| 4 | `Cmd/Ctrl+K` スコープ検証 (`TC-SBF-010`) | `document.body` / `#mode-toolbar` / `#editor` では `defaultPrevented === false`、`#raw-editor` のみリンク挿入消費 |
| Output | 修正前 Fail → 修正後 Pass | 修正前は `document.body` / `#mode-toolbar` で `defaultPrevented === false` かつ `Opt+Cmd+F` (`key: 'ƒ'`) 非捕捉で Fail；実装後に全件 Pass |

**Result:** ✅ Pass（2026-12-08 実測 — `npm run test:unit`）

---

### TC-SBF-011〜013, 018〜019 (P0/P1): `replace()` / `replaceAll()` 直後の `#find-count` 即時更新・境界文字・Undo/Non-dirty 整合

| Step | State / Action | Value |
|---|---|---|
| Input | `"foo bar foo baz foo"`（3 件一致）で `"foo"` → `"qux"` の `replace()` × 3 回、および `"Alpha beta alpha ALPHA"` で `replaceAll()` | Source (`RawSearchAdapter`) & Visual (`TipTapSearchAdapter`) |
| 1 | 単一 `replace()` 連続実行 (`TC-SBF-011`) | `#find-count` が `"1 of 3"` → `"X of 2"` → `"1 of 1"` → `"No results"` (`0/0`) へ毎回即時遷移 |
| 2 | 一括 `replaceAll()` 実行 (`TC-SBF-012`) | `#find-count` が `"1 of 3"` → `"No results"` (`0/0`) へ即時更新、ハイライト 0 件 |
| 3 | 空文字削除 `""`・自己包含 `"cat"`→`"catalog"`・先頭/末尾/CJK/絵文字 (`TC-SBF-013`, `018`) | 無限ループ・文字化け・オフバイワンなしで残存一致数とハイライトが一致 |
| 4 | 検索のみ non-dirty & Visual `replaceAll` 単一 Undo (`TC-SBF-019`) | 検索/移動/閉鎖で `isDirty === false` 維持、`replaceAll` は 1 トランザクション（1 Undo 記録ポイント） |
| Output | 修正前 Fail → 修正後 Pass | 修正前は `FindWidget.replace()` / `replaceAll()` 後に `#find-count` が `"1 of 3"` のまま更新されず Fail；実装後に全件 Pass |

**Result:** ✅ Pass（2026-12-08 実測 — `npm run test:unit`）

---

### TC-SBF-014〜015 (P0/P1): Visual モード編集時（`tr.docChanged`）の検索ハイライト（Decoration）および検索オプション維持

| Step | State / Action | Value |
|---|---|---|
| Input | Visual モードで `"apple banana apple"` を `"apple"` 検索中（2 件）に文字挿入・一致語追加・一致語削除・再入力（および `matchCase` / `matchWholeWord` / `useRegex` ON） | TipTap `editor.commands.insertContent` / トランザクション発火（`tr.docChanged === true`） |
| 1 | 先頭挿入 → 末尾 `" apple"` 追記 (`TC-SBF-014`) | `.find-highlight` が消えず 2 個 → 3 個へ追随し、`#find-count` も `"X of 2"` → `"X of 3"` に追随 |
| 2 | 全削除 → 再入力 (`TC-SBF-014`) | 0 個（`"No results"`）→ 1 個（`"1 of 1"`）へ追随 |
| 3 | `matchCase` / `matchWholeWord` / `useRegex` ON での編集 (`TC-SBF-015`) | 各オプション条件が保持されたまま新規入力テキストのハイライト要否が判定される |
| Output | 修正前 Fail → 修正後 Pass | 修正前は TipTap v3 `SearchAndReplace` プラグインのクエリ未同期により初回 `tr.docChanged` で `.find-highlight` が 0 個になり Fail；プラグイン状態同期により全件 Pass |

**Result:** ✅ Pass（2026-12-08 実測 — `npm run test:unit`）

---

### TC-SBF-016〜017 (P0/P1): Marp Preview 非同期レンダリング反映時（`previewSurface = "marp"`）のアダプタ同期・再検索・モード遷移

| Step | State / Action | Value |
|---|---|---|
| Input | Preview モード（初期 `previewSurface === 'tiptap'`）で `#find-widget` オープン＆`"SlideKey"` 検索中に非同期 `previewMarpHtml` を受信（および受信後の検索起動・再描画・他モード遷移） | `{ type: 'previewMarpHtml', html: '<section><h1>SlideKey 1</h1><p>SlideKey 2</p></section>' }` |
| 1 | 非同期 `previewMarpHtml` 到着 (`TC-SBF-016` ①) | `previewSurface = "marp"` 切替と同時に `MarpSearchAdapter` がセットされて自動再検索され、`#preview-marp-root` に `mark.find-highlight` 2 個・`#find-count` `"1 of 2"` が表示される |
| 2 | 到着後の検索起動 & スライド再描画 (`TC-SBF-016` ②③) | 常に最新の `#preview-marp-root` DOM が検索・再ハイライトされる |
| 3 | Marp ⇄ 非 Marp / Visual / Source & `readonlyChanged` (`TC-SBF-017`) | 遷移先アダプタへクリーンに引き継がれ、同一クエリで再検索・RO ガード更新される |
| Output | 修正前 Fail → 修正後 Pass | 修正前は `case "previewMarpHtml":` で `updateFindWidgetAdapter` が呼ばれず `mark.find-highlight` 0 個・`"No results"` のまま Fail；実装後に全件 Pass |

**Result:** ✅ Pass（2026-12-08 実測 — `npm run test:unit`）

---

### Summary

| ID | Priority | Result | Notes |
|---|---|---|---|
| `TC-SBF-001`〜`008`, `010`〜`012`, `014`, `016` | P0（13 件） | ✅ Implemented & Verified (2026-12-08) | `src/test/suite/unit/search-broken-fix.test.ts` に 1:1 実装（`TC-SBF-014` で TipTap v3 `SearchAndReplace` オプション参照乖離の Red 検知・修正後 Pass 確認） |
| `TC-SBF-009`, `013`, `015`, `017`〜`019` | P1（6 件） | ✅ Implemented & Verified (2026-12-08) | `src/test/suite/unit/search-broken-fix.test.ts` に 1:1 実装（`TC-SBF-015` Red 検知・修正後 Pass 確認、連動既存 TC `TC-I31-037` / `TC-I31-040` / `TC-122` / `TC-TRE-011` 更新済み） |

---

## Self-Check Report

### A. Input & Constraints
- [x] **最小値 / 空の入力:** 空クエリ `""`（既存 `TC-I31-018a` / `FindWidget.close`）に加え、置換文字列 0 文字 `""` による一致削除（`TC-SBF-013`）、一致 0 件（`0/0` → `"No results"`）からの再入力復活（`TC-SBF-014`）、パネル 0 件未オープン時のコマンド実行（`TC-SBF-004`）を定義・テスト化
- [x] **最大値 / オーバーフロー:** 全一致一括置換（`TC-SBF-012`, `019`）、連続単一置換による残数カウントダウン `3 → 2 → 1 → 0`（`TC-SBF-011`）をカバー（大ファイル 500 KB 境界は既存 `TC-008` / `TC-066` でカバー）
- [x] **符号・型:** `openFind` `{ showReplace: boolean }` の真偽両値（`TC-SBF-002`, `003`, `005`, `006`）、`KeyboardEvent` の `key` 特殊文字化 `'ƒ'` vs 物理 `code: 'KeyF'`（`TC-SBF-008`）、Unicode / CJK / サロゲートペア絵文字（`TC-SBF-018`）をカバー

### B. Structural Patterns
- [x] **全要素同一 / 偏り:** 同一単語が連続出現するテキスト（`"foo bar foo baz foo"` / `"Alpha beta alpha ALPHA"`）での単一置換・一括置換（`TC-SBF-011`, `012`）、置換語が検索語を包含する `"cat"` → `"catalog"`（`TC-SBF-013`）をカバー
- [x] **順序・ソート:** 複数一致に対する逆順一括置換のオフセット保全（`TC-SBF-012`）、非同期メッセージ到着順（検索先行→`previewMarpHtml` 後着 vs `previewMarpHtml` 先着→検索後発、`TC-SBF-016`）をカバー
- [x] **非連結・サイクル:** 複数パネル（アクティブ vs 非アクティブ vs 破棄済み、`TC-SBF-003`, `004`）、3 モード × 2 Preview サーフェス間のアダプタ切替サイクル（`TC-SBF-017`）、前後移動ラップアラウンド（`TC-SBF-018` / `TC-I31-018b`）をカバー

### C. Corner & Failure
- [x] **解が存在しない場合:** アクティブパネル不在時の安全な no-op（`TC-SBF-004`）、全置換後・全削除後の残存 0 件 `"No results"` 表示（`TC-SBF-011`, `012`, `014`）、Preview / Readonly 時の置換要求拒否・UI 抑止（`TC-SBF-006`, `008`）をカバー（不正正規表現 `"Invalid regex"` は既存 `TC-179` / `TC-I31-018a` でカバー）
- [x] **先頭・末尾のアクセス:** 文字列先頭（index 0）および末尾（最終文字）の一致検索・置換（`TC-SBF-018`）、単一置換の最終 1 件目置換時の `currentIndex` / `0 of 0` 境界（`TC-SBF-011`）をカバー

### D. Complexity & Resources
- [x] **時間計算量:** 単一パス $O(N + M)$ 検索・逆順一括置換および自己包含置換での無限ループ非発生（`TC-SBF-013`）を確認
- [x] **スタック深度 / リソース解放:** 非再帰処理。パネル `dispose()` 後のコマンド実行で破棄済み Webview へ送信しないクリーンアップ境界（`TC-SBF-004`）および検索のみの non-dirty 性（`TC-SBF-019`）をカバー

### E. API / Worker（該当時）
- [x] **HTTP ステータス / 認証・認可 / 外部依存:** N/A — ローカル VS Code 拡張機能（Host ↔ Webview `postMessage` 最小構造体契約・CSP 非緩和・`when` 句スコープ境界は `TC-SBF-001`〜`006` で検証）

### Uncovered / Spec Gaps
- なし（`systemspec.md` §1 / §10 / §11 および `architecture.md` AD-028 の全要件を `TC-SBF-001`〜`019` に 1:1 マッピング済み）。

---

## 改訂履歴

| 日付 | 変更内容 |
|---|---|
| 2026-12-08 | `testspec-implementation`: `src/test/suite/unit/search-broken-fix.test.ts`（`TC-SBF-001`〜`019` 全 19 件、`src/test/unit-entry.ts` 登録）および連動既存テスト（`TC-I31-037`, `TC-I31-040`, `TC-122`, `TC-TRE-011`）を実装し Trace Results を更新 |
| 2026-12-08 | 初版作成（`spec-test-design` / `bug-regression-test`）。`systemspec.md` §1 / §10 / §11 および `architecture.md` AD-028 に基づき Repro Digest、Spec Digest、Test Matrix（`TC-SBF-001`〜`019`: P0 13 件・P1 6 件）、机上 Trace Results、Self-Check Report を策定（テストコードは後続 `testspec-implementation` フェーズで実装） |
