package com.superbrain.mobile.outbox

import okio.ByteString.Companion.decodeBase64
import okio.ByteString.Companion.toByteString
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.security.MessageDigest

/* Keys, encodings and signed texts of docs/GROUPS_PROTOCOL.md, section 2. Pure Kotlin. */

fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

/** base64url without padding. */
fun b64(bytes: ByteArray): String = bytes.toByteString().base64Url().trimEnd('=')

fun unb64(text: String): ByteArray? = text.decodeBase64()?.toByteArray()

/** An Ed25519 key from its 32-byte seed. */
class Key(seed: ByteArray) {
    private val private = Ed25519PrivateKeyParameters(seed, 0)

    /** The public key: the ID of a person, server or invite. */
    val id: String = b64(private.generatePublicKey().encoded)

    fun sign(text: String): String {
        val bytes = text.toByteArray(Charsets.UTF_8)
        val signer = Ed25519Signer()
        signer.init(true, private)
        signer.update(bytes, 0, bytes.size)
        return b64(signer.generateSignature())
    }
}

fun verify(id: String, text: String, signature: String): Boolean = try {
    val key = unb64(id)!!
    val sign = unb64(signature)!!
    require(key.size == 32 && sign.size == 64)
    val bytes = text.toByteArray(Charsets.UTF_8)
    val verifier = Ed25519Signer()
    verifier.init(false, Ed25519PublicKeyParameters(key, 0))
    verifier.update(bytes, 0, bytes.size)
    verifier.verifySignature(sign)
} catch (e: Exception) {
    false
}

private const val SECRET_BYTES = 16
private const val BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

fun personKey(secret: ByteArray): Key =
    Key(sha256("superbrain-identity-1\n".toByteArray() + secret))

/** The key inside an invite link, from the link's secret. null when that is not one. */
fun inviteKey(secret: String): Key? = unb64(secret)?.takeIf { it.size == SECRET_BYTES }
    ?.let { Key(sha256("superbrain-invite-1\n".toByteArray() + it)) }

fun recoveryCode(secret: ByteArray): String {
    val bytes = secret + sha256(secret).copyOf(4)
    val out = StringBuilder()
    var bits = 0
    var count = 0
    for (byte in bytes) {
        bits = (bits shl 8) or (byte.toInt() and 0xFF)
        count += 8
        while (count >= 5) {
            count -= 5
            out.append(BASE32[(bits shr count) and 31])
        }
    }
    return out.chunked(4).joinToString("-")
}

/** The secret in a recovery code, or null when it is mistyped. Host addresses after "@" are ignored. */
fun readRecoveryCode(code: String): ByteArray? {
    val text = code.substringBefore('@').filterNot { it == '-' || it.isWhitespace() }.uppercase()
    if (text.length != 32) return null
    val bytes = ByteArray(20)
    var bits = 0
    var count = 0
    var at = 0
    for (char in text) {
        val value = BASE32.indexOf(char)
        if (value < 0) return null
        bits = (bits shl 5) or value
        count += 5
        if (count >= 8) {
            count -= 8
            bytes[at++] = (bits shr count).toByte()
        }
    }
    val secret = bytes.copyOf(SECRET_BYTES)
    return secret.takeIf { sha256(secret).copyOf(4).contentEquals(bytes.copyOfRange(SECRET_BYTES, 20)) }
}

fun joinText(group: String, person: String) = "superbrain-join-1\n$group\n$person"

fun hostProofText(group: String, person: String) = "superbrain-host-1\n$group\n$person"

fun requestText(method: String, path: String, server: String, time: Long, body: ByteArray) =
    "superbrain-request-1\n$method\n$path\n$server\n$time\n${b64(sha256(body))}"

fun responseText(requestSign: String, status: Int, body: ByteArray) =
    "superbrain-response-1\n$requestSign\n$status\n${b64(sha256(body))}"
