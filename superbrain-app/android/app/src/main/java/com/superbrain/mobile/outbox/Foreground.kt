package com.superbrain.mobile.outbox

import android.app.Activity
import android.app.Application
import android.os.Bundle
import com.superbrain.mobile.MainActivity

/** Whether the app's screen is showing. */
object Foreground : Application.ActivityLifecycleCallbacks {
    @Volatile
    var isActive = false
        private set

    override fun onActivityStarted(activity: Activity) {
        if (activity is MainActivity) isActive = true
    }

    override fun onActivityStopped(activity: Activity) {
        if (activity is MainActivity) isActive = false
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
}
