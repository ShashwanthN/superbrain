package com.superbrain.mobile.outbox

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeliveryTest {
    private val server = Delivery(Kind.SERVER, hadBefore = false)
    private val oneTap = Delivery(Kind.SERVER)
    private val group = Delivery(Kind.GROUP, "g1")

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
    fun followsTheGroupTable() {
        val done = group.send(Reply(200))
        assertEquals(State.SENT, done.state)
        assertNull(done.pendingCall)

        val refused = group.send(Reply(200, refused = "removed"))
        assertEquals(State.FAILED, refused.state)
        assertEquals("removed", refused.error)

        val slow = group.send(Reply(null, retryAfterSeconds = 30))
        assertEquals(State.WAITING, slow.state)
        assertEquals(31_000, slow.notBefore)

        for (reply in listOf(silent, offline)) {
            val retry = group.send(reply)
            assertEquals(State.WAITING, retry.state)
            assertEquals(Call.SEND, retry.pendingCall)
        }
    }

    @Test
    fun aRefusedTokenWaitsForANewOne() {
        val signedOut = server.send(Reply(401))
        assertEquals(State.WAITING, signedOut.state)
        assertTrue(signedOut.signedOut)
        assertTrue(server.send(ok("queued")).undo(false).afterDelete(Reply(401), 0).signedOut)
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
        for (delivery in listOf(server, oneTap, group, group.send(offline))) {
            val undone = delivery.undo(inFlight = false)
            assertEquals(State.CANCELLED, undone.publicState)
            assertNull(undone.pendingCall)
        }
    }

    @Test
    fun undoAfterAnUnansweredAttemptDeletes() {
        for (delivery in listOf(server, group)) {
            assertEquals(Call.DELETE, delivery.send(silent).undo(false).pendingCall)
        }
        // The user may have had the link already, and nobody has said
        assertNull(oneTap.send(silent).undo(false).pendingCall)
        assertNull(oneTap.sending().undo(false).pendingCall)
        assertNull(oneTap.sending().undo(true).recoverStale().pendingCall)
    }

    @Test
    fun undoAfterSendingIsRetriedUntilItWorks() {
        val sent = group.send(Reply(200)).undo(false)
        assertEquals(State.CANCELLED, sent.publicState)
        assertEquals(Call.DELETE, sent.pendingCall)
        for (reply in listOf(offline, silent, Reply(200, refused = "stale"), Reply(null, retryAfterSeconds = 5))) {
            assertEquals(Call.DELETE, sent.afterDelete(reply, 0).pendingCall)
        }
        assertNull(sent.afterDelete(Reply(200), 0).pendingCall)
        // Nothing to take back from a group that is gone or won't have us
        for (code in listOf("not_here", "group_deleted", "removed", "invalid")) {
            val given = sent.afterDelete(Reply(404, refused = code), 0)
            assertNull(given.pendingCall)
            assertEquals(code, given.error)
        }
        // A 404 from the server means the post is already gone
        assertNull(server.send(ok("queued")).undo(false).afterDelete(Reply(404), 0).pendingCall)
    }

    @Test
    fun undoIsRememberedEvenWhenTheCopyStays() {
        val known = Delivery(Kind.SERVER, hadBefore = true).send(ok("complete")).undo(false)
        assertTrue(known.cancelRequested)
        assertEquals(State.SENT, known.publicState)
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
        val answers = mapOf(
            server to listOf(ok("queued", 503), ok("retry", 202), silent),
            group to listOf(Reply(200), silent),
        )
        for ((delivery, replies) in answers) {
            val busy = delivery.sending().undo(inFlight = true)
            assertEquals(State.CANCELLED, busy.publicState)
            for (reply in replies) {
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
        assertNull(group.sending().undo(true).afterSend(Reply(200, refused = "removed"), 0).pendingCall)
        // Another host may have taken it before this one refused
        val maybe = Reply(200, refused = "removed", maybeDelivered = true)
        assertEquals(Call.DELETE, group.sending().undo(true).afterSend(maybe, 0).pendingCall)
    }

    /** The process dies after each step; what was stored still ends in the right place. */
    @Test
    fun killedBetweenSteps() {
        // Queued, never started
        assertEquals(Call.SEND, group.recoverStale().pendingCall)
        // Marked as sending, request unknown: sent again, and an undo still reaches the hosts
        val stale = group.sending().recoverStale()
        assertEquals(Call.SEND, stale.pendingCall)
        assertEquals(State.SENT, stale.send(Reply(200)).state)
        assertEquals(Call.DELETE, stale.undo(false).pendingCall)
        // Undo saved, its request not yet made
        assertEquals(Call.DELETE, stale.undo(false).recoverStale().pendingCall)
    }

    @Test
    fun aKilledRequestCountsAsPossiblyDelivered() {
        val stale = group.sending().recoverStale()
        assertEquals(State.WAITING, stale.state)
        assertTrue(stale.delivered)
        assertEquals(Call.DELETE, group.sending().undo(false).pendingCall)
        // Undone while running, then the process died
        assertEquals(Call.DELETE, group.sending().undo(true).recoverStale().pendingCall)
    }

    @Test
    fun undoTwiceChangesNothing() {
        val once = group.send(Reply(200)).undo(false)
        assertEquals(once, once.undo(false))
    }
}
