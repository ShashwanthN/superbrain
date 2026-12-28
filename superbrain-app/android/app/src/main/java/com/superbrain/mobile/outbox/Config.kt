package com.superbrain.mobile.outbox

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class Server(val url: String, val token: String)

data class Hub(val origin: String, val userId: String, val key: String)

data class GroupRef(val origin: String, val groupId: String)

data class Target(val origin: String, val groupId: String, val name: String, val photoUrl: String?) {
    val shortcutId: String get() = "grp:$origin|$groupId"
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

fun JSONArray.strings(): List<String> = (0 until length()).map { getString(it) }

/** A string that is neither absent, JSON null nor empty. */
fun JSONObject.text(name: String): String? =
    if (isNull(name)) null else optString(name).takeIf { it.isNotEmpty() }

/** What JavaScript told native code: where to send and how. Secrets are stored encrypted. */
class Config(context: Context) {
    private val prefs = context.applicationContext
        .getSharedPreferences("superbrain_outbox_config", Context.MODE_PRIVATE)

    private fun obj(name: String) = JSONObject(prefs.getString(name, null) ?: "{}")

    fun setServer(url: String, token: String) {
        val value = JSONObject().put("url", url).put("token", Secrets.encrypt(token))
        prefs.edit().putString("server", value.toString()).commit()
    }

    fun clearServer() {
        prefs.edit().remove("server").commit()
    }

    fun hasServer(): Boolean = prefs.contains("server")

    fun server(): Server? {
        val value = obj("server")
        val url = value.text("url") ?: return null
        val token = value.text("token")?.let(Secrets::decrypt) ?: return null
        return Server(url, token)
    }

    private fun editHubs(change: (JSONObject) -> Unit) {
        synchronized(Config::class.java) {
            val hubs = obj("hubs")
            change(hubs)
            prefs.edit().putString("hubs", hubs.toString()).commit()
        }
    }

    fun setHub(origin: String, key: String, userId: String) = editHubs {
        it.put(origin, JSONObject().put("key", Secrets.encrypt(key)).put("userId", userId))
    }

    fun removeHub(origin: String) = editHubs { it.remove(origin) }

    /** [key] is the one the hub refused. false when another has been set since. */
    fun markSignedOut(origin: String, key: String?): Boolean {
        var marked = false
        editHubs { hubs ->
            val hub = hubs.optJSONObject(origin)
            if (hub != null && (key == null || hub.text("key")?.let(Secrets::decrypt) == key)) {
                hub.put("signedOut", true)
                marked = true
            }
        }
        return marked
    }

    fun origins(): List<String> = obj("hubs").keys().asSequence().toList()

    fun userId(origin: String): String? = obj("hubs").optJSONObject(origin)?.text("userId")

    fun isMarkedSignedOut(origin: String): Boolean =
        obj("hubs").optJSONObject(origin)?.optBoolean("signedOut") ?: true

    /** null when not signed in: never set, refused by the hub, or the Keystore lost its key. */
    fun hub(origin: String): Hub? {
        val value = obj("hubs").optJSONObject(origin) ?: return null
        if (value.optBoolean("signedOut")) return null
        val key = value.text("key")?.let(Secrets::decrypt) ?: return null
        return Hub(origin, value.optString("userId"), key)
    }

    var groupOnly: Boolean
        get() = prefs.getBoolean("groupOnly", false)
        set(value) {
            prefs.edit().putBoolean("groupOnly", value).commit()
        }

    var mutedGroups: List<GroupRef>
        get() = JSONArray(prefs.getString("muted", "[]")).objects()
            .map { GroupRef(it.getString("origin"), it.getString("groupId")) }
        set(value) {
            val json = JSONArray(value.map { JSONObject().put("origin", it.origin).put("groupId", it.groupId) })
            prefs.edit().putString("muted", json.toString()).commit()
        }

    var targets: List<Target>
        get() = JSONArray(prefs.getString("targets", "[]")).objects().map {
            Target(it.getString("origin"), it.getString("groupId"), it.getString("name"), it.text("photoUrl"))
        }
        set(value) {
            val json = JSONArray(value.map {
                JSONObject().put("origin", it.origin).put("groupId", it.groupId)
                    .put("name", it.name).put("photoUrl", it.photoUrl)
            })
            prefs.edit().putString("targets", json.toString()).commit()
        }
}
