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
 * Requests to the user's server. Redirects are never followed, so a key only goes to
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

    /** Where a link leads, without going there. null when it doesn't redirect or gives no answer in time. */
    fun redirect(url: String): String? = runCatching {
        client.newBuilder().callTimeout(4, TimeUnit.SECONDS).build()
            .newCall(Request.Builder().url(url).head().build()).execute().use { response ->
                if (response.isRedirect) response.header("Location")?.let { response.request.url.resolve(it) }?.toString()
                else null
            }
    }.getOrNull()

    fun request(method: String, url: String, headers: Map<String, String>, json: JSONObject? = null): Reply {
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
                Reply(
                    status = response.code,
                    saveState = response.header("X-SuperBrain-Save-State"),
                    shortcode = response.header("X-SuperBrain-Shortcode"),
                    alreadySaved = response.header("X-SuperBrain-Already-Saved")?.toBooleanStrictOrNull(),
                    retryAfterSeconds = response.header("Retry-After")?.toLongOrNull(),
                )
            }
        } catch (e: Exception) {
            // Includes addresses and keys OkHttp cannot use; the message could name them
            Reply(status = null, maybeDelivered = sent)
        }
    }
}
