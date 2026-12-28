package com.superbrain.mobile.outbox

import android.content.Context
import android.net.Uri
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit

/** Changes JavaScript is told about, when it is running. */
object OutboxEvents {
    const val CHANGED = "superbrainOutboxChanged"
    const val HUB_SIGNED_OUT = "superbrainHubSignedOut"

    @Volatile
    var listener: ((name: String, value: String) -> Unit)? = null

    fun changed(id: String) {
        listener?.invoke(CHANGED, id)
    }

    fun hubSignedOut(origin: String) {
        listener?.invoke(HUB_SIGNED_OUT, origin)
    }
}

/**
 * Links waiting to reach the user's server and groups. Each destination of each entry is sent by
 * its own unit of work, so none can hold up another.
 */
object Outbox {
    /** Guards the database and [inFlight]. Never held during a request. */
    val lock = Any()

    /** Deliveries with a request running in this process. */
    val inFlight = mutableSetOf<String>()

    fun flightKey(id: String, delivery: Delivery) = "$id/${delivery.key}"

    private fun workName(flightKey: String) = "outbox/$flightKey"

    val network: Constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    fun enqueue(context: Context, entry: Entry) {
        synchronized(lock) {
            if (!OutboxDb.get(context).insert(entry)) return
            entry.deliveries.forEach { schedule(context, entry.id, it) }
        }
        OutboxEvents.changed(entry.id)
    }

    fun undo(context: Context, id: String) {
        synchronized(lock) {
            val db = OutboxDb.get(context)
            val entry = db.entries(id).firstOrNull() ?: return
            for (delivery in entry.deliveries) {
                val busy = flightKey(id, delivery) in inFlight
                val undone = delivery.undo(busy)
                db.save(id, undone)
                if (undone.pendingCall == null) {
                    WorkManager.getInstance(context).cancelUniqueWork(workName(flightKey(id, delivery)))
                } else {
                    schedule(context, id, undone)
                }
            }
        }
        Notices.cancelShare(context, id)
        OutboxEvents.changed(id)
    }

    /**
     * Asks WorkManager to make the call a delivery still owes. With [keep] an existing request
     * is left alone, backoff and all.
     */
    fun schedule(context: Context, id: String, delivery: Delivery, keep: Boolean = false) {
        if (delivery.pendingCall == null) return
        val key = flightKey(id, delivery)
        val delay = delivery.notBefore - System.currentTimeMillis()
        val request = OneTimeWorkRequestBuilder<SendWorker>()
            .setInputData(workDataOf("id" to id, "key" to delivery.key))
            .setConstraints(network)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .apply {
                if (delay > 0) setInitialDelay(delay, TimeUnit.MILLISECONDS)
                else setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }
            .build()
        val policy = when {
            // Run after the one that is busy rather than cancelling it
            key in inFlight -> ExistingWorkPolicy.APPEND_OR_REPLACE
            keep -> ExistingWorkPolicy.KEEP
            else -> ExistingWorkPolicy.REPLACE
        }
        WorkManager.getInstance(context).enqueueUniqueWork(workName(key), policy, request)
    }

    /**
     * Schedules everything still owed. [keep] false also restarts waits for backoff.
     * [only] limits it to one destination key.
     */
    fun kick(context: Context, keep: Boolean, only: String? = null) {
        synchronized(lock) {
            val db = OutboxDb.get(context)
            for (entry in db.entries()) {
                for (delivery in entry.deliveries) {
                    if (only != null && delivery.key != only) continue
                    // A new token or key: try again
                    val current = if (only != null && delivery.signedOut) delivery.copy(signedOut = false) else delivery
                    if (current != delivery) db.save(entry.id, current)
                    schedule(context, entry.id, current, keep)
                }
            }
        }
    }

    /** Removes settled entries. One that still owes a request is kept. */
    fun forget(context: Context, ids: List<String>): List<String> = synchronized(lock) {
        val db = OutboxDb.get(context)
        ids.filter { id ->
            val entry = db.entries(id).firstOrNull()
            val settled = entry != null &&
                entry.deliveries.all { it.pendingCall == null && flightKey(id, it) !in inFlight }
            if (settled) db.delete(id)
            settled
        }
    }

    /** A hub refused [key], or the Keystore lost it (null). */
    fun hubSignedOut(context: Context, origin: String, key: String? = null) {
        if (!Config(context).markSignedOut(origin, key)) return
        ShareTargets.publish(context)
        AlertsWorker.updateSchedule(context)
        OutboxEvents.hubSignedOut(origin)
    }

    fun groupUri(origin: String, groupId: String): Uri = Uri.parse(
        "superbrain://group?hub=${Uri.encode(origin)}&id=${Uri.encode(groupId)}"
    )
}
