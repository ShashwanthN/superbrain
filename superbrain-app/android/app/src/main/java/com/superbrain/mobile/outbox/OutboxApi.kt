package com.superbrain.mobile.outbox

import android.content.Context
import android.net.Uri
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom

/** A rejection JavaScript can tell apart: "no_identity", "bad_code", "bad_image", "no_host" or "failed". */
class OutboxError(val code: String) : Exception(code)

/** What src/services/nativeOutbox.ts can ask for, with JSON in and out. */
class OutboxApi(context: Context) {
    private val context = context.applicationContext
    private val config = Config(this.context)

    private fun key(): Key = Identity.key(context) ?: throw OutboxError("no_identity")

    private fun identityJson(key: Key) = JSONObject().put("id", key.id)

    private fun record(value: SignedRecord) = value.wire().put("id", value.id)

    fun getIdentity(): JSONObject? = Identity.key(context)?.let(::identityJson)

    fun createIdentity(): JSONObject {
        val before = Identity.id(context)
        val key = Identity.create(context)
        if (before != null && before != key.id) forgetPerson()
        return identityJson(key)
    }

    fun restoreIdentity(code: String): JSONObject {
        val secret = readRecoveryCode(code) ?: throw OutboxError("bad_code")
        val before = Identity.id(context)
        Identity.save(context, secret)
        if (before != null && before != Identity.id(context)) forgetPerson()
        // The same key back: what was waiting for it can go
        Outbox.kick(context, keep = false, only = Kind.GROUP)
        groupsChanged()
        return identityJson(key())
    }

    fun recoveryCode(): String = recoveryCode(Identity.secret(context) ?: throw OutboxError("no_identity"))

    fun removeIdentity() {
        Identity.clear(context)
        forgetPerson()
    }

    /** Everything that belongs to the key that was. */
    private fun forgetPerson() {
        config.forgetGroups()
        Outbox.dropGroups(context)
        AlertsWorker.forget(context)
        groupsChanged()
    }

    private fun groupsChanged() {
        ShareTargets.publish(context)
        AlertsWorker.updateSchedule(context)
    }

    fun signRecord(group: String, kind: String, data: String): JSONObject =
        record(Records.sign(key(), group, kind, Records.nextTime(
            PrefsMarks(context), config.group(group)?.hosts ?: emptyList(), System.currentTimeMillis()), data))

    fun newInvite(): JSONObject {
        val secret = b64(ByteArray(16).also { SecureRandom().nextBytes(it) })
        return JSONObject().put("secret", secret).put("key", inviteKey(secret)!!.id)
    }

    fun joinProof(inviteSecret: String, group: String): JSONObject {
        val invite = inviteKey(inviteSecret) ?: throw OutboxError("failed")
        return JSONObject().put("key", invite.id).put("proof", invite.sign(joinText(group, key().id)))
    }

    fun request(value: JSONObject): JSONObject {
        val secret = value.text("inviteSecret")
        val key = if (secret == null) key() else inviteKey(secret) ?: throw OutboxError("failed")
        val method = value.getString("method")
        require(method in setOf("GET", "POST", "PUT", "DELETE")) { "method" }
        val body = value.text("body")?.toByteArray()
        val reply = config.hostClient().request(
            HostRef.list(value.getJSONArray("hosts")), key, method, value.getString("path"),
            body ?: if (method == "POST" || method == "PUT") ByteArray(0) else null,
        ) ?: throw OutboxError("no_host")
        return JSONObject().put("hostId", reply.hostId).put("status", reply.status).put("body", reply.text())
    }

    fun findHosts(addresses: JSONArray): JSONArray =
        JSONArray(config.hostClient().find(addresses.strings()).map { it.toJson() })

    fun uploadPhoto(hosts: JSONArray, uri: String): JSONObject {
        val key = key()
        val picture = Photo.prepare(context, Uri.parse(uri)) ?: throw OutboxError("bad_image")
        val client = config.hostClient()
        var answered = false
        var refusedPicture = false
        for (host in client.ordered(HostRef.list(hosts))) {
            val reply = client.ask(host, key, "PUT", "/g/v1/blobs", picture, "image/jpeg").reply ?: continue
            answered = true
            val hash = reply.json()?.text("hash")
            if (reply.status == 200 && hash != null) return JSONObject().put("hash", hash).put("hostId", host.id)
            if (reply.status == 422 || reply.status == 413) refusedPicture = true
        }
        throw OutboxError(if (refusedPicture) "bad_image" else if (answered) "failed" else "no_host")
    }

    fun setGroups(value: JSONArray) {
        val before = config.groups.associate { it.id to it.hosts }
        val groups = value.objects().map(GroupRef::from)
        config.groups = groups
        groupsChanged()
        // New addresses are worth trying at once
        val moved = groups.any { before[it.id]?.toSet() != it.hosts.toSet() }
        if (moved) AlertsWorker.checkSoon(context)
        Outbox.kick(context, keep = !moved, only = Kind.GROUP)
    }

    fun setShareTargets(groupIds: JSONArray) {
        config.targets = groupIds.strings()
        ShareTargets.publish(context)
    }

    fun setServer(server: JSONObject?) {
        if (server == null) {
            config.clearServer()
            return
        }
        val url = server.getString("url").trim().trimEnd('/')
        url.toHttpUrl()
        config.setServer(url, server.getString("token"), server.text("hostId"))
        Outbox.kick(context, keep = false, only = Kind.SERVER)
    }

    fun setPreferences(preferences: JSONObject) {
        if (preferences.has("groupOnly")) config.groupOnly = preferences.getBoolean("groupOnly")
        preferences.optJSONArray("blocked")?.let { config.blocked = it.strings().toSet() }
    }

    fun enqueue(value: JSONObject) {
        val id = value.getString("id")
        require(id.isNotEmpty()) { "id is empty" }
        val url = value.getString("url")
        require(url.isNotBlank()) { "url is empty" }
        val groupIds = value.getJSONArray("groupIds").strings()
        require(groupIds.size <= 2 && groupIds.toSet().size == groupIds.size) { "up to 2 groups" }
        val personal = value.optJSONObject("personal")
            ?.let { Delivery(Kind.SERVER, hadBefore = it.getBoolean("hadBefore")) }
        require(personal != null || groupIds.isNotEmpty()) { "nowhere to send" }
        Outbox.share(context, id, url, value.text("title"), personal, groupIds, oneTap = false)
        ShareTargets.reportUsed(context, groupIds)
    }

    fun undo(id: String) = Outbox.undo(context, id)

    fun list(): JSONArray = synchronized(Outbox.lock) {
        val signedIn = config.server() != null
        JSONArray(OutboxDb.get(context).entries().map { entry ->
            val destinations = entry.deliveries.map { d ->
                val server = d.kind == Kind.SERVER
                JSONObject()
                    .put("kind", if (server) "server" else "group")
                    .put("groupId", if (server) JSONObject.NULL else d.groupId)
                    .put("shareId", d.record?.id ?: JSONObject.NULL)
                    .put("state", d.publicState.name.lowercase())
                    .put("undoPending", d.cancelRequested && d.pendingCall != null)
                    .put("error", d.error ?: JSONObject.NULL)
                    .put("signedOut", server && d.pendingCall != null && (!signedIn || d.signedOut))
                    .put("shortcode", d.shortcode ?: JSONObject.NULL)
                    .put("saveState", d.saveState ?: JSONObject.NULL)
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
}
