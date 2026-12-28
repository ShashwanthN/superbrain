package com.superbrain.mobile.outbox

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** shared/group_records.json, which the server is tested against too. */
class VectorsTest {
    private val vectors = shared("group_records.json")
    private val people = vectors.getJSONArray("people").objects()
    private val server = Key(unb64(vectors.getJSONObject("server").getString("seed"))!!)

    private fun person(id: String) = people.first { it.getString("id") == id }
    private fun key(person: JSONObject) = personKey(unb64(person.getString("secret"))!!)

    @Test
    fun identities() {
        for (person in people) {
            val secret = unb64(person.getString("secret"))!!
            assertEquals(person.getString("seed"), b64(sha256("superbrain-identity-1\n".toByteArray() + secret)))
            assertEquals(person.getString("id"), personKey(secret).id)
            assertEquals(person.getString("recovery_code"), recoveryCode(secret))
            assertArrayEquals(secret, readRecoveryCode(person.getString("recovery_code")))
        }
        assertEquals(vectors.getJSONObject("server").getString("id"), server.id)
    }

    @Test
    fun recoveryCodesAreReadLoosely() {
        val code = people[0].getString("recovery_code")
        val secret = readRecoveryCode(code)
        assertArrayEquals(secret, readRecoveryCode(code.lowercase().replace("-", " ") + "@https://a.example,http://192.168.1.2:5000"))
        assertNull(readRecoveryCode(code.dropLast(1)))
        assertNull(readRecoveryCode("B" + code.drop(1)))
        assertNull(readRecoveryCode(code.dropLast(1) + "1"))
        assertNull(readRecoveryCode(""))
    }

    @Test
    fun recordsSignAndBuildExactly() {
        for (record in vectors.getJSONArray("records").objects()) {
            val p = record.getString("p")
            val payload = JSONObject(p)
            val author = payload.getString("a")
            assertEquals(record.getString("id"), b64(sha256(p.toByteArray())))
            assertTrue(verify(author, "superbrain-record-1\n$p", record.getString("s")))
            assertFalse(verify(author, "superbrain-record-1\n$p ", record.getString("s")))
            if (author == server.id) continue
            val data = p.substring(p.indexOf(",\"d\":") + 5, p.length - 1)
            val built = Records.sign(
                key(person(author)), payload.getString("g"), payload.getString("k"), payload.getLong("t"), data,
            )
            assertEquals(p, built.p)
            assertEquals(record.getString("s"), built.s)
            assertEquals(record.getString("id"), built.id)
        }
    }

    @Test
    fun shareAndUndoData() {
        val records = vectors.getJSONArray("records").objects().associateBy { it.getString("kind") }
        fun d(kind: String) = records.getValue(kind).getString("p").let { it.substring(it.indexOf(",\"d\":") + 5, it.length - 1) }
        assertEquals(d("share"), Records.shareData("https://youtu.be/dQw4w9WgXcQ", "A \"title\""))
        assertEquals(d("undo"), Records.undoData(records.getValue("share").getString("id")))
        assertEquals("{\"url\":\"u\",\"title\":null}", Records.shareData("u", null))
        assertEquals("a\n\t\"\\ \u0001", JSONObject("{\"x\":${Records.quote("a\n\t\"\\ \u0001")}}").getString("x"))
    }

    @Test
    fun onlyWellFormedRecordsAreSigned() {
        val key = key(people[0])
        assertThrows(Exception::class.java) { Records.sign(key, "g", "summary", 1, "{}") }
        assertThrows(Exception::class.java) { Records.sign(key, "g", "share", 1, "{},\"x\":1") }
        assertThrows(Exception::class.java) { Records.sign(key, "g", "share", 1, "[]") }
        val lone = Records.sign(key, "g", "share", 1, "{\"url\":\"\uD800\",\"title\":\"\uD83C\uDF72\"}")
        assertTrue("\uFFFD" in lone.p && "\uD83C\uDF72" in lone.p)
    }

    @Test
    fun timesOnlyGoUp() {
        val marks = MapMarks()
        fun next(clock: Long) = Records.nextTime(marks, emptyList(), clock)
        assertEquals(100, next(100))
        assertEquals(101, next(100))
        // After a restart, and with the clock set back a little
        assertEquals(102, next(5))
        assertEquals(500, next(500))
        // It was far in the future and has been corrected: not stuck there
        val far = 500 + 2 * Records.AHEAD_MS
        assertEquals(far, next(far))
        assertEquals(600, next(600))
    }

    @Test
    fun recordTimesFollowTheHostsClock() {
        val marks = MapMarks()
        val a = HostRef("a", null)
        val b = HostRef("b", null)
        assertEquals(1000, Records.nextTime(marks, listOf(a, b), 1000))
        marks.set("offset:a", -400)
        assertEquals(-400, Records.clockOffset(marks, listOf(a, b)))
        assertEquals(9600, Records.nextTime(marks, listOf(a, b), 10_000))
        // b answered without complaining about the clock, so a is not believed
        marks.set("worked:b", 1)
        assertEquals(0, Records.clockOffset(marks, listOf(a, b)))
        // Another group's hosts say nothing about this one's, but a new group takes the last word
        marks.set("offset", -400)
        assertEquals(0, Records.clockOffset(marks, listOf(HostRef("c", null))))
        assertEquals(-400, Records.clockOffset(marks, emptyList()))
    }

    @Test
    fun invitesAndProofs() {
        val invite = vectors.getJSONObject("invite")
        val key = inviteKey(invite.getString("secret"))!!
        assertEquals(invite.getString("key"), key.id)
        val text = joinText(invite.getString("group"), invite.getString("person"))
        assertEquals(invite.getString("proof"), key.sign(text))
        assertNull(inviteKey("AAAA"))

        val host = vectors.getJSONObject("host_proof")
        val proofText = hostProofText(host.getString("group"), host.getString("person"))
        assertTrue(verify(server.id, proofText, host.getString("proof")))
        assertFalse(verify(server.id, proofText + "x", host.getString("proof")))
        assertFalse(verify("not an id", proofText, host.getString("proof")))
    }

    @Test
    fun requestsAndResponses() {
        val request = vectors.getJSONObject("request")
        val text = requestText(
            request.getString("method"), request.getString("path"), request.getString("to"),
            request.getLong("time"), request.getString("body").toByteArray(),
        )
        assertEquals(request.getString("sign"), key(person(request.getString("by"))).sign(text))

        val response = vectors.getJSONObject("response")
        val reply = responseText(
            response.getString("request_sign"), response.getInt("status"), response.getString("body").toByteArray(),
        )
        assertTrue(verify(server.id, reply, response.getString("sign")))
        assertEquals(response.getString("sign"), server.sign(reply))
    }
}
