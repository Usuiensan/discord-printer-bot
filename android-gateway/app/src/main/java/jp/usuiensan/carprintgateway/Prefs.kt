package jp.usuiensan.carprintgateway

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray

enum class PrintTarget { WIFI, USB }

object Prefs {
    private const val NAME = "gateway_prefs"
    private const val KEY_BASE_URL = "base_url"
    private const val KEY_TOKEN = "token"
    private const val KEY_PRINTER_IP = "printer_ip"
    private const val KEY_TARGET = "print_target"
    private const val KEY_PRINTED_IDS = "printed_job_ids"

    const val DEFAULT_BASE_URL = "https://print-gw.usuiensan.dev"
    const val DEFAULT_PRINTER_IP = "192.168.68.60"
    private const val MAX_PRINTED_IDS = 500

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    fun baseUrl(context: Context): String =
        prefs(context).getString(KEY_BASE_URL, DEFAULT_BASE_URL)?.trim()?.trimEnd('/')
            ?.ifEmpty { DEFAULT_BASE_URL } ?: DEFAULT_BASE_URL

    fun token(context: Context): String =
        prefs(context).getString(KEY_TOKEN, "")?.trim() ?: ""

    fun printerIp(context: Context): String =
        prefs(context).getString(KEY_PRINTER_IP, DEFAULT_PRINTER_IP)?.trim()
            ?.ifEmpty { DEFAULT_PRINTER_IP } ?: DEFAULT_PRINTER_IP

    fun target(context: Context): PrintTarget =
        if (prefs(context).getString(KEY_TARGET, PrintTarget.WIFI.name) == PrintTarget.USB.name) {
            PrintTarget.USB
        } else {
            PrintTarget.WIFI
        }

    fun saveSettings(
        context: Context,
        baseUrl: String,
        token: String,
        printerIp: String,
        target: PrintTarget
    ) {
        prefs(context).edit()
            .putString(KEY_BASE_URL, baseUrl.trim().trimEnd('/'))
            .putString(KEY_TOKEN, token.trim())
            .putString(KEY_PRINTER_IP, printerIp.trim())
            .putString(KEY_TARGET, target.name)
            .apply()
    }

    fun savePrinterIp(context: Context, ip: String) {
        prefs(context).edit().putString(KEY_PRINTER_IP, ip.trim()).apply()
    }

    // ---- printed job id de-duplication (ordered, capped) ----

    @Synchronized
    fun isPrinted(context: Context, jobId: String): Boolean =
        loadPrintedIds(context).contains(jobId)

    @Synchronized
    fun markPrinted(context: Context, jobId: String) {
        val ids = loadPrintedIds(context)
        if (!ids.contains(jobId)) {
            ids.add(jobId)
            while (ids.size > MAX_PRINTED_IDS) ids.removeAt(0)
            val array = JSONArray()
            for (id in ids) array.put(id)
            // commit(): must survive process death before we ack, otherwise a
            // redelivered job could be printed twice.
            prefs(context).edit().putString(KEY_PRINTED_IDS, array.toString()).commit()
        }
    }

    private fun loadPrintedIds(context: Context): MutableList<String> {
        val raw = prefs(context).getString(KEY_PRINTED_IDS, null) ?: return mutableListOf()
        return try {
            val array = JSONArray(raw)
            val list = mutableListOf<String>()
            for (i in 0 until array.length()) list.add(array.optString(i))
            list
        } catch (e: Exception) {
            mutableListOf()
        }
    }
}
