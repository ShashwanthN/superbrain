package com.superbrain.mobile.outbox

import android.content.Context
import android.net.Uri
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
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

    private class Job(val entry: Entry, val delivery: Delivery, val call: Call, val request: Request)

    /** [hubKey] is the key [send] uses, for a hub. */
    private class Request(val hubKey: String? = null, val send: () -> Http.Answer)

    private fun deliver(id: String, key: String): Result {
        val context = applicationContext
        while (true) {
            val job = claim(context, id, key) ?: return Result.success()
            var next: Delivery? = null
            try {
                val reply = job.request.send().reply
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
                if (reply.status == 401 && job.delivery.kind == Kind.HUB) {
                    Outbox.hubSignedOut(context, job.delivery.origin, job.request.hubKey)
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

        val request = request(context, entry, delivery, call)
        if (request == null) {
            // No usable key. setServer or setHub starts it again.
            db.save(id, delivery.copy(signedOut = true))
            OutboxEvents.changed(id)
            return null
        }
        if (call == Call.SEND) db.save(id, delivery.sending())
        Outbox.inFlight.add(flight)
        Job(entry, delivery, call, request)
    }

    private fun request(context: Context, entry: Entry, delivery: Delivery, call: Call): Request? {
        val config = Config(context)
        if (delivery.kind == Kind.SERVER) {
            val server = config.server() ?: return null
            val headers = mapOf("X-API-Key" to server.token)
            return if (call == Call.SEND) {
                Request {
                    Http.request("POST", "${server.url}/analyze", headers,
                        JSONObject().put("url", entry.url).put("wait", false))
                }
            } else {
                val shortcode = delivery.shortcode ?: LinkParser.parse(entry.url).shortcode ?: return null
                Request { Http.request("DELETE", "${server.url}/post/${Uri.encode(shortcode)}", headers) }
            }
        }
        val hub = config.hub(delivery.origin)
        if (hub == null) {
            // Set up but unreadable: the Keystore lost its key
            if (delivery.origin in config.origins() && !config.isMarkedSignedOut(delivery.origin)) {
                Outbox.hubSignedOut(context, delivery.origin)
            }
            return null
        }
        // Another account on the same hub must not send what this one shared
        if (delivery.userId != null && delivery.userId != hub.userId) return null
        val headers = mapOf("Authorization" to "Bearer ${hub.key}")
        val url = "${hub.origin}/v1/shares/${Uri.encode(entry.id)}"
        return if (call == Call.SEND) {
            Request(hub.key) {
                val body = JSONObject().put("url", entry.url).put("group_ids", JSONArray(delivery.groupIds))
                if (entry.title != null) body.put("title", entry.title)
                Http.request("PUT", url, headers, body)
            }
        } else {
            Request(hub.key) { Http.request("DELETE", url, headers) }
        }
    }
}
