package com.superbrain.mobile.outbox

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

data class Entry(
    val id: String,
    val url: String,
    val title: String?,
    val createdAt: Long,
    /** Made by a tap on a group in the share sheet. */
    val oneTap: Boolean,
    val deliveries: List<Delivery>,
)

private fun SignedRecord.toJson() = wire().put("id", id)

private fun record(json: JSONObject?): SignedRecord? =
    json?.let { SignedRecord(it.getString("id"), it.getString("p"), it.getString("s")) }

private fun Delivery.toJson(): String = JSONObject()
    .put("kind", kind.name).put("groupId", groupId).put("hadBefore", hadBefore).put("state", state.name)
    .put("cancelRequested", cancelRequested).put("delivered", delivered)
    .put("deletePending", deletePending).put("signedOut", signedOut).put("notBefore", notBefore)
    .put("shortcode", shortcode).put("saveState", saveState).put("error", error)
    .put("record", record?.toJson()).put("undoRecord", undoRecord?.toJson())
    .put("hosts", JSONArray(hosts.map { it.toJson() })).put("author", author)
    .toString()

private fun delivery(json: String): Delivery = JSONObject(json).let {
    Delivery(
        kind = Kind.valueOf(it.getString("kind")),
        groupId = it.optString("groupId"),
        hadBefore = if (it.has("hadBefore")) it.getBoolean("hadBefore") else null,
        state = State.valueOf(it.getString("state")),
        cancelRequested = it.getBoolean("cancelRequested"),
        delivered = it.getBoolean("delivered"),
        deletePending = it.getBoolean("deletePending"),
        signedOut = it.getBoolean("signedOut"),
        notBefore = it.getLong("notBefore"),
        shortcode = it.text("shortcode"),
        saveState = it.text("saveState"),
        error = it.text("error"),
        record = record(it.optJSONObject("record")),
        undoRecord = record(it.optJSONObject("undoRecord")),
        hosts = it.optJSONArray("hosts")?.let(HostRef::list) ?: emptyList(),
        author = it.optString("author"),
    )
}

/** The outbox's own database. Callers hold Outbox.lock around read-modify-write. */
class OutboxDb private constructor(context: Context) :
    SQLiteOpenHelper(context, "superbrain_outbox.db", null, 2) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE entries (id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT, " +
                "created_at INTEGER NOT NULL, one_tap INTEGER NOT NULL)"
        )
        db.execSQL(
            "CREATE TABLE deliveries (entry_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, " +
                "PRIMARY KEY (entry_id, key))"
        )
    }

    /** Version 1 sent to hubs, which are gone. What was waiting for the user's server stays. */
    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            db.execSQL("DELETE FROM deliveries WHERE key LIKE 'hub:%'")
            db.execSQL("DELETE FROM entries WHERE id NOT IN (SELECT entry_id FROM deliveries)")
        }
    }

    /** false when the ID is already there. */
    fun insert(entry: Entry): Boolean {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val row = ContentValues().apply {
                put("id", entry.id)
                put("url", entry.url)
                put("title", entry.title)
                put("created_at", entry.createdAt)
                put("one_tap", if (entry.oneTap) 1 else 0)
            }
            if (db.insertWithOnConflict("entries", null, row, SQLiteDatabase.CONFLICT_IGNORE) == -1L) return false
            entry.deliveries.forEach { save(entry.id, it) }
            db.setTransactionSuccessful()
            return true
        } finally {
            db.endTransaction()
        }
    }

    fun save(entryId: String, delivery: Delivery) {
        val row = ContentValues().apply {
            put("entry_id", entryId)
            put("key", delivery.key)
            put("data", delivery.toJson())
        }
        writableDatabase.insertWithOnConflict("deliveries", null, row, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun entries(id: String? = null): List<Entry> {
        val where = if (id == null) null else "id = ?"
        val args = if (id == null) null else arrayOf(id)
        val result = mutableListOf<Entry>()
        readableDatabase.query("entries", null, where, args, null, null, "created_at").use { c ->
            while (c.moveToNext()) {
                val entryId = c.getString(0)
                result += Entry(entryId, c.getString(1), c.getString(2), c.getLong(3), c.getInt(4) == 1, deliveries(entryId))
            }
        }
        return result
    }

    private fun deliveries(entryId: String): List<Delivery> {
        val result = mutableListOf<Delivery>()
        readableDatabase.query("deliveries", arrayOf("data"), "entry_id = ?", arrayOf(entryId), null, null, "key")
            .use { while (it.moveToNext()) result += delivery(it.getString(0)) }
        return result
    }

    fun deleteDelivery(entryId: String, key: String) {
        writableDatabase.delete("deliveries", "entry_id = ? AND key = ?", arrayOf(entryId, key))
    }

    fun delete(id: String) {
        writableDatabase.delete("deliveries", "entry_id = ?", arrayOf(id))
        writableDatabase.delete("entries", "id = ?", arrayOf(id))
    }

    companion object {
        @Volatile
        private var instance: OutboxDb? = null

        fun get(context: Context): OutboxDb = instance ?: synchronized(this) {
            instance ?: OutboxDb(context.applicationContext).also { instance = it }
        }
    }
}
