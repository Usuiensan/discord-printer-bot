<!--
  Discord 周知用マニュアル（全8チャプター）
  各「=== CHAPTER N ===」の区切りの中身を、そのまま1メッセージずつ Discord にコピペして投稿できます。
  すべて Discord 標準の 2,000 文字制限以内・Markdown テーブル不使用で作成しています。
-->

<!-- === CHAPTER 1 === -->
# Discord レシートプリンタ bot 使い方

#印刷 印刷チャンネルにメッセージを投稿すると、接続中のレシートプリンタ（Epson TM-T70II / 58mm）から印刷されます。

## 基本
- 普通に投稿すると、本文がそのまま印刷されます
- URL は文字列として印字されます（QRコードは `!qr` を使用）
- 添付画像・スタンプ・絵文字は画像として印字されます
- `.txt` / `.md` / `.csv` / `.json` / `.log` などのテキスト添付は中身が本文として印字されます
- プリンタ非対応文字（簡体字・ピンイン等）が混ざる場合、自動で画像印字モードに切り替わります
- 完了後はリアクションが付き、紙切れやエラー時は bot が返信します

### インライン文字装飾・見出し
- `**太字**` → プリンタ太字
- `__下線__` → プリンタ下線
- `<<小さい文字>>` → 行の途中だけ小さい Font B（例: `8,230<<.2>>円`）
- 行頭 `-# ` → その行を小さい Font B で印字
- 行頭 `# ` / `## ` → 見出しとして大きく印字

コードブロックの囲み記号（```` ``` ````）は印字されず、中身は通常どおりコマンド実行されます。Discord の自動リンク化や装飾を避けたいときに便利です。

## スラッシュコマンド
- `/すろっと` — えんさんちゃんスロットを回して印刷（3つ揃うとドロワー開放）
- `/drawer-open` — 印刷せずにキャッシュドロワーだけ開く



<!-- === CHAPTER 2 === -->
## プレビュー（印刷前確認）
印刷せずに仕上がりを確認したいときは、投稿の先頭に `!preview` を付けます。本番とほぼ同じ印字データから生成した `preview.png` が返信されます。

```text
!preview
!center
領収書
!left
!row 小計 | ¥500
!row 端数 | 12<<.5>>円
!bold on
!size 2 1
!row 合計 | ¥513
```

## 再印刷
過去の投稿をもう一度印刷できます。対象メッセージへの返信として `!reprint` だけ送ることも可能です。

```text
!reprint 1513138512247918662
!reprint https://discord.com/channels/サーバーID/チャンネルID/メッセージID
```

## テンプレート連続印刷・ヘッダー非表示
- `!noheader`（または `!header off`）— 投稿者ヘッダーを印刷しない
- `!copies 1-100`（または `!repeat 1-100`）— 同じ内容を連続印刷
- `{{increment:0001}}` — 1枚ごとに 1 増えるゼロ埋め連番（本文・QR・バーコード共通で展開）

```text
!noheader
!copies 10
!center
【領収書】
!left
!row 番号 | 26-1129-{{increment:0001}}
!barcode-notext itf 261129{{increment:0001}}
```
- 桁数を超える枚数指定（例: `0099` から 10 枚など）はエラーになります
- `!preview` は先頭の 1 枚目を表示します

<!-- === CHAPTER 3 === -->
## 画像・絵文字・テキスト添付
添付画像は通常、本文のあとにまとめて印刷されます。文章の途中に差し込みたい場合は `!img` を使います（番号はその投稿に添付した画像のみを 1 からカウント）。

```text
上の文章
!img 1
下の文章
```

紙幅に対する割合でサイズ指定もできます。ファイル名ラベルを出さない場合は `!img-notext` を使います。

```text
!img 1 50%
!img 2 25
!img-notext 1 50%
```

- 絵文字は標準設定では書いた位置で画像挿入されます
- スタンプは名前を印字せず、画像本体のみ印字されます
- テキストファイル添付は UTF-8 優先（読めない場合は Shift_JIS）で本文として印字されます

## ノート貼り付け用印刷
文章を指定 dots 幅（1〜4096）で折り返し、画像文字として印刷します。ヘッダーとコマンド行は印字されません。

### 90度回転して横長に印刷（`!note90`）
```text
!note90 360
ここにノートへ貼りたい文章を書く
```
指定幅（例: `360` dots）で折り返し、高さが紙幅を超える手前で自動分割して 90 度回転印刷します。途中で `!cut` を挟むこともできます。

### 回転せず細い幅で印刷（`!note`）
```text
!note 200
細い幅に収めて印刷する文章
```
先頭に `!preview` を付けると、分割後の連結プレビューを確認できます。

<!-- === CHAPTER 4 === -->
## バーコード・QRコード（基本）
プリンタ内蔵機能でコードを印字できます。通常の URL 投稿は文字列のまま印字されるため、QR が欲しいときは `!qr` を書きます。

```text
!qr https://example.com
!print-code qr https://example.com
!print-code code128 ABC123
!print-code jan13 490123456789
```

### コマンドの別名
- 基本形: `!print-code 種別 データ` / `!code 種別 データ` / `!barcode 種別 データ`
- 互換用: `!print-code-notext` / `!code-notext` / `!barcode-notext`
- QR 短縮: `!qr データ` / `!qr-notext データ`

複数行を 1 投稿にまとめると、通常文とコードを順番に 1 ジョブで印刷します。

### 複数行の QR コード
URL を改行手前（例: `?text=`）で終わらせると、次のコードコマンドまたは投稿末尾までの行が QR データに連結されます。`{{increment:0001}}` も展開されます。

```text
!qr https://twitter.com/intent/tweet?text=
イベントで頒布物を入手しました！
番号: 26-1129-{{increment:0001}}
```

### 長い 1 次元バーコードの 90 度回転
紙幅に収まらない 1 次元バーコードは、`!print-code-90` で紙送り方向へ 90 度回転印刷できます（最大長 2048 dots / QR 等の 2 次元コード不可）。

```text
!print-code-90 code128 {BABC{C12345678901234567890
!print-code-90-notext gs1128 (01)04901234567890(10)LOT123
```

### CODE128 制御・GS1-128 の AI 表記
- `code128` 制御トークン: `{A` / `{B` / `{C`（セット切替）、`{S`（1文字シフト）、`{1`〜`{4`（FNC1〜4）、`{{`（文字 `{`）。明示指定時は `{A` / `{B` / `{C` で開始
- `gs1128`: `(01)04901234567890(10)A(17)270101` のように括弧付き AI 表記が可能（括弧は自動除去、可変長 AI には FNC1 自動挿入）

<!-- === CHAPTER 5 === -->
## バーコード・QRコード対応種別一覧

### 2次元コード（日本語・URL 可）
- `qr`（別名: `qrcode`, `qr_code`）— 最大 7089 bytes 相当
- `pdf417` — 最大 928 bytes 相当
- `maxicode` — 最大 138 bytes 相当
- `composite` — 補助データ指定は限定的

### 1次元バーコード（ASCII のみ・58mm 紙幅の目安）
- `jan13`（`ean13`）— 数字 12〜13 桁
- `jan8`（`ean8`）— 数字 7〜8 桁
- `upc_a`（`upca`）— 数字 11〜12 桁
- `upc_e`（`upce`）— 数字 11〜12 桁
- `code39`（`code_39`）— 英大文字・数字・一部記号、約 12 文字まで推奨
- `itf` — 数字・偶数桁推奨、約 18 桁まで推奨
- `codabar`（`nw7`）— ASCII、約 16 文字まで推奨
- `code93`（`code_93`）— ASCII、約 16 文字まで推奨
- `code128`（`code_128`）— ASCII、英数字約 14 文字 / 数字のみ約 28 桁まで推奨（数字偶数桁は自動で Code Set C）
- `code128c`（`code128num`, `code128_numeric`）— 数字・偶数桁必須、約 28 桁まで推奨
- `gs1_128`（`gs1128`, `gs1`）— AI 括弧は自動除去、約 28 桁相当まで推奨
- `gs1_databar_omni`（`databar`, `gs1_databar`, `omni` 等）— 約 16 文字まで推奨
- `gs1_databar_truncated` / `limited` / `expanded` — 各約 16 文字まで推奨
- `gs1_databar_stacked` / `stacked_omni` / `expanded_stacked` — 2D GS1 DataBar 系

### 注意点
- 1 次元コードが紙幅を超える場合はエラーになります（`!print-code-90` か `qr` を検討してください）
- 長い英数字 ID は `code39` より `code128` か `qr` が向いています
- JAN / EAN / UPC は桁数やチェックデジット不備で印字されないことがあります
- バーコード下部の数字（HRI）の有無は管理者設定 `BARCODE_HRI` で決まります

<!-- === CHAPTER 6 === -->
## レイアウトコマンド一覧
行頭に `!` コマンドを書くと、その行は印字せず後続の印刷設定を変更します。
目安の 1 行桁数（416 dots 時）：Font A 半角 34 桁（全角 17 桁）／ Font B 半角 52 桁（384 dots 時は 32 / 48 桁）。

### よく使うコマンド
- `!left` / `!center` / `!right` / `!align left|center|right` — 揃え位置
- `!row 左側 | 右側` — 左右揃えの 1 行（`<<.2>>` などのインライン装飾も利用可）
- `!rule -` / `!rule *` — 区切り線
- `!blank 2` — 空行
- `!box テキスト` — `* テキスト *` 形式の枠付き行
- `!bold on|off` / `**太字**` — 太字
- `!underline on|off|2` / `__下線__` — 下線（`2` は太線）
- `!small on|off` / `!font a|b` / `<<小文字>>` — 小さいフォント（Font B）
- `!size 1-8 1-8` — 横倍率・縦倍率
- `!normal` — 装飾・倍率・揃えを標準に戻す
- `!cut partial|partial3|full|none` — その場でカット（前後送りを挟んで安全カット）

### その他の詳細コマンド
- `!doublestrike on|off`（二重印字） / `!invert on|off`（白黒反転）
- `!rotate on|off`（90度回転） / `!upsidedown on|off`（倒立） / `!smoothing on|off`
- `!printmode font=a bold=on double-width=on double-height=off underline=off`
- `!linespacing 24`（または `default`） / `!charspacing 0`
- `!tab` / `!tabs 8 16 24` / `!feed 3` / `!feeddots 48`
- `!position 120` / `!relative 24` / `!margin 0` / `!width 384` / `!motion 203 203`
- `!drawer 0 80 240`（ドロワー） / `!buzzer 1 1 3`（ブザー） / `!reset`（初期化）
- ページモード: `!page begin` / `area` / `direction` / `position` / `relative` / `print` / `end`

### レシート例
```text
!center
領収書
!left
!rule -
!row 商品A | ¥500
!row 割勘分 | 8,230<<.2>>円
!bold on
!size 2 1
!row 合計 | ¥8,731
!size 1 1
!bold off
```

<!-- === CHAPTER 7 === -->
## ReceiptLine 記法（`!receiptline` / `!rl`）
ReceiptLine 形式とは、2020年にVersion 1.0が発表された、レシートの記述言語です。
ReceiptLine 形式でレシートを記述できます。`!preview` と組み合わせれば事前確認も可能です。
`!receiptline`を宣言することで全体が通常形式ではなく、このReceiptLine形式であるものとして処理されます。

````text
!preview
!receiptline
```
{width:*,2,10}
ビール | 2| ¥1,300
千鳥コース | 2| ¥17,280
--------------------------------
{width:*,10}
^合計 | ^¥18,580
{code:https://example.com; option:qrcode,6,m}
```
````

### 主な記法
- `|` — 列区切り（空白の位置で揃え指定：`文字|` 左揃え / ` 文字|` 右揃え / ` 文字 |` 中央揃え）
- `{width:*,10}`（短縮 `w`）— 列幅（`*` 自動配分 / `auto` / `0` 非表示 / 固定桁数）
- `{border:space|none|line|2}`（短縮 `b`）— 列間（既定 `space`）
- `{align:left|center|right}`（短縮 `a`）— 行全体の揃え
- `{text:wrap|nowrap}`（短縮 `t`）— 列内の折り返し／切り詰め
- `-` だけの行 — 水平線
- `=` だけの行 — その場でカット
- 文字装飾 — `_下線_`、`"強調"`、`` `反転` ``、`^倍角^`
- `{code:データ; option:qrcode,6,m}`（短縮 `c`）— QR・バーコード（`jan,hri` や `code39,3,72,hri` 等）
- `{image:base64...}`（短縮 `i`）— PNG base64 画像

※ 印刷でよく使う範囲に対応しています。未対応プロパティと `{command:...}` は無視されます。

<!-- === CHAPTER 8 === -->
## 上級者向け（raw ESC/POS・対応文字コード）

### raw ESC/POS 直接送信
16進バイト列をそのままプリンタへ送れます（誰でも利用可）。通常ヘッダー・通し番号・自動カットは付きません。スペースなしや途中の改行もそのまま使えます。

```text
!raw-escpos 1B 40 48 65 6C 6C 6F 0A
!raw-escpos
1B40
48656C6C6F
0A
```

### ブロックされる危険コマンド（管理者かつ `!sudo` 宣言時のみ実行可）
以下が含まれる場合、通常はエラーとなり印刷されません（管理者が意図的に実行する場合も、誤操作防止のため先頭に `!sudo` を付けて `!sudo !raw-escpos ...` のように指定する必要があります）。
- `10 xx`（`DLE` 系すべて）— リアルタイム電源 OFF・バッファクリア・ステータス要求（物理電源再投入まで停止や監視競合を起こすため）
- `1D 3A` / `1D 5E`（`GS :` / `GS ^`）— マクロ定義・実行（ボタン待ち停止や大量ループ印刷を起こすため）
- `1D 28 41`（`GS ( A`）— ハードウェアテスト印字（紙切れまで止まらないため）
- `1B 3D`（`ESC =`）／`1B 63`（`ESC c`）— 周辺機器・用紙・センサ設定（受信無効化や紙切れ検知異常を起こすため）
- `1D 49` / `1D 61` / `1D 72` / `1D 67` / `1B 75` / `1B 76` — ステータス送信・ASB・メンテカウンタ操作（通信同期崩れ・保守情報改変のため）
- `1C 67` / `1C 71` / `1D 38`（`FS g` / `FS q` / `GS 8`）／`1B 26` / `1C 32` — NV メモリ・ロゴ書込・外字定義（フラッシュ破損・フリーズ誘発のため）
- 拡張コマンド（`ESC (` / `FS (` / `GS (`）は **`FS ( A`（漢字フォント）・`GS ( k`（2Dコード）・`ESC ( A`（ブザー）・`GS ( L`（RAM 描画のみ）** を除き一律ブロック（`GS ( C`/`D`/`E`/`H`/`K`/`M`・`FS ( E`・未知保守コマンドを遮断）

### 注意（プリンタフリーズ防止ガード）
- コマンドのデータ長が規格外に長すぎる場合や、長さ指定（`pL pH`・`GS v 0`・`GS k` 等）と実際のバイト数が合っていない場合、コマンドが途中で切れている場合は、プリンタフリーズ防止のため **Bot 側で自動的に拒否** されます（全体上限 4,096 bytes / 単一拡張コマンド上限 2,048 bytes）。

### 接続中プリンタ（TM-T70II）の対応文字コード
- 日本語文字集合: JIS X 0208-1990
- JIS コード: `2121h`〜`742Eh` / Shift_JIS: `8140h`〜`EAADh`
- 特殊文字: JIS `2D21h`〜`2D7Eh`, `7921h`〜`7C7Eh` / Shift_JIS `8740h`〜`879Dh`, `ED40h`〜`EEFCh`, `FA40h`〜`FC4Bh`
- 国際文字セット: 「日本」

### 参考リンク
- Bot リポジトリ: https://github.com/Usuiensan/discord-printer-bot
- ESC/POS コマンド一覧: https://download4.epson.biz/sec_pubs/pos/reference_ja/escpos/tmt20iii.html
- 文字コード表: https://download4.epson.biz/sec_pubs/pos/reference_ja/charcode/index.html
- ReceiptLine用VScode拡張: https://marketplace.visualstudio.com/items?itemName=receiptline.receipt-markdown