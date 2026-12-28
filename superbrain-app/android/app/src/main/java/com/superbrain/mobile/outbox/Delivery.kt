package com.superbrain.mobile.outbox

/*
 * What happens to one destination of one outbox entry. Pure Kotlin: no Android imports,
 * so that it can be unit tested on the JVM.
 */

enum class Kind { SERVER, GROUP }

enum class State { WAITING, SENDING, SENT, FAILED, CANCELLED }

enum class Call { SEND, DELETE }

/** What the reply to POST /analyze means (a port of decideSave in src/services/saveOutcome.ts). */
enum class SaveAction { ACCEPTED, FAILED, PENDING }

data class SaveOutcome(val action: SaveAction, val saveState: String?, val shortcode: String?)

/** [status] is null when there was no response at all. */
fun decideSave(status: Int?, saveState: String?, shortcodeHeader: String?): SaveOutcome {
    if (status == null) return SaveOutcome(SaveAction.PENDING, null, null)
    val shortcode = shortcodeHeader?.takeIf { it.isNotEmpty() }
    fun outcome(action: SaveAction) = SaveOutcome(action, saveState, shortcode)

    when (saveState) {
        "complete", "processing", "queued", "retry" -> return outcome(SaveAction.ACCEPTED)
        "failed" -> return outcome(SaveAction.FAILED)
    }

    // No state header: an older server, or a reply made before the link was validated
    return when (status) {
        200, 202, 409 -> outcome(SaveAction.ACCEPTED)
        400, 422 -> outcome(SaveAction.FAILED)
        else -> outcome(SaveAction.PENDING)
    }
}

/** An HTTP exchange as far as the outbox cares. */
data class Reply(
    /** null when no response arrived. */
    val status: Int?,
    /** With no response: whether the request may still have reached the other side. */
    val maybeDelivered: Boolean = false,
    val saveState: String? = null,
    val shortcode: String? = null,
    /** Server only: whether the user had this link before the request. null: it did not say. */
    val alreadySaved: Boolean? = null,
    val retryAfterSeconds: Long? = null,
    /** Group only: a host will not take the record, and this is why. */
    val refused: String? = null,
)

data class Delivery(
    val kind: Kind,
    /** Empty for the server. */
    val groupId: String = "",
    /**
     * Server only. null: not known (a one-tap share), so taken from the reply. While it is not
     * known an undo leaves the personal copy alone.
     */
    val hadBefore: Boolean? = null,
    val state: State = State.WAITING,
    /** Undo was pressed. */
    val cancelRequested: Boolean = false,
    /** A request may have reached the other side. */
    val delivered: Boolean = false,
    /** A request has to be made to finish an undo: a DELETE, or an `undo` record for a group. */
    val deletePending: Boolean = false,
    /** Server only. */
    val signedOut: Boolean = false,
    /** Not to be tried before this time (429). */
    val notBefore: Long = 0,
    val shortcode: String? = null,
    val saveState: String? = null,
    /** Why it failed. */
    val error: String? = null,
    /** Group only: the share, signed when it was queued, so that its ID is fixed. */
    val record: SignedRecord? = null,
    /** Group only: the `undo`, made when it is first sent. */
    val undoRecord: SignedRecord? = null,
    /** Group only: the hosts when it was queued, for when the group is no longer listed. */
    val hosts: List<HostRef> = emptyList(),
    /** Group only: who signed. */
    val author: String = "",
) {
    val key: String get() = if (kind == Kind.SERVER) "server" else "group:$groupId"

    /** The request that is still owed, if any. */
    val pendingCall: Call?
        get() = when {
            deletePending -> Call.DELETE
            state == State.WAITING || state == State.SENDING -> Call.SEND
            else -> null
        }

    /** What JavaScript is told. */
    val publicState: State get() = if (cancelRequested && state != State.SENT) State.CANCELLED else state
}

/** Whether an undo has to remove the copy the other side holds. */
private fun Delivery.mayDeleteFromServer(): Boolean = kind == Kind.GROUP || hadBefore == false

/** Undo. [inFlight] is true while a request for this delivery is running. */
fun Delivery.undo(inFlight: Boolean): Delivery {
    if (cancelRequested) return this
    // The reply decides; see afterSend
    if (inFlight) return copy(cancelRequested = true)
    return when (state) {
        State.SENT ->
            if (mayDeleteFromServer()) copy(cancelRequested = true, state = State.CANCELLED, deletePending = true)
            else copy(cancelRequested = true) // the user had this link before, or may have: it stays
        State.FAILED, State.CANCELLED -> copy(cancelRequested = true)
        State.WAITING, State.SENDING -> {
            // An earlier attempt may have got through even though no answer came back
            val maybeThere = delivered || state == State.SENDING
            copy(
                cancelRequested = true,
                state = State.CANCELLED,
                delivered = maybeThere,
                deletePending = maybeThere && mayDeleteFromServer(),
            )
        }
    }
}

/** The request is about to be made. */
fun Delivery.sending(): Delivery = copy(state = State.SENDING, signedOut = false)

/** A worker found SENDING with nothing running: the process died mid-request. */
fun Delivery.recoverStale(): Delivery {
    if (state != State.SENDING) return this
    val recovered = copy(state = State.WAITING, delivered = true)
    return if (cancelRequested) recovered.copy(cancelRequested = false).undo(false) else recovered
}

private fun later(now: Long, seconds: Long?) = now + (seconds ?: 60).coerceIn(1, 86_400) * 1000

/** Applies the answer to a SEND. */
fun Delivery.afterSend(reply: Reply, now: Long): Delivery =
    if (kind == Kind.SERVER) afterServer(reply) else afterGroup(reply, now)

private fun Delivery.afterServer(reply: Reply): Delivery {
    val outcome = decideSave(reply.status, reply.saveState, reply.shortcode)
    // The server knows better than the app's copy of the library, unless an earlier attempt of
    // our own may be what it already has
    val had = if (reply.alreadySaved == true && !delivered) true else hadBefore ?: reply.alreadySaved
    val seen = copy(
        hadBefore = had,
        delivered = delivered || reply.status != null || reply.maybeDelivered,
        shortcode = outcome.shortcode ?: shortcode,
        saveState = outcome.saveState ?: saveState,
    )
    // The token is refused: wait for another one
    if (reply.status == 401 && !cancelRequested) return copy(state = State.WAITING, signedOut = true)
    return when (outcome.action) {
        SaveAction.ACCEPTED -> when {
            !cancelRequested -> seen.copy(state = State.SENT)
            had == false -> seen.copy(state = State.CANCELLED, deletePending = true)
            else -> seen.copy(state = State.SENT)
        }
        SaveAction.FAILED ->
            seen.copy(state = if (cancelRequested) State.CANCELLED else State.FAILED)
        SaveAction.PENDING ->
            if (!cancelRequested) seen.copy(state = State.WAITING)
            else seen.copy(state = State.CANCELLED, deletePending = seen.delivered && had == false)
    }
}

private fun Delivery.afterGroup(reply: Reply, now: Long): Delivery {
    val accepted = reply.refused == null && reply.status == 200
    val seen = copy(delivered = delivered || accepted || reply.maybeDelivered)
    val wait = if (reply.retryAfterSeconds == null) 0 else later(now, reply.retryAfterSeconds)
    // Hosts remember an undo that arrives early, so sending one is safe whenever in doubt
    return when {
        cancelRequested -> seen.copy(state = State.CANCELLED, deletePending = seen.delivered, notBefore = wait)
        accepted -> seen.copy(state = State.SENT, notBefore = 0)
        reply.refused != null -> seen.copy(state = State.FAILED, error = reply.refused)
        else -> seen.copy(state = State.WAITING, notBefore = wait)
    }
}

/** An `undo` refused for one of these will be refused every time. */
private val UNDO_HOPELESS = setOf("not_here", "group_deleted", "removed", "invalid")

/** Applies the answer to an undo's request. It stays pending until it works or cannot. */
fun Delivery.afterDelete(reply: Reply, now: Long): Delivery {
    val done = copy(deletePending = false, signedOut = false, notBefore = 0)
    val status = reply.status
    if (kind == Kind.GROUP) return when {
        reply.refused in UNDO_HOPELESS -> done.copy(error = reply.refused)
        reply.refused == null && status == 200 -> done
        reply.retryAfterSeconds != null -> copy(notBefore = later(now, reply.retryAfterSeconds))
        else -> this
    }
    return when {
        status != null && status in 200..299 -> done
        // Already gone from the server
        status == 404 -> done
        status == 401 -> copy(signedOut = true)
        status == 429 -> copy(notBefore = later(now, reply.retryAfterSeconds))
        else -> this
    }
}
