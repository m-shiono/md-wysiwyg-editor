# Test Specification: clipboard-copy（書式付きコピー・書式無しコピー・選択コンテキストメニュー）

## 概要

- **対象:** Custom Editor（`md-wysiwyg-editor.wysiwyg`）の Visual / Source / Preview（TipTap RO / Marp）全モードにおける `Cmd/Ctrl+C` デフォルト書式付きコピー、右クリックメニューからの書式無しコピー（`Copy as Plain Text`）、箇条書きの余分な空改行除去、および先頭行の書式タグ保持
- **feature-slug:** `clipboard-copy`
- **対応仕様:** [doc/requirements/systemspec.md](../requirements/systemspec.md) §21
- **テストコード:** `src/test/suite/unit/clipboard-copy.test.ts`（`src/test/unit-entry.ts` 登録）
- **作成日:** 2026-12-20

---

## Test Matrix

| ID | Category | Domain Tag | Priority | Input | Expected | Spec Ref |
|---|---|---|---|---|---|---|
| `TC-COPY-001` | Structural | manifest-commands-keybindings-activation | P0 | `package.json` の `commands` / `activationEvents` / `keybindings` を検査 | `md-wysiwyg-editor.copy` / `copyPlainText` と対応 `onCommand:*` が存在し、`copy` に `ctrl+c` / `mac: cmd+c` が `when: activeCustomEditorId == 'md-wysiwyg-editor.wysiwyg' && !terminalFocus && !inQuickOpen` で登録されている | §21 Inputs & Commands |
| `TC-COPY-002` | Happy | host-command-bridge | P0 | `registerClipboardCommands` 経由で `copy` / `copyPlainText` コマンドを実行 | `provider.requestCopyInActivePanel(false)` / `(true)` が呼ばれる | §21 Inputs & Commands |
| `TC-COPY-003` | Happy | host-provider-active-panel-routing | P0 | Panel A（非アクティブ）と Panel B（アクティブ）が存在する状態で `md-wysiwyg-editor.copy` / `copyPlainText` を実行。不在・破棄後にも実行 | アクティブな Panel B のみに `requestCopy` `{ plainTextOnly: false \| true }` が送信される。不在・破棄後は例外なく no-op | §21 Inputs & Commands |
| `TC-COPY-004` | Happy | host-copytext-writes-clipboard | P0 | Webview から `copyText`（非空文字列／空文字列）を Host に送信 | 非空時のみ `vscode.env.clipboard.writeText(text)` が呼ばれ、空文字時は上書きしない | §21 Inputs & Commands |
| `TC-COPY-005` | Happy | source-mode-request-copy-and-empty-guard | P0 | Source モード `#raw-editor` で選択空 / `"Hello"` 選択時に `requestCopy` を送信 | 空選択時は `copyText` 非送信、`"Hello"` 選択時は `{ type: 'copyText', text: 'Hello' }` を送信 | §21 Behavior 1 |
| `TC-COPY-006` | Happy | preview-contextmenu-plain-copy | P0 | Preview モードでテキスト選択し右クリック → `#selection-context-menu` の `Copy as Plain Text` をクリック | `defaultPrevented === true` でメニュー表示、クリック後非表示となり `copyText` が送信される | §21 Behavior 2 |
| `TC-COPY-007` | Corner | preview-guard-allows-keycode-c | P0 | Preview モード `#editor` に `metaKey: true, key: 'ç', code: 'KeyC'` の `keydown` を発火 | 空選択時は `attachPreviewGuard()` にブロックされず `defaultPrevented === false` | §21 Behavior 4 |
| `TC-COPY-008` | Happy | plain-copy-bullet-list-nested-compact | P0 | ネストを含む箇条書き `<ul>` 全体を選択して `requestCopy { plainTextOnly: true }` | `Item 1\nItem 2\nChild A\nChild B\nItem 3`（項目間の空行なし） | §21 Behavior 3 |
| `TC-COPY-009` | Happy | plain-copy-list-starting-in-first-item | P0 | 1 行目の `<li><p>` 内テキスト先頭から 3 行目末尾まで選択し `plainTextOnly: true` | `First item\nSecond item\nThird item`（1 行目と 2 行目の間に空行なし） | §21 Behavior 3 |
| `TC-COPY-010` | Boundary | plain-copy-paragraph-plus-list-keeps-para-gap | P1 | 通常段落 `<p>Intro</p>` から箇条書き最終項目まで選択し `plainTextOnly: true` | 段落〜リスト間の空行（`\n\n`）は保持され、箇条書き項目間のみ単一 `\n` | §21 Behavior 3 |
| `TC-COPY-011` | Happy | rich-copy-preserves-list-and-heading-ancestors | P0 | (1) 1 行目 `<li><p>` 内〜2 行目選択、(2) `<h2>` 部分選択で `plainTextOnly: false` | (1) `<ul>` ラップ済み `<li><p>First item</p></li>...`、(2) `<h2>Heading</h2>` | §21 Behavior 1 |
| `TC-COPY-012` | Boundary | rich-copy-inline-strong-and-no-double-wrap | P1 | (1) `<strong>` 部分選択、(2) `<ul>` 全体選択で `plainTextOnly: false` | (1) `<strong>` を保持、(2) `<ul><ul>` のように二重ラップされない | §21 Behavior 1 |
| `TC-COPY-013` | Corner | rich-copy-fallback-to-plaintext-on-reject | P0 | `navigator.clipboard.write` が reject する状態で HTML 選択を `plainTextOnly: false` コピー | 例外未処理にならず Host 経由 `copyText`（プレーンテキスト）へフォールバック | §21 Behavior 1 |
| `TC-COPY-014` | Happy | visual-keydown-and-guards-and-table-menu | P0 | Visual モードで (1) `Ctrl/Cmd+C` 実発火、(2) `isComposing`/`shiftKey`/`altKey` 除外、(3) テーブルセル内選択右クリックで `#table-context-menu` 表示・選択保持・`Copy as Plain Text` | (1) `defaultPrevented === true` でコピー実行、(2) ガード時は非消費、(3) テーブルメニューのコピーボタンが有効かつ選択テキストが送信される | §21 Behavior 1, 2 |
| `TC-COPY-015` | Happy | input-field-copy-and-contextmenu-close | P1 | `#find-input` 内選択コピー、および `#selection-context-menu` の空選択非表示・`Escape` / `click` / `resize` / `scroll` でのクローズ、Source モード右クリック表示 | すべて期待どおりに動作し、入力欄のテキストをそのまま `copyText` で送る | §21 Behavior 1, 2 |
| `TC-COPY-016` | Happy | marp-preview-selection-copy | P1 | Marp Preview（`#preview-marp-root`）上のテキストを選択して `requestCopy { plainTextOnly: true }` | スライド内の選択テキストが `copyText` で送信される | §21 概要, Behavior 1 |
