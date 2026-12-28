package com.superbrain.mobile.outbox

import org.json.JSONObject
import org.json.JSONTokener
import kotlin.math.abs

/* Signed records (section 3). The text made here is what is signed and sent; nothing re-formats it. Pure Kotlin. */

data class SignedRecord(val id: String, val p: String, val s: String) {
    /** As a host takes it. */
    fun wire(): JSONObject = JSONObject().put("p", p).put("s", s)

    fun time(): Long = JSONObject(p).getLong("t")
}

/** Numbers kept between runs. */
interface Marks {
    fun get(name: String): Long?

    /** null removes it. */
    fun set(name: String, value: Long?)
}

object Records {
    val PERSON_KINDS = setOf(
        "charter", "invite", "cancel", "join", "leave", "profile",
        "share", "undo", "retry", "host", "ask", "forget",
    )

    /** Hosts refuse records more than 10 minutes in the future; this leaves some room. */
    const val AHEAD_MS = 5 * 60_000L

    /**
     * What to add to this phone's clock for records of a group with these hosts. A host says how far
     * off the clock is only when it refuses it, so no offset means it agreed. When hosts differ the
     * smallest counts: one that lies cannot spoil the others' records.
     */
    fun clockOffset(marks: Marks, hosts: List<HostRef>): Long {
        val said = hosts.filter { marks.get("worked:${it.id}") != null || marks.get("offset:${it.id}") != null }
            .map { marks.get("offset:${it.id}") ?: 0 }
        // A group that is just being made or joined: what the last refusal said
        return said.minByOrNull { abs(it) } ?: if (hosts.isEmpty()) marks.get("offset") ?: 0 else 0
    }

    /** The time of the next record: now, but later than the one before unless that was in the future. */
    @Synchronized
    fun nextTime(marks: Marks, hosts: List<HostRef>, clock: Long): Long {
        val now = clock + clockOffset(marks, hosts)
        val after = (marks.get("lastRecord") ?: 0) + 1
        val time = if (after in now..now + AHEAD_MS) after else now
        marks.set("lastRecord", time)
        return time
    }

    /** A JSON string literal. */
    fun quote(text: String): String {
        val out = StringBuilder("\"")
        for (char in text) {
            when (char) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                '\b' -> out.append("\\b")
                '\u000c' -> out.append("\\f")
                else -> if (char < ' ') out.append("\\u%04x".format(char.code)) else out.append(char)
            }
        }
        return out.append('"').toString()
    }

    /** Half of a surrogate pair has no UTF-8 form, so the signed bytes would differ from the sent text. */
    private fun wellFormed(text: String): String {
        val out = StringBuilder(text)
        var i = 0
        while (i < out.length) {
            val char = out[i]
            if (char.isHighSurrogate() && i + 1 < out.length && out[i + 1].isLowSurrogate()) i++
            else if (char.isSurrogate()) out.setCharAt(i, '\uFFFD')
            i++
        }
        return out.toString()
    }

    /** [data] is the JSON object for "d", used as it stands. [group] is "" for a first charter. */
    fun sign(key: Key, group: String, kind: String, time: Long, data: String): SignedRecord {
        require(kind in PERSON_KINDS) { "not a person's kind" }
        val tokens = JSONTokener(data)
        require(tokens.nextValue() is JSONObject && tokens.nextClean() == '\u0000') { "d is not an object" }
        val p = wellFormed(
            "{\"v\":1,\"g\":${quote(group)},\"k\":${quote(kind)},\"a\":${quote(key.id)},\"t\":$time,\"d\":$data}"
        )
        return SignedRecord(b64(sha256(p.toByteArray(Charsets.UTF_8))), p, key.sign("superbrain-record-1\n$p"))
    }

    fun shareData(url: String, title: String?) =
        "{\"url\":${quote(url)},\"title\":${title?.let { quote(it.take(500)) } ?: "null"}}"

    fun undoData(shareId: String) = "{\"shares\":[${quote(shareId)}]}"
}
