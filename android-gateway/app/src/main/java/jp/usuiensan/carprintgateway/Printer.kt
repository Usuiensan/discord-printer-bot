package jp.usuiensan.carprintgateway

import android.content.Context
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket

/** Sends raw ESC/POS bytes to the configured printer. Blocking; call off the UI thread. */
object Printer {
    const val RAW_PORT = 9100

    fun send(context: Context, data: ByteArray) {
        when (Prefs.target(context)) {
            PrintTarget.WIFI -> sendWifi(Prefs.printerIp(context), data)
            PrintTarget.USB -> UsbPrinter.send(context, data)
        }
    }

    fun sendWifi(ip: String, data: ByteArray) {
        if (ip.isBlank()) throw IOException("プリンターIPが未設定です")
        Socket().use { socket ->
            socket.connect(InetSocketAddress(ip, RAW_PORT), 5_000)
            socket.soTimeout = 10_000
            val out = socket.getOutputStream()
            out.write(data)
            out.flush()
            // Half-close so the printer sees end-of-job, then drain briefly.
            try {
                socket.shutdownOutput()
            } catch (e: Exception) {
                // ignore
            }
        }
    }
}
