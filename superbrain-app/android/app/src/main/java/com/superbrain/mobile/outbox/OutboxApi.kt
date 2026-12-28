package com.superbrain.mobile.outbox

import android.content.Context
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject

/** What src/services/nativeOutbox.ts can ask for, with JSON in and out. */
class OutboxApi(context: Context) {
    private val context = context.applicationContext
    private val config = Config(this.context)

    /** scheme://host[:port], so one hub always has one name. */
    private fun origin(value: String): String {
        val url = value.trim().toHttpUrl()
        return url.newBuilder().encodedPath("/").query(null).fragment(null).build().toString().removeSuffix("/")
    }

    fun setServer(server: JSONObject?) {
        if (server == null) {
            config.clearServer()
            return
        }
        val url = server.getString("url").trim().trimEnd('/')
        url.toHttpUrl()
        config.setServer(url, server.getString("token"))
        Outbox.kick(context, keep = false, only = "server")
    }

    fun setHub(hub: JSONObject) {
        val origin = origin(hub.getString("origin"))
        config.setHub(origin, hub.getString("key"), hub.getString("userId"))
        ShareTargets.publish(context)
        AlertsWorker.updateSchedule(context)
        AlertsWorker.checkSoon(context)
        Outbox.kick(context, keep = false, only = "hub:$origin")
    }

    /**
     * The one copy of a hub's key, for the app's own requests. null when signed out of the hub,
     * or when the key can no longer be read.
     */
    fun hubKey(value: String): String? {
        val origin = origin(value)
        config.hub(origin)?.let { return it.key }
        // Set up, not refused, but unreadable: the Keystore lost its key
        if (origin in config.origins() && !config.isMarkedSignedOut(origin)) Outbox.hubSignedOut(context, origin)
        return null
    }

    /** The user signed out. Queued shares for this hub are kept until they sign in again. */
    fun removeHub(value: String) {
        val origin = origin(value)
        config.removeHub(origin)
        config.targets = config.targets.filter { it.origin != origin }
        AlertsWorker.forget(context, origin)
        ShareTargets.publish(context)
        AlertsWorker.updateSchedule(context)
    }

    fun setPreferences(preferences: JSONObject) {
        if (preferences.has("groupOnly")) config.groupOnly = preferences.getBoolean("groupOnly")
        preferences.optJSONArray("mutedGroups")?.let { muted ->
            config.mutedGroups = muted.objects().map { GroupRef(origin(it.getString("origin")), it.getString("groupId")) }
        }
    }

    fun enqueue(value: JSONObject) {
        val id = value.getString("id")
        require(id.isNotEmpty()) { "id is empty" }
        val url = value.getString("url")
        require(url.isNotBlank()) { "url is empty" }
        val personal = value.optJSONObject("personal")
        val hubs = value.getJSONArray("hubs").objects().map {
            val origin = origin(it.getString("origin"))
            val groups = it.getJSONArray("groupIds").strings()
            require(groups.size in 1..2) { "groupIds takes 1 or 2 groups" }
            Delivery(Kind.HUB, origin, groups, config.userId(origin))
        }
        require(hubs.map { it.origin }.toSet().size == hubs.size) { "one item per hub" }
        val deliveries = listOfNotNull(
            personal?.let { Delivery(Kind.SERVER, hadBefore = it.getBoolean("hadBefore")) },
        ) + hubs
        require(deliveries.isNotEmpty()) { "nowhere to send" }
        Outbox.enqueue(context, Entry(id, url, value.text("title"), System.currentTimeMillis(), false, deliveries))
        hubs.forEach { ShareTargets.reportUsed(context, it.origin, it.groupIds) }
    }

    fun undo(id: String) = Outbox.undo(context, id)

    fun list(): JSONArray = synchronized(Outbox.lock) {
        val server = config.server() != null
        val hubs = config.origins().associateWith { config.hub(it) }
        JSONArray(OutboxDb.get(context).entries().map { entry ->
            val destinations = entry.deliveries.map { d ->
                val signedIn = if (d.kind == Kind.SERVER) server
                else hubs[d.origin]?.let { d.userId == null || d.userId == it.userId } == true
                JSONObject()
                    .put("kind", if (d.kind == Kind.SERVER) "server" else "hub")
                    .put("origin", if (d.kind == Kind.SERVER) JSONObject.NULL else d.origin)
                    .put("groupIds", JSONArray(d.groupIds))
                    .put("state", d.publicState.name.lowercase())
                    .put("undoPending", d.cancelRequested && d.pendingCall != null)
                    .put("signedOut", d.pendingCall != null && !signedIn)
                    .put("shortcode", d.shortcode ?: JSONObject.NULL)
                    .put("saveState", d.saveState ?: JSONObject.NULL)
                    .put("skippedGroupIds", JSONArray(d.skipped))
                    .put("hadBefore", d.hadBefore ?: JSONObject.NULL)
            }
            JSONObject()
                .put("id", entry.id)
                .put("url", entry.url)
                .put("title", entry.title ?: JSONObject.NULL)
                .put("createdAt", entry.createdAt)
                .put("oneTap", entry.oneTap)
                .put("undone", entry.deliveries.any { it.cancelRequested })
                .put("destinations", JSONArray(destinations))
        })
    }

    fun forget(ids: JSONArray): JSONArray = JSONArray(Outbox.forget(context, ids.strings()))

    fun sendNow() = Outbox.kick(context, keep = false)

    fun setShareTargets(targets: JSONArray) {
        config.targets = targets.objects().map {
            Target(origin(it.getString("origin")), it.getString("groupId"), it.getString("name"), it.text("photoUrl"))
        }
        ShareTargets.publish(context)
    }
}
