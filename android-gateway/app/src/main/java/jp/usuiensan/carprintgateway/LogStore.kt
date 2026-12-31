package jp.usuiensan.carprintgateway

import android.util.Log
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList

/** In-process log shared between the service and the activity. */
object LogStore {
    private const val MAX_LINES = 200
    private val lines = ArrayDeque<String>()
    private val listeners = CopyOnWriteArrayList<() -> Unit>()

    @Synchronized
    fun log(message: String) {
        val time = SimpleDateFormat("HH:mm:ss", Locale.JAPAN).format(Date())
        val line = "$time $message"
        lines.addLast(line)
        while (lines.size > MAX_LINES) lines.removeFirst()
        Log.i("CarPrintGateway", message)
        for (listener in listeners) {
            try {
                listener()
            } catch (e: Exception) {
                // ignore listener failures
            }
        }
    }

    @Synchronized
    fun text(): String = lines.joinToString("\n")

    fun addListener(listener: () -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }
}
