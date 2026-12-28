package com.superbrain.mobile.outbox

/*
 * What happens to one destination of one outbox entry. Pure Kotlin: no Android imports,
 * so that it can be unit tested on the JVM.
 */

enum class Kind { SERVER, HUB }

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
    val skipped: List<String> = emptyList(),
)

data class Delivery(
    val kind: Kind,
    /** Hub origin; empty for the server. */
    val origin: String = "",
    val groupIds: List<String> = emptyList(),
    /** The hub account this was shared from; another account must not send it. */
    val userId: String? = null,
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
    /** A DELETE has to be made to finish an undo. */
    val deletePending: Boolean = false,
    val signedOut: Boolean = false,
    /** Not to be tried before this time (429). */
    val notBefore: Long = 0,
    val shortcode: String? = null,
    val saveState: String? = null,
    val skipped: List<String> = emptyList(),
) {
    val key: String get() = if (kind == Kind.SERVER) "server" else "hub:$origin"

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

/** Whether an undo has to remove the copy the server holds. */
private fun Delivery.mayDeleteFromServer(): Boolean = kind == Kind.HUB || hadBefore == false

/** Undo. [inFlight] is true while a request for this delivery is running. */
fun Delivery.undo(inFlight: Boolean): Delivery {
    if (cancelRequested) return this
    // The reply decides; see afterSend
    if (inFlight) return copy(cancelRequested = true)
    return when (state) {
        State.SENT ->
            if (mayDeleteFromServer()) copy(cancelRequested = true, state = State.CANCELLED, deletePending = true)
            else this // the user had this link before, or may have: the personal copy stays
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

/** Applies the answer to a SEND. */
fun Delivery.afterSend(reply: Reply, now: Long): Delivery =
    if (kind == Kind.SERVER) afterServer(reply) else afterHub(reply, now)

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

private fun Delivery.afterHub(reply: Reply, now: Long): Delivery {
    val status = reply.status
    val seen = copy(delivered = delivered || status != null || reply.maybeDelivered)
    // The hub remembers an undo that arrives early, so DELETE is safe whenever in doubt
    fun cancelled(needsDelete: Boolean) = seen.copy(state = State.CANCELLED, deletePending = needsDelete)
    return when {
        status != null && status in 200..299 ->
            if (cancelRequested) cancelled(true)
            else seen.copy(state = State.SENT, skipped = reply.skipped)
        status == 401 ->
            if (cancelRequested) cancelled(delivered)
            else copy(state = State.WAITING, signedOut = true)
        status == 429 -> {
            val later = now + (reply.retryAfterSeconds ?: 60).coerceIn(1, 86_400) * 1000
            if (cancelRequested) cancelled(delivered).copy(notBefore = later)
            else copy(state = State.WAITING, notBefore = later)
        }
        status != null && status in 400..499 ->
            if (cancelRequested) cancelled(delivered) else seen.copy(state = State.FAILED)
        else ->
            if (cancelRequested) cancelled(seen.delivered) else seen.copy(state = State.WAITING)
    }
}

/** Applies the answer to an undo's DELETE. It stays pending until it works. */
fun Delivery.afterDelete(reply: Reply, now: Long): Delivery {
    val status = reply.status
    return when {
        status != null && status in 200..299 -> copy(deletePending = false, signedOut = false, notBefore = 0)
        // Already gone from the server
        status == 404 && kind == Kind.SERVER -> copy(deletePending = false, notBefore = 0)
        status == 401 && kind == Kind.HUB -> copy(signedOut = true)
        status == 429 -> copy(notBefore = now + (reply.retryAfterSeconds ?: 60).coerceIn(1, 86_400) * 1000)
        else -> this
    }
}
