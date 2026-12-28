package com.superbrain.mobile.outbox

import okhttp3.Call
import okhttp3.EventListener
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/* Signed requests to group hosts (section 5). Nothing is logged. */

/** address null: it cannot be reached from outside. */
data class HostRef(val id: String, val address: String?) {
    fun toJson(): JSONObject = JSONObject().put("id", id).put("address", address ?: JSONObject.NULL)

    companion object {
        fun list(array: JSONArray): List<HostRef> = array.objects()
            .map { HostRef(it.getString("id"), it.text("address")) }
    }
}

/** The user's own server, when it is also a host. */
data class OwnServer(val url: String, val hostId: String)

/** A reply whose signature was the host's. */
class HostReply(
    val hostId: String,
    val status: Int,
    val body: ByteArray,
    val retryAfterSeconds: Long? = null,
    val dateMillis: Long? = null,
) {
    fun text() = String(body, Charsets.UTF_8)
    fun json(): JSONObject? = runCatching { JSONObject(text()) }.getOrNull()
    fun errorCode(): String? = json()?.optJSONObject("error")?.text("code")
}

/** [reply] is null when the host gave no signed one; the request may still have reached it. */
class Attempt(val reply: HostReply?, val maybeDelivered: Boolean = false)

private val IPV4 = Regex("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})")

/** Whether a name or address can only be on this device or its own network. */
fun isLocalHost(host: String): Boolean {
    if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".home.arpa")) return true
    IPV4.matchEntire(host)?.let { match ->
        val (a, b) = match.destructured.toList().map { it.toInt() }
        return a == 10 || a == 127 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254)
            || (a == 100 && b in 64..127) // Tailscale, which encrypts what it carries
    }
    if (':' !in host) return false
    val first = host.substringBefore(':').toIntOrNull(16)
    return host == "::1" || (first != null && (first and 0xFE00 == 0xFC00 || first and 0xFFC0 == 0xFE80))
}

/** https, or plain http to a local address. */
fun isAllowedUrl(url: HttpUrl): Boolean = url.isHttps || isLocalHost(url.host)

/** The origin of an address a record, link or code names, or null when it may not be used. */
private fun origin(address: String): String? = address.toHttpUrlOrNull()?.takeIf(::isAllowedUrl)?.let {
    it.newBuilder().encodedPath("/").query(null).fragment(null).username("").password("")
        .build().toString().removeSuffix("/")
}

class HostClient(
    private val marks: Marks,
    private val own: OwnServer? = null,
    private val now: () -> Long = System::currentTimeMillis,
    connectMillis: Long = 4_000,
    private val readMillis: Long = 8_000,
) {
    // A host that is off costs one connect timeout per address it has, a silent one the read timeout
    private val client = base.newBuilder()
        .connectTimeout(connectMillis, TimeUnit.MILLISECONDS)
        .readTimeout(readMillis, TimeUnit.MILLISECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .callTimeout(30, TimeUnit.SECONDS)
        .build()

    /** The one that last worked first, those that last failed at the end. */
    fun ordered(hosts: List<HostRef>): List<HostRef> {
        fun rank(host: HostRef) = when {
            marks.get("worked:${host.id}") != null -> 0
            marks.get("failed:${host.id}") == null -> 1
            else -> 2
        }
        return hosts.sortedWith(
            compareBy<HostRef> { rank(it) }
                .thenByDescending { marks.get("worked:${it.id}") ?: 0 }
                .thenBy { marks.get("failed:${it.id}") ?: 0 }
        )
    }

    /** The user's own server at the address they set, then at its public one. */
    private fun addresses(host: HostRef): List<String> {
        val configured = own?.takeIf { it.hostId == host.id }?.url?.trimEnd('/')
        val named = host.address?.let(::origin)
        return listOfNotNull(configured, named).distinct()
    }

    /**
     * Which server is at each of up to 3 addresses, asked at the same time with an unsigned
     * GET /g/v1. Those that don't answer as a host are left out.
     */
    fun find(addresses: List<String>): List<HostRef> {
        val found = addresses.take(3).mapNotNull(::origin).distinct().map { base ->
            var answer: Pair<HostRef, Long?>? = null
            val asking = thread { answer = about(base) }
            asking to { answer }
        }.mapNotNull { (asking, answer) ->
            asking.join()
            answer()
        }
        for ((host, offset) in found) {
            // Unsigned, so it only fills a gap: a signed "clock" refusal corrects it anyway
            if (offset != null && marks.get("offset:${host.id}") == null) marks.set("offset:${host.id}", offset)
        }
        return found.map { it.first }
    }

    /** The host at [base] and how far its clock is from ours. */
    private fun about(base: String): Pair<HostRef, Long?>? = runCatching {
        client.newCall(Request.Builder().url("$base/g/v1").build()).execute().use { response ->
            val source = response.body!!.source()
            if (response.code != 200 || source.request(MAX_BYTES + 1)) return null
            val json = JSONObject(source.readUtf8())
            val id = json.getString("id")
            if (json.opt("protocol") != 1 || id.length != 43 || unb64(id)?.size != 32) return null
            val time = json.optLong("time")
            HostRef(id, base) to if (time > 0) time - now() else null
        }
    }.getOrNull()

    /** One host, one signed request. [path] starts with /g/v1. */
    fun ask(
        host: HostRef, key: Key, method: String, path: String, body: ByteArray? = null,
        type: String = "application/json",
    ): Attempt {
        require(path == "/g/v1" || path.startsWith("/g/v1/") || path.startsWith("/g/v1?")) { "not a group route" }
        var maybe = false
        for (base in addresses(host)) {
            var attempt = once(base, host.id, key, method, path, body, type)
            attempt.reply?.takeIf { it.status == 401 }?.json()?.optJSONObject("error")
                ?.takeIf { it.optString("code") == "clock" && it.has("time") }
                ?.let {
                    val offset = it.getLong("time") - now()
                    marks.set("offset:${host.id}", offset)
                    marks.set("offset", offset)
                    attempt = once(base, host.id, key, method, path, body, type)
                }
            maybe = maybe || attempt.maybeDelivered
            if (attempt.reply != null) {
                // A busy host keeps its place
                if (attempt.reply.status != 503) marks.set("worked:${host.id}", now())
                marks.set("failed:${host.id}", null)
                return Attempt(attempt.reply, maybe)
            }
        }
        marks.set("worked:${host.id}", null)
        marks.set("failed:${host.id}", now())
        return Attempt(null, maybe)
    }

    private fun once(
        base: String, hostId: String, key: Key, method: String, path: String, body: ByteArray?, type: String,
    ): Attempt {
        var sent = false
        return try {
            val url = (base + path).toHttpUrlOrNull() ?: return Attempt(null)
            // Signed as it goes on the wire, without any prefix the configured address has
            val wire = "http://host$path".toHttpUrlOrNull()!!
            val signedPath = wire.encodedPath + (wire.encodedQuery?.let { "?$it" } ?: "")
            // What is signed is what is sent: a GET carries nothing
            val bytes = body?.takeUnless { method == "GET" } ?: ByteArray(0)
            val time = now() + (marks.get("offset:$hostId") ?: 0)
            val sign = key.sign(requestText(method, signedPath, hostId, time, bytes))
            val payload = if (method == "GET" || (body == null && method == "DELETE")) null
            else bytes.toRequestBody(type.toMediaType())
            val request = Request.Builder().url(url).method(method, payload)
                .header("X-SB-Key", key.id)
                .header("X-SB-Time", time.toString())
                .header("X-SB-Sign", sign)
                .build()
            val call = client.newBuilder()
                .eventListener(object : EventListener() {
                    override fun requestHeadersStart(call: Call) {
                        sent = true
                    }
                })
                // A picture takes longer to send, and to be re-encoded
                .apply { if (type != "application/json") readTimeout(maxOf(readMillis, 30_000), TimeUnit.MILLISECONDS) }
                .build()
                .newCall(request)
            call.execute().use { response ->
                val source = response.body!!.source()
                if (source.request(MAX_BYTES + 1)) return Attempt(null, sent)
                val answer = source.readByteArray()
                val signature = response.header("X-SB-Sign")
                if (signature == null || !verify(hostId, responseText(sign, response.code, answer), signature)) {
                    return Attempt(null, sent)
                }
                Attempt(
                    HostReply(
                        hostId, response.code, answer,
                        response.header("Retry-After")?.toLongOrNull(),
                        response.headers.getDate("Date")?.time,
                    ),
                    sent,
                )
            }
        } catch (e: Exception) {
            // The message could name the address
            Attempt(null, sent)
        }
    }

    /** The first signed answer. A 503 is kept only if nobody has a better one. null: nobody answered. */
    fun request(hosts: List<HostRef>, key: Key, method: String, path: String, body: ByteArray? = null): HostReply? {
        var busy: HostReply? = null
        for (host in ordered(hosts)) {
            val reply = ask(host, key, method, path, body).reply ?: continue
            if (reply.status != 503) return reply
            busy = reply
        }
        return busy
    }

    /**
     * Gives one record to the group's hosts until one has it. The result is for Delivery:
     * status 200 is accepted, [Reply.refused] is final, anything else is to be tried again.
     * [stop] is asked before each further host.
     */
    fun sendRecord(hosts: List<HostRef>, key: Key, record: SignedRecord, stop: () -> Boolean = { false }): Reply {
        val body = JSONObject().put("records", JSONArray().put(record.wire())).toString().toByteArray()
        var maybe = false
        var notHere = 0
        var wait: Long? = null
        for ((index, host) in ordered(hosts).withIndex()) {
            if (index > 0 && stop()) break
            val attempt = ask(host, key, "POST", "/g/v1/records", body)
            val reply = attempt.reply
            if (reply == null) {
                maybe = maybe || attempt.maybeDelivered
                continue
            }
            val result = if (reply.status != 200) null else runCatching {
                reply.json()!!.getJSONArray("results").objects().find { it.getString("id") == record.id }
            }.getOrNull()
            val status = result?.optString("status")
            if (status == "new" || status == "known") return Reply(200)
            val code = when {
                status == "refused" -> result.text("code") ?: "invalid"
                reply.status == 200 -> null
                else -> reply.errorCode()
            }
            when {
                code == "not_here" -> notHere++
                reply.status == 429 || code == "slow_down" -> {
                    val after = reply.retryAfterSeconds ?: 60
                    wait = minOf(wait ?: after, after)
                }
                code in TRY_ELSEWHERE -> Unit
                // Signed while this phone's clock was fast: it is signed again before the next try
                code == "invalid" && record.time() > now() + (marks.get("offset:${host.id}") ?: 0) + Records.AHEAD_MS -> Unit
                status == "refused" -> return Reply(200, refused = code, maybeDelivered = maybe)
                reply.status == 410 || reply.status == 422 ->
                    return Reply(reply.status, refused = code ?: "invalid", maybeDelivered = maybe)
                // A server error or an answer that says nothing about the record
                else -> maybe = true
            }
        }
        // Only when every host that can be asked has said so
        val reachable = hosts.count { addresses(it).isNotEmpty() }
        if (reachable > 0 && notHere == reachable) return Reply(404, refused = "not_here", maybeDelivered = maybe)
        return Reply(null, maybeDelivered = maybe, retryAfterSeconds = wait)
    }

    private companion object {
        /** One connection pool for all clients. */
        val base = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).build()

        /** More than any real reply: 200 posts with the longest summaries. */
        const val MAX_BYTES = 16L * 1024 * 1024

        /** Refusals that are about the moment, not the record. */
        val TRY_ELSEWHERE = setOf("catching_up", "clock", "unauthorized")
    }
}
