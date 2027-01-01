# Test Specification: tier1-enhancements（#8 出力記法統一 / #4 画像保存先・命名・境界・symlink 防御 / #6 TOC 拡充・見出しレベル上げ下げ / PBT 拡充・ベンチマーク）

## 概要

- **対象:** Tier 1 機能強化 3 点 — **(1) #8 出力 Markdown 記法統一設定と `_lastSerializedCache` フルオプションキー化**、**(2) #4 画像保存先ディレクトリ・命名規則テンプレート・任意リネームプロンプト・ドキュメント相対リンク固定・`isSafeImagePath` 一般化・symlink 防御共通化・`cleanImageSrc`/`originalSrc`/`displaySrc` 契約**、**(3) #6 TOC 設定拡充・`omit from toc` 限定適用・GitHub/GitLab スラッグ（`_` 保持）・`usedSlugs` 単射性修正・1 パス化・見出しレベル上げ下げ** — に加え、**過去修正バグの PBT 網羅化（`properties.test.ts:521-541` 状態リーク修正含む）**、**数学的/安全不変条件**、および **5 KB / 100 KB / 500 KB 実測マイクロベンチマーク**
- **対応仕様:** [doc/requirements/systemspec.md](../requirements/systemspec.md) §7（画像貼付・リッチ画像編集）、§8（シリアライズ・保存）、§9（セキュリティ）、§15（Markdown 編集支援 §15.4 / §15.5）、§18（見出しアウトラインパネル）、§22（Tier 1 強化・不変条件・性能契約）
- **設計:** [doc/design/architecture.md](../design/architecture.md) AD-009, AD-029〜AD-034
- **要件:** `temporary/requirements-brief-tier1-enhancements.md`（AD-001〜AD-016, `UD-001`〜`UD-005` 全 A 解決済み, RK-001〜RK-010, Constraint Evaluations §1〜§4）
- **想定テストコード（後続 `testspec-implementation` で実装・`src/test/unit-entry.ts` 登録）:**
  - `src/test/suite/unit/tier1-format-options.test.ts`（#8 設定・正規化・キャッシュキー・ライブ同期・`package.json` 検証）
  - `src/test/suite/unit/tier1-image-storage.test.ts`（#4 テンプレート・リネーム・`UD-001`/`UD-002`・`displaySrc`・`cleanImageSrc`・ReDoS 回避）
  - `src/test/suite/unit/tier1-image-security.test.ts`（#4 `isSafeImagePath` 一般化・symlink 防御 `resolveRealPathWithinRoot`・`file:`/`vscode-remote:`/`untitled:` 境界）
  - `src/test/suite/unit/tier1-toc-and-headings.test.ts`（#6 TOC 範囲・`omit` 限定・スラッグ `_` 保持・`usedSlugs`・1 パス・`shiftHeadingLevels`・`Alt+Shift+[/]`）
  - `src/test/suite/unit/properties.test.ts`（既存ハーネス状態リセット修正＋過去バグ `Missing`/`Partial`＋Tier 1 不変条件 PBT）
  - `src/test/helpers/pbt.ts`（数値シュリンク拡張）
  - `src/test/bench/tier1-microbench.ts`（P2 `@slow` / 手動 Node 実行・コンパイル済み `out/` 計測）
- **作成日:** 2027-01-01

> **スコープ境界:** 本ファイルは `spec-test-design` 成果物（検証仕様）であり、本番コード（`src/`, `media/`）およびテストコード（`src/test/`）は未変更。`UD-005=A` によりセクション自動採番（`1.` / `1.1.`）は Phase 2 送り。

---

## Spec Digest

### Inputs & Types

| 引数 / 入力 / 設定 | 型 | 最小 | 最大 | 備考 |
|---|---|---|---|---|
| `md-wysiwyg-editor.format.bullet` | `'-' \| '*' \| '+'`（`scope: "resource"`） | — | — | 既定 `'-'`。不正値は既定へフォールバック（§8, AD-029） |
| `md-wysiwyg-editor.format.emphasis` | `'*' \| '_'`（`scope: "resource"`） | — | — | 既定 `'*'`。不正値は既定へフォールバック（§8, AD-029） |
| `md-wysiwyg-editor.format.strong` | `'**' \| '__'`（`scope: "resource"`） | — | — | 既定 `'**'`。`mdast-util-to-markdown` 渡し時に `'*' \| '_'` へ変換（§8, AD-029） |
| `md-wysiwyg-editor.format.rule` | `'-' \| '*' \| '_'`（`scope: "resource"`） | — | — | 既定 `'-'`（`---` / `***` / `___`）（§8, AD-029） |
| `md-wysiwyg-editor.format.listItemIndent` | `'one' \| 'tab' \| 'mixed'`（`scope: "resource"`） | — | — | 既定 `'one'`（§8, AD-029） |
| `md-wysiwyg-editor.image.saveDirectory` | `string`（`scope: "resource"`） | 1 文字 | — | 既定 `'img'`。許可トークン: `${filename}`, `${workspaceFolder}`, `${year}`, `${month}`, `${day}`。絶対パス・`..` 逸脱・`\`・NUL・スキーム・`.git`・予約デバイス名は `'img'` へフォールバック（§7, §9, AD-030） |
| `md-wysiwyg-editor.image.fileNameTemplate` | `string`（`scope: "resource"`） | 1 文字 | 120 文字（展開後ベース名） | 既定 `'image-${seq:4}'`。許可トークン: `${seq}` / `${seq:N}`（`N ∈ [1, 8]`、既定 `4`）、`${date}`（`YYYYMMDD`）、`${time}`（`HHmmss`）、**`${timestamp}`（`YYYYMMDD-HHmmss` 固定 — 下記 Spec Gaps 参照）**、`${docname}`、`${name}`（D&D 元ファイル名ベース、paste 時 `'image'`）。拡張子は MIME / 許可リストから固定付与（§7, §9, AD-030） |
| `md-wysiwyg-editor.image.promptForFilename` | `boolean`（`scope: "resource"`） | — | — | 既定 `false`（**`UD-001=A`**）。`true` 時のみ単一 paste/D&D で `showInputBox`。複数 D&D はスキップ（§7） |
| `renameInput` | `string \| undefined` | 1 UTF-16 文字 | 120 UTF-16 文字 | `/`, `\`, `..`, NUL, `<>:"\|?*`, 制御文字, Windows 予約デバイス名（拡張子有無不問・大文字小文字非依存）, 末尾 `.`/空白, 空文字を拒否。`undefined`/`Escape` はサイレント中断（§7, AD-030） |
| `isSafeImagePath(_mdUri, imageRelativePath, options?)` | `(_mdUri: string, imageRelativePath: string, options?: { allowedRootPath?: string; docDirPath?: string }) => boolean` | 1 文字 | — | `options` 省略時は `img/` 必須の後方互換。`options` 指定時は `allowedRootPath` の真の子孫（ルート自身不可）検証（§7, §9, AD-030） |
| `resolveRealPathWithinRoot`（Node `fs` 分離） | `{ allowedRoot: string; targetPath: string }`（`file:` のみ） | — | — | `export-document.ts:157-164` 共通化。書込前は最寄り既存親まで `realpath`、読取/表示時は `realpath(allowedRoot)` ホイスト＋`hasAllowedDisplayImageExtension(realFull)`（§7, §9, AD-031） |
| `cleanImageSrc(src, originalSrc)` | `(src?: string \| null, originalSrc?: string \| null) => string` | — | — | `originalSrc`（非 Webview origin）最優先。フォールバックは `img/` 固定に依存せず Webview origin 除去＋非絶対相対パスのみ許可、不能時は `''`（§7, §8, RK-042） |
| `md-wysiwyg-editor.toc.minLevel` / `maxLevel` | 整数 `1..6`（`scope: "resource"`） | `1` | `6` | 既定 `1` / `6`。非有限・非整数は既定/クランプ、`minLevel > maxLevel` 時は `maxLevel = minLevel`（§15.4, AD-032） |
| `md-wysiwyg-editor.toc.slugStyle` | `'github' \| 'gitlab'`（`scope: "resource"`） | — | — | 既定 `'github'`。未知値は `'github'` フォールバック（§15.4, §18, AD-032） |
| `extractOutlineHeadings(markdown, options?)` | `options?: { minLevel?; maxLevel?; slugStyle?; respectOmitComment? }` | — | — | 既定 `minLevel: 1, maxLevel: 6, slugStyle: 'github', respectOmitComment: false`（**`UD-003=A`**: Outline・Export 非影響）（§15.4, §18, AD-032） |
| `shiftHeadingLevels(markdown, startOffset, endOffset, delta)` | `(string, number, number, -1 \| 1)` | offset `0` | `markdown.length` | カーソル行 / 選択範囲内の見出しのみ（**`UD-004=A`** 非カスケード）、`[1, 6]` クランプ、境界/対象なし時 no-op（§15.5, AD-033） |
| マイクロベンチマーク入力 | Node UTF-8 コーパス | `5 KB` | `500 KB` | `5 KB` / `100 KB` / `500 KB`（`LARGE_FILE_THRESHOLD_BYTES`）で `p50` / `p95` ms・`heapUsed` 実測（§22, AD-034） |

### Outputs & Failure Returns

| 条件 | 戻り値 / 状態 | 仕様根拠 |
|---|---|---|
| 全新規設定が既定値 | 既存出力 Markdown・`img/image-0001.ext`・TOC とバイト完全互換 | §22, AD-029〜AD-032 |
| `format.*` 設定変更（`onDidChangeConfiguration`） | `_lastSerializedCache` と `_savedSerializedMarkdownText` を無効化。`_markdownText` / `_isDirty` / Undo 履歴は不変、次回編集/シリアライズから新記法適用 | §8, AD-029, RK-045 |
| `.vscode/settings.json` 不正値（`format.*` / `image.*` / `toc.*`） | 例外・モーダル連発なしで安全な既定値／範囲クランプへフォールバック＋`OutputChannel` 概要ログ（パス全文・本文・秘密値非出力） | §7, §8, §9, §15.4, §22, RK-041 |
| `${seq}` なしテンプレートで同名衝突 | `-2`, `-3`, ... を自動付与して既存ファイルおよび symlink ターゲットを非上書き | §7, AD-030 |
| `promptForFilename: true` キャンセル（`undefined`/`Escape`） | ファイル書込・画像挿入なし、エラー通知・`dirty` 変更なし | §7, `UD-001=A`, AD-030 |
| `file:` symlink 逸脱（保存時 / 表示・export 時） | 保存時は書込・`createDirectory` 拒否＋通知＋Output。表示/export 時は rewrite/inline 拒否＋Output | §7, §9, AD-031, RK-043 |
| `vscode-remote:` 画像解決 | Node `fs.realpath` 非適用、`vscode.workspace.fs`＋論理 URI 境界検証のみ（非対称制約明示） | §7, §9, AD-031, RK-043 |
| `untitled:` 画像 paste / D&D / 表示 | paste/D&D 拒否（`'Save document first'`）、`getAllowedImageRoots` は `[]`、表示 rewrite なし | §7, §9, AD-009 |
| `cleanImageSrc` で `originalSrc` 欠落かつ相対パス化不能 | `''` を返し、Webview URI・OS 絶対パス（`/Users/...`, `C:/...`, `Users/...` 漏洩）・`..` を一切出力しない | §7, §8, RK-042 |
| `toc` フィルタ後見出し 0 件 | `'<!-- TOC -->\n<!-- /TOC -->'`（`Infinity` 回避、インデント段数 `>= 0`） | §15.4, §22, AD-032 |
| 重複・類似見出し列（`# Foo`, `# Foo 1`, `# Foo`） | `usedSlugs` Set により全件一意（重複ゼロ: `foo`, `foo-1`, `foo-2`） | §15.4, §22, AD-032 |
| `shiftHeadingLevels` 全対象が境界（H1 promote / H6 demote）または対象なし | 入力文字列不変・`changed: false`・`isDirty` 不変・Undo 履歴非追加 | §15.5, §22, AD-033 |
| `MarkdownDocument` fallback doc の `save()` | 絶対拒否（throw + ErrorMessage + Output） | §1, §22 |

### Preconditions & Assumptions

- 実行基盤は `.cursor/stack.md` 準拠（TypeScript / Node.js / `npm run test:unit` / Mocha + esbuild バンドル `src/test/unit-entry.ts` / `@vscode/test-electron` 統合テスト）。新規 npm 依存ゼロ。`engines.vscode: ^1.85.0`。
- Webview CSP は `default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'` を維持し、`'unsafe-inline'`・DOM インライン `style` 属性・`localResourceRoots` 拡大を禁止する（§9）。
- `${timestamp}` 形式は Git 可読性と決定性を重視し、本 testspec では **`YYYYMMDD-HHmmss`（ローカル固定フォーマット / テストは inject 可能 clock または固定 `Date`）** にピン留めする。
- `usedSlugs` / `resolveSerializeOptions` / `saveDirectory` 展開・サニタイズ / `fileNameTemplate` 展開・連番抽出 / `isSafeImagePath` / `shiftHeadingLevels` はブラウザ・VS Code 非依存の純粋関数として `src/utils/` に配置する（Node `fs` 依存の symlink 検証 `resolveRealPathWithinRoot` のみ分離モジュール）。
- **固定クロック:** `${year}`, `${month}`, `${day}`, `${date}`, `${time}`, `${timestamp}` のテストは決定性のためテスト引数または clock 注入で `2027-01-01T09:05:07` 等を固定する（`Date.now()` 非依存）。
- **実在モジュール境界（コード実読確認済み）:**
  - `src/utils/image-numbering.ts:60-79`（現行 `isSafeImagePath`）
  - `src/utils/image-uri-rewrite.ts:211-220`（現行 `rewriteImageUrisInDocJson`）
  - `src/serializers/markdown-serializer.ts:231-234`（`tableContentFingerprint`）、`334-361`（`cleanImageSrc`, `imgMatch`: `348`, `urlMatch`: `352`）
  - `src/providers/markdown-document.ts:347-361`（`_lastSerializedCache`）
  - `src/providers/markdown-editor-provider.ts:1714-1717`（`imageInserted` → `postDisplayMessage`）
  - `src/utils/preview-projection.ts:39-43`（`applyDisplayUriRewrite` → `displaySrc`）
  - `src/utils/editor-assist.ts:298`（`cleanHeadingForToc`）、`309`（`slugifyHeading`）、`364-370`（`slugCounts` バグ）、`450-510`（`updateOrInsertTableOfContents` 二重走査）
  - `src/commands/export-document.ts:157-164`（symlink `realpathSync` 検証）、`209`（`extractOutlineHeadings` H1 抽出）
  - `src/test/suite/unit/properties.test.ts:521-541`（stateful `MarkdownDocument` ラン間状態リーク）

### Complexity Budget

| 処理 | 対象上限 | 許容計算量 | 備考 |
|---|---|---|---|
| `resolveSerializeOptions` / `resolve*Config` | 固定キー数 | $O(1)$ | 例外ゼロ |
| `getNextImageSequence`（テンプレート正規表現） | 既存ファイル数 $M \le 10^4$ | $O(M \cdot L)$ | メタ文字エスケープ済み単一 `(\d+)`、ReDoS なし |
| `isSafeImagePath` | パス長 $L \le 1024$、10,000 回 | $O(L)$ / 回 | 線形セグメント検証 |
| `extractOutlineHeadings` / `updateOrInsertTableOfContents` | 文書 500 KB / 500 見出し | 1 パス $O(N)$ | `stepCodeFenceState` 走査統合（AD-032, AD-034） |
| `rewriteImageUrisInDocJson`（画像 0 件） | 文書 500 KB | $O(N)$ 走査のみ（`JSON.parse` 回避） | `docJson.includes('"image"')` 高速スキップ |
| `sanitizeHtml` / `splitRowCells` | 深さ > 100 / 1,500+ backtick ラン | $O(N)$ | 指数時間・スタック溢れなし |

### Spec Gaps

- **✅ `${timestamp}` 形式の `systemspec.md` §7 整合（完了）:** `doc/requirements/systemspec.md` §7 および本 testspec（`TC-T1-017`）ともに **`YYYYMMDD-HHmmss` 単一表記**へ統一済み。
- ⚠️ **`<!-- omit from toc -->` の「直前の非空行」と空行挟み:** §15.4 は「同一行末尾および直前の非空行の両方で認識」と規定しており、直前の非空行（間に空行があっても直前の非空行がコメントなら除外）として `TC-T1-047`〜`048` を設計した。もし「直前の隣接行のみ」を意図する場合は仕様確認が必要（現文言どおり実装・検証する）。
- ⚠️ **強調 `_italic_` と識別子 `foo_bar` の境界規則:** §15.4 は「強調記法（`_italic_`）等の Markdown 装飾のみを除去し、識別子内のリテラル `_`（例: `foo_bar`）を保持する」と規定。CommonMark 準拠の境界判定（単語内 `a_b` は保持、空白/行頭/行末に接するペア `_italic_` のみ装飾除去）として `TC-T1-050` を固定した。未閉単独 `_`（例: `_foo`）や連続 `__`（例: `__bold__`）も境界値として明記。
- ⚠️ **`plantuml-renderer.ts` / `media/find-widget.ts` の純粋ヘルパー粒度（`TC-T1-086`）:** 現行コードの一部（LRU・`StringDecoder`・raw `replaceAll`）がクラス/UI 内に密結合している可能性がある。純粋関数として直接テスト可能な境界のみ `properties.test.ts` へ追加し、UI 層は既存統合/JSDOM テストに留める（本番コードの不要リファクタは行わない）。

---

## Traceability Tables

### 1. User Decisions（`UD-001`〜`UD-005`）

| UD | 決定内容 | 検証 TC |
|---|---|---|
| `UD-001` | A: `image.promptForFilename` 既定 `false`（ON 時のみ単一貼付/D&D で `showInputBox`、複数 D&D スキップ） | `TC-T1-021`, `TC-T1-022`, `TC-T1-023`, `TC-T1-024`, `TC-T1-025`, `TC-T1-031` |
| `UD-002` | A: 画像リンクは常にドキュメント相対（`image.pathStyle` / `rootRelative` なし） | `TC-T1-026`, `TC-T1-027`, `TC-T1-031`, `TC-T1-090` |
| `UD-003` | A: `<!-- omit from toc -->` / `<!-- omit in toc -->` は TOC 生成のみ除外（Outline §18・Export H1 抽出は非影響） | `TC-T1-047`, `TC-T1-048`, `TC-T1-049`, `TC-T1-058`, `TC-T1-092` |
| `UD-004` | A: Promote / Demote はカーソル行見出し 1 つ / 選択範囲内の見出しのみ（非カスケード）、`[1, 6]` クランプ、境界時 no-op | `TC-T1-059`, `TC-T1-060`, `TC-T1-061`, `TC-T1-062`, `TC-T1-063`, `TC-T1-064`, `TC-T1-093` |
| `UD-005` | A: セクション自動採番（`1.` / `1.1.`）は Phase 2 送り（Tier 1 スコープ外） | `TC-T1-068` |

### 2. Risks（`RK-041`〜`RK-046`）

| RK | 内容 | 検証 TC |
|---|---|---|
| `RK-041` | untrusted `.vscode/settings.json` による `format.*` / `image.*` / `toc.*` 誘導攻撃 | `TC-T1-006`, `TC-T1-015`, `TC-T1-016`, `TC-T1-034`〜`038`, `TC-T1-045`, `TC-T1-088` |
| `RK-042` | `cleanImageSrc` フォールバック（`imgMatch` 固定 / `urlMatch` 絶対パス漏洩） | `TC-T1-029`, `TC-T1-030`, `TC-T1-073`, `TC-T1-090` |
| `RK-043` | symlink 防御の `vscode-remote` 非対称性と同期 `fs.realpathSync` ブロッキング | `TC-T1-039`, `TC-T1-040`, `TC-T1-041`, `TC-T1-042`, `TC-T1-099` |
| `RK-044` | GitHub / GitLab `_` 処理変更および `extractOutlineHeadings` 変更の Outline / Export 波及 | `TC-T1-049`, `TC-T1-050`, `TC-T1-051`, `TC-T1-052`, `TC-T1-058` |
| `RK-045` | `_lastSerializedCache` の `(doc, alignment)` 固定キーによる stale 記法返却 | `TC-T1-007`, `TC-T1-008`, `TC-T1-009`, `TC-T1-088` |
| `RK-046` | `properties.test.ts:521-541` の stateful ラン間状態リセット漏れ・`pbt.ts` シュリンカー制約 | `TC-T1-069`, `TC-T1-070` |

### 3. Historical PBT Gap Audit Mapping（`temporary/requirements-brief-tier1-enhancements.md` Constraint Evaluations §3 全行）

| モジュール / 過去バグ（出典） | 旧状況 | 追加・是正 TC |
|---|---|---|
| `sanitize.ts`: 深さ >100 `<script>` 入れ子線形時間境界（`0ddc0f6`, `4e37120`） | Partial | `TC-T1-071` |
| `table-formatter.ts`: `splitRowCells` 数千ユニーク backtick ラン / `padMatrixColumns` 大行数 `Math.max` spread（`0ddc0f6`） | Partial | `TC-T1-072` |
| `markdown-serializer.ts`: 隣接 `<del>a</del><del>b</del>` / `~~a~~~~b~~` / 複合 mark HTML / `cleanImageSrc` フォールバック（`0ddc0f6`） | Partial | `TC-T1-073` |
| `export-document.ts`: symlink `realpath` 拡張子・相対境界・`localBin` `isFile`（`0ddc0f6`） | Missing | `TC-T1-074` |
| `markdown-editor-provider.ts`: `resolveRelativeLinkTarget` 境界、`shouldAcceptWebviewUpdate`、`setTablePipeAlignment` RO、fallback save 拒否（`0ddc0f6`） | Missing | `TC-T1-075` |
| `image-numbering.ts` & `image-uri-rewrite.ts`: `isSafeImagePath` 本体 & `rewriteImageSrcForDisplay` traversal / 二重エンコード / スキーム保全（`0ddc0f6`, `374611c`） | Partial / Missing | `TC-T1-076` |
| `preview-typography.ts`: 均衡クォート内アポストロフィ受理・未閉クォート拒否（`0ddc0f6`） | Partial | `TC-T1-077` |
| `table-convert.ts`: `setColumnAlignment` ragged 表不変条件（`0ddc0f6`） | Partial | `TC-T1-078` |
| `editor-assist.ts`: `**bold**` 内 `*` トグル & 全リスト / TOC / コードフェンス関数（`0ddc0f6`） | Missing | `TC-T1-079`, `TC-T1-091`〜`094` |
| `csv-converter.ts`: カンマ/改行混在・ragged 行・CRLF（`0ddc0f6`） | Partial | `TC-T1-080` |
| `backlog-converter.ts`: タブインデント（`- a\n\t- b` → `- a\n-- b`）（`0ddc0f6`） | Partial | `TC-T1-081` |
| `document-stats.ts`: 全角英数単語数（`ＡＢＣ１２３` → 1）（`0ddc0f6`） | Partial | `TC-T1-082` |
| `is-marp-document.ts`: 行末コメント付き正例（`marp: true # slide`）（`0ddc0f6`） | Partial | `TC-T1-083` |
| `yaml-frontmatter.ts`: 空本文・CRLF・末尾空行（`615dbc0`, `60e2cff`） | Partial | `TC-T1-084` |
| `editor-mode.ts` / `mermaid-theme.ts`: 動的モード設定正規化・Mermaid CRLF 正規化（`a1e97ef`, `84bd7c4`） | Missing | `TC-T1-085` |
| `plantuml-renderer.ts` / `media/find-widget.ts` / `media/editor.ts`: `StringDecoder` 分割・LRU 上限・raw `replaceAll` O(M+N)・UI ガード（`0ddc0f6`, `39b6859`） | Missing | `TC-T1-086`（純粋化可能範囲のみ PBT、UI 層は統合/JSDOM 維持） |
| `src/test/helpers/pbt.ts` / `properties.test.ts:521-541`: 数値シュリンク欠如・stateful run 状態リーク | Defect | `TC-T1-069`, `TC-T1-070` |

### 4. Implicit Mathematical / Safety Invariants

| 領域 | 証明可能な不変条件（構築/型/代数） | PBT ファジング反例探索 TC |
|---|---|---|
| #8 Markdown 出力記法 | `resolveSerializeOptions` 全域性・例外ゼロ / `_lastSerializedCache` 全オプション単射 / `(doc, opts)` 決定性 / 設定変更単独で `isDirty` 不変 | `TC-T1-087`, `TC-T1-088` |
| #4 画像保存・命名・境界 | 受理パス ⊂ `allowedRoot` 真の子孫・許可拡張子・非ドット / スキーム保全・`untitled:` 拒否 / `file:` `realpath` 境界閉包 / `.git`・予約名・`\`・NUL・末尾 `.`/空白拒否 / 非上書きサフィックス / Webview URI・絶対パス非漏洩 | `TC-T1-076`, `TC-T1-089`, `TC-T1-090` |
| #6 TOC・見出し操作 | `minLevel, maxLevel ∈ [1,6]` かつ `minLevel <= maxLevel` / インデント段数 `>= 0` / `usedSlugs` 単射性 / 0 件時空 TOC ブロック（`Infinity` 回避）/ Promote/Demote `∈ [1,6]`・フェンス/frontmatter 不変・境界 no-op / 線形時間 O(N) | `TC-T1-091`, `TC-T1-092`, `TC-T1-093`, `TC-T1-094` |

---

## Test Matrix

### A. #8 出力 Markdown 記法統一設定・キャッシュキー・ライブ同期（`§8, §22, AD-029`）

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-001 | Happy | format-defaults-compat | P0 | `resolveSerializeOptions({})` および `serializeMarkdown(parseMarkdown(sampleMd))`（`sampleMd`: bullet/emphasis/strong/rule/listItemIndent/table 全要素含む）。既定値渡し vs オプション省略を比較 | 既定値は `{ tablePipeAlignment: 'aligned', bullet: '-', emphasis: '*', strong: '**', rule: '-', listItemIndent: 'one' }`（または `toMarkdown` 内部表現 `strong: '*'` マッピング確認）で、オプション省略時と **byte-identical** | アップグレード時の無断差分ゼロ保証 | §8 Outputs, §22, AD-029 |
| TC-T1-002 | Happy | format-bullet-variants | P0 | `bullet: '-'`, `'*'`, `'+'` で `- a\n- b\n  - c\n` をシリアライズ | それぞれ `- a`, `* a`, `+ a`（ネスト項目含む）で出力。再パースで同一 `bulletList` AST | 箇条書きマーカー切替契約 | §8 Inputs, AD-029 |
| TC-T1-003 | Happy | format-emphasis-strong-mapping | P0 | `emphasis: '_'`, `strong: '__'`（および `emphasis: '*'`, `strong: '**'`、`emphasis: '_'`, `strong: '**'`、`emphasis: '*'`, `strong: '__'`）で `*em* and **bold**` をシリアライズ | 設定値 `'**'`/`'__'` が `mdast-util-to-markdown` の `'*'`/`'_'` へ正しく変換され、それぞれ `_em_ and __bold__` / `*em* and **bold**` / `_em_ and **bold**` / `*em* and __bold__` を出力（`'***'` や `''` に崩れない） | `strong` 2 文字設定値 → 1 文字オプション変換の正確性 | §8 Inputs, AD-029 |
| TC-T1-004 | Happy | format-rule-variants | P0 | `rule: '-'`, `'*'`, `'_'` で `a\n\n---\n\nb\n` をシリアライズ | それぞれ `---`, `***`, `___` を出力 | 水平線マーカー統一契約 | §8 Inputs, AD-029 |
| TC-T1-005 | Happy | format-list-item-indent | P0 | `listItemIndent: 'one'`, `'tab'`, `'mixed'` で複数段落付きリスト項目をシリアライズ | `mdast-util-to-markdown` の各 `listItemIndent` 規則と一致し、2 回往復収束・再パースで同一 `listItem` 構造を保持 | リストインデント規則切替と構造保全 | §8 Inputs, AD-029 |
| TC-T1-006 | Corner | format-untrusted-config-fallback | P0 | `resolveSerializeOptions` に `{ bullet: 'x', emphasis: '**', strong: '***', rule: '=', listItemIndent: 'four', tablePipeAlignment: 123, fence: '~', bulletOrdered: ')', __proto__: { bullet: '+' } }` および `null` / `undefined` / `[]` / `42` を入力 | 例外ゼロで全フィールドが既定値（`'-'`, `'*'`, `'**'`, `'-'`, `'one'`, `'aligned'`）へフォールバック。`fence`/`bulletOrdered` は無視され `fences: true` が維持される | untrusted `.vscode/settings.json` 防御（RK-041） | §8 例外系 3, §9, AD-029 |
| TC-T1-007 | Structural | cache-key-injectivity-all-fields | P0 | `MarkdownDocument` で同一 `TipTapDoc`（箇条書き・太字・斜体・水平線・複数段落リスト・表を含む）に対し、`bullet`/`emphasis`/`strong`/`rule`/`listItemIndent`/`tablePipeAlignment` の 6 項目を **1 項目ずつ単独変更**して `getSerializedForDoc` 相当（または `updateDoc`/シリアライズ経路）を呼出 | いずれの 1 項目変更でも前回のキャッシュ文字列が返らず、新オプションに対応した文字列が即座に返る | `_lastSerializedCache` の `(doc, alignment)` 固定キーバグ防止（RK-045） | §8.15, §22, AD-029 |
| TC-T1-008 | Happy | format-config-change-no-dirty | P0 | clean な `MarkdownDocument`（`isDirty === false`, `undoDepth === 0`, 保存済み `_markdownText = '- a\n'`）に対し、`md-wysiwyg-editor.format.bullet` を `'*'` へ変更する `onDidChangeConfiguration` を発火 | (1) `_markdownText === '- a\n'`、`_isDirty === false`、`undoDepth === 0` のまま不変。(2) `_lastSerializedCache` と `_savedSerializedMarkdownText` が無効化される。(3) 次の実質編集・保存時に `'*'` 記法が適用される | 設定変更単独での予期せぬ dirty タブ・Git 差分防止 | §8 Outputs/15, AD-029 |
| TC-T1-009 | Corner | format-config-change-scope-and-dispose | P1 | (1) 無関係設定 `editor.fontSize` 変更、(2) 別 URI 向け `affectsConfiguration` が `false`、(3) `webviewPanel.dispose()` 後の `md-wysiwyg-editor.format` 変更を発火 | いずれもキャッシュ無効化・postMessage・例外を発生させない。dispose 後にリスナーが確実に解放される | リスナーリーク・不要無効化防止 | §8.15, AD-016, AD-029 |
| TC-T1-010 | Happy | format-determinism-same-input | P1 | 同一 `(doc, opts)` に対して `serializeMarkdown` を 10 回連続実行 | 10 回すべて厳密に byte-identical（`===`） | 決定的出力による Git diff 最小化 | §8.6, §22 |
| TC-T1-011 | Structural | format-package-json-manifest | P0 | `package.json` の `contributes.configuration.properties` と `dependencies` を検査 | `md-wysiwyg-editor.format.{bullet,emphasis,strong,rule,listItemIndent}` の 5 キーが `scope: "resource"` かつ仕様どおりの `enum`/`default` で定義。`format.fence` / `bulletOrdered` / `incrementListMarker` は**非存在**。新規 npm 依存追加ゼロ | マニフェスト契約と YAGNI 徹底 | §8, §22, AD-029 |
| TC-T1-012 | Corner | format-bullet-star-rule-star-ambiguity | P1 | `bullet: '*'`, `rule: '*'`, `emphasis: '*'`, `strong: '**'` で箇条書き直後に水平線を置いた文書（`* a\n\n***\n`）を `serialize(parse(s))` 往復 | 水平線がリストや太字斜体に誤解釈されず、2 回往復で固定点収束（`s2 === s1`） | 記号衝突組合せでの AST 破壊防止 | §8, §22 |

### B. #4 画像保存先・命名規則テンプレート・リネーム・リンク形式・`cleanImageSrc`（`§7, §8, §9, §22, AD-030`）

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-013 | Happy | img-savedir-default-and-tokens | P0 | 固定日時 `2027-01-05`、`docUri = file:///ws/docs/my-guide.md`、`workspaceRoot = file:///ws` で `saveDirectory` に `'img'`, `'assets/${filename}'`, `'${workspaceFolder}/assets/${year}/${month}/${day}'`, `'media/${year}-${month}'` を入力 | それぞれ `docs/img`, `docs/assets/my-guide`, `assets/2027/01/05`, `docs/media/2027-01` に解決され、`allowedRoot` の真の子孫となる | 全許可トークン展開と既定 `'img'` 互換 | §7 Inputs, AD-030 |
| TC-T1-014 | Corner | img-savedir-workspace-token-standalone | P1 | ワークスペース外単体ファイル（`file:///standalone/note.md`、`workspaceFolders = []`）で `saveDirectory = '${workspaceFolder}/assets'` を解決 | 例外を出さず `.md` 親ディレクトリ基準（`file:///standalone/assets`）へフォールバックし、ドキュメント相対リンク `assets/...` を返す | 単体ファイルでの `${workspaceFolder}` 安全挙動 | §7 Behavior 1, AD-030 |
| TC-T1-015 | Corner | img-savedir-hostile-fallback | P0 | `saveDirectory` に `'/etc/passwd'`, `'C:\\Windows\\Temp'`, `'../../../../tmp'`, `'${workspaceFolder}/../outside'`, `'img\\sub'`, `'img\0evil'`, `'https://evil.example/img'`, `'file:///tmp'`, `'//evil/share'`, `'.git/hooks'`, `'assets/.GIT/objects'`, `'CON/img'`, `'assets/PRN'`, `'assets.'`, `'assets '`, `''`, `'   '`, `123`（非文字列）, `'${unknown}/img'` を入力 | すべて例外なく既定 `'img'` へフォールバックし、`OutputChannel` に概要ログ（パス全文・秘密値なし）を記録。未知トークンや危険セグメントを保存先として採用しない | untrusted 設定による保存先逸脱防止（RK-041） | §7 Outputs, §9, AD-030 |
| TC-T1-016 | Boundary | img-savedir-docname-sanitize | P1 | `.md` ファイル名が `'my report (v2) 日本語.md'`, `'../evil.md'`, `'CON.md'`, `'...md'`, `'a'.repeat(150) + '.md'` の状態で `${filename}` / `${docname}` を展開 | パス区切り・`..`・制御文字・禁止文字が除去され、予約名・ドットのみ・空は安全既定名（例: `'document'` / `'doc'`）へ置換、単一セグメントかつ長さ上限内に収まる | 危険な `.md` ファイル名由来のディレクトリ脱出防止 | §7 Inputs, §9, AD-030 |
| TC-T1-017 | Happy | img-template-all-tokens-timestamp-pinned | P0 | 固定日時 `2027-01-05T09:04:07`、`docname = 'spec'`、D&D 元ファイル `'hero banner.JPG'`（空白は `-` 正規化前提、paste 時は `undefined`）、MIME `'image/png'`、既存 `[]` で以下を展開: (1) `'image-${seq:4}'` (2) `'${docname}-${date}-${time}-${timestamp}-${name}-${seq:2}'` (3) paste 時 `'${name}-${timestamp}'` | (1) `image-0001.png` (2) `spec-20270105-090407-20270105-090407-hero-banner-01.png`（**`${timestamp}` は `YYYYMMDD-HHmmss` 固定**、拡張子は元ファイル `.JPG` でなく MIME 確定 `.png`）(3) `image-20270105-090407.png` | テンプレート展開決定性・`${timestamp}` ピン留め・拡張子偽装防止 | §7 Inputs, Spec Gaps |
| TC-T1-018 | Boundary | img-template-seq-width-clamp | P0 | `fileNameTemplate` に `'img-${seq}'`, `'img-${seq:0}'`, `'img-${seq:-3}'`, `'img-${seq:1}'`, `'img-${seq:4}'`, `'img-${seq:8}'`, `'img-${seq:9}'`, `'img-${seq:999}'`, `'img-${seq:abc}'`（`seq = 5` および `seq = 12345` with `${seq:3}`）を入力 | 幅は `1..8` にクランプ（未指定・非数値は `4`）: `0005`, `5`, `5`, `5`, `0005`, `00000005`, `00000005`, `00000005`, `0005`。超過桁 `12345` with `${seq:3}` は切り詰めず **`12345`** を出力（衝突防止） | `N ∈ [1, 8]` クランプと桁溢れ非切詰め | §7 Inputs, AD-030 |
| TC-T1-019 | Happy | img-template-no-seq-collision-suffix | P0 | `fileNameTemplate = '${docname}-diagram'`（`${seq}` なし）、既存ファイル `['spec-diagram.png', 'spec-diagram-2.png']`（および symlink `spec-diagram-3.png`）に対して新規保存 | `spec-diagram-4.png` を生成し、既存ファイル・symlink ターゲットを一切上書きしない | 非上書き保証（UD-007 互換） | §7 Outputs, AD-030 |
| TC-T1-020 | Stress | img-template-redos-metacharacters | P0 | テンプレート `'img.(a+)+[v1]$^{foo}?*-${seq:3}'` および既存ファイル名 `'img.(a+)+[v1]$^{foo}?*-007.png'` + 攻撃ファイル名 `'a'.repeat(50000) + '!'` 等 500 件を `getNextImageSequence` に渡す | 例外なし、メタ文字がリテラル一致して次連番 `8` を返す。実行時間 `< 50ms`（バックトラック爆発なし）。正規表現は単一 `(\d+)` キャプチャ | ReDoS / 無効 `RegExp` 構築回避 | §7 Behavior 1, §22, AD-030 |
| TC-T1-021 | Happy | img-prompt-default-off | P0 | `promptForFilename: false`（既定、`UD-001=A`）で単一 paste および単一 D&D を実行 | `vscode.window.showInputBox` が **0 回**呼ばれ、テンプレート名で即時保存・`imageInserted` 送信される | 連続スクショ貼付のテンポ維持 | §7, `UD-001=A` |
| TC-T1-022 | Happy | img-prompt-on-single-and-multi-dnd | P0 | `promptForFilename: true` で (1) 単一 paste / 単一 D&D（初期値 `'image-0001'`, ユーザー入力 `'arch-diagram'`）(2) 2 ファイル同時 D&D を実行 | (1) `showInputBox` が 1 回呼ばれ `value: 'image-0001'`（拡張子除く）、`'arch-diagram.png'` で保存（拡張子自動付与）。(2) 複数 D&D は `showInputBox` **0 回**でテンプレート＋連番順次保存 | 単一リネーム UX と連続モーダル回避 | §7 Behavior 1, `UD-001=A` |
| TC-T1-023 | Corner | img-prompt-cancel-silent | P0 | `promptForFilename: true` で `showInputBox` が `undefined`（Escape / キャンセル）を返す | ファイル書込 0 回、`createDirectory` 0 回、`imageInserted` 未送信、エラー通知なし、`document.isDirty === false` | キャンセル時サイレント中断 | §7 Outputs, AD-030 |
| TC-T1-024 | Corner | img-prompt-validate-input-rejects | P0 | `showInputBox.validateInput` に `''`, `'   '`, `'a/b'`, `'a\\b'`, `'..'`, `'a..b'`（または `'..'` 単独/セグメント判定確認）, `'a\0b'`, `'a<b>c'`, `'a:b'`, `'a"b'`, `'a|b'`, `'a?b'`, `'a*b'`, `'a\x07b'`, `'CON'`, `'con.png'`, `'PRN'`, `'AUX'`, `'NUL'`, `'COM1'`, `'COM9'`, `'LPT1'`, `'LPT9'`, `'trailing.'`, `'trailing '`, `'a'.repeat(121)` と境界正常値 `'a'.repeat(120)`・`'diagram_01.v2'` を入力 | 危険入力はすべて非空エラー文字列（拒否）を返す。`'a'.repeat(120)` と `'diagram_01.v2'` は `undefined`（受理）を返す | リネーム入力の OS 安全性・120 文字境界検証（RK-004） | §7 Inputs, AD-030 |
| TC-T1-025 | Corner | img-prompt-extension-locked | P1 | `promptForFilename: true`、MIME `'image/png'` でユーザー入力が `'photo.html'` または `'photo.svg'` の場合 | 保存ファイル名は `'photo.html.png'` / `'photo.svg.png'`（または拡張子除去後 `.png` — 常に末尾が検証済み `.png` 拡張子であり `.html`/`.svg` に偽装されない） | 拡張子偽装（XSS 等）防止 | §7 Inputs, AD-030 |
| TC-T1-026 | Happy | img-link-always-doc-relative | P0 | ワークスペース `/ws`、文書 `/ws/docs/guide/page.md`、`saveDirectory = '${workspaceFolder}/assets/img'`、`fileNameTemplate = 'diagram-${seq:2}'` で paste/D&D 保存 | 保存先は `/ws/assets/img/diagram-01.png`、挿入リンク `relativePath` は **`'../../assets/img/diagram-01.png'`**（`'/assets/img/diagram-01.png'` ではない） | `UD-002=A` 移植性保証（GitHub/GitLab/Export 互換） | §7, §8, `UD-002=A` |
| TC-T1-027 | Structural | img-package-json-manifest-no-pathstyle | P0 | `package.json` `contributes.configuration.properties` を検査 | `image.saveDirectory`（既定 `'img'`）, `image.fileNameTemplate`（既定 `'image-${seq:4}'`）, `image.promptForFilename`（既定 `false`）が `scope: "resource"` で存在。**`image.pathStyle` は非存在** | マニフェスト契約・`UD-001=A`/`UD-002=A` 準拠 | §7, §22 |
| TC-T1-028 | Happy | img-inserted-display-src-contract | P0 | カスタム保存先 `assets/sub` および `../../shared` の文書で `handleImagePaste` → `postDisplayMessage` → `applyDisplayUriRewrite` を実行（モック `asWebviewUri` が `vscode-webview://test/...` を返却） | `imageInserted` メッセージに `relativePath`（ドキュメント相対 `'assets/sub/...'` / `'../../shared/...'`）と `displaySrc`（`'vscode-webview://test/...'`）の両方が付与され、Webview は `src: displaySrc`, `originalSrc: relativePath` かつ現在の `epoch` 付き `update` を送信。保存 Markdown には `relativePath` のみ出力 | カスタムフォルダでの `displaySrc` / `originalSrc` / `epoch` 分離契約 | §7 Behavior 1, §8.9 |
| TC-T1-029 | Happy | img-clean-src-original-priority | P0 | `serializeMarkdown` に `{ type: 'image', attrs: { src: 'vscode-webview://abc/ws/assets/図 1.png', originalSrc: '../../shared/assets/図 1.png', alt: 'x' } }` および `width: '320'` 版を入力 | 標準 Markdown `![x](../../shared/assets/図 1.png)` および HTML `<img src="../../shared/assets/図 1.png" alt="x" width="320" />` を出力（Webview URI 不含・相対パス完全保持） | `originalSrc` 最優先不変条件（RK-042） | §7 Behavior 2, §8.9 |
| TC-T1-030 | Corner | img-clean-src-fallback-non-absolute | P0 | `originalSrc` が `null`/`undefined`/`''` または Webview URI の状態で、`src` に以下を渡す: (1) `'https://file+.vscode-resource.vscode-cdn.net/ws/img/a.png'` (2) `'https://file+.vscode-resource.vscode-cdn.net/Users/alice/project/assets/a.png'` (3) `'vscode-webview://abc/Users/alice/secret/a.png'` (4) `'vscode-webview-resource://abc/C:/Users/alice/a.png'` (5) `'vscode-webview://abc/../../etc/passwd.png'` (6) `'vscode-webview://abc/foo%E0%A4%A.png'` (7) `'assets/ok.png'` | (1) 安全相対 `'img/a.png'`（または許容方針上安全除去）(2)(3)(4)(5)(6) **OS 絶対パス（`/Users/...`, `Users/...`, `C:/...`）・`..`・`vscode-webview://`・`vscode-resource`・`vscode-cdn` を一切漏洩させず `''` を返す** (7) `'assets/ok.png'` を返す | `cleanImageSrc` / `urlMatch` 非絶対・非漏洩保証（RK-042） | §7 Behavior 2, §8.9, §22 |
| TC-T1-031 | Corner | img-template-invalid-fallback | P1 | `fileNameTemplate` に `''`, `'   '`, `'../escape-${seq}'`, `'a/b-${seq}'`, `'a\\b'`, `'CON'`, `null`, `42` を入力 | 例外ゼロで既定 `'image-${seq:4}'` へフォールバックし、`OutputChannel` に概要ログ記録 | 不正テンプレートの安全フォールバック | §7 Outputs, §9, AD-030 |

### C. #4 セキュリティ・`isSafeImagePath` 一般化・symlink 防御・スキーム境界（`§7, §9, §22, AD-030, AD-031`）

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-032 | Happy | img-safe-path-backcompat | P0 | `isSafeImagePath('file:///ws/doc.md', path)`（第 3 引数 `options` **省略**）に `'img/image-0001.png'`, `'assets/a.png'`, `'../evil.png'` | `'img/image-0001.png'` → `true`、`'assets/a.png'` → `false`、`'../evil.png'` → `false` | 既存 `TC-051`/`TC-126`/`TC-177`/`TC-I31-031` 後方互換維持 | §7 Behavior 2, AD-030 |
| TC-T1-033 | Happy | img-safe-path-generalized-root | P0 | `options = { allowedRootPath: '/ws', docDirPath: '/ws/docs/guide' }` で `'assets/img/foo.png'`, `'../../assets/img/foo.png'`, `'../../shared/図 1.png'`, `'../../../outside.png'`, `'/ws'`（ルート自身相当）, `'.'` を判定 | `allowedRoot` の真の子孫（前 3 件）は `true`、`allowedRoot` 外・ルート自身・`.` は `false` | 真の子孫境界閉包 `normTarget.startsWith(normRoot + '/')` | §7, §9, AD-030 |
| TC-T1-034 | Corner | img-safe-path-traversal-double-encode | P0 | `options = { allowedRootPath: '/ws', docDirPath: '/ws/docs' }` で `'../../etc/passwd.png'`, `'assets/%2e%2e/%2e%2e/secret.png'`, `'assets/%252e%252e/%252e%252e/secret.png'`, `'assets/%252e%252e%252fsecret.png'`, `'assets/..%2f..%2fsecret.png'`, `'assets/%E0%A4%A.png'`, `'assets/%ZZ.png'` | **すべて `false`**（生 `..`・単一/二重エンコード `..`・不正 `%` エンコードを完全拒否） | 二重 URL エンコード traversal 回避防止（RK-041） | §9 Outputs, AD-030 |
| TC-T1-035 | Corner | img-safe-path-scheme-nul-slash | P0 | `''`, `'assets/a\0.png'`, `'assets/a%00.png'`, `'assets\\a.png'`, `'http://evil/a.png'`, `'https://evil/a.png'`, `'data:image/png;base64,AA'`, `'javascript:alert(1).png'`, `'file:///etc/a.png'`, `'C:/a.png'`, `'C:\\a.png'`, `'//evil/a.png'`, `'/abs/a.png'` | **すべて `false`** | スキーム・プロトコル相対・NUL・バックスラッシュ・絶対パス拒否 | §9 Outputs, AD-030 |
| TC-T1-036 | Corner | img-safe-path-dotfiles-and-git | P0 | `'.png'`, `'img/.png'`, `'assets/.env.png'`, `'.git/a.png'`, `'assets/.git/hooks/post-commit.png'`, `'assets/.GIT/a.png'`, `'assets/.gitkeep.png'`（区別確認） | ドットファイル（`.png`, `img/.png`）および `.git` セグメント（大文字小文字非依存）は **`false`**（許可外拡張子 `.env`, `.sh`, `.html`, `.js`, 拡張子なしも **`false`**） | `.git` 改ざん・ドットファイル露出防止 | §9 Outputs, AD-030 |
| TC-T1-037 | Corner | img-safe-path-windows-reserved-names | P0 | `'assets/CON.png'`, `'assets/con.jpg'`, `'assets/PRN.svg'`, `'assets/AUX.webp'`, `'assets/NUL.png'`, `'assets/COM1.png'`〜`'assets/COM9.png'`, `'assets/LPT1.png'`〜`'assets/LPT9.png'`, `'assets/CON/a.png'`, `'assets/aux.tar.png'` | **すべて `false`**（拡張子有無・大小文字不問、ディレクトリ/ファイルいずれのセグメントでも拒否） | Windows 予約デバイス名防御（RK-004, RK-041） | §9 Outputs, AD-030 |
| TC-T1-038 | Corner | img-safe-path-trailing-dot-space | P1 | `'assets/a.png.'`, `'assets/a.png '`, `'assets./a.png'`, `'assets /a.png'`, `'assets/dir.. /a.png'`, `'assets/a .png'`（末尾空白でない正常比較） | 各セグメント末尾が `.` または空白のパスは **`false`**（非末尾空白 `'assets/my image.png'` は `true`） | Windows パス正規化トリック防止 | §9 Outputs, AD-030 |
| TC-T1-039 | Corner | symlink-write-defense-file-scheme | P0 | 実一時ディレクトリ（`os.tmpdir()` 配下）で `wsRoot/link-out -> outsideDir` symlink を作成。(1) `saveDirectory = 'link-out'` での `handleImagePaste`、(2) `saveDirectory = 'link-out/nested'`（未作成サブディレクトリ）、(3) `wsRoot/img/image-0001.png -> outsideDir/victim.png` symlink ファイル存在時の保存 | (1)(2) `resolveRealPathWithinRoot` が最寄り既存親まで `realpath` して拒否、`createDirectory`/`writeFile` 未実行、`outsideDir` 無変更＋エラー通知＋Output 概要ログ。(3) symlink 先 `victim.png` は絶対に上書きされない | `file:` symlink 書込脱出・任意ファイル上書き防止（AD-031） | §7 Behavior 1, §9, AD-031 |
| TC-T1-040 | Corner | symlink-read-export-and-display | P0 | 実一時ディレクトリで (1) `wsRoot/img/evil.png -> outsideDir/secret.env` (2) `wsRoot/img/escape.png -> outsideDir/pic.png` (3) `wsRoot/img/ok.png -> wsRoot/assets/real.png` を作成し、`export-document.ts`（`resolveRealPathWithinRoot` 共用）と表示投影を実行 | (1)(2) 拒否（data URI インライン化 / webview rewrite されない）(3) `realFull` が `wsRoot` 内かつ `hasAllowedDisplayImageExtension(realFull) === true` のため受理 | `export-document.ts` と表示投影の symlink ヘルパー共用検証（AD-031） | §7 Behavior 2, §9, AD-031 |
| TC-T1-041 | Structural | scheme-vscode-remote-asymmetric | P0 | `mdUri = vscode.Uri.parse('vscode-remote://ssh-remote+host/ws/docs/page.md')`, `workspaceFolder = vscode.Uri.parse('vscode-remote://ssh-remote+host/ws')` で `getAllowedImageRoots`, `rewriteImageSrcForDisplay`, `handleImagePaste`（カスタム `saveDirectory = '${workspaceFolder}/assets/img'`）を実行 | スキーム `'vscode-remote'` と authority `'ssh-remote+host'` が `vscode.Uri.joinPath` / `with({ path })` で保全。Node `fs.realpath` は**呼ばれず**、論理 URI 境界検証のみ適用（`../../outside.png` は拒否） | `vscode-remote:` 非対称制約の明示と透過動作（RK-043） | §7, §9, AD-031 |
| TC-T1-042 | Corner | scheme-untitled-denied | P0 | `mdUri = vscode.Uri.parse('untitled:Untitled-1.md')` で `getAllowedImageRoots`, `rewriteImageSrcForDisplay`, `handleImagePaste` | `getAllowedImageRoots` は `[]`、`rewriteImageSrcForDisplay` は元 `src` 未変換（webview URI 非生成）、`handleImagePaste` は `'Save document first'` 警告＋書込 0 回 | `untitled:` のローカル画像遮断契約 | §7, §9, AD-009 |
| TC-T1-043 | Structural | security-csp-and-local-resource-roots | P0 | カスタム `saveDirectory`（`assets/sub`）設定下で `MarkdownEditorProvider.getHtml` および `localResourceRoots` 生成を検査 | CSP `style-src` に `'unsafe-inline'` なし、nonce 付き `<style>` 維持、DOM インライン `style` 属性なし、`localResourceRoots` は `media/` と `getAllowedImageRoots` のみ（`os.tmpdir()` やルート外へ非拡大） | CSP・`localResourceRoots` 非緩和保証 | §9, §22, AD-015 |
| TC-T1-044 | Corner | security-output-channel-no-leak | P1 | 不正 `saveDirectory`（`'../../../../Users/alice/.ssh'`）・symlink 逸脱エラー発生時の `OutputChannel` ログ出力を検査 | 概要ログ（理由コード等）のみ記録し、画像バイナリ・ドキュメント本文・秘密値・絶対ユーザーホームパス全文を出力しない | 運用ログでの情報漏洩防止 | §22, AD-016 |

### D. #6 TOC オプション拡充・`omit from toc`・GitHub/GitLab スラッグ・`usedSlugs`・1 パス（`§15.4, §18, §22, AD-032`）

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-045 | Boundary | toc-level-range-and-clamp | P0 | H1〜H6 を含む文書に対し、`minLevel`/`maxLevel` に (1) 既定 `(1, 6)` (2) `(2, 4)` (3) `(0, 7)` (4) `(-5, 99)` (5) `(5, 2)`（逆転）(6) `(NaN, Infinity)` (7) `(2.7, 4.2)` を入力 | (1) H1–H6 (2) H2–H4（H2 がインデント 0）(3)(4) `[1, 6]` クランプ (5) **`maxLevel = minLevel = 5`（H5 のみ、例外ゼロ）** (6) 既定 `1..6` (7) 整数正規化/`[1, 6]` クランプ | `minLevel`/`maxLevel` クランプ・逆転時決定的動作 | §15.4, §22, AD-032 |
| TC-T1-046 | Boundary | toc-zero-matching-headings | P0 | H1 のみの文書に `minLevel: 3, maxLevel: 6`（または見出し 0 件文書）で `generateTableOfContents` / `updateOrInsertTableOfContents` | `'<!-- TOC -->\n<!-- /TOC -->'` を出力（`Math.min` `Infinity` なし、`String.prototype.repeat` 負数例外なし） | 0 件時のクラッシュ回避 | §15.4, §22 |
| TC-T1-047 | Happy | toc-omit-comment-variants | P0 | 以下の見出し文書: `# Keep\n## Hidden 1 <!-- omit from toc -->\n## Hidden 2 <!-- OMIT IN TOC -->\n<!--   omit from toc   -->\n## Hidden 3\n<!-- omit in toc -->\n\n## Hidden 4\n` | `generateTableOfContents` / `updateOrInsertTableOfContents` の出力は `Keep` のみを含み、`Hidden 1`〜`Hidden 4` をすべて除外（行末・直前非空行・大文字小文字非依存・空白許容） | `omit from toc` / `omit in toc` 両位置・正規化検証 | §15.4, `UD-003=A` |
| TC-T1-048 | Corner | toc-omit-inside-code-fence-ignored | P0 | ```` ```md\n<!-- omit from toc -->\n```\n## Visible After Fence\n```` | フェンス内コメントは無視され、`Visible After Fence` は TOC に**含まれる** | コード例内の偽コメント誤反応防止 | §15.4, AD-032 |
| TC-T1-049 | Happy | toc-omit-outline-and-export-unaffected | P0 | `# Doc Title <!-- omit from toc -->\n## Section A\n` を (1) `extractOutlineHeadings(md)`（第 2 引数省略）(2) `extractOutlineHeadings(md, { respectOmitComment: true })` (3) `convertMarkdownToStandaloneHtml(md)`（`export-document.ts:209`）で検証 | (1) 全 2 件（`Doc Title`, `Section A`）返却 (2) `Section A` のみ返却 (3) HTML `<title>Doc Title</title>` 維持 | `UD-003=A`: Outline パネル（§18）・Export H1 抽出非影響保証 | §15.4, §18, `UD-003=A`, RK-044 |
| TC-T1-050 | Happy | toc-slug-underscore-preservation | P0 | `# foo_bar\n## api_v2_endpoint\n## _italic_ and foo_bar\n` を `slugStyle: 'github'` および `'gitlab'` で処理 | 両方式とも `foo_bar` → `'foo_bar'`、`api_v2_endpoint` → `'api_v2_endpoint'`、`_italic_ and foo_bar` → `'italic-and-foo_bar'`（識別子 `_` を保持し強調装飾のみ除去） | `_` 除去バグ是正（AD-032, RK-044） | §15.4, §18, AD-032 |
| TC-T1-051 | Happy | toc-slug-github-vs-gitlab | P0 | `# A - B\n## --Hello World--\n## Foo   Bar\n## C++ / Node.js\n` を `slugStyle: 'github'` と `'gitlab'`、および未知値 `'bitbucket'` で比較 | `github`: `a---b`, `--hello-world--`, `foo-bar`, `c-nodejs`（記号除去＋`\s+`→`-`）。`gitlab`: `a-b`, `hello-world`, `foo-bar`, `c-nodejs`（`[\s-]+`→`-`＋先頭/末尾 `-` トリム）。未知値 `'bitbucket'` → `'github'` 結果と一致 | GitHub / GitLab 規則差と未知値フォールバック | §15.4, AD-032 |
| TC-T1-052 | Happy | toc-slug-existing-tests-compat | P0 | `# [Home Page](https://example.com)\n## **Important** \`Code\` Note\n## 日本語のセクション\n` を既定 `github` で抽出 | `home-page`, `important-code-note`, `日本語のセクション`（既存 `editor-assist.test.ts:165-177` 期待値と完全一致） | 既存 Outline / TOC / Link Navigation テスト互換 | §15.4, RK-044 |
| TC-T1-053 | Corner | toc-used-slugs-collision-fix | P0 | (1) `# Foo\n## Foo 1\n### Foo\n` (2) `# Foo\n## Foo\n### Foo 1\n#### Foo\n` (3) `# a\n# a-1\n# a\n# a\n` | (1) `['foo', 'foo-1', 'foo-2']`（**重複 `foo-1` 解消**）(2) `['foo', 'foo-1', 'foo-1-1', 'foo-2']`（全件一意）(3) `['a', 'a-1', 'a-2', 'a-3']`（全件一意） | 現行 `editor-assist.ts:364-370` の実在衝突バグ修正（単射性） | §15.4, §22, AD-032 |
| TC-T1-054 | Happy | toc-update-1pass-frontmatter-crlf | P0 | YAML フロントマター（`---\r\ntitle: X\r\n---\r\n\r\n`）＋フェンス内偽 `<!-- TOC -->`＋既存マルチライン `<!-- TOC -->...<!-- /TOC -->`（および単一行 `<!-- TOC --><!-- /TOC -->`）＋見出し列を `updateOrInsertTableOfContents` 処理 | フェンス内偽 TOC を触らず実 TOC ブロックのみ更新、YAML フロントマター・CRLF（`\r\n`）保持、2 回適用で同一文字列 | 1 パス化後の既存更新・境界完全互換 | §15.4, AD-032, AD-034 |
| TC-T1-055 | Boundary | toc-empty-body-with-frontmatter | P1 | `'---\ntitle: Empty\n---\n\n'` に `updateOrInsertTableOfContents` | フロントマター直後に `'<!-- TOC -->\n<!-- /TOC -->'` を挿入し、クラッシュ・余計な末尾破壊なし | 空本文境界 | §15.4 |
| TC-T1-056 | Structural | toc-package-json-manifest | P0 | `package.json` `contributes.configuration.properties` を検査 | `toc.minLevel`（既定 `1`, min `1`, max `6`）, `toc.maxLevel`（既定 `6`, min `1`, max `6`）, `toc.slugStyle`（既定 `'github'`, enum `['github','gitlab']`）が `scope: "resource"` で定義 | マニフェスト契約検証 | §15.4, §22 |
| TC-T1-057 | Corner | toc-slug-empty-after-clean | P1 | `# !!!\n## ???\n`（記号除去後に空文字となる見出し列） | 例外ゼロ、`usedSlugs` で重複回避（例: `''`, `'-1'` — 要実装統一、少なくとも全件一意かつ `#`/`)`/空白/制御文字非含有） | 空スラッグ衝突・クラッシュ防止 | §15.4, §22 |
| TC-T1-058 | Happy | outline-panel-integration-omit-and-slug | P1 | Outline パネル（§18）に `# A <!-- omit from toc -->\n## foo_bar\n## foo_bar\n` を渡す | Outline に全 3 件表示（`UD-003=A`）、スラッグは `a`, `foo_bar`, `foo_bar-1`（`usedSlugs` 共用） | Outline 統合・回帰防止 | §18, `UD-003=A` |

### E. #6 見出しレベル上げ下げ（Promote / Demote — `§15.5, §22, AD-033, UD-004=A, UD-005=A`）

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-059 | Happy | heading-shift-single-cursor | P0 | `'# T\n\n## Sub\n\nBody\n'` で `Sub` 行にカーソルを置き (1) `delta = -1` (Promote) (2) `delta = +1` (Demote) | (1) `'# Sub'`、`changed: true` (2) `'### Sub'`、`changed: true`。他行（`# T`, `Body`）不変 | カーソル行単一見出し操作 | §15.5, `UD-004=A`, AD-033 |
| TC-T1-060 | Happy | heading-shift-selection-non-cascade | P0 | `'# H1\n## H2a\n### H3child\n## H2b\n'` で `H1`〜`H2a` のみ選択し `delta = +1`（Demote） | `'## H1\n### H2a\n### H3child\n## H2b\n'`（範囲外の `H3child`, `H2b` は**非変更**） | `UD-004=A` 非カスケード・Diff 最小化 | §15.5, `UD-004=A` |
| TC-T1-061 | Boundary | heading-shift-clamp-and-noop | P0 | (1) `'# H1\n'` で Promote (`-1`) (2) `'###### H6\n'` で Demote (`+1`) (3) `'plain text\n'` で Promote/Demote (4) `'# H1\n## H2\n'` 全選択で Promote (`-1`) | (1)(2)(3) テキスト完全不変・`changed: false`（dirty 化・Undo 追加なし）(4) `'# H1\n# H2\n'`・`changed: true`（H1 は 1 にクランプ、H2 は 1 へ） | `[1, 6]` クランプ・境界 no-op | §15.5, §22, AD-033 |
| TC-T1-062 | Corner | heading-shift-frontmatter-and-fence-safe | P0 | YAML フロントマター（`# comment` 含む）＋ ```` ```python\n# py comment\n``` ```` ＋ `~~~~md\n## fence heading\n~~~~` ＋ 実 `## Real` を全選択して Promote / Demote | フロントマターと全コードフェンス内は **1 バイトも変更されない**。`## Real` のみ `# Real` / `### Real` | `stepCodeFenceState` 共用による非破壊保護 | §15.5, §22, AD-033 |
| TC-T1-063 | Corner | heading-shift-crlf-and-selection-offsets | P1 | `'## A\r\n\r\n### B\r\n'` を CRLF 維持で Demote / Promote | `\r\n` 改行が `\n` に化けず、返却カーソル/選択オフセットも新テキスト長内に収まり行対応を維持 | CRLF 文書の余計な Git diff 防止 | §15.5 |
| TC-T1-064 | Happy | heading-shift-inverse-property | P0 | `## H2`〜`###### H6` を Promote→Demote、`# H1`〜`##### H5` を Demote→Promote | 元の見出しレベルと完全一致 | 代数的逆元性 | §15.5, §22 |
| TC-T1-065 | Happy | heading-shift-shortcut-and-guards | P0 | Webview キーイベント: (1) `Alt+Shift+[`（`code: 'BracketLeft'`, `key: '“'` macOS Option 記号含む）(2) `Alt+Shift+]`（`code: 'BracketRight'`, `key: '’'`）(3) `Ctrl+Alt+Shift+[` (4) `event.repeat = true` (5) `isComposing = true` / `keyCode = 229` (6) Readonly / Preview (7) `#find-widget` / `#link-input-bar` / `#image-popover` / `#outline-panel` 入力欄フォーカス中 | (1) Promote＋`preventDefault()` (2) Demote＋`preventDefault()` (3)〜(7) すべて無視（発火しない） | `Alt+Shift+[/]` 非競合契約・IME/RO/ポップオーバー保護 | §15.5, AD-033 |
| TC-T1-066 | Structural | heading-shift-no-global-keybinding | P0 | `package.json` の `contributes.keybindings` を検査 | `Alt+Shift+[` / `Alt+Shift+]` や Promote/Demote グローバルキーバインドが**追加されていない** | §2 / §15 方針（Cursor/VS Code 競合回避） | §15.5, AD-033 |
| TC-T1-067 | Happy | heading-shift-visual-single-undo | P1 | Visual モードで複数見出し選択中に Demote / Promote 実行 → `Undo` 1 回 | 1 トランザクション＝1 Undo 記録ポイントで変更前レベルへ完全復元 | 単一正本 Undo/Redo（AD-022）連動 | §1, §15.5 |
| TC-T1-068 | Structural | tier1-no-section-auto-numbering | P1 | `package.json` の `contributes.commands` / `configuration.properties` を検査 | セクション自動採番（`1.` / `1.1.`）関連のコマンド・設定が**非存在** | `UD-005=A` スコープ外維持 | §15.5, §22, `UD-005=A` |

### F. Property-Based Testing（PBT ハーネス是正・過去バグ `Missing`/`Partial` 網羅・Tier 1 不変条件）

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-069 | Structural | pbt-harness-stateful-reset | P0 | `properties.test.ts:521-541` の stateful `MarkdownDocument` PBT（100 runs × 最大 35 ops: `rawValid`, `rawInvalid`, `updateDoc`, `undo`, `redo`, `save`）。各 run 先頭で `MarkdownDocument` とモデル状態を完全初期化 | 各 run が独立初期状態（`# Initial\n`, `isDirty: false`, `undoDepth: 0`, `isRawParseFailed: false`）から開始し、全 run で `undoDepth ∈ [0, MAX_UNDO_HISTORY]`, `isDirty`, `isRawParseFailed`, `markdownText === modelHistory[modelIdx]` が成立。同一 seed 2 回実行で完全再現 | `properties.test.ts` の状態リーク是正（RK-046） | §22, AD-034, RK-046 |
| TC-T1-070 | Structural | pbt-harness-number-shrink | P1 | `src/test/helpers/pbt.ts` に数値シュリンク候補（`0`, 絶対値半減, ±1）を追加し、故意に `n >= 42` で失敗するプロパティを検証 | 反例が最小境界 `42`（または `min` 側境界）へ決定的にシュリンクされ、seed 表示付きで再現可能 | 反例デバッグ効率改善（AD-034） | §22, AD-034, RK-046 |
| TC-T1-071 | Stress | pbt-gap-sanitize-deep-nest | P1 | `sanitize.ts`: 深さ `101..300` の入れ子 `<scr<scr...<script>ipt>...>` ランダム生成（50 runs） | `<script\b` 非残存、冪等、`sanitizeHtml(out) === out`、線形時間（例: 1 run `< 50ms`・スタック溢れなし） | `sanitize.ts` Partial ギャップ（深さ >100）解消 | §9, §22 |
| TC-T1-072 | Stress | pbt-gap-table-formatter-scale | P1 | `table-formatter.ts`: 1,500〜3,000 個ユニーク backtick ランを含む `splitRowCells`、および 500〜1,500 行×4 列 ragged 行列の `padMatrixColumns` | 線形時間終了（`< 250ms`）・`Math.max` spread スタック溢れなし・均一列長 `>= minCols` | `table-formatter.ts` Partial ギャップ解消 | §3, §22 |
| TC-T1-073 | Corner | pbt-gap-serializer-del-and-clean-src | P0 | `markdown-serializer.ts`: (1) 隣接 `<del>a</del><del>b</del>` / `~~a~~~~b~~` / ランダム複合 mark（`<b>`, `<i>`, `<del>`, `<s>`, `<code>`）HTML 列 (2) ランダム Webview URI（`originalSrc` 有無混在）の `cleanImageSrc` | (1) 2 回往復収束 `s2 === s1`・クラッシュなし・`<del>`/`<s>` 非残存（`~~` 正規化）(2) 非 Webview `originalSrc` 保持、欠落時は `vscode-webview://`・`vscode-resource`・OS 絶対パス・`..` 非漏洩 | `markdown-serializer.ts` Partial ギャップ＋`cleanImageSrc` 回帰 | §8, §22, RK-042 |
| TC-T1-074 | Corner | pbt-gap-export-symlink-helper | P0 | `export-document.ts` 共用 `resolveRealPathWithinRoot` + `hasAllowedDisplayImageExtension(realFull)` + `localBin` `isFile` 判定（一時ディレクトリ上に正常ファイル・サブディレクトリ・外部 symlink・拡張子偽装 symlink を生成） | 受理パスは常に `realBase` の真の子孫・通常ファイル・許可拡張子。ディレクトリを `localBin` 実行候補として受理しない | `export-document.ts` Missing ギャップ解消 | §9, §13, §22, AD-031 |
| TC-T1-075 | Corner | pbt-gap-provider-guards | P0 | `markdown-editor-provider.ts` 関連純粋契約: (1) `resolveRelativeLinkTarget` ランダム相対パス＋`file`/`vscode-remote`/`untitled` (2) `shouldAcceptWebviewUpdate` ランダム `(mode, epoch, minEpoch)` (3) `setTablePipeAlignment` RO ガード (4) fallback `MarkdownDocument` の `save()` | (1) `untitled` は `null`、他はスキーム/authority 保全 (2) Preview または古い `epoch < minEpoch` は拒否 (3) RO 時は状態不変 (4) fallback `save()` は常に拒否（throw） | `markdown-editor-provider.ts` Missing ギャップ解消 | §1, §4, §19, §22 |
| TC-T1-076 | Corner | pbt-gap-image-path-and-rewrite | P0 | `image-numbering.ts` & `image-uri-rewrite.ts`: 敵対的トークン列（`..`, `%2e%2e`, `%252e%252e`, `\`, `/`, `//`, `C:`, `.git`, `CON`, `.png`, `\0`, `a.`, `a `, 許可/非許可拡張子）とスキーム（`file:`, `vscode-remote:`, `untitled:`）の組合せ（300 runs） | `isSafeImagePath` が受理したものは必ず `allowedRoot` 真の子孫・非ドット・非 `.git`・非予約名・許可拡張子。`rewriteImageSrcForDisplay` は拒否入力を rewrite せず、受理入力ではスキーム/authority 保全、`untitled:` は常に未変換 | `image-numbering`/`image-uri-rewrite` Missing ギャップ解消 | §7, §9, §22, AD-030 |
| TC-T1-077 | Corner | pbt-gap-preview-typography-quotes | P1 | `preview-typography.ts`: ランダム英数字を含む均衡クォート（`"A's Font"`, `'B Font'`）および未閉クォート（`"A's Font`, `'B Font`） | 均衡クォートは受理保持、未閉クォートは `DEFAULT_PREVIEW_FONT_FAMILY` へフォールバック | `preview-typography.ts` Partial ギャップ解消 | §1, §9, §22 |
| TC-T1-078 | Structural | pbt-gap-table-convert-ragged | P1 | `table-convert.ts`: ランダム行数・不揃い列長（ragged）表 × `colIdx` × `align` (`left`/`center`/`right`/`null`) の `setColumnAlignment` | クラッシュなし、同一 align 再適用でトグル解除（`null`）、他列の `textAlign` 非破壊 | `table-convert.ts` Partial ギャップ解消 | §3, §22 |
| TC-T1-079 | Structural | pbt-gap-editor-assist-suite | P0 | `editor-assist.ts` 既存関数群（`toggleFormatting` incl. `**bold**` 内 `*` トグル、`handleListAutoContinue`, `handleListIndent`, `toggleTaskList`, `handleSmartUrlPaste`, `findLineStartOffset`, `isOffsetInsideCodeFence`）へランダム入力（120 runs 各） | 例外なし、返却カーソル/選択範囲は `[0, updatedText.length]` 内、`findLineStartOffset` は `[0, text.length]` かつ行頭、`**bold**` 内 `*` トグルで太字破壊なし | `editor-assist.ts` Missing（0 件→網羅化）ギャップ解消 | §15, §22 |
| TC-T1-080 | Structural | pbt-gap-csv-crlf-ragged | P1 | `csv-converter.ts`: カンマ・ダブルクォート・セル内改行・CRLF `\r\n`・不揃い列数（ragged）行を含むランダム表 | `csvToMarkdownTable` → `markdownTableToCsv` で例外なし、矩形列数維持・セル内特殊文字の適切なエスケープ保全・先頭タブコードは `isSmartPasteTsv === false` | `csv-converter.ts` Partial ギャップ解消 | §3, §16, §22 |
| TC-T1-081 | Structural | pbt-gap-backlog-tab-indent | P1 | `backlog-converter.ts`: タブインデント混在リスト（`- a\n\t- b\n\t\t- c`）のランダム深さ（`0..4`） | `markdownToBacklog` で `- a\n-- b\n--- c` に正しく変換され、往復で階層構造を保持 | `backlog-converter.ts` Partial ギャップ解消 | §16, §22 |
| TC-T1-082 | Happy | pbt-gap-document-stats-fullwidth | P1 | `document-stats.ts`: 全角英数文字列（`ＡＢＣ１２３` 等）および ASCII/CJK/空白混在文字列 | 連続全角英数トークンが 1 語としてカウントされる（`countDocumentStats('ＡＢＣ１２３').wordCount === 1`）、`charCount >= 0`・`lineCount >= 1`・ゼロ長入力クラッシュなし | `document-stats.ts` Partial ギャップ解消 | §17, §22 |
| TC-T1-083 | Happy | pbt-gap-is-marp-inline-comment | P1 | `is-marp-document.ts`: ランダム前置き/行末コメント付き `marp: true # <comment>`（正例） vs `# marp: true`（負例） | 行末コメント付き正例は `true`、行頭コメント化負例（区切り線なし）は `false` | `is-marp-document.ts` Partial ギャップ解消 | §6, §22 |
| TC-T1-084 | Structural | pbt-gap-yaml-frontmatter-crlf | P1 | `yaml-frontmatter.ts`: 空本文 `""`・CRLF `\r\n`・末尾空行 `\n\n\n` のランダム組合せ | `splitYamlFrontmatter` → `joinYamlFrontmatter` で `frontmatterBody` 完全一致・改行コード保持・情報損失なし | `yaml-frontmatter.ts` Partial ギャップ解消 | §1, §22 |
| TC-T1-085 | Corner | pbt-gap-editor-mode-and-mermaid | P1 | `editor-mode.ts` `resolveConfiguredEditorMode`（ランダム文字列/非文字列/空白/大小文字）および `mermaid-theme.ts` `buildMermaidRenderSource`（ランダム CRLF/CR/LF ソース） | `resolveConfiguredEditorMode` は常に `'preview' \| 'markdown' \| 'raw'` を返し未知入力は `'markdown'`。`buildMermaidRenderSource` 出力は `\r` を残さず決定的に正規化 | `editor-mode.ts` / `mermaid-theme.ts` Missing ギャップ解消 | §1, §5, §22 |
| TC-T1-086 | Corner | pbt-gap-plantuml-find-pure-bounds | P1 | （純粋化可能範囲）`plantuml-renderer.ts` マルチバイト UTF-8 チャンク分割・LRU 上限維持（上限超過で最古破棄・サイズ `<= max`）、`find-widget` 相当置換ロジックの空/重複/正規表現メタ文字入力（O(M+N) 終了） | 文字化けなし・LRU 容量上限不変・`replaceAll` 相当で無限ループ/O(N^2) なし（UI 層は統合/JSDOM 維持） | `plantuml-renderer.ts` / `find-widget.ts` Missing ギャップ解消 | §11, §12, §22 |
| TC-T1-087 | Structural | pbt-t1-format-cartesian-roundtrip | P0 | #8 `bullet` (3) × `emphasis` (2) × `strong` (2) × `rule` (3) × `listItemIndent` (3) × `tablePipeAlignment` (2) の **全 216 組合せ** × ランダムリッチ GFM 文書（太字・斜体・箇条書き・タスクリスト・水平線・表含む） | 全 216 組合せで `s1 = serialize(parse(md), opts)`, `s2 = serialize(parse(s1), opts)` に対し **`s2 === s1`**（2 回往復収束）、同一入力決定性、AST 意味保全 | #8 全オプション組合せ反例探索（AD-029） | §8, §22 |
| TC-T1-088 | Corner | pbt-t1-format-hostile-and-cache | P0 | 敵対的 JSON 値生成（任意型・プロトタイプキー・制御文字・巨大文字）を `resolveSerializeOptions` へ 300 runs、およびランダム 2 つの異なる `SerializeOptions` ペアでキャッシュキー比較 | `resolveSerializeOptions` 例外ゼロ・閉包保証。任意の `opts1 !== opts2`（正規化後）に対しキャッシュキーも必ず異なる（単射性） | #8 設定フォールバック全域性とキャッシュ単射性 | §8, §22, RK-045 |
| TC-T1-089 | Stress | pbt-t1-template-rename-fuzz | P0 | ランダムメタ文字（`$.+([*?\^|{}]`）・Unicode・空白・パス区切り・予約名を含むテンプレートと `${name}` / リネーム文字列、および既存ファイルリスト（300 runs） | 例外なし、生成ベース名は単一セグメント・`<= 120` UTF-16 文字・末尾拡張子不変、`getNextImageSequence` は全既存マッチ連番より厳密に大きい（`next > n`） | #4 テンプレート/リネーム安全性と連番単調性 | §7, §9, §22 |
| TC-T1-090 | Structural | pbt-t1-custom-folder-roundtrip | P0 | カスタムフォルダ（空白・日本語・多階層 `assets/技術 図/`・`../../shared/`、`allowedRoot` 内）でのランダム画像ノード列に対し、`rewriteImageSrcForDisplay` → `serializeMarkdown`（`originalSrc` 付き）を実行 | 表示 URI は `asWebviewUri` 済み、シリアライズ結果は元のドキュメント相対パスと厳密一致（`vscode-webview://`・絶対パス非漏洩） | #4 表示⇔保存往復の相対パス保全 | §7, §8, §22 |
| TC-T1-091 | Structural | pbt-t1-toc-slug-uniqueness | P0 | ランダム見出し列（重複、`'Foo'`/`'Foo 1'` 混在、CJK、記号、`foo_bar`、空化見出し `'!!!'`）× `slugStyle ∈ {'github', 'gitlab'}`（300 runs） | `new Set(slugs).size === slugs.length`（**全件重複ゼロ**）、各スラッグに空白/`#`/`)`/制御文字なし、識別子内 `_` 保持 | #6 `usedSlugs` 単射性と禁止文字ゼロ | §15.4, §18, §22 |
| TC-T1-092 | Structural | pbt-t1-toc-idempotency-and-omit | P0 | ランダム文書（YAML frontmatter・CRLF/LF・コードフェンス内偽 TOC/偽見出し/偽 omit・実 `omit from toc`/`omit in toc`）× ランダム `minLevel`/`maxLevel`（範囲外/逆転含む）× `slugStyle`（200 runs） | (1) `update(update(doc, opts), opts) === update(doc, opts)`（冪等）(2) 出力インデント段数 `>= 0` (3) `extractOutlineHeadings(doc)` 既定件数 >= TOC 件数（`UD-003=A`） | #6 TOC 冪等性・`omit` 隔離・クランプ閉包 | §15.4, §18, §22 |
| TC-T1-093 | Structural | pbt-t1-heading-shift-invariants | P0 | ランダム文書（frontmatter・複数種コードフェンス・H1〜H6・本文混在・CRLF/LF）× ランダム `(startOffset, endOffset)` × `delta ∈ {-1, 1}`（300 runs） | (1) 結果レベル `∈ [1, 6]` (2) frontmatter とコードフェンス内容がバイト不変 (3) 全対象が境界または対象なしなら `changed === false` かつ不変 (4) 単一/選択見出し `h ∈ [2, 6]` で `demote(promote(h)) === h`、`h ∈ [1, 5]` で `promote(demote(h)) === h` | #6 見出し上げ下げ代数・安全不変条件 | §15.5, §22, AD-033 |
| TC-T1-094 | Structural | pbt-t1-code-fence-state-closure | P1 | `stepCodeFenceState`: ランダムな `` ` `` / `~` 長 `1..8`・先行空白・info string・本文行シーケンス（200 runs） | 状態遷移は常に `null` または `{ char: '`' \| '~', len >= 3 }` の閉集合、異なるフェンス文字や短い閉じフェンスでは閉じない、線形時間終了 O(N) | 全走査系ヘルパーの基盤不変条件 | §15, §22 |

### G. マイクロベンチマーク計測ケース（P2 `@slow` / 手動 Node 実行 — `§22, AD-034, RK-043`）

> 実行方法: コンパイル済み `out/` を Node で直接実行（CI 必須ゲート外、`process.hrtime.bigint()` + `process.memoryUsage().heapUsed`、各条件ウォームアップ 5 回破棄後に本計測 30 回、**5 KB / 100 KB / 500 KB** コーパスの **p50 / p95 ms** と `heapUsed` 差分を記録）。**未計測の「100 倍高速化」等の虚偽主張は禁止**し、変更前後比較の実測値のみを報告する。

| ID | Category | Domain Tag | Priority | Input | Expected | Rationale | Spec Ref |
|---|---|---|---|---|---|---|---|
| TC-T1-095 | Stress | bench-parse-serialize | P2 | `5 KB` / `100 KB` / `500 KB` Markdown（大表・GFM 混在）に対する `parseMarkdown` + `serializeMarkdown`（`aligned` / `compact`） | 変更前後の p50/p95 ms および `heapUsed` 差分（`tableContentFingerprint` プロファイル含む）を実測記録。クラッシュ・メモリ異常増なし | シリアライザ実測ベースラインと `tableContentFingerprint` 評価 | §22, AD-034 |
| TC-T1-096 | Stress | bench-toc-1pass | P2 | `5 KB` / `100 KB` / `500 KB`（`500` 見出し＋コードフェンス混在）に対する `extractOutlineHeadings` + `updateOrInsertTableOfContents` | 変更前後（2 パス → 1 パス O(N)）の p50/p95 ms・`heapUsed` 差分を実測記録（線形スケール確認、虚偽倍率主張なし） | TOC 1 パス化の実測効果検証 | §15.4, §22, AD-034 |
| TC-T1-097 | Stress | bench-rewrite-images-0-vs-100 | P2 | `5 KB` / `100 KB` / `500 KB` の TipTap `docJson`（**画像 0 件** vs **画像 100 件**）に対する `rewriteImageUrisInDocJson` | 0 件文書での `docJson.includes('"image"')` 高速スキップ有無および 100 件文書での p50/p95 ms・`heapUsed` 差分を実測記録（単体処理短縮のみ正直に報告） | 画像なしホットパス最適化の実測検証 | §7, §22, AD-034 |
| TC-T1-098 | Stress | bench-is-safe-image-path-10k | P2 | `isSafeImagePath` **10,000 回**（正常 `img/`・カスタム `assets/`・`../../shared/`・traversal・二重エンコード・`.git`・予約名・末尾 `.` 混在） | 10,000 回合計および 1 回あたり換算の p50/p95 ms・`heapUsed` 差分を実測記録。ReDoS・急激な劣化なし | 一般化後 `isSafeImagePath` のホットパス性能確認 | §9, §22, AD-034 |
| TC-T1-099 | Stress | bench-realpath-root-hoist | P1 | 画像 100 枚を含む Markdown の HTML エクスポート（`convertMarkdownToStandaloneHtml`）および表示投影（`file:`）で `fs.realpathSync` 呼び出しをスパイ計測 | `allowedRoot`（`baseDir`）の `realpath` 取得がスコープあたり **1 回のみ**にホイストされている（画像数 N に比例する N 回の冗長 root `realpath` が起きない） | ネットワークマウント上の I/O ストーム防止（RK-043） | §7, §9, §22, AD-031 |

### Category Coverage

| Category | Covered | N/A Reason |
|---|---|---|
| Happy Path | `TC-T1-001`〜`005`, `008`, `010`, `013`, `017`, `019`, `021`, `022`, `026`, `028`, `029`, `032`, `033`, `045`, `047`, `049`〜`052`, `054`, `058`, `059`, `060`, `064`, `065`, `067`, `082`, `083` | — |
| Boundary | `TC-T1-006`(type), `016`, `018`, `045`, `046`, `055`, `061` | — |
| Structural | `TC-T1-007`, `011`, `027`, `041`, `043`, `056`, `066`, `068`, `069`, `070`, `078`, `079`, `080`, `081`, `084`, `087`, `090`〜`094` | — |
| Corner | `TC-T1-006`, `009`, `012`, `014`, `015`, `023`〜`025`, `030`, `031`, `034`〜`040`, `042`, `044`, `048`, `053`, `057`, `062`, `063`, `073`〜`077`, `085`, `086`, `088` | — |
| Stress | `TC-T1-020`, `071`, `072`, `089`, `095`〜`099` | — |

### Complexity Notes

- 全純粋検証・正規化ヘルパーは入力上限（`renameInput ≤ 120`, `seq width ∈ [1, 8]`, `level ∈ [1, 6]`）または文書長 $N$ に対する線形 $O(N)$ / 定数 $O(1)$ で終了し、再帰深度爆発・ReDoS・`Math.max` spread スタック溢れを排除する。
- P2 ベンチマーク（`TC-T1-095`〜`098`）は CI の実行時間変動に依存させず、手動 / nightly スクリプトとして絶対閾値ではなく**変更前後 p50/p95 ms 比較**を記録する。`TC-T1-020`, `TC-T1-071`, `TC-T1-072` は回帰検出のため通常 CI でも緩い安全上限（`< 250ms` 等）で実行する。

---

## 実行方針

| 優先度 | CI | 想定ファイル / コマンド | 備考 |
|---|---|---|---|
| **P0, P1** | 通常 PR で実行 | `npm run test:unit`（`src/test/unit-entry.ts` に新規 suite を追加） | `tier1-format-options.test.ts`, `tier1-image-storage.test.ts`, `tier1-image-security.test.ts`, `tier1-toc-and-headings.test.ts`, `properties.test.ts`（`TC-T1-069`〜`094`）, `TC-T1-099` |
| **P1（統合）** | 統合テスト時 | `npm run test:integration`（`@vscode/test-electron`） | 実 VS Code `onDidChangeConfiguration` / `showInputBox` / Custom Editor `imageInserted` 等でユニット mock 補完が必要な項目のみ最小追加 |
| **P2（`@slow` / ベンチマーク）** | CI スキップ・手動 / nightly 実行 | `npm run compile && node out/test/bench/tier1-microbench.js`（または `src/test/bench/` 専用 runner） | `TC-T1-095`〜`098`（5 KB / 100 KB / 500 KB p50/p95 ms + `heapUsed`）。実行ログは PR または作業ノートに実測値のまま添付 |

---

## Trace Results

> 実行検証日: `2027-01-01`（`npm run test:unit`: **787 passing (16s)** / `npm run typecheck`: **pass** / `npm run lint`: **pass**）。レビュー指摘 6 件の回帰ユニットテストを `src/test/suite/unit/tier1-enhancements.test.ts` へ追記済み。

### TC-T1-003 (P0): `format.strong: '__'` の `mdast-util-to-markdown` 変換

| Step | State / Action | Value |
|---|---|---|
| Input | `markdown = '*em* and **bold**\n'`, config `{ emphasis: '_', strong: '__' }` | 生設定値 `strong = '__'` |
| 1 | `resolveSerializeOptions(raw)` | `{ ..., emphasis: '_', strong: '__' }`（許可リスト通過） |
| 2 | `toMarkdown` オプション変換 | `emphasis: '_'`, `strong: '_'`（`'__'` → `'_'`） |
| Output | `serializeMarkdown(doc, opts)` | `'_em_ and __bold__\n'` |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-007 (P0): `_lastSerializedCache` フルオプションキー単射性

| Step | State / Action | Value |
|---|---|---|
| Input | 同一 `doc`（`- a\n`）, `opts1 = { bullet: '-', ... }`, `opts2 = { bullet: '*', ... }` | `doc1 === doc2` |
| 1 | `getSerializedForDoc(doc, opts1)` | キー `'aligned\|-\|*\|**\|-\|one'` ミス → `'- a\n'` 保存 |
| 2 | `getSerializedForDoc(doc, opts2)` | キー `'aligned\|*\|*\|**\|-\|one'` 不一致 → 再シリアライズ |
| Output | 戻り値 | `'* a\n'`（stale `'- a\n'` 非返却） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-017 & TC-T1-019 (P0): テンプレート `${timestamp}` ピン留め & 非上書き `-2`/`-3`

| Step | State / Action | Value |
|---|---|---|
| Input 1 | `template = '${docname}-${timestamp}-${name}'`, `doc = 'spec.md'`, `name = 'hero.JPG'`, `mime = 'image/png'`, clock `2027-01-05T09:04:07` | 展開ベース名 `'spec-20270105-090407-hero'` |
| Output 1 | MIME 確定拡張子付与 | `'spec-20270105-090407-hero.png'` |
| Input 2 | `template = '${docname}-diagram'`, 既存 `['spec-diagram.png', 'spec-diagram-2.png', symlink 'spec-diagram-3.png']` | 衝突検知ループ `n = 2, 3, 4` |
| Output 2 | 未使用名選択 | `'spec-diagram-4.png'`（既存・symlink 非上書き） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-026 (P0): `UD-002=A` ドキュメント相対リンク固定

| Step | State / Action | Value |
|---|---|---|
| Input | `ws = /ws`, `md = /ws/docs/guide/page.md`, `saveDirectory = '${workspaceFolder}/assets/img'`, `file = 'diagram-01.png'` | 絶対/論理保存先 `/ws/assets/img/diagram-01.png` |
| 1 | `path.posix.relative('/ws/docs/guide', '/ws/assets/img/diagram-01.png')` | `'../../assets/img/diagram-01.png'` |
| Output | `imageInserted.relativePath` / Markdown リンク | `'../../assets/img/diagram-01.png'`（`/assets/...` 非出力） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-030 (P0): `cleanImageSrc` フォールバック非絶対保証

| Step | State / Action | Value |
|---|---|---|
| Input | `originalSrc = null`, `src = 'vscode-webview://abc/Users/alice/secret/a.png'` | `WEBVIEW_IMG_ORIGIN_RE.test(src) === true` |
| 1 | `imgMatch`（`img/`） | マッチなし |
| 2 | `urlMatch` 候補 `'Users/alice/secret/a.png'` | 安全なドキュメント相対画像パスと断定不可（OS 絶対経路漏洩リスク） |
| Output | `cleanImageSrc` 戻り値 | `''`（Webview URI・絶対パス非漏洩） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-034 & TC-T1-039 (P0): 二重エンコード `..` 拒否 & `file:` symlink 書込拒否

| Step | State / Action | Value |
|---|---|---|
| Input 1 | `isSafeImagePath(uri, 'assets/%252e%252e/%252e%252e/secret.png', { allowedRootPath: '/ws', docDirPath: '/ws/docs' })`（＋多段 0〜12 層・6x `%25`・二重エンコード `.git` 回帰） | 全層・`.git` 拒否、範囲内 `../assets/%2520ok.png` は受理 |
| Output 1 | 戻り値 | `false`（正常 `../assets/%2520ok.png` のみ `true`） |
| Input 2 | `saveDirectory = 'link-out/nested'`, `wsRoot/link-out -> /tmp/outside` | 最寄り既存親 `wsRoot/link-out` を `fs.promises.realpath` |
| 1 | `realParent = '/tmp/outside'`, `realRoot = '/tmp/.../wsRoot'` | `isPathWithinRoot(realParent, realRoot) === false` |
| Output 2 | 保存処理 | 中断（`createDirectory`/`writeFile` 0 回＋エラー通知＋Output） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-047 & TC-T1-049 & TC-T1-053 (P0): `omit from toc` 限定適用 & `usedSlugs` 単射性

| Step | State / Action | Value |
|---|---|---|
| Input | `# Foo <!-- omit from toc -->\n## Foo\n### Foo 1\n#### Foo\n` | 4 見出し |
| 1 | `extractOutlineHeadings(md)`（`respectOmitComment: false` 既定） | `['foo', 'foo-1', 'foo-1-1', 'foo-2']` — **全 4 件保持・重複ゼロ** |
| 2 | `generateTableOfContents(md)`（`respectOmitComment: true`） | `# Foo` 除外後 3 件: `['foo', 'foo-1', 'foo-2']` — **重複ゼロ** |
| 3 | `export-document.ts:209` H1 抽出 | `Foo`（`respectOmitComment: false` のため `<title>Foo</title>` 維持） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### TC-T1-060 & TC-T1-061 & TC-T1-062 (P0): `shiftHeadingLevels` 非カスケード・クランプ・フェンス保護

| Step | State / Action | Value |
|---|---|---|
| Input | `'---\n# yaml\n---\n# H1\n## H2\n### H3\n```py\n# c\n```\n'`, 選択範囲 = `H1`〜`H2`, `delta = +1` | frontmatter / `H3` / fence 外をマスク |
| 1 | `H1` → `H2`, `H2` → `H3` | `H3` 非変更（`UD-004=A`）、`# yaml` / `# c` 非変更 |
| Output | 更新テキスト | `'---\n# yaml\n---\n## H1\n### H2\n### H3\n```py\n# c\n```\n'`（`changed: true`） |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`; 回帰: `('# H1\n## H2', 4, 10, 1)` の `# H1` 非変更および `('# Title', 0, 0, 1)` のカーソル col 0 維持も Pass)

---

### TC-T1-069 (P0): `properties.test.ts:521-541` stateful run リセット

| Step | State / Action | Value |
|---|---|---|
| Input | Run `i = 0` が `rawInvalid` で終了 | 従来は Run `i = 1` に `isRawParseFailed = true` と履歴が残存 |
| 1 | 修正後: 各 run 先頭で `MarkdownDocument`・`modelHistory`・`modelIdx`・`modelSavedText`・`modelRawFailed` を再初期化 | 初期状態 `isDirty: false`, `undoDepth: 0`, `isRawParseFailed: false` |
| Output | 全 100 runs | 独立実行・同一 seed 完全再現 |

**Result:** ✅ Pass (`2027-01-01`, `npm run test:unit`)

---

### Summary

| ID | Priority | Result | Notes |
|---|---|---|---|
| TC-T1-001〜012 | P0/P1 | ✅ Pass (`2027-01-01`) | #8 設定・キャッシュ・非 dirty・manifest |
| TC-T1-013〜031 | P0/P1 | ✅ Pass (`2027-01-01`) | #4 テンプレート（`${timestamp}`=`YYYYMMDD-HHmmss`）・リネーム・`UD-001/002`・`displaySrc`・`cleanImageSrc`。回帰追加: `TC-T1-020`（`'my photo-${seq}'`→`my-photo-0001.png`/`nextSeq===2`、`${docname}${name}-${seq}` 高速非マッチ）・`TC-T1-024`（`.env`/`.git`/dotfiles/先頭末尾空白拒否） |
| TC-T1-032〜044 | P0/P1 | ✅ Pass (`2027-01-01`) | #4 `isSafeImagePath`・symlink・`file:`/`vscode-remote:`/`untitled:`・CSP。回帰追加: `TC-T1-034`（多段 `%25` `..`・二重エンコード `.git` 拒否、`../assets/%2520ok.png` 範囲内許可）・`TC-T1-040`（`image-uri-rewrite.ts` `file:` 表示投影の symlink/dangling/missing-leaf/拡張子拒否と `export-document.ts` 連携、`path-security.ts` `win32` 大文字小文字非依存比較） |
| TC-T1-045〜058 | P0/P1 | ✅ Pass (`2027-01-01`) | #6 TOC 範囲・`omit`（`UD-003`）・`_` 保持・`usedSlugs`・1 パス・manifest |
| TC-T1-059〜068 | P0/P1 | ✅ Pass (`2027-01-01`) | #6 `shiftHeadingLevels`（`UD-004`）・`Alt+Shift+[/]`・`UD-005`。回帰追加: `TC-T1-061`（境界非重複行・折りたたみカーソル col 0 維持） |
| TC-T1-069〜094 | P0/P1 | ✅ Pass (`2027-01-01`) | PBT ハーネス是正・過去バグ §3 全行・Tier 1 不変条件（`npm run test:unit` 787 passing） |
| TC-T1-095〜098 | P2 | 📊 Recorded (`2027-01-01`) | 手動 P2 マイクロベンチ結果を `temporary/bench-after.json` に記録（Node `v26.15.1` / `darwin` `arm64`, warmup 5 / runs 30）。`parseAndSerialize` 500 KB aligned p50 `501.5829` ms / p95 `549.0543` ms、`toc500Headings` 500 KB p50 `0.8303` ms / p95 `0.9464` ms、`rewriteImageUrisInDocJson` 500 KB (0 / 100 imgs) p50 `0.2195` / `1.4014` ms、`isSafeImagePath10k` p50 `1.837` ms / p95 `2.0957` ms |
| TC-T1-099 | P1 | ✅ Pass (`2027-01-01`) | `convertMarkdownToStandaloneHtml` に加え `rewriteImageUrisInDocJson`・`rewriteImageUrisInHtml` での `fs.realpathSync(root)` 1 回ホイスト回帰テストを Pass |

---

## Self-Check Report

### A. Input & Constraints
- [x] **最小値 / 空の入力:** 空文字 `""`、空配列 `[]`、見出し 0 件（`TC-T1-046`）、空本文＋frontmatter（`TC-T1-055`）、空 `saveDirectory`/`fileNameTemplate`/`renameInput`（`TC-T1-015`, `TC-T1-024`, `TC-T1-031`）を定義
- [x] **最大値 / オーバーフロー:** `renameInput` 120/121 UTF-16 文字（`TC-T1-024`）、`${seq:N}` `N=1..8`/`9`/`999` および桁溢れ `12345`（`TC-T1-018`）、500 KB コーパス（`TC-T1-095`〜`097`）、`padMatrixColumns` 大行数 `Math.max` spread（`TC-T1-072`）を定義
- [x] **符号・型:** 負数（`seq:-3`, `minLevel:-5`）、非整数（`2.7`）、`NaN`/`±Infinity`、非文字列、`__proto__`、制御文字/NUL（`TC-T1-006`, `TC-T1-015`, `TC-T1-018`, `TC-T1-035`, `TC-T1-045`, `TC-T1-088`）を定義

### B. Structural Patterns
- [x] **全要素同一 / 偏り:** 全重複見出し・`# Foo` / `# Foo 1` / `# Foo`・全記号空化見出し（`TC-T1-053`, `TC-T1-057`, `TC-T1-091`）、ragged 表（`TC-T1-078`, `TC-T1-080`）、同一オプション vs 1 項目変更キャッシュ比較（`TC-T1-007`）
- [x] **順序・ソート:** `minLevel > maxLevel` 逆転（`TC-T1-045`）、216 通りオプション直積（`TC-T1-087`）、ランダム操作列（`TC-T1-069`）
- [x] **非連結・サイクル:** symlink 循環/外部脱出（`TC-T1-039`, `TC-T1-040`）、未閉じ/入れ子コードフェンス（`TC-T1-048`, `TC-T1-062`, `TC-T1-094`）

### C. Corner & Failure
- [x] **解が存在しない場合:** フィルタ後見出し 0 件（`TC-T1-046`）、シフト対象見出しなし/全境界 no-op（`TC-T1-061`）、`untitled:` 画像解決不可（`TC-T1-042`）、`cleanImageSrc` 復元不能時 `''`（`TC-T1-030`）、キャンセル時サイレント中断（`TC-T1-023`）
- [x] **先頭・末尾のアクセス:** パス先頭/末尾 `/`・`.`・空白（`TC-T1-033`, `TC-T1-038`）、H1 promote / H6 demote 境界（`TC-T1-061`）、先頭/末尾 `-` トリム（`TC-T1-051`）、フロントマター直後/先頭 TOC 挿入（`TC-T1-054`, `TC-T1-055`）、行末 vs 直前非空行 `omit`（`TC-T1-047`）

### D. Complexity & Resources
- [x] **時間計算量:** ReDoS 回避（`TC-T1-020`）、深さ >100 `<script>`（`TC-T1-071`）、数千 backtick ラン（`TC-T1-072`）、1 パス TOC（`TC-T1-096`）、`docJson.includes('"image"')` 高速スキップ（`TC-T1-097`）、`isSafeImagePath` 10,000 回（`TC-T1-098`）、`realpath(allowedRoot)` ホイスト（`TC-T1-099`）
- [x] **スタック深度:** 深さ 101〜300 `<script>`（`TC-T1-071`）、大行数 `padMatrixColumns` 非 spread 溢れ（`TC-T1-072`）

### E. API / Worker（該当時のみ）
- [x] **N/A（ローカル VS Code 拡張）:** HTTP ステータス・REST 認証・KV 外部依存なし。代替として VS Code スキーム境界（`file:`/`vscode-remote:`/`untitled:`）、untrusted workspace 設定サニタイズ、CSP/`localResourceRoots`、リネーム `showInputBox` キャンセル・`OutputChannel` 非漏洩（`TC-T1-032`〜`044`）を網羅

### Uncovered / Spec Gaps
- **✅ `systemspec.md` §7 の `${timestamp}` 表記同期:** `YYYYMMDD-HHmmss` 単一表記に統一済み（`TC-T1-017`）。
- ⚠️ **`omit from toc` の空行挟み解釈:** 「直前の非空行」として定義（`TC-T1-047`）。実装時に別解釈（直前隣接行のみ）へ揺れないよう確認のこと。
- ⚠️ **`TC-T1-086`（`plantuml-renderer.ts` / `media/find-widget.ts`）:** 現行実装で純粋関数として切り出されていない箇所は、不要な本番リファクタを伴う場合はスキップして既存統合/JSDOM テストで担保する。
- **テストコード状態:** 実装・検証済み（`npm run test:unit`: 787 passing / `typecheck` pass / `lint` pass、`TC-T1-095`〜`098` は `temporary/bench-after.json` にて手動計測済み）。

---

## 改訂履歴

| 日付 | 変更内容 |
|---|---|
| 2027-01-01 | Trace Results 更新（`npm run test:unit` 787 passing / `typecheck` pass / `lint` pass。レビュー修正 6 件の回帰テストを `TC-T1-020`/`024`/`034`/`040`/`061`/`099` に追加。`TC-T1-095`〜`098` 手動 P2 ベンチ結果を `temporary/bench-after.json` 参照として記録） |
| 2027-01-01 | 初版作成（`tier1-enhancements`: `TC-T1-001`〜`TC-T1-099`、#8/#4/#6、`UD-001`〜`UD-005`、`RK-041`〜`RK-046`、`${timestamp}=YYYYMMDD-HHmmss` 固定、過去バグ PBT 監査 §3 全行、数学的/安全不変条件、5 KB/100 KB/500 KB 実測マイクロベンチマーク） |
