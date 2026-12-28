package com.superbrain.mobile.outbox

import android.content.Context
import android.net.Uri
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** Sends one destination of one outbox entry. Runs without React Native. */
class SendWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val id = inputData.getString("id") ?: return Result.success()
        val key = inputData.getString("key") ?: return Result.success()
        return withContext(Dispatchers.IO) { deliver(id, key) }
    }

    /** Android 11 and lower run expedited work as a foreground service, which needs this. */
    override suspend fun getForegroundInfo(): ForegroundInfo = Notices.sending(applicationContext)

    private class Job(val call: Call, val send: () -> Reply)

    private fun deliver(id: String, key: String): Result {
        val context = applicationContext
        while (true) {
            val job = claim(context, id, key) ?: return Result.success()
            var next: Delivery? = null
            try {
                val reply = job.send()
                synchronized(Outbox.lock) {
                    val db = OutboxDb.get(context)
                    // Read again: undo may have been pressed while the request ran
                    val current = db.entries(id).firstOrNull()?.deliveries?.find { it.key == key }
                    if (current != null) {
                        val now = System.currentTimeMillis()
                        next = if (job.call == Call.SEND) current.afterSend(reply, now)
                        else current.afterDelete(reply, now)
                        db.save(id, next!!)
                    }
                }
            } finally {
                synchronized(Outbox.lock) { Outbox.inFlight.remove("$id/$key") }
            }
            OutboxEvents.changed(id)

            val after = next ?: return Result.success()
            val owed = after.pendingCall
            when {
                owed == null || after.signedOut -> return Result.success()
                after.notBefore > System.currentTimeMillis() -> {
                    synchronized(Outbox.lock) {
                        Outbox.inFlight.add("$id/$key")
                        Outbox.schedule(context, id, after)
                        Outbox.inFlight.remove("$id/$key")
                    }
                    return Result.success()
                }
                // The same request failed: back off
                owed == job.call -> return Result.retry()
                // Undone while sending: delete straight away
            }
        }
    }

    /** Takes the next request this delivery owes, or null when there is nothing to do now. */
    private fun claim(context: Context, id: String, key: String): Job? = synchronized(Outbox.lock) {
        val flight = "$id/$key"
        if (flight in Outbox.inFlight) return null
        val db = OutboxDb.get(context)
        val entry = db.entries(id).firstOrNull() ?: return null
        val stored = entry.deliveries.find { it.key == key } ?: return null
        val delivery = stored.recoverStale()
        if (delivery != stored) db.save(id, delivery)
        val call = delivery.pendingCall ?: return null

        if (delivery.notBefore > System.currentTimeMillis()) {
            Outbox.inFlight.add(flight)
            Outbox.schedule(context, id, delivery)
            Outbox.inFlight.remove(flight)
            return null
        }

        val ready = if (delivery.kind == Kind.SERVER) delivery else prepare(context, delivery, call) ?: return null
        val send = if (ready.kind == Kind.SERVER) toServer(context, entry, ready, call)
        else toGroup(context, id, ready, call)
        if (send == null) {
            // Server only, no usable token. setServer starts it again.
            if (ready.kind == Kind.SERVER) {
                db.save(id, ready.copy(signedOut = true))
                OutboxEvents.changed(id)
            }
            return null
        }
        // Saved before the request, so that the same record is sent again if this process dies
        db.save(id, if (call == Call.SEND) ready.sending() else ready)
        Outbox.inFlight.add(flight)
        Job(call, send)
    }

    /** Signs the `undo` the first time. null when the key cannot be used: restoring it starts this again. */
    private fun prepare(context: Context, delivery: Delivery, call: Call): Delivery? {
        val key = Identity.key(context)?.takeIf { it.id == delivery.author } ?: return null
        val group = delivery.groupId
        val marks = PrefsMarks(context)
        val hosts = Config(context).group(group)?.hosts ?: delivery.hosts
        val now = System.currentTimeMillis()
        if (call == Call.SEND) {
            val record = delivery.record!!
            val ahead = record.time() > now + Records.clockOffset(marks, hosts) + Records.AHEAD_MS
            if (!ahead || delivery.delivered) return delivery
            // No host has taken it, nor will: the clock was fast when it was signed
            val data = JSONObject(record.p).getJSONObject("d")
            val time = Records.nextTime(marks, hosts, now)
            return delivery.copy(record = Records.sign(
                key, group, "share", time, Records.shareData(data.getString("url"), data.text("title"))))
        }
        if (delivery.undoRecord != null) return delivery
        val time = Records.nextTime(marks, hosts, now)
        return delivery.copy(undoRecord = Records.sign(key, group, "undo", time, Records.undoData(delivery.record!!.id)))
    }

    private fun toGroup(context: Context, id: String, delivery: Delivery, call: Call): (() -> Reply)? {
        val key = Identity.key(context) ?: return null
        val record = (if (call == Call.SEND) delivery.record else delivery.undoRecord) ?: return null
        val config = Config(context)
        val hosts = config.group(delivery.groupId)?.hosts ?: delivery.hosts
        return {
            // Undone meanwhile: no need to ask further hosts to take the share
            config.hostClient().sendRecord(hosts, key, record) {
                call == Call.SEND && synchronized(Outbox.lock) {
                    OutboxDb.get(context).entries(id).firstOrNull()?.deliveries
                        ?.find { it.key == delivery.key }?.cancelRequested ?: true
                }
            }
        }
    }

    private fun toServer(context: Context, entry: Entry, delivery: Delivery, call: Call): (() -> Reply)? {
        val server = Config(context).server() ?: return null
        val headers = mapOf("X-API-Key" to server.token)
        if (call == Call.SEND) return {
            Http.request("POST", "${server.url}/analyze", headers,
                JSONObject().put("url", entry.url).put("wait", false))
        }
        val shortcode = delivery.shortcode ?: LinkParser.parse(entry.url).shortcode ?: return null
        return { Http.request("DELETE", "${server.url}/post/${Uri.encode(shortcode)}", headers) }
    }
}
