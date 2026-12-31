package jp.usuiensan.carprintgateway

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service that long-polls the gateway for print jobs and
 * forwards them to the printer. Started/stopped from MainActivity or
 * the persistent notification's stop action.
 */
class GatewayService : Service() {

    @Volatile
    private var running = false

    @Volatile
    private var statusText = "待機中"

    private var workerThread: Thread? = null
    private var apiClient: ApiClient? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopGateway(sendModeOff = true)
                return START_NOT_STICKY
            }
            else -> {
                if (!running) {
                    startGateway()
                } else {
                    updateNotification()
                }
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        // Covers stopService() from outside; stopGateway() already ran
        // for the normal stop path, in which case running is false.
        if (running) {
            stopGateway(sendModeOff = true)
        }
        super.onDestroy()
    }

    private fun startGateway() {
        running = true
        isRunning = true
        generation++
        statusText = "接続中…"
        createNotificationChannel()
        startForegroundWithType(buildNotification())
        acquireWakeLock()
        LogStore.log("サービス開始")

        val client = ApiClient(Prefs.baseUrl(this), Prefs.token(this))
        apiClient = client
        val thread = Thread({ pollLoop(client) }, "gateway-poll")
        thread.isDaemon = true
        workerThread = thread
        thread.start()
    }

    private fun stopGateway(sendModeOff: Boolean) {
        val wasRunning = running
        running = false
        isRunning = false
        apiClient?.cancelCurrent()
        workerThread?.interrupt()
        workerThread = null
        if (sendModeOff && wasRunning) {
            // Best effort: tell the server car mode is off. Local stop
            // happens regardless of whether this succeeds.
            val client = apiClient
            val stopGeneration = generation
            if (client != null) {
                Thread {
                    // If the service was restarted immediately, the new
                    // session owns carMode; do not send a stale OFF.
                    if (generation != stopGeneration) return@Thread
                    try {
                        client.setCarMode(false)
                        LogStore.log("車内モードOFF送信")
                    } catch (e: Exception) {
                        LogStore.log("車内モードOFF送信失敗: ${e.message}")
                    }
                }.apply { isDaemon = true }.start()
            }
        }
        apiClient = null
        releaseWakeLock()
        LogStore.log("サービス停止")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun pollLoop(client: ApiClient) {
        var modeSent = false
        var backoffMs = 1_000L
        while (running) {
            try {
                if (!modeSent) {
                    client.setCarMode(true)
                    modeSent = true
                    LogStore.log("車内モードON送信")
                }
                setStatus("ジョブ待機中")
                val job = client.nextJob(waitSeconds = 25)
                backoffMs = 1_000L
                if (job != null) {
                    handleJob(client, job)
                }
            } catch (e: InterruptedException) {
                break
            } catch (e: Exception) {
                if (!running) break
                LogStore.log("ポーリングエラー: ${e.message}（${backoffMs / 1000}秒後に再接続）")
                setStatus("再接続待ち: ${e.message}")
                try {
                    Thread.sleep(backoffMs)
                } catch (ie: InterruptedException) {
                    break
                }
                backoffMs = minOf(backoffMs * 2, 60_000L)
            }
        }
    }

    private fun handleJob(client: ApiClient, job: PrintJob) {
        if (job.id.isEmpty()) {
            LogStore.log("IDのないジョブを受信、破棄")
            return
        }
        if (Prefs.isPrinted(this, job.id)) {
            // Already printed but the ack was lost; ack again without
            // printing a duplicate.
            LogStore.log("再配信ジョブ ${job.id} (${job.label}): 印刷済みのためackのみ再送")
            client.ack(job.id, printed = true, error = null)
            return
        }
        setStatus("印刷中: ${job.label}")
        LogStore.log("ジョブ受信 ${job.id} (${job.label}, ${job.data.size} bytes)")
        try {
            Printer.send(this, job.data)
        } catch (e: Exception) {
            LogStore.log("印刷失敗 ${job.id}: ${e.message}")
            setStatus("印刷失敗: ${e.message}")
            try {
                client.ack(job.id, printed = false, error = e.message ?: e.toString())
            } catch (ackError: Exception) {
                LogStore.log("ack(failed)送信失敗 ${job.id}: ${ackError.message}")
                throw ackError
            }
            return
        }
        // Persist before acking so a lost ack cannot cause a reprint.
        Prefs.markPrinted(this, job.id)
        LogStore.log("印刷完了 ${job.id}")
        setStatus("印刷完了: ${job.label}")
        client.ack(job.id, printed = true, error = null)
    }

    // ---- notification ----

    private fun setStatus(text: String) {
        statusText = text
        updateNotification()
    }

    private fun updateNotification() {
        if (!running) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, GatewayService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_print)
            .setContentTitle("車内レシート印刷ゲートウェイ")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openIntent)
            .addAction(0, "停止", stopIntent)
            .build()
    }

    private fun createNotificationChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "印刷ゲートウェイ常駐",
            NotificationManager.IMPORTANCE_LOW
        )
        channel.description = "車内モード中の常駐通知"
        manager.createNotificationChannel(channel)
    }

    private fun startForegroundWithType(notification: Notification) {
        // FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE exists from API 30.
        // On Android 14+ the type must also match the manifest declaration
        // and the FOREGROUND_SERVICE_CONNECTED_DEVICE permission.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    // ---- wake lock ----

    private fun acquireWakeLock() {
        try {
            val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
            val lock = powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "carprintgateway:poll"
            )
            lock.setReferenceCounted(false)
            lock.acquire()
            wakeLock = lock
        } catch (e: Exception) {
            LogStore.log("WakeLock取得失敗: ${e.message}")
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (e: Exception) {
            // ignore
        }
        wakeLock = null
    }

    companion object {
        private const val CHANNEL_ID = "gateway"
        private const val NOTIFICATION_ID = 1001
        const val ACTION_START = "jp.usuiensan.carprintgateway.START"
        const val ACTION_STOP = "jp.usuiensan.carprintgateway.STOP"

        @Volatile
        var isRunning: Boolean = false
            private set

        /** Incremented on each start; guards stale mode-OFF sends. */
        @Volatile
        private var generation: Int = 0

        fun start(context: Context) {
            val intent = Intent(context, GatewayService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, GatewayService::class.java).setAction(ACTION_STOP)
            // Service is already in the foreground when this is used;
            // startService delivers the stop action to it.
            context.startService(intent)
        }
    }
}
