package com.superbrain.mobile.outbox

import android.content.Context
import java.security.SecureRandom

/** The person's key. Only its secret is stored, encrypted with a Keystore key of its own. */
object Identity {
    private const val ALIAS = "superbrain_identity"

    private var cached: Pair<String, Key>? = null

    private fun prefs(context: Context) = context.applicationContext
        .getSharedPreferences("superbrain_outbox_identity", Context.MODE_PRIVATE)

    /** The public half of what is stored, readable or not. */
    fun id(context: Context): String? = prefs(context).getString("id", null)

    fun secret(context: Context): ByteArray? = prefs(context).getString("secret", null)
        ?.let { Secrets.decrypt(it, ALIAS) }?.let(::unb64)

    /** null when there is none, or the Keystore cannot open it. */
    @Synchronized
    fun key(context: Context): Key? {
        val id = id(context) ?: return null
        cached?.let { if (it.first == id) return it.second }
        val key = secret(context)?.let(::personKey)?.takeIf { it.id == id } ?: return null
        cached = id to key
        return key
    }

    @Synchronized
    fun save(context: Context, secret: ByteArray) {
        val sealed = Secrets.encrypt(b64(secret), ALIAS)
        check(prefs(context).edit().putString("id", personKey(secret).id).putString("secret", sealed).commit())
        cached = null
    }

    /** The key there is, or a new one. */
    @Synchronized
    fun create(context: Context): Key {
        key(context)?.let { return it }
        // Stored but not opening: replace it only when the Keystore has really lost its key
        check(id(context) == null || !Secrets.hasKey(ALIAS)) { "the key cannot be read" }
        save(context, ByteArray(16).also { SecureRandom().nextBytes(it) })
        return key(context)!!
    }

    @Synchronized
    fun clear(context: Context) {
        prefs(context).edit().clear().commit()
        cached = null
    }
}
