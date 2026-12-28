package com.superbrain.mobile.outbox

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class Server(val url: String, val token: String)

data class GroupRef(
    val id: String,
    val name: String,
    val photoUrl: String?,
    val hosts: List<HostRef>,
    val muted: Boolean,
) {
    val shortcutId: String get() = "grp:$id"

    fun toJson(): JSONObject = JSONObject().put("id", id).put("name", name).put("photoUrl", photoUrl)
        .put("hosts", JSONArray(hosts.map { it.toJson() })).put("muted", muted)

    companion object {
        fun from(json: JSONObject) = GroupRef(
            json.getString("id"), json.optString("name"), json.text("photoUrl"),
            HostRef.list(json.getJSONArray("hosts")), json.optBoolean("muted"),
        )
    }
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

fun JSONArray.strings(): List<String> = (0 until length()).map { getString(it) }

/** A string that is neither absent, JSON null nor empty. */
fun JSONObject.text(name: String): String? =
    if (isNull(name)) null else optString(name).takeIf { it.isNotEmpty() }

/** [Marks] kept in preferences. */
class PrefsMarks(context: Context) : Marks {
    private val prefs = context.applicationContext
        .getSharedPreferences("superbrain_outbox_marks", Context.MODE_PRIVATE)

    override fun get(name: String): Long? = if (prefs.contains(name)) prefs.getLong(name, 0) else null

    override fun set(name: String, value: Long?) {
        val edit = prefs.edit()
        if (value == null) edit.remove(name) else edit.putLong(name, value)
        edit.commit()
    }
}

/** What JavaScript told native code: where to send and how. The server token is stored encrypted. */
class Config(context: Context) {
    private val context = context.applicationContext
    private val prefs = this.context.getSharedPreferences("superbrain_outbox_config", Context.MODE_PRIVATE)

    init {
        // Left by the version that had hubs
        if (prefs.contains("hubs") || prefs.contains("muted") || prefs.contains("targets")) {
            prefs.edit().remove("hubs").remove("muted").remove("targets").commit()
        }
    }

    private fun server(name: String) = JSONObject(prefs.getString("server", null) ?: "{}").text(name)

    fun setServer(url: String, token: String, hostId: String?) {
        val value = JSONObject().put("url", url).put("token", Secrets.encrypt(token)).put("hostId", hostId)
        prefs.edit().putString("server", value.toString()).commit()
    }

    fun clearServer() {
        prefs.edit().remove("server").commit()
    }

    fun hasServer(): Boolean = prefs.contains("server")

    fun server(): Server? {
        val url = server("url") ?: return null
        val token = server("token")?.let { Secrets.decrypt(it) } ?: return null
        return Server(url, token)
    }

    fun ownHost(): OwnServer? {
        val url = server("url") ?: return null
        return OwnServer(url, server("hostId") ?: return null)
    }

    fun hostClient() = HostClient(PrefsMarks(context), ownHost())

    var groups: List<GroupRef>
        get() = JSONArray(prefs.getString("groups", "[]")).objects().map(GroupRef::from)
        set(value) {
            prefs.edit().putString("groups", JSONArray(value.map { it.toJson() }).toString()).commit()
        }

    fun group(id: String): GroupRef? = groups.find { it.id == id }

    /** Group IDs for the share sheet, best first. */
    var targets: List<String>
        get() = JSONArray(prefs.getString("shareTargets", "[]")).strings()
        set(value) {
            prefs.edit().putString("shareTargets", JSONArray(value).toString()).commit()
        }

    /** People whose requests are not announced. */
    var blocked: Set<String>
        get() = JSONArray(prefs.getString("blocked", "[]")).strings().toSet()
        set(value) {
            prefs.edit().putString("blocked", JSONArray(value).toString()).commit()
        }

    var groupOnly: Boolean
        get() = prefs.getBoolean("groupOnly", false)
        set(value) {
            prefs.edit().putBoolean("groupOnly", value).commit()
        }

    fun forgetGroups() {
        prefs.edit().remove("groups").remove("shareTargets").remove("blocked").commit()
    }
}
