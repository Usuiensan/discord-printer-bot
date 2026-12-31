# 車内レシート印刷ゲートウェイ（Androidアプリ）

Pixel 10a 上で常駐し、CT100 の discord-printer-bot が描画した ESC/POS ジョブを
ゲートウェイサーバーからロングポーリングで受け取り、Wi-Fi テザリング先の
Epson TM-T70II + UB-R04 へ TCP 9100 で流すアプリ。最悪の場合は USB ホスト
送信にも切り替えられる。

- applicationId: `jp.usuiensan.carprintgateway`
- versionName: 0.1（versionCode は `-PversionCode=<n>` で CI から注入、既定 1）
- minSdk 26 / targetSdk 37 / compileSdk 37、AGP 9.3.2（Kotlin 内蔵）、Gradle 9.5.0
- Compose 不使用（素の Activity + View）、依存は androidx.core のみ

## プロトコル

ベースURL（既定 `https://print-gw.usuiensan.dev`）と Bearer トークンを
設定画面で入力・保存する。全リクエストに `Authorization: Bearer <token>`。

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/health` | `{ok, carMode, queued, phoneLastSeen}` |
| POST | `/mode` | `{carMode: boolean}` 車内モード ON/OFF |
| GET | `/jobs/next?wait=25` | 200 `{job:{id,label,createdAt,data:base64}}` / 204（ジョブなし） |
| POST | `/jobs/{id}/ack` | `{status:"printed"\|"failed", error?:string}` |

- 「開始」でフォアグラウンドサービス（`connectedDevice` 型）が起動し
  `POST /mode carMode=true` を送ってから 25 秒ロングポーリングを繰り返す。
- 「停止」（画面ボタン／常駐通知の停止アクション）で `carMode=false` を
  送ってから止まる（送信失敗でもローカル停止はする）。
- ネットワーク断時は 1 秒→最大 60 秒の指数バックオフで再接続する。
  ジョブはサーバー側キューに残る。
- 印刷済みジョブ ID を SharedPreferences に永続化（ack 前に commit）し、
  再配信されたら印刷せず ack `printed` のみ再送する（重複印刷防止）。

## 使い方

1. ベースURLとトークンを入力して「設定を保存」。
2. 印刷先を選ぶ。
   - **Wi-Fi**: プリンターIP を手動指定（既定 `192.168.68.60`）するか、
     「プリンター探索」で見つけた候補をタップして保存する。
     探索は (1) ENPC（UDP 3289 ブロードキャスト、`EPSONP` probe と
     `EPSONQ` query の両方を送信し応答元 IP と機種名を取得）と
     (2) ローカルインターフェース（テザリング AP 側を含む）の /24 に対する
     TCP 9100 スキャンの両方を行う。
   - **USB**: Epson（VID `0x04B8`）デバイスを列挙し、権限リクエスト後に
     バルク OUT エンドポイントへチャンク送信する。USB 接続時は
     `USB_DEVICE_ATTACHED` で自動検出して権限をリクエストする。
3. 「テスト印刷」で疎通確認（「テスト印刷」＋日時＋カット、Shift_JIS +
   `FS &` 漢字モード）。
4. 「開始（車内モードON）」で常駐開始。常駐通知に状態が出る。
5. 共有シートからテキスト／画像を受けて直接印刷もできる
   （サービス停止中でも可。テキストは Shift_JIS・32 桁折り返し、
   画像は 384 ドット幅に縮小して `GS v 0` ラスタ化）。

ログ欄に直近の状態・エラーが出る。

## Pixel 10a テザリング設定（車内運用）

プリンター（UB-R04）は自宅 Wi-Fi の設定のまま車内でも繋がるよう、
スマホのテザリングを自宅 AP と同一条件にする。

1. 設定 → ネットワークとインターネット → アクセスポイントとテザリング →
   Wi-Fi アクセスポイント。
2. アクセスポイント名（SSID）とパスワードを**自宅 Wi-Fi と同一**にする。
   これで UB-R04 側の設定変更なしに、車内ではスマホ AP に、自宅では
   自宅 AP に自動で繋がる。
3. セキュリティは **WPA2**（WPA3 のみだと UB-R04 が繋がらない場合がある。
   「WPA2/WPA3」遷移モードでも不可なら WPA2 固定）。
4. 帯域は **2.4 GHz**（UB-R04 は 2.4 GHz のみ。5 GHz / 6 GHz だと見えない）。
   Pixel の設定項目名は「アクセスポイントの帯域」で 2.4 GHz を選ぶ。
5. 「自動的にオフにする」はオフ推奨（プリンターが切断中に AP が消えるのを防ぐ）。
6. プリンターの IP は AP の DHCP で変わり得る。車内で最初に「プリンター探索」を
   実行して IP を保存し直すこと（自宅の `192.168.68.60` とは別サブネットになる）。
   UB-R04 側を固定 IP にしている場合は、テザリングのサブネット
   （Pixel は通常 `192.168.x.0/24`、端末ごとに変わる）と合わないと繋がらないので、
   車内運用では DHCP にしておくのが無難。
7. アプリの電池最適化を除外する（設定画面の「電池最適化の設定を開く」から
   このアプリを「制限なし」に）。フォアグラウンドサービス＋ WakeLock で
   常駐するが、メーカー最適化でロングポーリングが止まるのを避けるため。

## ビルド（GitHub Actions 前提）

この VM には Java / Android SDK が無いため、ビルドは CI で行う。
`.github/workflows` はリポジトリ直下に親が作成する。CI 手順の要件:

- JDK 17（temurin 推奨）をセットアップ
- Android SDK（compileSdk 37 / build-tools）— `android-actions/setup-android` 等
- 作業ディレクトリは `android-gateway/`
- デバッグ: `./gradlew assembleDebug`
  → `app/build/outputs/apk/debug/app-debug.apk`
- リリース: `./gradlew assembleRelease -PversionCode=<run_number 等>`
  → `app/build/outputs/apk/release/app-release-unsigned.apk`
  （署名は CI 側で keystore を注入して行う。このリポジトリには署名設定なし）
- Gradle wrapper（9.5.0）同梱済み。`gradle-wrapper.jar` も含む。

ローカルに JDK 17 + Android SDK がある環境なら同じコマンドでビルドできる。

## 実機確認チェックリスト（未確認項目）

ビルド・実機ともに未確認。初回は以下を順に潰すこと。

- [ ] CI で `assembleDebug` / `assembleRelease` が通る（AGP 9.3.2 内蔵 Kotlin で
      `.kt` がコンパイルできるか、core-ktx 1.17.0 の解決）
- [ ] インストール後、通知権限ダイアログ → 許可で常駐通知が出る
- [ ] 「接続確認 (/health)」で `ok=true` が返る（トークン・URL）
- [ ] 自宅 Wi-Fi でテスト印刷（`192.168.68.60:9100`）が文字化けなく出てカットされる
- [ ] テザリング（2.4 GHz / WPA2 / 自宅と同一 SSID）で UB-R04 が接続し、
      「プリンター探索」で ENPC 応答または 9100 スキャンのどちらかで IP が見つかる
- [ ] 探索で保存した IP でテスト印刷できる
- [ ] 「開始」→ サーバー側 `carMode=true`、ジョブ投入 → 印刷 → ack `printed`
- [ ] 印刷後に ack を落とした状態（機内モード等）で再配信されても二重印刷しない
- [ ] ネットワーク断（機内モード ON/OFF）でバックオフ再接続し、キュー内ジョブが印刷される
- [ ] 通知の「停止」で止まり、サーバー側 `carMode=false` になる
- [ ] 画面 OFF・長時間（1 時間以上）放置でもロングポーリングが生きている
      （電池最適化除外の効果確認）
- [ ] USB 接続で権限ダイアログが出て、USB 印刷先でテスト印刷できる
      （TM-T70II は USB と Wi-Fi 排他。USB 接続中は Wi-Fi 印刷が止まる点に注意し、
      戻す場合はプリンター電源入れ直し）
- [ ] 共有シートからテキスト（日本語・長文折り返し）と画像（写真）が印刷できる
- [ ] サービス停止中の共有印刷が動く
