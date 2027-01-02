# Operations — md-wysiwyg-editor

利用者・作者向けの最小運用メモ（AD-008）。製品振る舞いの正本は [requirements/systemspec.md](../requirements/systemspec.md)、Cursor エージェント／ハーネスは [../../.cursor/development.md](../../.cursor/development.md)。

## 日常の開き方

1. VS Code / Cursor でワークスペースを開く
2. `.md` を開き、Custom Editor（`md-wysiwyg-editor.wysiwyg`）で編集する
3. mode-toolbar: **Visual**｜**Source**｜**Preview**｜**Default Preview**

詳細な起動手順（F5 Extension Development Host）は [.cursor/development.md](../../.cursor/development.md) を参照。

## よくあるトラブル

| 症状 | 切り分け |
|------|----------|
| 拡張が開かない / Custom Editor にならない | 拡張が有効か、`viewType` 関連付け（`md-wysiwyg-editor.wysiwyg`）、ウィンドウ再読み込み（`md-wysiwyg-editor.reloadExtension` / Reload Window）を確認。「Open With」で Custom Editor を選べるかも確認 |
| Preview が出ない・崩れる | Output チャンネル `MD WYSIWYG Editor` のエラー、Webview 再読込、テーマ切替後の再描画 |
| Mermaid が描画されない / エッジが見えない | Output ログ、CSP／nonce 関連エラー、図ソース構文。契約は [test/mermaid/testspec-mermaid.md](../test/mermaid/testspec-mermaid.md) |
| Default Preview が開かない | dirty 時は Save/Cancel ゲート。同一グループ配置の契約は requirements §1 / §10。コマンド ID は `md-wysiwyg-editor.showNativeMarkdownPreview` |
| 画像が表示されない | `img/` 配下の相対パスか、Host rewrite 対象外パスでないか |
| キーバインド／設定が効かない | コマンド ID・設定キーが `md-wysiwyg-editor.*` か確認 |

## 拡張機能識別子と命名規則

- **`package.json` の `name`**: `vsc-md-editor`（Extension ID: `mshiono.vsc-md-editor`）を採用。
- **その他の識別子の統一**: `package.json` の `name` 以外のすべての要素（表示名 `displayName: "MD WYSIWYG Editor"`、`viewType: "md-wysiwyg-editor.wysiwyg"`、コマンド ID `md-wysiwyg-editor.*`、設定キー `md-wysiwyg-editor.*`、リポジトリ名）は、すべて `md-wysiwyg-editor` で統一されている。

## ログ確認

障害調査時は VS Code の **Output** チャンネル（表示名 `MD WYSIWYG Editor`）を確認する（architecture AD-015）。

## マーケットプレイスへの公開

版上げの PR をマージすると公開する。公開用のトークンはどこにも保存せず、両マーケットプレイスとも OIDC の trusted publishing を使う。

1. [Release PR](https://github.com/m-shiono/md-wysiwyg-editor/actions/workflows/release-pr.yml) を `main` で実行し、`patch` / `minor` / `major` を選ぶ。`package.json` の版を上げる PR ができる。
2. PR で **Approve workflows to run** を押し、CI が通ったらマージする。
3. `.github/workflows/release.yml` が、CI と同じ検査と VSIX の作成、タグ `v<版>` の作成、公開（公開先ごと）、GitHub Release の作成を行う。

- **公開する条件:** `main` への push で `package.json` の版が上がったとき。版が変わらないマージでは公開しない。
- **片方の公開だけ失敗したとき:** 同じ実行の画面で **Re-run failed jobs** を押す（VSIX の保存期間の 30 日以内）。

### 最初の実行前に一度だけ行う登録

公開の登録 3 か所で、ワークフロー名 `release.yml` と Environment 名 `marketplace` をそろえる。

1. [GitHub の Environments](https://github.com/m-shiono/md-wysiwyg-editor/settings/environments) で `marketplace` を作り、**Deployment branches and tags** を **Selected branches and tags** にして `main` だけを追加する。Open VSX の登録はブランチに縛られないため、この制限が必要。
2. [VS Code Marketplace の publisher 管理画面](https://marketplace.visualstudio.com/manage)で `mshiono` の **Trusted Publishing** にポリシーを作る: owner `m-shiono`、repository `md-wysiwyg-editor`、workflow `release.yml`、environment `marketplace`。
3. [Open VSX の Trusted Publishers](https://open-vsx.org/user-settings/trusted-publishers) で namespace `mshiono`、GitHub Actions を選び、同じ 4 項目を登録する。namespace の owner であること（[申請方法](https://github.com/eclipse-openvsx/openvsx/wiki/Namespace-Access)）、Publisher Agreement への署名、公開済みの版があることが条件。

4. [Actions の設定](https://github.com/m-shiono/md-wysiwyg-editor/settings/actions)の **Workflow permissions** で **Allow GitHub Actions to create and approve pull requests** を有効にする。版上げ PR の作成に必要。

任意: [ルールセット protect-tags](https://github.com/m-shiono/md-wysiwyg-editor/rules/25347509) を有効にすると、公開済みのタグの削除と付け替えを防げる。

## CI 検証とリリース前スモークチェック（UD-002）

> `doc/deploy/deployment.md` は 2026-10-03 に廃止済みのため、VSIX 検証・リリース前運用の最小指針を本節に保持する。

- **PR 時 CI 自動検証（`.github/workflows/package-vsix.yml`）:**
  - `push`（`main`）・`workflow_dispatch` に加え、`pull_request` トリガで `ubuntu-latest` 上の `lint` / `typecheck` / `compile` / `test:unit` / `xvfb-run` 経由 `test:integration` / VSIX パッケージ化を PR ごとに自動実行する（コスト抑制のため Multi-OS マトリクスは採用しない — `UD-002` Option A）。
  - オフライン環境や初回キャッシュ未作成環境での `@vscode/test-electron` 実行時は `.vscode-test/` キャッシュまたは `VSCODE_TEST_EXECUTABLE_PATH` を利用する（`RK-003`）。
- **リリース前手動スモークチェックリスト（macOS / Windows・下限バージョン・派生 IDE）:**
  - [ ] **macOS / Windows / VS Code 下限（`engines.vscode: ^1.123.0`）:** `.md` を Custom Editor で開き、三点モード切替（Visual / Source / Preview）・編集・保存・Undo/Redo・Hot Exit・Default Preview（同一グループ配置）がエラーなく動作すること。
  - [ ] **派生 IDE（Cursor / Windsurf / Antigravity / VSCodium）:** Switch Guard（Pattern A）が組み込みプレビューや AI 差分タブで誤発火しないこと、Custom Editor アクティブ時にファイルオープン直後・モード切替直後・Preview でも `Cmd+F` / `Ctrl+F` および `Opt+Cmd+F` / `Ctrl+H` で検索・置換ウィジェットが起動すること、および編集ショートカット（`#raw-editor` 限定の `Cmd+K` 等）が IDE グローバルショートカット（Cursor `Cmd+K` / `Cmd+L` 等）をフォーカス外で横取りしないこと。
  - [ ] **VS Code Remote (`vscode-remote`):** リモートワークスペース上の `.md` で画像貼付・相対画像描画・Marp Preview・Export が正常動作すること。
  - [ ] **外部 CLI 依存機能（任意導入環境）:** Pandoc / Marp CLI / PlantUML が未導入またはオフライン環境でもクラッシュせず、契約どおりのフォールバック（PlantUML 非表示）または明瞭なエラー通知が出ること。

## Out of scope

- Cursor エージェントフロー・ハーネス → `.cursor/development.md`
- 製品振る舞い・設計 → `doc/requirements/` · `doc/design/`
- CI 詳細の重複

## 改訂履歴

| 日付 | 変更内容 |
|------|---------|
| 2026-09-29 | Breaking / 再設定案内セクションを削除。トラブルシュートの旧 ID 言及を現行 ID 確認に緩和（初期製品のため migration messaging 不要） |
| 2026-09-29 | 製品リネーム（`rename-md-wysiwyg`）: viewType / コマンド / Extension ID を `md-wysiwyg-editor` 系に同期 |
| 2026-09-19 | doc-reorg: AD-008 最小運用を新設 |
| 2026-10-03 | doc 整理: Marketplace 記述を全廃。拡張機能識別子（name: vsc-md-editor、他は md-wysiwyg-editor 統一）の記録を追加 |
| 2026-11-15 | `UD-002`（Option A）に基づき「CI 検証とリリース前スモークチェック」節を追加（`package-vsix.yml` の `pull_request` トリガ方針および macOS/Windows・`^1.85.0`・派生 IDE・Remote 手動スモークチェックリスト） |
| 2026-12-08 | `search-broken-fix`（AD-028）に伴い、派生 IDE 手動スモークチェックリストの検索・置換ショートカット確認項目（オープン直後・モード切替直後・Preview での `Cmd/Ctrl+F`・`Opt+Cmd+F`/`Ctrl+H` 起動と `Cmd+K` `#raw-editor` 限定保護）を同期 |
| 2027-01-02 | 対応下限を VS Code `^1.101.0` に引き上げ (同梱 Node が 22 系になる最初の版。Node 18 / 20 はサポート終了済み)。Node 22 の終了日 2027-04-30 までに下限を見直す (Node 24 を同梱する最初の版は 1.123) |
| 2027-01-02 | 対応下限を VS Code `^1.123.0` に引き上げ (Node 24 を同梱する最初の安定版。Node 24 の終了日は 2028-04-30) |
| 2027-01-02 | 版上げ PR のマージによるマーケットプレイス公開の手順を追加 |
