# Test Specification: table-format-and-editor-assist

表フォーマット形式切替（Aligned vs Compact）、全角文字幅整列、`navigateTable` ユーティリティ、ソースモードにおける表編集支援（Tab カーソル維持自動整列・上部バー切替・`Alt+Shift+T` セッション内トグル・設定ライブ反映）、および Markdown 入力支援機能群の振る舞い検証仕様。

- **対応仕様:** [doc/requirements/systemspec.md](../requirements/systemspec.md) §3, §15 / [doc/design/architecture.md](../design/architecture.md) AD-017, AD-018
- **テストコード:**
  - `src/test/suite/unit/table-formatter.test.ts`
  - `src/test/suite/unit/table-pipe-alignment-toggle.test.ts`
  - `src/test/suite/unit/editor-assist.test.ts`
  - `src/test/suite/unit/markdown-serializer.test.ts`

## Test Matrix

| TC ID | 区分 | 項目 | 入力・条件 | 期待結果 (Expected) |
|---|---|---|---|---|
| `TC-TAB-001` | P0 | 表フォーマット（Aligned） | 任意の Markdown 表, `tablePipeAlignment === 'aligned'` | 各列の最大幅に合わせて固定長の空白がパディングされ、パイプ文字 `\|` の位置が揃う |
| `TC-TAB-002` | P0 | 表フォーマット（Compact） | 任意の Markdown 表, `tablePipeAlignment === 'compact'` | パイプ文字 `\|` の前後に最小1文字の半角スペースのみが配置され、余剰空白が排除される |
| `TC-TAB-003` | P0 | 全角文字幅計算（East Asian Width） | 日本語・全角文字を含むセル | 全角文字を表示幅2（半角文字は1）として正確に計算し、表示上の垂直整列を保持する |
| `TC-TAB-004` | P1 | VS Code 設定反映 | 設定 `md-wysiwyg-editor.table.pipeAlignment` | 設定値（aligned / compact）に応じてシリアライズ・フォーマット挙動が切り替わる |
| `TC-TAB-005` | P0 | `navigateTable` 表整列 | 表内行で `navigateTable` 実行（`aligned` 時。Source モード UI の Tab は `direction: 'stay'` でカーソル維持整形） | 現在の表ブロック全体が検出され、列幅に合わせて自動フォーマットされる |
| `TC-TAB-006` | P0 | `navigateTable` 次セル移動 | 表セル内で `navigateTable(..., 'next', ...)` 実行 | 直後の区切り文字 `\|` を超えて次のセルの入力位置へカーソルがジャンプする |
| `TC-TAB-007` | P0 | `navigateTable` 前セル移動 | 表セル内で `navigateTable(..., 'prev', ...)` 実行 | 直前のセル入力位置へカーソルが戻る |
| `TC-TAB-008` | P0 | `navigateTable` 末尾での新規行自動追加 | 表の最終セルで `navigateTable(..., 'next', ...)` 実行 | 新規行（`\|   \|   \| ... \|`）が自動挿入され、先頭セルにフォーカスする |
| `TC-TAB-009` | P1 | 非テーブル行の Tab 挙動 | 表外テキスト行で Tab 押下 | 表整列は走らず、通常のインデント（2スペース挿入）として動作する |
| `TC-AST-001` | P0 | リスト自動継続（箇条書き・番号） | リスト項目行末で Enter 押下 | 次行に自動で `- ` やインクリメントされた `2. ` 等のマーカーが挿入される |
| `TC-AST-002` | P0 | リスト終了（空マーカー） | マーカーのみの行で Enter 押下 | 現在行のマーカーが削除され、通常の空行となってリストが終了する |
| `TC-AST-003` | P1 | リストのインデント・アウトデント | リスト行で Tab / Shift+Tab 押下 | マーカーのインデント（ネスト深化）およびアウトデント（ネスト解除）が行われる |
| `TC-AST-004` | P1 | タスクリストトグル | タスク行で Alt+C 押下 | `- [ ]` と `- [x]` が相互にトグル切り替えされる |
| `TC-AST-005` | P1 | ソースモード書式ショートカット | テキスト選択中に Cmd/Ctrl+B, I, Alt+S 押下 | 選択範囲が `**text**` や `*text*`, `~~text~~` で囲まれる（既存マーク時は解除） |
| `TC-AST-006` | P1 | スマート URL ペースト | テキスト選択中に URL 文字列をペースト | 選択テキストが保持され、`[選択テキスト](URL)` に自動変換されて貼り付けられる |
| `TC-AST-007` | P1 | 目次（TOC）生成・更新 | 見出しを含む文書で TOC 生成実行 | `<!-- TOC -->` ブロック内に階層的なアンカーリンク目次が生成・同期される |
| `TC-TAB-010` | P1 | 不正パイプ行・列数不一致の自動補正 | 各行で列数（パイプ数）が不揃いな表ブロックでフォーマット実行 | 例外でクラッシュせず、行の列数を正規化・補完して安全にフォーマットが完了する（§3 例外系 4） |
| `TC-TAB-011` | P1 | エスケープパイプ `\|` を含む表の整列 | セル内に `\|` を含む表 | `\|` を列区切りと誤判定せず、セル内テキストとして正しく文字幅を計算して整列を保持する |
| `TC-TAB-012` | P1 | 連続 `<br>` の単一改行正規化 | セル内に連続した `<br /><br />` を含む入力 | 単一改行として正規化され、空行相当の多重改行への膨張を防止する（§3 / AD-005） |
| `TC-AST-008` | P1 | TOC 生成の重複見出しとコードブロック除外 | 重複見出し（例: 複数 `## 概要`）やコードブロック内 `#` コメントを含む文書 | アンカースラグが重複回避され、コードブロック内の `#` コメントは目次に抽出されない |
| `TC-AST-009` | P1 | スマート URL ペースト（クエリ・既存リンク置換） | クエリ/フラグメント付き URL ペースト、または既存リンク `[テキスト](旧URL)` 選択ペースト | URL パラメータを保持したリンクが生成され、既存リンク選択時は URL のみが更新される |
| `TC-TAB-013` | P0 | `md-wysiwyg-editor.table.pipeAlignment` 変更のライブ反映 | Host 起動後に設定 `md-wysiwyg-editor.table.pipeAlignment` を変更 | 開いている Webview に `tablePipeAlignmentUpdated` が送信される（無関係設定変更や panel dispose 後は未送信） |
| `TC-TAB-014` | P0 | Webview の `tablePipeAlignmentUpdated` 受信反映 | Webview へ `tablePipeAlignmentUpdated`（`compact` / `aligned`）を送信後に表内で Tab 押下 | 内部状態・`body[data-table-pipe-alignment]`・上部バーボタン表示が更新され、次回 Tab 押下から新方式で整形される |
| `TC-TAB-015` | P0 | Source モード上部バーボタンの表示制御・クリック切替 | `raw` / `markdown` / `preview` / `readonly` 各状態とボタンクリック | `raw` 時のみ表示、`markdown`/`preview` で非表示、`readonly` で無効。クリックで `Table: Aligned` ⇄ `Table: Compact` がトグルされ `{ type: 'setTablePipeAlignment', alignment, persist: false }` が送信される |
| `TC-TAB-016` | P0 | Source モード `Alt+Shift+T` トグル | 空白埋め表の `raw` で `Alt+Shift+T`（`code: 'KeyT'`、`repeat: true` 含む）押下後に表内 Tab 押下。整形済み表で再度 Tab 押下。`markdown`/`preview`/`readonly`/Find 入力内でも押下 | `raw` でのみモードがトグルされ既存表テキストは不変（`updateRaw` 未送信）、直後の Tab から新方式（`compact`）で整形される。`repeat: true` は無視され、整形済み表での無変更 Tab は不要な `updateRaw` を送信しない。対象外状態・入力欄では発火しない |
| `TC-TAB-017` | P0 | セッション内切替の非永続化・スコープ更新・マルチパネル同期 | Host が `setTablePipeAlignment` を `persist: false` / `persist: true`（Global およびリソーススコープ設定あり）で受信し、同一 URI に 2 パネルを開く | `persist: false` では `config.update` 未呼び出しで他パネルへ `tablePipeAlignmentUpdated` 同期・2 枚目初期 HTML 反映。`persist: true` では該当スコープ（`WorkspaceFolder`/`Workspace`/`Global`）を更新し逆戻りしない |
| `TC-TAB-018` | P1 | セッション上書き後の設定変更優先 | セッション内トグル後に VS Code 設定 `md-wysiwyg-editor.table.pipeAlignment` を変更 | `document` のセッション上書きがクリアされ、新しい設定値が Webview へライブ反映される |
| `TC-TAB-019` | P1 | 空セルでの `direction: 'stay'` カーソル配置 | 空セル（`\|        \|`）内で `navigateTable(..., 'stay', 'aligned' \| 'compact')` を実行 | `aligned` / `compact` いずれでもカーソルが `\| ` の直後（`targetPipeIdx + 2`）に配置される |

---

## 改訂履歴

| 日付 | 変更内容 |
|---|---|
| 2026-10-23 | 初版作成（`table-format-and-editor-assist`） |
| 2026-11-15 | 存在しないテスト参照 `markdown-serializer-table.test.ts` を実在する `src/test/suite/unit/markdown-serializer.test.ts` に修正（`issue-31-test-review` / C-5） |
| 2026-12-29 | `TC-TAB-013`〜`TC-TAB-019` および `table-pipe-alignment-toggle.test.ts` を追加（ライブ反映・上部バー切替・`Alt+Shift+T` セッション内トグル・`event.repeat`・無変更 Tab 抑止・スコープ付き永続化・マルチパネル同期・空セル `direction: 'stay'`）。`TC-TAB-005`–`008` を `navigateTable` 単体仕様として明確化 |

