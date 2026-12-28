package com.superbrain.mobile.outbox

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveryTest {
    private val server = Delivery(Kind.SERVER, hadBefore = false)
    private val oneTap = Delivery(Kind.SERVER)
    private val hub = Delivery(Kind.HUB, "https://hub.example", listOf("g1"))

    private fun ok(state: String? = null, status: Int = 200, had: Boolean? = null) =
        Reply(status, saveState = state, alreadySaved = had)
    private val silent = Reply(null, maybeDelivered = true)
    private val offline = Reply(null, maybeDelivered = false)

    private fun Delivery.send(reply: Reply) = sending().afterSend(reply, 1000)

    // decideSave: the same table as saveOutcome.ts
    @Test
    fun decidesWhatAServerReplyMeans() {
        fun action(status: Int?, state: String? = null) = decideSave(status, state, null).action
        assertEquals(SaveAction.PENDING, action(null))
        for (state in listOf("complete", "processing", "queued", "retry")) assertEquals(SaveAction.ACCEPTED, action(503, state))
        assertEquals(SaveAction.FAILED, action(200, "failed"))
        for (status in listOf(200, 202, 409)) assertEquals(SaveAction.ACCEPTED, action(status))
        for (status in listOf(400, 422)) assertEquals(SaveAction.FAILED, action(status))
        for (status in listOf(301, 401, 404, 429, 500, 503)) assertEquals(SaveAction.PENDING, action(status))
        assertEquals(SaveAction.ACCEPTED, action(200, "something-new"))
        assertEquals("abc", decideSave(200, null, "abc").shortcode)
        assertNull(decideSave(200, null, "").shortcode)
    }

    @Test
    fun followsTheHubTable() {
        val done = hub.send(Reply(200, skipped = listOf("g1")))
        assertEquals(State.SENT, done.state)
        assertEquals(listOf("g1"), done.skipped)
        assertNull(done.pendingCall)

        val signedOut = hub.send(Reply(401))
        assertEquals(State.WAITING, signedOut.state)
        assertTrue(signedOut.signedOut)

        for (status in listOf(400, 403, 404, 422)) assertEquals(State.FAILED, hub.send(Reply(status)).state)

        val slow = hub.send(Reply(429, retryAfterSeconds = 30))
        assertEquals(State.WAITING, slow.state)
        assertEquals(31_000, slow.notBefore)

        for (reply in listOf(Reply(500), Reply(503), Reply(302), silent, offline)) {
            val retry = hub.send(reply)
            assertEquals(State.WAITING, retry.state)
            assertEquals(Call.SEND, retry.pendingCall)
        }
    }

    @Test
    fun aTimeoutIsPendingForTheServer() {
        val pending = server.send(silent)
        assertEquals(State.WAITING, pending.state)
        assertTrue(pending.delivered)
        assertFalse(server.send(offline).delivered)
    }

    @Test
    fun undoBeforeSendingJustDrops() {
        for (delivery in listOf(server, oneTap, hub, hub.send(offline))) {
            val undone = delivery.undo(inFlight = false)
            assertEquals(State.CANCELLED, undone.publicState)
            assertNull(undone.pendingCall)
        }
    }

    @Test
    fun undoAfterAnUnansweredAttemptDeletes() {
        for (delivery in listOf(server, hub)) {
            assertEquals(Call.DELETE, delivery.send(silent).undo(false).pendingCall)
        }
        // The user may have had the link already, and nobody has said
        assertNull(oneTap.send(silent).undo(false).pendingCall)
        assertNull(oneTap.sending().undo(false).pendingCall)
        assertNull(oneTap.sending().undo(true).recoverStale().pendingCall)
    }

    @Test
    fun undoAfterSendingDeletesUntilItWorks() {
        var sent = hub.send(Reply(200)).undo(false)
        assertEquals(State.CANCELLED, sent.publicState)
        assertEquals(Call.DELETE, sent.pendingCall)
        for (reply in listOf(Reply(500), Reply(404), offline)) assertEquals(Call.DELETE, sent.afterDelete(reply, 0).pendingCall)
        sent = sent.afterDelete(Reply(401), 0)
        assertTrue(sent.signedOut)
        assertEquals(Call.DELETE, sent.pendingCall)
        assertNull(sent.afterDelete(Reply(204), 0).pendingCall)
        // A 404 from the server means the post is already gone
        assertNull(server.send(ok("queued")).undo(false).afterDelete(Reply(404), 0).pendingCall)
    }

    @Test
    fun undoNeverRemovesALinkTheUserAlreadyHad() {
        val known = Delivery(Kind.SERVER, hadBefore = true).send(ok("complete"))
        assertEquals(State.SENT, known.undo(false).publicState)
        assertNull(known.undo(false).pendingCall)

        // One tap: the server says, whatever state the link is in. Without a word, it stays.
        for (state in listOf("complete", "processing", "queued", "retry")) {
            assertNull(oneTap.send(ok(state, 202, had = true)).undo(false).pendingCall)
            assertNull(oneTap.send(ok(state, 202)).undo(false).pendingCall)
            assertEquals(Call.DELETE, oneTap.send(ok(state, 202, had = false)).undo(false).pendingCall)
        }
        // The app's copy of the library was out of date
        assertNull(server.send(ok("queued", 202, had = true)).undo(false).pendingCall)
        // But after our own unanswered attempt, what the server has may be ours
        assertEquals(Call.DELETE, server.send(silent).send(ok("queued", 202, had = true)).undo(false).pendingCall)
        assertNull(oneTap.send(silent).send(ok("queued", 202, had = true)).undo(false).pendingCall)
    }

    @Test
    fun undoWhileTheRequestRunsStillWins() {
        for (delivery in listOf(server, hub)) {
            val busy = delivery.sending().undo(inFlight = true)
            assertEquals(State.CANCELLED, busy.publicState)
            for (reply in listOf(ok("queued", 503), ok("retry", 202), silent)) {
                val after = busy.afterSend(reply, 0)
                assertEquals(State.CANCELLED, after.publicState)
                assertEquals("$delivery $reply", Call.DELETE, after.pendingCall)
            }
            // It never arrived, so there is nothing to delete
            assertNull(busy.afterSend(offline, 0).pendingCall)
        }
        val busy = oneTap.sending().undo(inFlight = true)
        assertEquals(Call.DELETE, busy.afterSend(ok("queued", 202, had = false), 0).pendingCall)
        assertNull(busy.afterSend(silent, 0).pendingCall)
    }

    @Test
    fun undoWhileRunningKeepsAnExistingLink() {
        val after = oneTap.sending().undo(true).afterSend(ok("complete", had = true), 0)
        assertNull(after.pendingCall)
        assertEquals(State.SENT, after.publicState)
    }

    @Test
    fun undoWhileRunningAndRefused() {
        assertNull(server.sending().undo(true).afterSend(Reply(400), 0).pendingCall)
        assertNull(hub.sending().undo(true).afterSend(Reply(422), 0).pendingCall)
        assertNull(hub.sending().undo(true).afterSend(Reply(401), 0).pendingCall)
    }

    @Test
    fun aKilledRequestCountsAsPossiblyDelivered() {
        val stale = hub.sending().recoverStale()
        assertEquals(State.WAITING, stale.state)
        assertTrue(stale.delivered)
        assertEquals(Call.DELETE, hub.sending().undo(false).pendingCall)
        // Undone while running, then the process died
        assertEquals(Call.DELETE, hub.sending().undo(true).recoverStale().pendingCall)
    }

    @Test
    fun undoTwiceChangesNothing() {
        val once = hub.send(Reply(200)).undo(false)
        assertEquals(once, once.undo(false))
    }
}
