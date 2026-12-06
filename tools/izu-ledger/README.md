# 伊豆旅行 画像読み取り

スマホでバーコード・レシートを読み取り、Discord転載用のレシート風テキストを生成する小さなWebアプリ。台帳集計と登録票印刷キューは裏側に残っている。

- `server.mjs`: フォーム配信、台帳（JSON、atomic保存）、JAN照会（`src/janLookup.js`再利用）、印刷キュー
- `form.html`: カメラバーコード連続読み取り（BarcodeDetector、無ければZXing。iOS Chrome等でカメラ映像が使えない場合はバーコード写真からデコード）、レシート写真OCR（ブラウザ内Tesseract.js、店名・合計抽出）、レシート風テキスト生成＋コピー。名前・種別・プール・金額・店名・内容・備考の入力欄は無い
- `poller.mjs`: Android（Termux）想定の印刷ポーラー。キューをclaimしてePOS-Print/TCP9100へ送信しackする。結果不明のジョブは自動再印刷しない

## 環境変数
- `IZU_LEDGER_PASSCODE`（必須）: 参加者共有パスコード
- `IZU_LEDGER_POLLER_TOKEN`（必須）: ポーラー専用トークン
- `IZU_LEDGER_DATA_DIR`: 台帳・写真の保存先（既定 `/opt/izu-ledger-data`）
- `IZU_LEDGER_PORT`: 既定 8790
- `IZU_LEDGER_NAMES`: 名前リスト（カンマ区切り、未指定は名簿の確定＋検討者）
- `IZU_LEDGER_BOT_ENV`: JAN照会APIキーを読むbotの.env（値は出力しない）

## 現地運用
Androidスマホのテザリングにプリンター（UB-R04）を接続し、スマホで
`IZU_LEDGER_URL=https://izu.usuiensan.dev IZU_LEDGER_POLLER_TOKEN=... PRINTER_HOST=<プリンターIP> PRINTER_MODE=epos node poller.mjs`
を常駐させる。帰宅後はUB-R04のSSIDを自宅用に戻す。
