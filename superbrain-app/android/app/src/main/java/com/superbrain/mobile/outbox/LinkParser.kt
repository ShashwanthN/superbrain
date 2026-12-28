package com.superbrain.mobile.outbox

import java.security.MessageDigest

/**
 * A port of parseLink in src/services/linkId.ts, which mirrors the server's validate_link.
 * Both are checked against shared/link_ids.json.
 */
object LinkParser {
    /** [shortcode] is null when the link is not valid. */
    data class ParsedLink(val url: String, val contentType: String, val shortcode: String?)

    // What Python treats as whitespace (str.strip and \s)
    private const val PY_SPACE =
        "\\t\\n\\x0b\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000"
    private val STRIP = Regex("^[$PY_SPACE]+|[$PY_SPACE]+\\z")
    private val SPACE = Regex("[$PY_SPACE]")
    private val URL_IN_TEXT = Regex("https?://[^$PY_SPACE\"<>]+", RegexOption.IGNORE_CASE)
    private val SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*):")
    private val NETLOC = Regex("^[^/?#]*")

    private val INSTAGRAM = setOf("instagram.com", "www.instagram.com", "instagr.am", "www.instagr.am")
    // The code isn't the post's ID: Instagram redirects to the post. The server opens these
    private val INSTAGRAM_SHARE = Regex("/share/(?:(?:p|reel|reels|tv)/)?[A-Za-z0-9_-]+/?")
    private val YOUTUBE = setOf(
        "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be",
        "youtube-nocookie.com", "www.youtube-nocookie.com",
    )

    private data class Parts(val scheme: String, val netloc: String, val path: String, val query: String)

    private fun split(url: String): Parts {
        var rest = url.trimStart { it <= ' ' }.filterNot { it == '\t' || it == '\r' || it == '\n' }
        var scheme = ""
        var netloc = ""
        var query = ""
        SCHEME.find(rest)?.let {
            scheme = it.groupValues[1].lowercase()
            rest = rest.substring(it.value.length)
        }
        if (rest.startsWith("//")) {
            netloc = NETLOC.find(rest.substring(2))!!.value
            rest = rest.substring(2 + netloc.length)
        }
        rest = rest.substringBefore('#')
        val q = rest.indexOf('?')
        if (q >= 0) {
            query = rest.substring(q + 1)
            rest = rest.substring(0, q)
        }
        // ";params" on the last path segment is not part of the path
        val semi = rest.indexOf(';', maxOf(rest.lastIndexOf('/'), 0))
        return Parts(scheme, netloc, if (semi >= 0) rest.substring(0, semi) else rest, query)
    }

    private val ESCAPES = Regex("(?:%[0-9A-Fa-f]{2})+")

    private fun percentDecode(s: String): String = ESCAPES.replace(s) { run ->
        val bytes = run.value.split('%').drop(1).map { it.toInt(16).toByte() }.toByteArray()
        try {
            Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes)).toString()
        } catch (e: java.nio.charset.CharacterCodingException) {
            run.value
        }
    }

    private fun queryValue(query: String, name: String): String? {
        for (pair in query.split('&')) {
            val eq = pair.indexOf('=')
            if (eq < 0 || eq == pair.length - 1) continue
            if (percentDecode(pair.substring(0, eq).replace('+', ' ')) == name) {
                return percentDecode(pair.substring(eq + 1).replace('+', ' '))
            }
        }
        return null
    }

    private fun youtubeId(netloc: String, path: String, query: String): String? {
        val host = netloc.lowercase()
        if (host !in YOUTUBE) return null
        if (host.contains("youtu.be")) {
            return Regex("^/([A-Za-z0-9_-]{11})").find(path)?.groupValues?.get(1)
        }
        if (path.contains("/watch")) queryValue(query, "v")?.let { return it }
        return Regex("^/(?:shorts|embed|v|live|e)/([A-Za-z0-9_-]{11})").find(path)?.groupValues?.get(1)
    }

    fun parse(text: String): ParsedLink {
        var url = STRIP.replace(text, "")

        // Text with a URL in it, before or after words: take the URL out of it
        val quick = split(url).scheme
        if ((quick != "http" && quick != "https") || SPACE.containsMatchIn(url)) {
            URL_IN_TEXT.find(url)?.let { match -> url = match.value.trimEnd('.', ',', ')', ';') }
        }

        val (scheme, netloc, path, query) = split(url)
        fun invalid(type: String) = ParsedLink(url, type, null)

        // urlparse rejects an unmatched IPv6 bracket
        if (netloc.contains('[') != netloc.contains(']')) return invalid("webpage")

        if (netloc in INSTAGRAM && !INSTAGRAM_SHARE.matches(path)) {
            val match = Regex("/(?:p|reel|reels|tv)/([A-Za-z0-9_-]+)").find(path) ?: return invalid("instagram")
            return ParsedLink(url, "instagram", match.groupValues[1])
        }

        youtubeId(netloc, path, query)?.let {
            return ParsedLink("https://www.youtube.com/watch?v=$it", "youtube", "YT_$it")
        }

        if ((scheme != "http" && scheme != "https") || netloc.isEmpty()) return invalid("webpage")
        return ParsedLink(url, "webpage", webPageId(url))
    }

    fun webPageId(url: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(url.toByteArray(Charsets.UTF_8))
        return "WP_" + digest.take(8).joinToString("") { "%02x".format(it) }
    }
}
