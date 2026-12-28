package com.superbrain.mobile.outbox

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import kotlin.concurrent.thread

/**
 * Debug builds only: drives the outbox from adb before JavaScript is connected to it.
 *   adb shell am broadcast -n com.superbrain.mobile/.outbox.OutboxDebugReceiver --es call list
 * The argument, --es arg, is Base64 of the JSON.
 */
class OutboxDebugReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val call = intent.getStringExtra("call") ?: return
        val arg = intent.getStringExtra("arg")?.let { String(Base64.decode(it, Base64.DEFAULT)) }
        val pending = goAsync()
        thread {
            val api = OutboxApi(context)
            try {
                val out: Any = when (call) {
                    "setServer" -> api.setServer(arg?.let(::JSONObject))
                    "createIdentity" -> api.createIdentity()
                    "restoreIdentity" -> api.restoreIdentity(arg!!)
                    "removeIdentity" -> api.removeIdentity()
                    "request" -> api.request(JSONObject(arg!!))
                    "setGroups" -> api.setGroups(JSONArray(arg!!))
                    "findHosts" -> api.findHosts(JSONArray(arg!!))
                    "setPreferences" -> api.setPreferences(JSONObject(arg!!))
                    "setShareTargets" -> api.setShareTargets(JSONArray(arg!!))
                    "enqueue" -> api.enqueue(JSONObject(arg!!))
                    "undo" -> api.undo(arg!!)
                    "list" -> api.list()
                    "forget" -> api.forget(JSONArray(arg!!))
                    "sendNow" -> api.sendNow()
                    "checkAlerts" -> AlertsWorker.checkSoon(context)
                    // As after a restore or a Keystore fault: what was encrypted can't be read
                    "loseKey" -> KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
                        .deleteEntry("superbrain_outbox")
                    else -> "unknown call"
                }
                pending.resultData = if (out is Unit) "ok" else out.toString()
            } catch (e: Exception) {
                // Not the message: it may quote a key or a link
                Log.e("OutboxDebug", "$call ${e.javaClass.simpleName}")
                pending.resultData = "error ${e.javaClass.simpleName}"
            }
            pending.finish()
        }
    }
}
