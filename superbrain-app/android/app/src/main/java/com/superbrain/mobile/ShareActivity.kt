package com.superbrain.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import com.superbrain.mobile.outbox.OneTap

class ShareActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Handle the share intent
        if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)

            // A tap on a group in the share sheet is saved here, with no screen. Anything that
            // goes wrong falls through to the app's panel, so the link is not lost.
            if (!sharedText.isNullOrEmpty() &&
                runCatching { OneTap.handle(applicationContext, intent, sharedText) }.getOrDefault(false)
            ) {
                finish()
                return
            }

            if (!sharedText.isNullOrEmpty()) {
                // Extract Instagram URL
                val instagramUrlPattern = Regex("(https?://(?:www\\.)?instagram\\.com/(?:p|reel|tv)/[A-Za-z0-9_-]+/?)")
                val matchResult = instagramUrlPattern.find(sharedText)
                val instagramUrl = matchResult?.value ?: sharedText

                // Launch MainActivity with deep link
                val deepLinkIntent = Intent(Intent.ACTION_VIEW).apply {
                    data = Uri.parse("superbrain://share?url=${Uri.encode(instagramUrl)}")
                    setClassName(this@ShareActivity, "com.superbrain.mobile.MainActivity")
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                }

                startActivity(deepLinkIntent)
            }
        }

        // Finish this activity immediately
        finish()
    }
}
