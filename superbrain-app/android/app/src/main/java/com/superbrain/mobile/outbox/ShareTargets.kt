package com.superbrain.mobile.outbox

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.superbrain.mobile.MainActivity
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** The groups offered as their own targets in Android's share sheet (Direct Share). */
object ShareTargets {
    private const val CATEGORY = "com.superbrain.mobile.category.GROUP_SHARE"
    private const val ICON_SIZE = 216
    private val photos = Executors.newSingleThreadExecutor()
    private val images = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(20, TimeUnit.SECONDS)
        .build()

    private fun published(context: Context, config: Config): List<GroupRef> {
        if (Identity.id(context) == null) return emptyList()
        val groups = config.groups.associateBy { it.id }
        return config.targets.mapNotNull { groups[it] }.take(3)
    }

    /** The group a tapped target stands for, if it is still one the user can share to. */
    fun find(context: Context, shortcutId: String): GroupRef? =
        published(context, Config(context)).find { it.shortcutId == shortcutId }

    fun reportUsed(context: Context, groupIds: List<String>) {
        published(context, Config(context))
            .filter { it.id in groupIds }
            .forEach { ShortcutManagerCompat.reportShortcutUsed(context, it.shortcutId) }
    }

    /** Makes the shortcuts match what JavaScript supplied. */
    @Synchronized
    fun publish(context: Context) {
        val targets = published(context, Config(context))
        val wanted = targets.map { it.shortcutId }.toSet()
        val flags = ShortcutManagerCompat.FLAG_MATCH_DYNAMIC or ShortcutManagerCompat.FLAG_MATCH_CACHED
        val stale = ShortcutManagerCompat.getShortcuts(context, flags)
            .map { it.id }.filter { it.startsWith("grp:") && it !in wanted }
        if (stale.isNotEmpty()) {
            ShortcutManagerCompat.removeDynamicShortcuts(context, stale)
            ShortcutManagerCompat.removeLongLivedShortcuts(context, stale)
        }
        if (targets.isEmpty()) return
        ShortcutManagerCompat.addDynamicShortcuts(
            context, targets.mapIndexed { rank, it -> shortcut(context, it, rank, cached(context, it)) },
        )
        val missing = targets.withIndex().filter { it.value.photoUrl != null && cached(context, it.value) == null }
        if (missing.isNotEmpty()) {
            photos.execute {
                missing.forEach { (rank, target) ->
                    val photo = download(context, target) ?: return@forEach
                    // The groups may have changed while the photo downloaded
                    synchronized(this) {
                        if (published(context, Config(context)).any { it == target }) {
                            ShortcutManagerCompat.updateShortcuts(context, listOf(shortcut(context, target, rank, photo)))
                        }
                    }
                }
            }
        }
    }

    private fun shortcut(context: Context, target: GroupRef, rank: Int, photo: Bitmap?): ShortcutInfoCompat {
        // Where a long press on the app icon leads; a share goes to ShareActivity instead
        val open = Intent(Intent.ACTION_VIEW, Outbox.groupUri(target.id))
            .setClass(context, MainActivity::class.java)
        val name = target.name.ifBlank { "Group" }
        return ShortcutInfoCompat.Builder(context, target.shortcutId)
            .setShortLabel(name)
            .setLongLabel(name)
            .setIcon(IconCompat.createWithAdaptiveBitmap(photo?.let(::inset) ?: letter(name)))
            .setIntent(open)
            .setCategories(setOf(CATEGORY))
            .setLongLived(true)
            .setRank(rank)
            .build()
    }

    /**
     * The system masks away the outer third of an adaptive icon, so the photo goes in the part
     * that shows, over a stretched copy of itself for the edges.
     */
    private fun inset(photo: Bitmap): Bitmap {
        val bitmap = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val paint = Paint(Paint.FILTER_BITMAP_FLAG)
        val margin = ICON_SIZE / 6
        canvas.drawBitmap(photo, null, Rect(0, 0, ICON_SIZE, ICON_SIZE), paint)
        canvas.drawBitmap(photo, null, Rect(margin, margin, ICON_SIZE - margin, ICON_SIZE - margin), paint)
        return bitmap
    }

    private fun letter(name: String): Bitmap {
        val bitmap = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val colours = intArrayOf(0xFF667EEA.toInt(), 0xFF2E7D32.toInt(), 0xFFC2410C.toInt(), 0xFF7B1FA2.toInt(), 0xFF00796B.toInt())
        canvas.drawColor(colours[Math.floorMod(name.hashCode(), colours.size)])
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textSize = ICON_SIZE * 0.4f
            typeface = Typeface.DEFAULT_BOLD
            textAlign = Paint.Align.CENTER
        }
        val first = String(Character.toChars(name.codePointAt(0))).uppercase()
        canvas.drawText(first, ICON_SIZE / 2f, ICON_SIZE / 2f - (paint.ascent() + paint.descent()) / 2, paint)
        return bitmap
    }

    private fun photoFile(context: Context, target: GroupRef) =
        File(context.cacheDir, "share-target-${LinkParser.webPageId(target.photoUrl!!)}.png")

    private fun cached(context: Context, target: GroupRef): Bitmap? =
        target.photoUrl?.let { BitmapFactory.decodeFile(photoFile(context, target).path) }

    /** A picture's name is its secret, so no key is sent. */
    private fun download(context: Context, target: GroupRef): Bitmap? = runCatching {
        val url = target.photoUrl!!.toHttpUrl()
        check(isAllowedUrl(url))
        val bytes = images.newCall(Request.Builder().url(url).build()).execute().use { response ->
            val body = response.body!!
            check(response.isSuccessful && !body.source().request(6L * 1024 * 1024))
            body.bytes()
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val options = BitmapFactory.Options().apply {
            inSampleSize = Integer.highestOneBit(maxOf(1, minOf(bounds.outWidth, bounds.outHeight) / ICON_SIZE))
        }
        val full = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)!!
        val side = minOf(full.width, full.height)
        val square = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888)
        val from = Rect((full.width - side) / 2, (full.height - side) / 2, (full.width + side) / 2, (full.height + side) / 2)
        Canvas(square).drawBitmap(full, from, Rect(0, 0, ICON_SIZE, ICON_SIZE), Paint(Paint.FILTER_BITMAP_FLAG))
        photoFile(context, target).outputStream().use { square.compress(Bitmap.CompressFormat.PNG, 100, it) }
        square
    }.getOrNull()
}
