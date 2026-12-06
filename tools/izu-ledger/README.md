# 伊豆旅行 立替登録フォーム

スマホから立替・入金・返金・出金を登録し、台帳集計と登録票印刷キューを持つ小さなWebアプリ。

- `server.mjs`: フォーム配信、台帳（JSON、atomic保存）、JAN照会（`src/janLookup.js`再利用）、印刷キュー
- `form.html`: 名前プルダウン、カメラバーコード連続読み取り（BarcodeDetector、無ければZXing）、レシート写真OCR（ブラウザ内Tesseract.js、店名・合計を初期入力）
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
