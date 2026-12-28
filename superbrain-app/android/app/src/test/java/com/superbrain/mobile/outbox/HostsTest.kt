package com.superbrain.mobile.outbox

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ServerSocket

class HostsTest {
    private val marks = MapMarks()
    private val me = personKey(ByteArray(16) { 1 })
    private val record = Records.sign(me, "g", "share", 1, Records.shareData("https://example.com/a", null))
    private val first = FakeHost(3).takesRecords()
    private val second = FakeHost(4).takesRecords()
    private val both = listOf(first.ref, second.ref)

    private fun client(own: OwnServer? = null, now: () -> Long = System::currentTimeMillis) =
        HostClient(marks, own, now, connectMillis = 1_000, readMillis = 1_000)

    private fun down(seed: Byte): HostRef {
        val port = ServerSocket(0).use { it.localPort }
        return HostRef(Key(ByteArray(32) { seed }).id, "http://127.0.0.1:$port")
    }

    private fun send(vararg hosts: HostRef) = client().sendRecord(hosts.toList(), me, record)

    private fun accepted(reply: Reply) = reply.status == 200 && reply.refused == null

    @After
    fun close() {
        first.close()
        second.close()
    }

    @Test
    fun sendsTheRecordAsSigned() {
        assertTrue(accepted(send(first.ref)))
        val sent = first.got.single()
        assertEquals("POST", sent.method)
        assertEquals("/g/v1/records", sent.path)
        assertEquals(me.id, sent.headers["x-sb-key"])
        val wire = sent.json().getJSONArray("records").getJSONObject(0)
        assertEquals(record.p, wire.getString("p"))
        assertEquals(record.s, wire.getString("s"))
        assertEquals(setOf("p", "s"), wire.keys().asSequence().toSet())
    }

    @Test
    fun aHostThatIsDownIsSkippedAndTriedLastNextTime() {
        val dead = down(9)
        assertTrue(accepted(send(dead, first.ref)))
        assertEquals(listOf(first.ref, second.ref, dead), client().ordered(listOf(dead, second.ref, first.ref)))
        // The last that worked goes first
        assertTrue(accepted(send(second.ref)))
        assertEquals(second.ref, client().ordered(both).first())
    }

    @Test
    fun aSilentHostCostsOneReadTimeout() {
        ServerSocket(0).use { silent ->
            val host = HostRef(Key(ByteArray(32) { 8 }).id, "http://127.0.0.1:${silent.localPort}")
            val start = System.nanoTime()
            assertTrue(accepted(send(host, first.ref)))
            assertTrue((System.nanoTime() - start) / 1_000_000 < 8_000)
        }
    }

    @Test
    fun anUnsignedOrWronglySignedReplyIsNoReply() {
        first.answer = { Say(body = first.results(it), signed = false) }
        assertTrue(accepted(send(first.ref, second.ref)))
        assertEquals(1, second.got.size)

        // Another server has taken the address over
        val impostor = HostRef(Key(ByteArray(32) { 7 }).id, second.address)
        second.answer = { Say(body = second.results(it)) }
        val reply = send(impostor)
        assertNull(reply.status)
        assertNull(reply.refused)
        assertTrue(reply.maybeDelivered)
    }

    @Test
    fun redirectsAreNotFollowed() {
        first.answer = { Say(307, signed = false, headers = mapOf("Location" to "${second.address}/g/v1/records")) }
        assertNull(send(first.ref).status)
        assertTrue(second.got.isEmpty())
    }

    @Test
    fun correctsTheClockOncePerServer() {
        val hostTime = 5_000_000_000_000
        val phone = { 1_000L }
        first.answer = { got ->
            if (got.headers.getValue("x-sb-time").toLong() == hostTime) Say(body = first.results(got))
            else Say(401, "{\"error\":{\"code\":\"clock\",\"message\":\"m\",\"time\":$hostTime}}")
        }
        assertTrue(accepted(client(now = phone).sendRecord(listOf(first.ref), me, record)))
        assertEquals(2, first.got.size)
        assertTrue(accepted(client(now = phone).sendRecord(listOf(first.ref), me, record)))
        assertEquals(3, first.got.size)
        assertNull(marks.get("offset:${second.key.id}"))

        // A host that keeps saying so is given up on
        first.got.clear()
        first.answer = { Say(401, "{\"error\":{\"code\":\"clock\",\"message\":\"m\",\"time\":1}}") }
        assertNull(client(now = phone).sendRecord(listOf(first.ref), me, record).status)
        assertEquals(2, first.got.size)
    }

    @Test
    fun busyMeansTheNextOne() {
        first.answer = { Say(503, "{\"error\":{\"code\":\"catching_up\"}}") }
        assertTrue(accepted(send(first.ref, second.ref)))

        second.answer = { Say() }
        val reply = client().request(listOf(first.ref, second.ref), me, "POST", "/g/v1/changes", "{}".toByteArray())!!
        assertEquals(second.key.id, reply.hostId)
        // With nothing better, the 503 is the answer
        assertEquals(503, client().request(listOf(first.ref), me, "GET", "/g/v1")!!.status)
    }

    @Test
    fun requestsReturnSignedRefusalsAndSignTheQuery() {
        first.answer = { Say(404, "{\"error\":{\"code\":\"not_here\"}}") }
        val reply = client().request(both, me, "GET", "/g/v1/x?a=1%202&b=c d")!!
        assertEquals(404, reply.status)
        assertEquals("/g/v1/x?a=1%202&b=c%20d", first.got.single().path)
        assertTrue(second.got.isEmpty())
        assertNull(client().request(listOf(down(9), HostRef("x", null)), me, "GET", "/g/v1/x"))
    }

    @Test
    fun aRefusalIsFinal() {
        first.takesRecords("refused", "removed")
        val reply = send(first.ref, second.ref)
        assertEquals("removed", reply.refused)
        assertTrue(second.got.isEmpty())

        first.answer = { Say(410, "{\"error\":{\"code\":\"group_deleted\"}}") }
        assertEquals("group_deleted", send(first.ref).refused)
    }

    @Test
    fun aRecordFromTheFutureIsNotFinallyRefused() {
        first.takesRecords("refused", "invalid")
        assertEquals("invalid", send(first.ref).refused)
        val early = client(now = { -2 * Records.AHEAD_MS }).sendRecord(listOf(first.ref), me, record)
        assertNull(early.refused)
        assertNull(early.status)
    }

    @Test
    fun notHereIsOnlyFinalWhenEveryHostSaysSo() {
        first.takesRecords("refused", "not_here")
        assertTrue(accepted(send(first.ref, second.ref)))
        assertNull(send(first.ref, down(9)).refused)
        // One without an address can never answer, so it is not waited for
        assertEquals("not_here", send(first.ref, HostRef("x", null)).refused)
        assertNull(send(HostRef("x", null)).refused)
        second.answer = { Say(404, "{\"error\":{\"code\":\"not_here\"}}") }
        assertEquals("not_here", send(first.ref, second.ref).refused)
        assertNull(send().refused)
    }

    @Test
    fun allDownOrSlowedIsTriedAgain() {
        val down = send(down(9), down(8))
        assertNull(down.status)
        assertNull(down.refused)
        assertFalse(down.maybeDelivered)

        first.answer = { Say(429, "{\"error\":{\"code\":\"slow_down\"}}", headers = mapOf("Retry-After" to "30")) }
        val slow = send(first.ref)
        assertNull(slow.status)
        assertEquals(30L, slow.retryAfterSeconds)

        first.answer = { Say(500, "oops") }
        assertTrue(send(first.ref).maybeDelivered)
    }

    @Test
    fun undoStopsTheSearchForAHost() {
        first.answer = { Say(503) }
        client().sendRecord(both, me, record) { true }
        assertTrue(second.got.isEmpty())
    }

    @Test
    fun theOwnServerIsReachedAtItsConfiguredUrlFirst() {
        val elsewhere = down(9).address
        val own = HostRef(first.key.id, elsewhere)
        assertTrue(accepted(client(OwnServer("${first.address}/", first.key.id)).sendRecord(listOf(own), me, record)))
        // A stale configured url falls back to the one the records name
        val stale = OwnServer(elsewhere!!, first.key.id)
        assertTrue(accepted(client(stale).sendRecord(listOf(first.ref), me, record)))
    }

    @Test
    fun plainHttpOnlyAtHome() {
        for (host in listOf("localhost", "nas.local", "10.0.2.2", "192.168.1.5", "172.31.0.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "100.127.255.254", "::1", "fd00::1", "fe80::1")) {
            assertTrue(host, isLocalHost(host))
        }
        for (host in listOf("example.com", "8.8.8.8", "172.32.0.1", "100.63.255.255", "100.128.0.1", "fdexample.com", "2001:db8::1", "local", "10.example.com")) {
            assertFalse(host, isLocalHost(host))
        }
        assertNull(client().request(listOf(HostRef(first.key.id, "http://example.com")), me, "GET", "/g/v1"))
    }

    @Test
    fun findsWhichServersAnswerAtAddresses() {
        first.answer = { first.about() }
        second.answer = { second.about() }
        val found = client().find(listOf("${first.address}/some/path", down(9).address!!, second.address))
        assertEquals(both, found)
        val asked = first.got.single()
        assertEquals("GET /g/v1", "${asked.method} ${asked.path}")
        assertNull(asked.headers["x-sb-key"])
        assertNull(asked.headers["x-sb-sign"])
    }

    @Test
    fun leavesOutWhatIsNotAHost() {
        for (say in listOf(
            first.about(protocol = 2), first.about(protocol = "1"), first.about(id = "short"),
            first.about(id = "!".repeat(43)), Say(body = "<html>", signed = false),
            Say(404, first.about().body, signed = false),
            Say(302, signed = false, headers = mapOf("Location" to "${second.address}/g/v1")),
        )) {
            first.answer = { say }
            assertTrue(say.body, client().find(listOf(first.address)).isEmpty())
        }
        assertTrue(second.got.isEmpty())
        assertTrue(client().find(listOf("http://example.com", "not an address", "ftp://10.0.0.1")).isEmpty())
        assertTrue(client().find(emptyList()).isEmpty())
    }

    @Test
    fun asksAtMostThreeAddressesAtOnce() {
        val silent = List(3) { ServerSocket(0) }
        try {
            first.answer = { first.about() }
            val start = System.nanoTime()
            val addresses = silent.map { "http://127.0.0.1:${it.localPort}" }
            assertTrue(client().find(addresses + first.address).isEmpty())
            // One read timeout for all of them, not one each
            assertTrue((System.nanoTime() - start) / 1_000_000 < 2_500)
            assertTrue(first.got.isEmpty())
        } finally {
            silent.forEach { it.close() }
        }
    }

    @Test
    fun aHostsTimeSetsTheClockOnlyWhenNothingElseHas() {
        first.answer = { first.about(time = 601_000) }
        client(now = { 1_000 }).find(listOf(first.address))
        assertEquals(600_000L, marks.get("offset:${first.key.id}"))
        first.answer = { first.about(time = 9_000) }
        client(now = { 1_000 }).find(listOf(first.address))
        assertEquals(600_000L, marks.get("offset:${first.key.id}"))
    }

    @Test
    fun anInviteKeySignsAPreview() {
        val invite = inviteKey(b64(ByteArray(16) { 4 }))!!
        first.answer = { Say(body = JSONObject().put("name", "Trips").toString()) }
        val reply = client().request(listOf(first.ref), invite, "POST", "/g/v1/preview", "{\"group\":\"g\"}".toByteArray())!!
        assertEquals("Trips", reply.json()!!.getString("name"))
        assertEquals(invite.id, first.got.single().headers["x-sb-key"])
    }
}
