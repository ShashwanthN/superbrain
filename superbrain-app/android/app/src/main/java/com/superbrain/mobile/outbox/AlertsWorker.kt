package com.superbrain.mobile.outbox

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit

/**
 * Asks each hub what changed and notifies about new shares and requests. Its cursors are its own:
 * the app's sync never sees them.
 */
class AlertsWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        check(applicationContext)
        Result.success()
    }

    companion object {
        private const val PERIODIC = "outbox-alerts"
        private const val NOW = "outbox-alerts-now"
        private const val LATER = "outbox-alerts-later"
        private val running = Any()

        fun updateSchedule(context: Context) {
            val config = Config(context)
            val work = WorkManager.getInstance(context)
            if (config.origins().none { config.hub(it) != null }) {
                listOf(PERIODIC, NOW, LATER).forEach { work.cancelUniqueWork(it) }
                return
            }
            val periodic = PeriodicWorkRequestBuilder<AlertsWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Outbox.network)
                .build()
            work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, periodic)
        }

        fun checkSoon(context: Context) {
            val request = OneTimeWorkRequestBuilder<AlertsWorker>().setConstraints(Outbox.network).build()
            WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, request)
        }

        fun forget(context: Context, origin: String) {
            // Not under [running]: a check in progress looks whether the hub is still there before saving
            prefs(context).edit().remove(origin).commit()
        }

        private fun prefs(context: Context) =
            context.getSharedPreferences("superbrain_outbox_alerts", Context.MODE_PRIVATE)

        private fun check(context: Context) {
            val config = Config(context)
            var young = false
            synchronized(running) {
                for (origin in config.origins()) {
                    val hub = config.hub(origin)
                    if (hub == null) {
                        // The Keystore lost its key
                        if (!config.isMarkedSignedOut(origin)) Outbox.hubSignedOut(context, origin)
                        continue
                    }
                    // One hub's bad answer must not stop the others
                    runCatching { young = checkHub(context, config, hub) || young }
                }
            }
            if (young) {
                val later = OneTimeWorkRequestBuilder<AlertsWorker>()
                    .setConstraints(Outbox.network)
                    .setInitialDelay(ALERT_DELAY_MS + 10_000, TimeUnit.MILLISECONDS)
                    .build()
                WorkManager.getInstance(context).enqueueUniqueWork(LATER, ExistingWorkPolicy.APPEND_OR_REPLACE, later)
            }
        }

        /** True when shares are still too young to announce. */
        private fun checkHub(context: Context, config: Config, hub: Hub): Boolean {
            val stored = prefs(context).getString(hub.origin, null)?.let(::JSONObject)
                ?.takeIf { it.optString("userId") == hub.userId }
            var cursors = stored?.optJSONObject("cursors") ?: JSONObject()

            val posts = linkedMapOf<String, JSONObject>()
            val replaced = mutableSetOf<String>()
            val names = mutableMapOf<String, String>()
            var requests = 0
            val reset = mutableSetOf<String>()
            var now = System.currentTimeMillis()
            for (page in 1..20) {
                val answer = Http.request(
                    "POST", "${hub.origin}/v1/changes",
                    mapOf("Authorization" to "Bearer ${hub.key}"),
                    JSONObject().put("cursors", cursors),
                )
                if (answer.reply.status == 401) {
                    Outbox.hubSignedOut(context, hub.origin, hub.key)
                    return false
                }
                val body = answer.body
                if (answer.reply.status != 200 || body == null) return false
                now = answer.dateMillis ?: now
                names.clear()
                body.getJSONArray("groups").objects().forEach { names[it.getString("id")] = it.getString("name") }
                body.optJSONArray("reset")?.let { reset += it.strings() }
                body.getJSONArray("posts").objects().forEach {
                    posts[it.getString("id")] = it
                    replaced += it.getString("id")
                }
                body.getJSONArray("deleted").objects().forEach {
                    posts.remove(it.getString("post_id"))
                    replaced += it.getString("post_id")
                }
                cursors = body.getJSONObject("cursors")
                requests = body.optInt("incoming_requests")
                if (!body.optBoolean("more")) break
            }

            val shares = posts.values.flatMap { post ->
                post.getJSONArray("sharers").objects().map { sharer ->
                    val person = sharer.getJSONObject("person")
                    Share(
                        post.getString("group_id"), post.getString("id"), post.text("title"),
                        person.getString("id"), person.text("name") ?: person.text("handle") ?: "Someone",
                        parseTime(sharer.getString("shared_at")),
                    )
                }
            }
            val muted = config.mutedGroups.filter { it.origin == hub.origin }.map { it.groupId }.toSet()
            val foreground = Foreground.isActive
            val result = checkAlerts(
                memory(stored), shares, replaced, names.keys, hub.userId, muted, foreground, now, reset,
            )
            // Signed out, or another account, while the requests ran
            if (config.hub(hub.origin)?.userId != hub.userId) return false

            result.announce.forEach { (groupId, list) ->
                Notices.shares(context, hub.origin, groupId, names.getValue(groupId), list)
            }
            if (!foreground && stored != null && requests > stored.optInt("requests")) {
                Notices.requests(context, hub.origin, requests)
            }
            save(context, hub, cursors, requests, result.memory)
            return result.memory.pending.isNotEmpty()
        }

        private fun memory(stored: JSONObject?): AlertMemory {
            if (stored == null) return AlertMemory()
            fun times(name: String) = stored.getJSONObject(name).let { o ->
                o.keys().asSequence().associateWith { o.getLong(it) }
            }
            val pending = stored.getJSONArray("pending").objects().map {
                Share(
                    it.getString("groupId"), it.getString("postId"), it.text("title"),
                    it.getString("sharerId"), it.getString("sharerName"), it.getLong("sharedAt"),
                )
            }
            return AlertMemory(times("floors"), pending, times("announced"))
        }

        private fun save(context: Context, hub: Hub, cursors: JSONObject, requests: Int, memory: AlertMemory) {
            val pending = JSONArray(memory.pending.map {
                JSONObject().put("groupId", it.groupId).put("postId", it.postId).put("title", it.title)
                    .put("sharerId", it.sharerId).put("sharerName", it.sharerName).put("sharedAt", it.sharedAt)
            })
            val value = JSONObject().put("userId", hub.userId).put("cursors", cursors).put("requests", requests)
                .put("floors", JSONObject(memory.floors)).put("announced", JSONObject(memory.announced))
                .put("pending", pending)
            prefs(context).edit().putString(hub.origin, value.toString()).commit()
        }

        /** The hub's times are UTC and end in Z; fractions of a second do not matter here. */
        private fun parseTime(value: String): Long =
            SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US)
                .apply { timeZone = TimeZone.getTimeZone("UTC") }
                .parse(value)?.time ?: 0
    }
}
