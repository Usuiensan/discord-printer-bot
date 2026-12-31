package jp.usuiensan.carprintgateway

import android.Manifest
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

class MainActivity : Activity() {

    private lateinit var baseUrlField: EditText
    private lateinit var tokenField: EditText
    private lateinit var printerIpField: EditText
    private lateinit var wifiRadio: RadioButton
    private lateinit var usbRadio: RadioButton
    private lateinit var statusLabel: TextView
    private lateinit var logView: TextView
    private lateinit var discoveryContainer: LinearLayout
    private lateinit var discoverButton: Button

    @Volatile
    private var discovering = false

    private val logListener: () -> Unit = {
        runOnUiThread { refreshLogAndStatus() }
    }

    private val usbPermissionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != UsbPrinter.ACTION_USB_PERMISSION) return
            val device = extractUsbDevice(intent)
            val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
            if (device != null) {
                LogStore.log(
                    "USB権限${if (granted) "許可" else "拒否"}: " +
                        UsbPrinter.describe(this@MainActivity, device)
                )
            } else {
                LogStore.log("USB権限${if (granted) "許可" else "拒否"}")
            }
            toast(if (granted) "USB権限が許可されました" else "USB権限が拒否されました")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildUi()
        loadSettingsIntoUi()
        registerUsbPermissionReceiver()
        requestNotificationPermission()
        LogStore.addListener(logListener)
        refreshLogAndStatus()
        if (savedInstanceState == null) {
            handleIncomingIntent(intent)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        refreshLogAndStatus()
    }

    override fun onDestroy() {
        LogStore.removeListener(logListener)
        try {
            unregisterReceiver(usbPermissionReceiver)
        } catch (e: Exception) {
            // ignore
        }
        super.onDestroy()
    }

    // ---- UI construction (plain Views, no Compose) ----

    private fun buildUi() {
        val padding = dp(16)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
        }

        statusLabel = TextView(this).apply { textSize = 16f }
        root.addView(statusLabel)

        root.addView(label("ベースURL"))
        baseUrlField = field(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        root.addView(baseUrlField)

        root.addView(label("Bearerトークン"))
        tokenField = field(
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        )
        root.addView(tokenField)

        root.addView(label("印刷先"))
        val radioGroup = RadioGroup(this).apply { orientation = RadioGroup.HORIZONTAL }
        wifiRadio = RadioButton(this).apply { text = "Wi-Fi (TCP 9100)" }
        usbRadio = RadioButton(this).apply { text = "USB" }
        radioGroup.addView(wifiRadio)
        radioGroup.addView(usbRadio)
        root.addView(radioGroup)

        root.addView(label("プリンターIP（Wi-Fi時）"))
        printerIpField = field(InputType.TYPE_CLASS_TEXT)
        root.addView(printerIpField)

        discoverButton = button("プリンター探索（ENPC + 9100スキャン）") { discoverPrinters() }
        root.addView(discoverButton)
        discoveryContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }
        root.addView(discoveryContainer)

        root.addView(button("設定を保存") {
            saveSettingsFromUi()
            toast("保存しました")
            LogStore.log("設定保存")
        })

        val serviceRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        serviceRow.addView(button("開始（車内モードON）") { startGateway() }, weightParams())
        serviceRow.addView(button("停止") { stopGateway() }, weightParams())
        root.addView(serviceRow)

        val testRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        testRow.addView(button("テスト印刷") { testPrint() }, weightParams())
        testRow.addView(button("接続確認 (/health)") { checkHealth() }, weightParams())
        root.addView(testRow)

        root.addView(button("USBプリンター確認 / 権限リクエスト") { checkUsb() })
        root.addView(button("電池最適化の設定を開く") {
            try {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } catch (e: Exception) {
                toast("設定画面を開けませんでした: ${e.message}")
            }
        })

        root.addView(label("ログ"))
        logView = TextView(this).apply {
            textSize = 12f
            typeface = android.graphics.Typeface.MONOSPACE
            setTextIsSelectable(true)
        }
        root.addView(logView)

        val scroll = ScrollView(this)
        scroll.addView(
            root,
            ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        )
        setContentView(scroll)
    }

    private fun label(text: String): TextView = TextView(this).apply {
        this.text = text
        textSize = 14f
        setPadding(0, dp(12), 0, dp(4))
    }

    private fun field(inputType: Int): EditText = EditText(this).apply {
        this.inputType = inputType
        layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        )
    }

    private fun button(text: String, onClick: () -> Unit): Button = Button(this).apply {
        this.text = text
        setOnClickListener { onClick() }
    }

    private fun weightParams(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    // ---- settings ----

    private fun loadSettingsIntoUi() {
        baseUrlField.setText(Prefs.baseUrl(this))
        tokenField.setText(Prefs.token(this))
        printerIpField.setText(Prefs.printerIp(this))
        when (Prefs.target(this)) {
            PrintTarget.WIFI -> wifiRadio.isChecked = true
            PrintTarget.USB -> usbRadio.isChecked = true
        }
    }

    private fun saveSettingsFromUi() {
        Prefs.saveSettings(
            context = this,
            baseUrl = baseUrlField.text.toString(),
            token = tokenField.text.toString(),
            printerIp = printerIpField.text.toString(),
            target = if (usbRadio.isChecked) PrintTarget.USB else PrintTarget.WIFI
        )
    }

    // ---- actions ----

    private fun startGateway() {
        saveSettingsFromUi()
        if (Prefs.token(this).isEmpty()) {
            toast("トークンが未入力です")
            return
        }
        requestNotificationPermission()
        try {
            GatewayService.start(this)
            LogStore.log("開始ボタン")
        } catch (e: Exception) {
            LogStore.log("サービス開始失敗: ${e.message}")
            toast("開始失敗: ${e.message}")
        }
        refreshLogAndStatus()
    }

    private fun stopGateway() {
        try {
            GatewayService.stop(this)
            LogStore.log("停止ボタン")
        } catch (e: Exception) {
            LogStore.log("サービス停止失敗: ${e.message}")
        }
        refreshLogAndStatus()
    }

    private fun testPrint() {
        saveSettingsFromUi()
        runAsync("テスト印刷") {
            Printer.send(this, EscPos.testPrint())
            "テスト印刷を送信しました"
        }
    }

    private fun checkHealth() {
        saveSettingsFromUi()
        runAsync("接続確認") {
            val json = ApiClient(Prefs.baseUrl(this), Prefs.token(this)).health()
            "health: ok=${json.optBoolean("ok")} carMode=${json.optBoolean("carMode")} " +
                "queued=${json.optInt("queued")} phoneLastSeen=${json.optString("phoneLastSeen")}"
        }
    }

    private fun checkUsb() {
        val devices = UsbPrinter.findEpsonDevices(this)
        if (devices.isEmpty()) {
            LogStore.log("USB: Epsonデバイスなし")
            toast("USB接続のEpsonプリンターが見つかりません")
            return
        }
        for (device in devices) {
            LogStore.log("USB: ${UsbPrinter.describe(this, device)}")
        }
        val manager = UsbPrinter.usbManager(this)
        val needsPermission = devices.firstOrNull { !manager.hasPermission(it) }
        if (needsPermission != null) {
            UsbPrinter.requestPermission(this, needsPermission)
        } else {
            toast("USBプリンター使用可能です")
        }
    }

    private fun discoverPrinters() {
        if (discovering) return
        saveSettingsFromUi()
        discovering = true
        discoverButton.isEnabled = false
        discoveryContainer.removeAllViews()
        LogStore.log("プリンター探索開始")
        Thread {
            val results = try {
                Discovery.discover(this)
            } catch (e: Exception) {
                LogStore.log("探索エラー: ${e.message}")
                emptyList()
            }
            runOnUiThread {
                discovering = false
                discoverButton.isEnabled = true
                if (results.isEmpty()) {
                    LogStore.log("探索結果なし（テザリング/プリンターの接続を確認）")
                    toast("プリンターが見つかりませんでした")
                } else {
                    LogStore.log("探索結果 ${results.size}件")
                    for (result in results) {
                        val resultButton = Button(this).apply {
                            text = "${result.ip}  [${result.source}] ${result.detail}"
                            setOnClickListener {
                                printerIpField.setText(result.ip)
                                wifiRadio.isChecked = true
                                saveSettingsFromUi()
                                LogStore.log("プリンターIPを ${result.ip} に設定")
                                toast("${result.ip} を保存しました")
                            }
                        }
                        discoveryContainer.addView(resultButton)
                    }
                }
            }
        }.apply { isDaemon = true }.start()
    }

    // ---- share sheet / USB attach ----

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        when (intent.action) {
            Intent.ACTION_SEND -> handleShare(intent)
            UsbManager.ACTION_USB_DEVICE_ATTACHED -> {
                val device = extractUsbDevice(intent)
                if (device != null) {
                    LogStore.log("USB接続検出: ${UsbPrinter.describe(this, device)}")
                    if (device.vendorId == UsbPrinter.EPSON_VENDOR_ID &&
                        !UsbPrinter.usbManager(this).hasPermission(device)
                    ) {
                        UsbPrinter.requestPermission(this, device)
                    }
                }
            }
        }
    }

    private fun handleShare(intent: Intent) {
        val type = intent.type ?: return
        // Print with the saved settings even if the service is stopped.
        when {
            type == "text/plain" -> {
                val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
                val body = intent.getStringExtra(Intent.EXTRA_TEXT) ?: ""
                val text = if (!subject.isNullOrBlank() && !body.contains(subject)) {
                    "$subject\n$body"
                } else {
                    body
                }
                if (text.isBlank()) {
                    toast("共有テキストが空です")
                    return
                }
                LogStore.log("共有テキスト受信 (${text.length}文字)")
                runAsync("共有テキスト印刷") {
                    Printer.send(this, EscPos.textToEscPos(text))
                    "共有テキストを印刷しました"
                }
            }
            type.startsWith("image/") -> {
                val uri = extractStreamUri(intent)
                if (uri == null) {
                    toast("共有画像が取得できませんでした")
                    return
                }
                LogStore.log("共有画像受信: $uri")
                runAsync("共有画像印刷") {
                    val bitmap = decodeBitmap(uri)
                        ?: throw IllegalStateException("画像を読み込めませんでした")
                    try {
                        Printer.send(this, EscPos.imageToEscPos(bitmap))
                    } finally {
                        bitmap.recycle()
                    }
                    "共有画像を印刷しました"
                }
            }
        }
    }

    private fun decodeBitmap(uri: Uri): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, bounds)
        } ?: return null
        var sampleSize = 1
        while (bounds.outWidth / sampleSize > 1024) {
            sampleSize *= 2
        }
        val options = BitmapFactory.Options().apply { inSampleSize = sampleSize }
        return contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, options)
        }
    }

    private fun extractStreamUri(intent: Intent): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
        }
    }

    private fun extractUsbDevice(intent: Intent): UsbDevice? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(UsbManager.EXTRA_DEVICE) as? UsbDevice
        }
    }

    // ---- helpers ----

    private fun runAsync(label: String, block: () -> String) {
        Thread {
            try {
                val message = block()
                LogStore.log("$label: $message")
                runOnUiThread { toast(message) }
            } catch (e: Exception) {
                LogStore.log("$label 失敗: ${e.message}")
                runOnUiThread { toast("$label 失敗: ${e.message}") }
            }
        }.apply { isDaemon = true }.start()
    }

    private fun refreshLogAndStatus() {
        if (!::logView.isInitialized) return
        logView.text = LogStore.text()
        statusLabel.text = if (GatewayService.isRunning) {
            "状態: 車内モード稼働中"
        } else {
            "状態: 停止中"
        }
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    private fun registerUsbPermissionReceiver() {
        val filter = IntentFilter(UsbPrinter.ACTION_USB_PERMISSION)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(usbPermissionReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(usbPermissionReceiver, filter)
        }
    }
}
