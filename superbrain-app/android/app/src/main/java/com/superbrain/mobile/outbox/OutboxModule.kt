package com.superbrain.mobile.outbox

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

private fun JSONObject.toWritableMap(): WritableMap {
    val map = Arguments.createMap()
    keys().forEach { key ->
        when (val value = get(key)) {
            JSONObject.NULL -> map.putNull(key)
            is Boolean -> map.putBoolean(key, value)
            is Int -> map.putInt(key, value)
            is Number -> map.putDouble(key, value.toDouble())
            is JSONObject -> map.putMap(key, value.toWritableMap())
            is JSONArray -> map.putArray(key, value.toWritableArray())
            else -> map.putString(key, value.toString())
        }
    }
    return map
}

private fun JSONArray.toWritableArray(): WritableArray {
    val array = Arguments.createArray()
    for (i in 0 until length()) {
        when (val value = get(i)) {
            is JSONObject -> array.pushMap(value.toWritableMap())
            else -> array.pushString(value.toString())
        }
    }
    return array
}

private fun ReadableMap.toJson() = JSONObject(toHashMap() as Map<*, *>)

private fun ReadableArray.toJson() = JSONArray(toArrayList())

/** The SuperBrainOutbox native module. */
class OutboxModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    private val api = OutboxApi(context)
    private val worker = Executors.newSingleThreadExecutor()
    private val events: (String, String) -> Unit = { name, value ->
        if (context.hasActiveReactInstance()) {
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(name, value)
        }
    }

    override fun getName() = "SuperBrainOutbox"

    override fun initialize() {
        OutboxEvents.listener = events
    }

    override fun invalidate() {
        if (OutboxEvents.listener === events) OutboxEvents.listener = null
        worker.shutdown()
    }

    private fun run(promise: Promise, work: () -> Any?) {
        worker.execute {
            try {
                promise.resolve(work().takeUnless { it === Unit })
            } catch (e: Exception) {
                // The messages of some exceptions quote their input, which may be a key or a link
                val message = if (e is IllegalArgumentException) "Invalid argument" else e.javaClass.simpleName
                promise.reject("outbox", message)
            }
        }
    }

    @ReactMethod
    fun setServer(server: ReadableMap?, promise: Promise) {
        val json = server?.toJson()
        run(promise) { api.setServer(json) }
    }

    @ReactMethod
    fun setHub(hub: ReadableMap, promise: Promise) {
        val json = hub.toJson()
        run(promise) { api.setHub(json) }
    }

    @ReactMethod
    fun getHubKey(origin: String, promise: Promise) = run(promise) { api.hubKey(origin) }

    @ReactMethod
    fun removeHub(origin: String, promise: Promise) = run(promise) { api.removeHub(origin) }

    @ReactMethod
    fun setPreferences(preferences: ReadableMap, promise: Promise) {
        val json = preferences.toJson()
        run(promise) { api.setPreferences(json) }
    }

    @ReactMethod
    fun enqueue(entry: ReadableMap, promise: Promise) {
        val json = entry.toJson()
        run(promise) { api.enqueue(json) }
    }

    @ReactMethod
    fun undo(id: String, promise: Promise) = run(promise) { api.undo(id) }

    @ReactMethod
    fun list(promise: Promise) = run(promise) { api.list().toWritableArray() }

    @ReactMethod
    fun forget(ids: ReadableArray, promise: Promise) {
        val json = ids.toJson()
        run(promise) { api.forget(json).toWritableArray() }
    }

    @ReactMethod
    fun sendNow(promise: Promise) = run(promise) { api.sendNow() }

    @ReactMethod
    fun setShareTargets(targets: ReadableArray, promise: Promise) {
        val json = targets.toJson()
        run(promise) { api.setShareTargets(json) }
    }

    // NativeEventEmitter expects these
    @ReactMethod
    fun addListener(event: String) = Unit

    @ReactMethod
    fun removeListeners(count: Double) = Unit
}

class OutboxPackage : ReactPackage {
    @Deprecated("Deprecated in ReactPackage")
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        listOf(OutboxModule(reactContext))

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
