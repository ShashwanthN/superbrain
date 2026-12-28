package com.superbrain.mobile.outbox

import android.content.Context
import android.content.Intent
import androidx.core.content.pm.ShortcutManagerCompat
import java.util.UUID

/** A tap on a group in the share sheet. */
object OneTap {
    /** false when the share is not a one-tap share, and the app's panel should open. */
    fun handle(context: Context, intent: Intent, sharedText: String): Boolean {
        val shortcutId = intent.getStringExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID) ?: return false
        val target = ShareTargets.find(context, shortcutId) ?: return false
        val link = LinkParser.parse(sharedText)
        if (link.shortcode == null) return false

        val config = Config(context)
        val title = (intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT) ?: intent.getCharSequenceExtra(Intent.EXTRA_TITLE))
            ?.toString()?.trim()?.takeIf { it.isNotEmpty() }
        val personal = !config.groupOnly && config.hasServer()
        val deliveries = listOfNotNull(
            Delivery(Kind.SERVER).takeIf { personal },
            Delivery(Kind.HUB, target.origin, listOf(target.groupId), config.userId(target.origin)),
        )
        val id = UUID.randomUUID().toString()
        Outbox.enqueue(context, Entry(id, link.url, title, System.currentTimeMillis(), true, deliveries))
        ShortcutManagerCompat.reportShortcutUsed(context, shortcutId)
        Notices.saved(context, id, "Saved to ${if (personal) "me + " else ""}${target.name}", title ?: link.url)
        return true
    }
}
