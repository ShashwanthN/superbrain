package com.superbrain.mobile.outbox

import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.InputStream
import java.net.ServerSocket
import kotlin.concurrent.thread

/** A request as a host got it. */
class Got(val method: String, val path: String, val headers: Map<String, String>, val body: ByteArray) {
    fun json() = JSONObject(String(body))
}

class Say(
    val status: Int = 200,
    val body: String = "{}",
    val signed: Boolean = true,
    val headers: Map<String, String> = emptyMap(),
)

/** A small HTTP server that signs its replies, and refuses what is not signed properly. */
class FakeHost(seed: Byte, var answer: (Got) -> Say = { Say() }) : Closeable {
    val key = Key(ByteArray(32) { seed })
    private val socket = ServerSocket(0)
    val address = "http://127.0.0.1:${socket.localPort}"
    val ref = HostRef(key.id, address)
    val got = mutableListOf<Got>()

    init {
        thread(isDaemon = true) {
            while (!socket.isClosed) {
                val client = runCatching { socket.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    runCatching {
                        client.use {
                            val request = read(it.getInputStream())
                            synchronized(got) { got += request }
                            // GET /g/v1 is for anyone
                            val open = request.method == "GET" && request.path == "/g/v1" && "x-sb-sign" !in request.headers
                            val say = if (open || signedProperly(request)) answer(request) else Say(599, signed = false)
                            val body = say.body.toByteArray()
                            val head = StringBuilder("HTTP/1.1 ${say.status} X\r\nContent-Length: ${body.size}\r\nConnection: close\r\n")
                            if (say.signed) {
                                val sign = request.headers.getValue("x-sb-sign")
                                head.append("X-SB-Sign: ${key.sign(responseText(sign, say.status, body))}\r\n")
                            }
                            say.headers.forEach { (name, value) -> head.append("$name: $value\r\n") }
                            it.getOutputStream().apply { write("$head\r\n".toByteArray()); write(body); flush() }
                        }
                    }
                }
            }
        }
    }

    private fun signedProperly(got: Got): Boolean {
        val time = got.headers["x-sb-time"]?.toLongOrNull() ?: return false
        return verify(
            got.headers["x-sb-key"] ?: return false,
            requestText(got.method, got.path, key.id, time, got.body),
            got.headers["x-sb-sign"] ?: return false,
        )
    }

    private fun read(input: InputStream): Got {
        fun line(): String {
            val out = StringBuilder()
            while (true) {
                val byte = input.read()
                check(byte >= 0)
                if (byte == '\n'.code) return out.toString().trimEnd('\r')
                out.append(byte.toChar())
            }
        }
        val (method, path) = line().split(' ')
        val headers = mutableMapOf<String, String>()
        while (true) {
            val header = line()
            if (header.isEmpty()) break
            headers[header.substringBefore(':').lowercase()] = header.substringAfter(':').trim()
        }
        val body = ByteArray(headers["content-length"]?.toInt() ?: 0)
        var at = 0
        while (at < body.size) at += input.read(body, at, body.size - at).also { check(it >= 0) }
        return Got(method, path, headers, body)
    }

    /** What GET /g/v1 says, unsigned. */
    fun about(id: String = key.id, protocol: Any = 1, time: Long = System.currentTimeMillis()) = Say(
        body = JSONObject().put("id", id).put("name", "Home").put("protocol", protocol).put("time", time).toString(),
        signed = false,
    )

    /** Answers POST /g/v1/records with one result for each record. */
    fun takesRecords(status: String = "new", code: String? = null) = apply {
        answer = { got -> Say(body = results(got, status, code)) }
    }

    fun results(got: Got, status: String = "new", code: String? = null): String {
        val results = got.json().getJSONArray("records").objects().map {
            JSONObject().put("id", b64(sha256(it.getString("p").toByteArray()))).put("status", status)
                .put("code", code ?: JSONObject.NULL)
        }
        return JSONObject().put("results", JSONArray(results)).toString()
    }

    override fun close() = socket.close()
}
