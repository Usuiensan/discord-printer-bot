package jp.usuiensan.carprintgateway

import android.util.Base64
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

data class PrintJob(
    val id: String,
    val label: String,
    val createdAt: String,
    val data: ByteArray
)

/**
 * Client for the print gateway protocol:
 *   GET  /health
 *   POST /mode {carMode:boolean}
 *   GET  /jobs/next?wait=25  -> 200 {job:{id,label,createdAt,data:base64}} / 204
 *   POST /jobs/{id}/ack {status:"printed"|"failed", error?:string}
 * All requests carry Authorization: Bearer <token>.
 */
class ApiClient(private val baseUrl: String, private val token: String) {

    @Volatile
    private var currentConnection: HttpURLConnection? = null

    /** Abort an in-flight long poll (used when the service stops). */
    fun cancelCurrent() {
        try {
            currentConnection?.disconnect()
        } catch (e: Exception) {
            // ignore
        }
    }

    fun health(): JSONObject {
        val (code, body) = request("GET", "/health", null, readTimeoutMs = 15_000)
        if (code !in 200..299) throw IOException("health HTTP $code: $body")
        return JSONObject(body)
    }

    fun setCarMode(carMode: Boolean) {
        val payload = JSONObject().put("carMode", carMode).toString()
        val (code, body) = request("POST", "/mode", payload, readTimeoutMs = 15_000)
        if (code !in 200..299) throw IOException("mode HTTP $code: $body")
    }

    /** Returns null when there is no job (204). */
    fun nextJob(waitSeconds: Int): PrintJob? {
        val (code, body) = request(
            "GET",
            "/jobs/next?wait=$waitSeconds",
            null,
            readTimeoutMs = (waitSeconds + 15) * 1000
        )
        if (code == 204) return null
        if (code !in 200..299) throw IOException("jobs/next HTTP $code: $body")
        val job = JSONObject(body).optJSONObject("job")
            ?: throw IOException("jobs/next: missing job object: $body")
        val dataBase64 = job.optString("data", "")
        val data = Base64.decode(dataBase64, Base64.DEFAULT)
        return PrintJob(
            id = job.optString("id", ""),
            label = job.optString("label", ""),
            createdAt = job.optString("createdAt", ""),
            data = data
        )
    }

    fun ack(jobId: String, printed: Boolean, error: String?) {
        val payload = JSONObject()
            .put("status", if (printed) "printed" else "failed")
        if (!printed && !error.isNullOrEmpty()) payload.put("error", error)
        val encodedId = URLEncoder.encode(jobId, "UTF-8")
        val (code, body) = request(
            "POST",
            "/jobs/$encodedId/ack",
            payload.toString(),
            readTimeoutMs = 15_000
        )
        if (code !in 200..299) throw IOException("ack HTTP $code: $body")
    }

    private fun request(
        method: String,
        path: String,
        jsonBody: String?,
        readTimeoutMs: Int
    ): Pair<Int, String> {
        val url = URL(baseUrl.trimEnd('/') + path)
        val conn = url.openConnection() as HttpURLConnection
        currentConnection = conn
        try {
            conn.requestMethod = method
            conn.connectTimeout = 10_000
            conn.readTimeout = readTimeoutMs
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("Accept", "application/json")
            if (jsonBody != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                val bytes = jsonBody.toByteArray(Charsets.UTF_8)
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { it.write(bytes) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            return Pair(code, body)
        } finally {
            if (currentConnection === conn) currentConnection = null
            conn.disconnect()
        }
    }
}
