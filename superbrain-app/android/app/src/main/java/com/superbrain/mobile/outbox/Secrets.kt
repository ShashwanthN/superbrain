package com.superbrain.mobile.outbox

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Encrypts the server token and the person's secret with keys that never leave the Android Keystore. */
object Secrets {
    private const val ALIAS = "superbrain_outbox"
    private const val STORE = "AndroidKeyStore"
    private const val TRANSFORM = "AES/GCM/NoPadding"

    private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

    private fun existingKey(alias: String): SecretKey? = store().getKey(alias, null) as? SecretKey

    fun hasKey(alias: String): Boolean = store().containsAlias(alias)

    private fun newKey(alias: String): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE)
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build()
        )
        return generator.generateKey()
    }

    private fun seal(key: SecretKey, plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORM).apply { init(Cipher.ENCRYPT_MODE, key) }
        return Base64.encodeToString(cipher.iv + cipher.doFinal(plain.toByteArray()), Base64.NO_WRAP)
    }

    @Synchronized
    fun encrypt(plain: String, alias: String = ALIAS): String = try {
        seal(existingKey(alias) ?: newKey(alias), plain)
    } catch (e: Exception) {
        // The stored key is unusable: replace it. What it protected reads as signed out.
        store().deleteEntry(alias)
        seal(newKey(alias), plain)
    }

    /** null when the Keystore has lost the key or the value was made with another one. */
    @Synchronized
    fun decrypt(sealed: String, alias: String = ALIAS): String? = try {
        val bytes = Base64.decode(sealed, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.DECRYPT_MODE, existingKey(alias)!!, GCMParameterSpec(128, bytes, 0, 12))
        String(cipher.doFinal(bytes, 12, bytes.size - 12))
    } catch (e: Exception) {
        null
    }
}
