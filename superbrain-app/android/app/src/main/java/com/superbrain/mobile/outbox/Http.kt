package com.superbrain.mobile.outbox

import okhttp3.Call
import okhttp3.EventListener
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Requests to the user's server and hubs. Redirects are never followed, so a key only goes to
 * the address it was set for. Nothing is logged.
 */
object Http {
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .build()

    /** More than any real reply: 200 posts with the longest summaries. */
    private const val MAX_BYTES = 16L * 1024 * 1024

    class Answer(val reply: Reply, val body: JSONObject?, val dateMillis: Long?)

    fun request(method: String, url: String, headers: Map<String, String>, json: JSONObject? = null): Answer {
        var sent = false
        return try {
            val body = json?.toString()?.toRequestBody("application/json".toMediaType())
            val builder = Request.Builder().url(url).method(method, body)
            headers.forEach { (name, value) -> builder.header(name, value) }
            val call = client.newBuilder()
                .eventListener(object : EventListener() {
                    override fun requestHeadersStart(call: Call) {
                        sent = true
                    }
                })
                .build()
                .newCall(builder.build())
            call.execute().use { response ->
                val text = try {
                    response.body?.takeUnless { it.source().request(MAX_BYTES + 1) }?.string()
                } catch (e: java.io.IOException) {
                    null
                }
                val parsed = text?.let { runCatching { JSONObject(it) }.getOrNull() }
                Answer(
                    Reply(
                        status = response.code,
                        saveState = response.header("X-SuperBrain-Save-State"),
                        shortcode = response.header("X-SuperBrain-Shortcode"),
                        alreadySaved = response.header("X-SuperBrain-Already-Saved")?.toBooleanStrictOrNull(),
                        retryAfterSeconds = response.header("Retry-After")?.toLongOrNull(),
                        skipped = parsed?.optJSONArray("skipped")?.strings() ?: emptyList(),
                    ),
                    parsed,
                    response.headers.getDate("Date")?.time,
                )
            }
        } catch (e: Exception) {
            // Includes addresses and keys OkHttp cannot use; the message could name them
            Answer(Reply(status = null, maybeDelivered = sent), null, null)
        }
    }
}
