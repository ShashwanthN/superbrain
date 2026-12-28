package com.superbrain.mobile.outbox

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.ForegroundInfo
import com.superbrain.mobile.MainActivity
import com.superbrain.mobile.R

/** Every notification the outbox and the alerts check show. */
object Notices {
    private const val SAVED = "groups_saved"
    private const val ALERTS = "groups_alerts"
    private const val SENDING = "groups_sending"
    private const val SHARE_ID = 7301
    private const val GROUP_ID = 7302
    private const val REQUESTS_ID = 7303
    private const val SENDING_ID = 7304
    private const val UNDO_WINDOW_MS = 60_000L

    private fun builder(context: Context, channel: String, name: String, importance: Int): NotificationCompat.Builder {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(channel, name, importance))
        }
        return NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.notification_icon)
            .setColor(context.getColor(R.color.notification_icon_color))
    }

    /** false when the user has not allowed notifications. */
    private fun show(context: Context, tag: String, id: Int, builder: NotificationCompat.Builder): Boolean {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return false
        return try {
            manager.notify(tag, id, builder.build())
            true
        } catch (e: SecurityException) {
            false
        }
    }

    private fun open(context: Context, uri: Uri): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, uri)
            .setClass(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /**
     * Only the latest share has a notice. Android would fold several into one bundle and hide
     * their Undo buttons.
     */
    fun saved(context: Context, id: String, text: String, link: String) {
        val undo = Intent(context, UndoReceiver::class.java)
            .setData(Uri.fromParts("superbrain-undo", id, null))
        val pending = PendingIntent.getBroadcast(
            context, 0, undo, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notice = builder(context, SAVED, "Saved to groups", NotificationManager.IMPORTANCE_DEFAULT)
            .setContentTitle(text)
            .setContentText(link)
            .addAction(0, "Undo", pending)
            .setTimeoutAfter(UNDO_WINDOW_MS)
            .setSilent(true)
            .setAutoCancel(false)
        notice.extras.putString("share", id)
        // Without notifications there is no Undo, but say where the link went
        if (!show(context, SAVED, SHARE_ID, notice)) Toast.makeText(context, text, Toast.LENGTH_SHORT).show()
    }

    fun cancelShare(context: Context, id: String) {
        val shown = context.getSystemService(NotificationManager::class.java).activeNotifications
            .find { it.tag == SAVED && it.id == SHARE_ID }
        if (shown?.notification?.extras?.getString("share") == id) {
            NotificationManagerCompat.from(context).cancel(SAVED, SHARE_ID)
        }
    }

    fun shares(context: Context, origin: String, groupId: String, group: String, shares: List<Share>) {
        val tag = "$origin|$groupId"
        // Count the ones still waiting to be looked at
        val waiting = context.getSystemService(NotificationManager::class.java).activeNotifications
            .find { it.tag == tag && it.id == GROUP_ID }
            ?.notification?.extras?.getInt("links") ?: 0
        val count = waiting + shares.size
        val first = shares.first()
        val text = if (count == 1) "${first.sharerName} shared ${first.title ?: "a link"} in $group"
        else "$count new links in $group"
        val notice = builder(context, ALERTS, "Group activity", NotificationManager.IMPORTANCE_DEFAULT)
            .setContentTitle(group)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open(context, Outbox.groupUri(origin, groupId)))
            .setAutoCancel(true)
        notice.extras.putInt("links", count)
        show(context, tag, GROUP_ID, notice)
    }

    fun requests(context: Context, origin: String, count: Int) {
        val text = if (count == 1) "You have a request to join a group" else "You have $count group requests"
        val notice = builder(context, ALERTS, "Group activity", NotificationManager.IMPORTANCE_DEFAULT)
            .setContentTitle("SuperBrain")
            .setContentText(text)
            .setContentIntent(open(context, Uri.parse("superbrain://requests")))
            .setAutoCancel(true)
        show(context, origin, REQUESTS_ID, notice)
    }

    fun sending(context: Context): ForegroundInfo {
        val notice = builder(context, SENDING, "Sending links", NotificationManager.IMPORTANCE_MIN)
            .setContentTitle("Sending a link")
            .setOngoing(true)
        return ForegroundInfo(SENDING_ID, notice.build())
    }
}
