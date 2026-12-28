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
import java.util.concurrent.TimeUnit

/**
 * Asks the groups' hosts what changed and notifies about new shares and requests. Its cursors are
 * its own: the app's sync never sees them.
 */
class AlertsWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        runCatching { check(applicationContext) }
        Result.success()
    }

    companion object {
        private const val PERIODIC = "outbox-alerts"
        private const val NOW = "outbox-alerts-now"
        private const val LATER = "outbox-alerts-later"
        private val running = Any()

        private fun wanted(context: Context) =
            Identity.id(context) != null && Config(context).groups.isNotEmpty()

        fun updateSchedule(context: Context) {
            val work = WorkManager.getInstance(context)
            if (!wanted(context)) {
                listOf(PERIODIC, NOW, LATER).forEach { work.cancelUniqueWork(it) }
                return
            }
            val periodic = PeriodicWorkRequestBuilder<AlertsWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Outbox.network)
                .build()
            work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, periodic)
        }

        fun checkSoon(context: Context) {
            if (!wanted(context)) return
            val request = OneTimeWorkRequestBuilder<AlertsWorker>().setConstraints(Outbox.network).build()
            WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, request)
        }

        fun forget(context: Context) {
            // Not under [running]: a check in progress looks whether the person is the same before saving
            prefs(context).edit().clear().commit()
        }

        private fun prefs(context: Context) =
            context.getSharedPreferences("superbrain_outbox_alerts", Context.MODE_PRIVATE)

        private fun JSONObject?.longs(): Map<String, Long> =
            this?.let { o -> o.keys().asSequence().associateWith { o.getLong(it) } } ?: emptyMap()

        private fun check(context: Context) {
            var young = false
            synchronized(running) {
                val config = Config(context)
                val groups = config.groups
                val key = Identity.key(context) ?: return
                if (groups.isEmpty()) return
                val stored = JSONObject(prefs(context).getString("state", null) ?: "{}")
                    .takeIf { it.optString("me") == key.id } ?: JSONObject()
                val cursors = stored.optJSONObject("cursors") ?: JSONObject()
                val (changes, newCursors, answered) = fetchChanges(config.hostClient(), key, groups) { host, group ->
                    cursors.text("$host|$group")
                }
                val now = System.currentTimeMillis()

                // Member names come only with the groups that changed, so they are kept
                val known = stored.optJSONObject("names") ?: JSONObject()
                changes.groups.forEach { (id, group) ->
                    val version = group.optInt("version")
                    if (version < (known.optJSONObject(id)?.optInt("version") ?: 0)) return@forEach
                    val members = JSONObject()
                    group.optJSONArray("members")?.objects()?.forEach { member ->
                        member.text("name")?.let { members.put(member.getString("id"), it) }
                    }
                    known.put(id, JSONObject().put("version", version).put("members", members))
                }
                // Not in a group any more, unless this host is behind
                val left = changes.out.filter { (id, version) ->
                    version >= (known.optJSONObject(id)?.optInt("version") ?: 0)
                }.keys

                val foreground = Foreground.isActive
                val mine = groups.map { it.id }.toSet() - left
                val result = checkAlerts(
                    memory(stored), changes.shares, changes.undone, mine, answered, key.id,
                    groups.filter { it.muted }.map { it.id }.toSet(), foreground, now,
                )
                val people = mine.associateWith { id ->
                    known.optJSONObject(id)?.optJSONObject("members")?.keys()?.asSequence()?.toSet().orEmpty()
                }
                val (asks, seen) = checkAsks(
                    stored.optJSONObject("asks").longs(), changes.asks, mine, people, config.blocked, now,
                )
                newCursors.forEach { (at, cursor) -> cursors.put("${at.first}|${at.second}", cursor) }

                // Another person, or none, since the requests went out
                if (Identity.id(context) != key.id) return
                // Saved first: a share is better missed than announced twice
                save(context, key.id, cursors, known, seen, result.memory)
                result.announce.forEach { (groupId, list) ->
                    val members = known.optJSONObject(groupId)?.optJSONObject("members")
                    val names = members?.keys()?.asSequence()?.associateWith { members.getString(it) } ?: emptyMap()
                    val name = groups.first { it.id == groupId }.name.ifBlank { "Group" }
                    Notices.shares(context, groupId, name, list, names)
                }
                if (!foreground && asks.isNotEmpty()) Notices.requests(context, asks.size)
                young = result.memory.pending.any { it.groupId in answered }
            }
            if (young) {
                val later = OneTimeWorkRequestBuilder<AlertsWorker>()
                    .setConstraints(Outbox.network)
                    .setInitialDelay(ALERT_DELAY_MS + 10_000, TimeUnit.MILLISECONDS)
                    .build()
                WorkManager.getInstance(context).enqueueUniqueWork(LATER, ExistingWorkPolicy.APPEND_OR_REPLACE, later)
            }
        }

        private fun memory(stored: JSONObject): AlertMemory {
            val pending = stored.optJSONArray("pending")?.objects()?.map {
                Share(
                    it.getString("groupId"), it.getString("id"), it.getString("linkId"), it.text("title"),
                    it.getString("sharerId"), it.getLong("sharedAt"),
                )
            } ?: emptyList()
            return AlertMemory(
                stored.optJSONObject("floors").longs(), pending,
                stored.optJSONObject("announced").longs(), stored.optJSONObject("undone").longs(),
            )
        }

        private fun save(
            context: Context, me: String, cursors: JSONObject, names: JSONObject, asks: Map<String, Long>,
            memory: AlertMemory,
        ) {
            val pending = JSONArray(memory.pending.map {
                JSONObject().put("groupId", it.groupId).put("id", it.id).put("linkId", it.linkId)
                    .put("title", it.title).put("sharerId", it.sharerId).put("sharedAt", it.sharedAt)
            })
            val value = JSONObject().put("me", me).put("cursors", cursors).put("names", names)
                .put("asks", JSONObject(asks)).put("floors", JSONObject(memory.floors))
                .put("announced", JSONObject(memory.announced)).put("undone", JSONObject(memory.undone))
                .put("pending", pending)
            // Clears what the version with hubs left
            prefs(context).edit().clear().putString("state", value.toString()).commit()
        }
    }
}
