package com.superbrain.mobile.outbox

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast

/** The Undo button on "Saved to me + Family". */
class UndoReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.data?.schemeSpecificPart ?: return
        Outbox.undo(context.applicationContext, id)
        Toast.makeText(context, "Share undone", Toast.LENGTH_SHORT).show()
    }
}
