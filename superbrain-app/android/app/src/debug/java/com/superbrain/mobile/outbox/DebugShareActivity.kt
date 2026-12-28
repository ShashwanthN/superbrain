package com.superbrain.mobile.outbox

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Debug builds only: opens the system share sheet as another app would.
 *   adb shell am start -n com.superbrain.mobile/.outbox.DebugShareActivity
 */
class DebugShareActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val send = Intent(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, intent.getStringExtra("text") ?: "https://example.com/from-share-sheet")
            .putExtra(Intent.EXTRA_SUBJECT, "From the share sheet")
        startActivity(Intent.createChooser(send, null))
        finish()
    }
}
