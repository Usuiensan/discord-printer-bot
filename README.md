# Discord レシートプリンタ bot 使い方

指定した1つ以上のチャンネルに投稿すると、Epson TM-T70II 58mm レシートプリンタへ印刷されます。

管理者向けのセットアップ、起動、権限設定は [ADMIN.md](ADMIN.md) を参照してください。
Proxmox 上の Debian 13 standard CT だけで bot と USB プリンタ印刷を動かす構成は [PROXMOX.md](PROXMOX.md) を参照してください。
ESC/POS、文字・画像、カット、状態監視、障害切り分けを横断した知見は [PRINTER_OPERATIONS.md](PRINTER_OPERATIONS.md) にまとめています。

印刷backendは `PRINTER_BACKEND` で選びます。`windows` はWindowsの印刷キュー、`bridge` はWindows print bridge、`linux-usb` は `/dev/usb/lp0` 等への直接書き込み、`network` はraw TCP 9100等への直接送信、`epos` はePOS-Print HTTP/SOAPの `command` hex送信です。

Wi-Fi接続のUB-R04等へraw TCPで送る場合:

```env
PRINTER_BACKEND=network
NETWORK_PRINTER_HOST=192.168.68.104
NETWORK_PRINTER_PORT=9100
```

プリンター側でePOS-Printを有効化して使う場合:

```env
PRINTER_BACKEND=epos
EPOS_PRINTER_HOST=192.168.68.104
EPOS_DEVICE_ID=local_printer
```

`network` と `epos` は送信前・監視時に状態確認を行います。印刷データ送信開始後の切断、タイムアウト、応答不明は二重印刷を避けるため自動再送しません。

Linux 環境ではヘッダー画像と `!preview` の日本語表示用に VL Gothic を推奨します。管理者は Debian 側で `fonts-vlgothic` を入れ、`.env` に以下を設定してください。

```env
PRINT_FONT_PATH=/usr/share/fonts/truetype/vlgothic/VL-Gothic-Regular.ttf
PRINT_FONT_FAMILY=VL Gothic
```

簡体字中国語や声調記号付きピンインなど、TM-T70II の CP932 文字印字で表せない文字は、既定ではその行だけ画像として印刷します。Debian CT では中国語と日本語を含むフォントも導入してください。

```bash
sudo apt install fonts-noto-cjk
```

```env
TEXT_RENDER_MODE=auto
TEXT_IMAGE_FONT_PATH=/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
TEXT_IMAGE_FONT_FAMILY=Noto Sans Mono CJK JP
TEXT_IMAGE_FONT_SIZE_DOTS=28
TEXT_IMAGE_LINE_HEIGHT_DOTS=30
TEXT_IMAGE_LINE_GAP_DOTS=6
TEXT_IMAGE_DITHER_MODE=threshold
TEXT_IMAGE_THRESHOLD=170
```

`TEXT_RENDER_MODE=image`は本文の全行を画像化します。`auto`では1文字でもプリンタ文字コード外の文字があれば、その印刷ジョブ内の全テキストを画像モードへ統一します。連続する文字行は縦結合した1枚の2値画像として送信し、QRコード、バーコード、カット、途中の添付画像がある箇所だけ画像ブロックを分割します。画像モードを使用した場合、実際に印字指示した2値画像をDiscordの完了通知へ添付します。
文字画像には完全2値化を使い、添付画像・絵文字・ヘッダーには`IMAGE_DITHER_MODE`を使います。本文の折り返しは英単語と日本語の禁則処理を考慮し、行幅を超える単語だけ緊急分割します。
画像化文字の行間は`TEXT_IMAGE_LINE_HEIGHT_DOTS + TEXT_IMAGE_LINE_GAP_DOTS`です。既定値では36ドットになります。

## 車内印刷ゲートウェイ（Pixel 10a）

車の中でレシートプリンターを使うための構成。印刷bot本体（Discord監視・束ね・描画）は
CT100に残し、描画済みESC/POSジョブをスマホ常駐アプリ
（[android-gateway](android-gateway/README.md)）へ配信する。スマホはWi-Fiテザリング先の
TM-T70II＋UB-R04へTCP 9100で流す（USBホスト送信も可）。

有効化（CT100の `.env`）:

```env
CAR_GATEWAY_ENABLED=1
CAR_GATEWAY_HOST=0.0.0.0
CAR_GATEWAY_PORT=8788
CAR_GATEWAY_TOKEN=<スマホアプリと同じ長いランダム文字列>
```

- `/car` で車内モードON（以後のジョブはスマホへ）、`/home` でOFF（自宅プリンターへ）。
  スマホアプリの開始/停止でも切り替わる。二重印刷を避けるため、車内モード中は
  自宅プリンターへ送らない（ドロワー開放だけは自宅設備として自宅へ送る）。
- スマホ向けAPIはBearerトークン必須。公開経路はCloudflare Tunnel
  `print-gw.usuiensan.dev` → CT100:8788 を想定（アプリの既定URL）。
- ジョブはスマホのACKまでキューに残り、リース期限切れで再配信される。
  スマホ側は印刷済みジョブIDを永続化して重複印刷を防ぐ。
- 車内モード中は自宅プリンターの状態監視通知を止める（不在が正常なため）。

## 基本

普通にメッセージを投稿すると、その本文が印刷されます。

- URL は本文として印字されます。QRコードが欲しい場合は `!qr` または `!print-code qr` を使います
- 添付画像、スタンプ、絵文字は画像として印字されます。スタンプは名前を文字印刷せず、小さい画像は等倍、大きい画像は印字可能幅いっぱいに縮小します。標準設定では絵文字画像は本文中の位置に挿入されます
- 添付テキストファイルは中身が本文として印字されます
- 印刷完了後、bot がリアクションを付けます
- 紙切れやプリンタエラー時は bot がエラーを返します

## えんさんちゃんスロット

`/すろっと` を実行すると、えんさんちゃんスロットの結果を返信し、同じ内容をレシートプリンターから印刷します。`ｴﾝ`、`ｻﾝ`、`ﾁｬﾝ`、または同じ文字・画像が3つそろうと「おめでとう！」になり、印刷後にドロワーを開きます。`/drawer-open` は印刷せずにドロワーだけを開きます。

管理者はプリンターを取り外す前に `/eject` を実行できます。印刷キューが空になるまで待ってから状態監視を止め、Botが新しい印刷を開始しない状態にします。再接続後は `/fix` を実行してください。Linux USB構成では設定済みデバイスと `/dev/usb/lp*` を順に確認し、USBの接続位置変更でデバイス番号が変わった場合も見つかったデバイスを次の印刷先にします。

## AIチャット

管理者がローカルLLM連携を有効にしている場合、Botへメンションすると印刷ではなく高速AIチャット（no-think）として処理されます。じっくり考えさせる場合は、質問の先頭に`/think`を付けます。`/fast`で高速回答を明示することもできます。

```text
@Bot 今日の作業を3つに整理して
@Bot /think この設計の問題点を詳しく検討して
@Bot /fast 1+1は？
```

処理中は質問に🤔リアクションが付き、完了すると質問者へのメンション付きで回答します。`/think`では思考の直近部分と経過時間を1件のメッセージ上で更新し、「中止」「高速回答に切替」ボタンを表示します。高速回答後の「深く考え直す」ボタンから同じ質問を`/think`で再実行できます。

回答末尾には思考時間、実際に応答したモデル名、Ollamaが返した詳細な思考過程のテキストファイルへのリンクが付きます。モデルが詳細思考を返さない場合、テキストファイルにその旨を記録します。

会話履歴はチャンネル単位でBotのメモリに保持され、Botを再起動すると消去されます。

バッククォートやコードブロックの囲み記号は印字されません。中身は通常メッセージと同じように扱われるため、URL検出や `!print-code` も動きます。Discordの自動リンク化を避けたい時に使えます。

````text
```
!print-code qr https://example.com
!img 1
**太字にならない**
```
````

## プレビュー

印刷せずに確認したい場合は、投稿の先頭に `!preview` を付けます。Discord に `preview.png` が返信されます。

```text
!preview
!center
領収書
!row 小計 | ¥500
!row 外税 | ¥40
!bold on
!size 2 1
!row 合計 | ¥540
```

## ノート貼り付け用印刷

文章を指定dots幅で折り返し、画像文字として印刷できます。コマンド行と通常のDiscordヘッダーは印刷されません。

90度回転する場合:

```text
!note90 360
ここにノートへ貼りたい文章を書く
```

`360`は回転前の1行の長さ360dotsです。各行を積み上げた高さが印字可能幅384dotsを超える直前で画像を分割し、それぞれ90度回転して連続印刷してからカットします。

回転しない場合:

```text
!note 30
細い幅に収めて印刷する文章
```

指定幅が384dots以下ならその幅で折り返します。384dotsを超える値を指定した場合は384dotsへ丸め、通常の紙幅画像として印刷します。指定できる範囲は1～4096dotsです。

`!preview`を先頭に付けると、分割後の印刷画像を中央揃えで連結したプレビューを確認できます。

## ReceiptLine

従来のDiscord本文は、内部でReceiptLineに変換して印刷します。従来のコマンド、文字幅、添付画像と絵文字の扱いは従来どおりです。

同じ投稿で従来のコマンドとReceiptLineの表などを使う場合は、ReceiptLine部分を `!begin-rl` と `!end-rl` で囲みます。複数のブロックを置けます。列幅や罫線の設定は各ブロック内に適用されます。`!preview` も使えます。

```text
!noheader
納品明細
!begin-rl
{border:line; width:* 4 8}
|品名 | 数| 金額|
-
|りんご | 2| 300|
!end-rl
!img-notext 1
ありがとうございました
```

ブロックの前後で従来の揃えや文字サイズなどの設定を引き継ぎます。ページモードを使う場合は、`!page end` の後にブロックを置いてください。

ブロック内で `{command:...}` を使うには、投稿者と再印刷依頼者の両方にraw管理者権限が必要です。バイト上限は投稿全体に適用し、不正な命令長のデータは拒否します。プレビューではデバイスコマンドを省略します。

ReceiptLine 記法でレシートを記述したい場合は、投稿の先頭に `!receiptline` または `!rl` を付けます。`!preview` と組み合わせると印刷前にプレビューできます。
対応記法の詳細は [RECEIPTLINE.md](RECEIPTLINE.md) を参照してください。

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

対応している主な記法:

- `|`: 列区切り
- `{width:*,10}` / `{w:*,10}`: 列幅
- `{border:space|none|line|2}` / `{b:...}`: 列間
- `{align:left|center|right}` / `{a:...}`: 行揃え
- `{text:wrap|nowrap}` / `{t:...}`: 折り返し
- `-` だけの行: 水平線
- `=` だけの行: その場でカット
- `_下線_`, `"強調"`, `` `反転` ``, `^倍角^`: 文字装飾
- `{code:...; option:qrcode}`: QR/バーコード
- `{image:...}`: PNG base64 画像

OFSC ReceiptLine V1.0 に基づいて組版します。デバイス固有コマンドを送信できるのは raw ESC/POS 管理者のみです。

## 同一テンプレートの連続印刷

投稿内のヘッダーを印刷しない場合は、先頭行に `!noheader`（または `!header off`）を書きます。`!copies 枚数` を指定すると、同じテンプレートを指定枚数だけ連続で印刷します（1～100枚）。

`{{increment:0001}}` は、各枚で 1 ずつ増える連番です。同じ投稿内では、本文とバーコードを含むすべての同じトークンが同じ番号へ置き換わります。桁数を超える連続印刷はエラーにして、バーコードの桁が意図せず変わることを防ぎます。

```text
!noheader
!copies 10
!center
【領収書】
!left
!row レシート番号|26-1129-{{increment:0001}}
!barcode-notext ITF 261129{{increment:0001}}
```

この例では `0001` から `0010` までの10枚を印刷します。`!preview` は先頭の1枚目を表示します。

## 画像

添付画像は通常、本文などの後にまとめて印刷されます。途中に挿入したい場合は `!img` を使います。

```text
上の文章
!img 1
下の文章
```

サイズ指定もできます。紙幅に対する割合です。

```text
!img 1 50%
!img 2 25
```

画像ファイル名のラベルを印字しない場合:

```text
!img-notext 1 50%
```

絵文字は管理者設定 `EMOJI_RENDER_MODE=inline_image` の場合、書いた位置で改行して絵文字画像を挿入します。従来のように本文中は `:emoji_name:` として印字し、画像を末尾にまとめたい場合は管理者に `EMOJI_RENDER_MODE=alias_append` を設定してもらってください。

`.txt`、`.md`、`.csv`、`.json`、`.log` などのテキスト添付は、添付本文として印字されます。UTF-8を優先し、読めない場合はShift_JIS系として読みます。

## バーコード・QRコード

プリンタ内蔵機能でコードを印字できます。

```text
!qr https://example.com
!print-code qr https://example.com
!print-code code128 ABC123
!print-code jan13 490123456789
```

通常のURL投稿はURL文字列として印字されます。QRコードも欲しい場合はURL行とは別に `!qr URL` を書きます。QRだけ欲しい場合は `!qr URL` の行だけを書きます。

コード種別やデータ文字列は印字されず、コード本体だけが印字されます。以下の `-notext` 系も互換用に使えます。

コードごとに設定を変える場合は `!print-code-with 種別 設定=値 ... -- データ` を使います。

```text
!print-code-with qr align=left moduleSize=4 errorCorrection=Q -- https://example.com
!print-code-with code128 width=4 height=48 hri=above -- ABC
!print-code-with pdf417 moduleWidth=3 rowHeight=5 errorCorrection=4 -- ABC123
```

一次元バーコードには `width`、`height`、`hri` と `align`、QRには `moduleSize`、`errorCorrection` と `align` を指定できます。PDF417には `moduleWidth`、`rowHeight`、`errorCorrection`、MaxiCodeには `mode`、二次元GS1 DataBarとCompositeには `moduleWidth` と `expandedStackedMaxWidth` を設定できます。
`!preview` では確認用に `[QRコード]` や `[バーコード]` とだけ表示され、データ文字列は表示されません。
バーコード下の人間可読テキストを出すかどうかは管理者設定 `BARCODE_HRI` で切り替えます。出したくない場合は管理者に `BARCODE_HRI=none` を設定してもらってください。

```text
!qr-notext https://example.com
!print-code-notext qr https://example.com
!code-notext code128 ABC123
```

複数行を1投稿にまとめると、1つの印刷ジョブとして順番に印刷します。
`[URL QR]` や `[CODE PRINT]` のようなデバッグ用ヘッダーは印字されません。

```text
通常文の上
!print-code qr https://example.com
!print-code code128 ABC123
通常文の下
```

短縮名:

- `gs1128`: GS1-128
- `databar`: GS1 DataBar Omnidirectional
- `code128c`: CODE 128 Code Set C

対応種別:
UPC-A、UPC-E、JAN/EAN 8、JAN/EAN 13、CODE 39、ITF、CODABAR/NW-7、CODE 93、CODE 128、GS1-128、GS1 DataBar 系、PDF417、QR Code、MaxiCode、Composite Symbology。

### コード印刷コマンド一覧

基本形:

```text
!print-code 種別 データ
!code 種別 データ
!barcode 種別 データ
```

互換用の別名:

```text
!print-code-notext 種別 データ
!code-notext 種別 データ
!barcode-notext 種別 データ
```

QRだけの短縮形:

```text
!qr データ
!qr-notext データ
```

URLのクエリ値を複数行にしたい場合は、URLを改行の手前（例: `?text=`）で終わらせます。次のシンボルコマンドまたは投稿末尾までの行がQRデータに連結されます。`{{increment:0001}}` も各印刷枚数に応じて展開されます。

```text
!qr https://twitter.com/intent/tweet?text=
同人誌即売会「Vライフ！7巡目」にて「IYA復讐合同」を入手しました！
伝票番号:IYA-26-1129-{{increment:0001}}
#Vライフ #IYA復讐合同
```

使える種別名:

| 種別                           | 別名                                                           | データ制約・注意                                                                              |
| ------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `qr`                           | `qrcode`, `qr_code`                                            | 日本語やURL可。最大7089 bytes相当。                                                           |
| `pdf417`                       | なし                                                           | 日本語可。最大928 bytes相当                                                                   |
| `maxicode`                     | なし                                                           | 日本語可。最大138 bytes相当                                                                   |
| `jan13`                        | `ean13`                                                        | 数字12桁または13桁が実用範囲                                                                  |
| `jan8`                         | `ean8`                                                         | 数字7桁または8桁が実用範囲                                                                    |
| `upc_a`                        | `upca`                                                         | 数字11桁または12桁が実用範囲                                                                  |
| `upc_e`                        | `upce`                                                         | 数字11桁または12桁が実用範囲                                                                  |
| `code39`                       | `code_39`                                                      | `0-9`, `A-Z`, スペース, `-`, `.`, `/`, `$`, `%`, `+` のみ。58mmでは約12文字まで推奨           |
| `itf`                          | なし                                                           | 数字推奨。偶数桁推奨。58mmでは約18桁まで推奨                                                  |
| `codabar`                      | `nw7`                                                          | ASCIIのみ。58mmでは約16文字まで推奨                                                           |
| `code93`                       | `code_93`                                                      | ASCIIのみ。58mmでは約16文字まで推奨                                                           |
| `code128`                      | `code_128`                                                     | ASCIIのみ。数字のみ偶数桁なら自動でCode Set C。58mmでは英数字約14文字、数字のみ約28桁まで推奨 |
| `code128c`                     | `code128num`, `code128_numeric`                                | 数字のみ、偶数桁必須。58mmでは約28桁まで推奨                                                  |
| `gs1_128`                      | `gs1128`, `gs1`                                                | ASCIIのみ。`(01)04901234567890` のようなAI括弧は自動で除去。58mmでは約28桁相当まで推奨        |
| `gs1_databar_omni`             | `databar`, `gs1_databar`, `gs1databar`, `databar_omni`, `omni` | ASCIIのみ。58mmでは約16文字まで推奨                                                           |
| `gs1_databar_truncated`        | `databar_truncated`                                            | ASCIIのみ。58mmでは約16文字まで推奨                                                           |
| `gs1_databar_limited`          | `databar_limited`                                              | ASCIIのみ。58mmでは約16文字まで推奨                                                           |
| `gs1_databar_expanded`         | `databar_expanded`                                             | ASCIIのみ。58mmでは約16文字まで推奨                                                           |
| `gs1_databar_stacked`          | `databar_stacked`                                              | ASCIIのみ。2D GS1 DataBar系                                                                   |
| `gs1_databar_stacked_omni`     | `databar_stacked_omni`                                         | ASCIIのみ。2D GS1 DataBar系                                                                   |
| `gs1_databar_expanded_stacked` | `databar_expanded_stacked`                                     | ASCIIのみ。2D GS1 DataBar系                                                                   |
| `composite`                    | なし                                                           | `!print-code composite <一次元コード種別> "一次元データ" "補助データ"`                    |

注意:

- 1次元コードは紙幅に収まらない場合、印刷前にエラーになります。
- 58mm/384dots前提の目安です。プリンタ設定や紙幅が違う場合、上限も変わります。
- `code39` は長いIDに不向きです。長い英数字IDは `code128` か `qr` を使ってください。

### CODE128のコードセット切替・ファンクション

`code128` では、データの途中にEPSON形式の制御トークンを記述できます。

```text
!print-code code128 {BABC{C123456{BXYZ
!print-code code128 {BABC{1DEF
```

- `{A` / `{B` / `{C`: Code Set A / B / Cへ切替
- `{S`: SHIFT（AとBを次の1文字だけ切替）
- `{1` / `{2` / `{3` / `{4`: FNC1 / FNC2 / FNC3 / FNC4
- `{{`: データとしての左波括弧 `{`
- 明示制御形式は必ず `{A`、`{B`、`{C` のいずれかで開始してください。
- Code Set Cの通常データは数字2桁単位です。例: `{C123456`

### 長い一次元バーコードの90度回転

横幅に収まらない一次元バーコードは、バーコード画像を生成して紙送り方向へ90度回転できます。プリンターのページモードによる範囲外判定を避けるため、90度印刷時だけラスタ画像として送信します。

```text
!print-code-90 code128 {BABC{C12345678901234567890
!print-code-90-notext gs1128 (01)04901234567890(10)LOT123
```

- 対応対象は一次元バーコードです。QR、PDF417、MaxiCode、Compositeには使用できません。
- 最大長は2048 dotsです。長いほど紙を多く使用します。
- バーコードの高さが用紙幅方向になるため、通常のバーコード高さ設定は用紙幅以内にしてください。

### GS1-128のAI表記

GS1アプリケーション識別子は括弧付きで指定できます。括弧自体はバーコードデータに含まれません。可変長AIが後続項目より前にある場合、FNC1が自動挿入されます。

```text
!print-code gs1128 (01)04901234567890
!print-code gs1128 (10)A(17)270101
```

AIごとの固定長・最大長を検査します。未登録のAIを使用する場合は、`{A` / `{B` / `{C` と `{1` を使った明示制御形式で指定してください。
複数AIや長いロット番号を組み合わせると58mmの印字幅を超えることがあります。その場合はデータを短くするか、GS1対応の二次元コードを使用してください。
- JAN/EAN/UPCは桁数やチェックデジットが規格に合わないと、プリンタ側で印字されないことがあります。
- QR/PDF417/MaxiCode以外のコードはASCIIのみです。日本語や絵文字は使えません。
- バッククォートやコードブロックの囲み記号は無視され、中身は通常どおりURL検出やコマンド実行の対象になります。

## 再印刷

過去の投稿をもう一度印刷できます。

```text
!reprint 1513138512247918662
!reprint https://discord.com/channels/サーバーID/チャンネルID/メッセージID
```

対象メッセージへの返信として `!reprint` だけ投稿することもできます。

## レイアウト

行頭に制御コマンドを書くと、その行は印字せず、後続の印刷設定を変更します。

### 全コマンド一覧

- `!left` / `!center` / `!right`: 揃え位置
- `!noheader` / `!header off`: Discordの投稿者ヘッダーを印刷しない
- `!copies 1-100` / `!repeat 1-100`: 同じテンプレートを連続印刷
- `{{increment:0001}}`: 枚数ごとに増える、ゼロ埋め連番
- `!align left|center|right`: 揃え位置
- `!row 左側 | 右側`: 左寄せテキストと右寄せ金額を同じ行に印字
- `!img 1`: 1番目の添付画像をその位置に印字。指定した画像は末尾で重複印字しません
- `!img 1 50%`: 1番目の添付画像を紙幅の50%以内で印字。`50` だけでも可
- `!img-notext 1 50%`: 画像ファイル名ラベルなしで画像だけ印字
- `!rule -` / `!rule *`: 区切り線
- `!blank 2`: 空行
- `!box text`: `* text *` 形式の注意書き
- `!bold on|off`: 太字
- `**太字**`: Discord の太字をプリンタ太字で印刷
- `!underline on|off|2`: 下線。`2` は太線
- `__下線__`: Discord の下線をプリンタ下線で印刷
- `!doublestrike on|off`: 二重印字
- `!invert on|off`: 白黒反転
- `!rotate on|off`: 90度回転
- `!upsidedown on|off`: 倒立印字
- `!font a|b`: 内蔵フォント切り替え
- `!smoothing on|off`: スムージング
- `!printmode font=a bold=on double-width=on double-height=off underline=off`: 印字モード一括指定
- `!small on|off`: 小さいフォント
- `!size 1-8 1-8`: 横倍率・縦倍率
- `!normal`: 太字、下線、反転、回転、倍率、揃えを標準へ戻す
- `!reset`: プリンタ初期化
- `!linespacing 24` / `!linespacing default`: 行間
- `!charspacing 0`: 文字間隔
- `!tab`: 水平タブ
- `!tabs 8 16 24`: タブ位置
- `!feed 3`: 改行
- `!feeddots 48`: ドット単位紙送り
- `!position 120`: 横方向の絶対位置
- `!relative 24`: 横方向の相対移動
- `!margin 0`: 左マージン
- `!width 384`: 印字領域幅
- `!motion 203 203`: 基本計算ピッチ
- `!cut partial|partial3|full|none`: その場でカット
- `!drawer 0 80 240`: キャッシュドロアー用パルス
- `!buzzer 1 1 3`: ブザー

例:

```text
!center
領収書
!left
!rule -
!row 商品A | ¥500
!row 外税 | ¥40
!bold on
!size 2 1
!row 合計 | ¥540
!size 1 1
!bold off
```

ページモード:

```text
!page begin
!page area 0 0 384 300
!page direction left-to-right
!page position 20 40
!page relative 24
ページモード内の文字
!page print
!page end
```

注意:

- `!row` は `!small` や `!size` の状態を見て右側を揃えます。倍率を大きくすると使える文字数は減ります。
- `!img n` の番号は、その投稿に添付された画像だけを1始まりで数えます。絵文字画像や埋め込み画像は番号対象外です。
- `!img-notext` は画像ラベルを印字しませんが、`!preview` では確認用に `[画像n: ラベルなし]` と表示します。
- `!cut` は文字がカッター位置へ掛からないよう、既定で前後3行を送ってからその場でカットします。空行数は`CUT_FEED_LINES`で変更できます。
- ページモードは機種・ドライバー・現在状態により無視される命令があります。通常のレシートでは標準モードの `!left`、`!center`、`!right`、`!row`、`!bold`、`!size` を推奨します。

## 上級者向けコマンド

raw ESC/POS 印刷は誰でも利用できます（設定変更系など一部の危険コマンドのみ管理者限定）。スペースなしや途中の改行もそのまま解釈されます。

```text
!raw-escpos 1B 40 48 65 6C 6C 6F 0A
!raw-escpos 1B4048656C6C6F0A
```

raw ESC/POS は通常ヘッダー、通し番号、自動カットを追加しません。バイト列がそのままプリンタへ送られます。
