package com.superbrain.mobile.outbox

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File

class LinkParserTest {
    private fun fixture(): File = generateSequence(File("").absoluteFile) { it.parentFile }
        .map { File(it, "shared/link_ids.json") }
        .first { it.exists() }

    /** The same examples the server, hub and app are tested against. */
    @Test
    fun agreesWithTheSharedExamples() {
        val cases = JSONObject(fixture().readText()).getJSONArray("cases").objects()
        assert(cases.size > 10)
        for (case in cases) {
            // Refusing private addresses is the server's and hub's job; parseLink does not either
            if (case.optBoolean("private")) continue
            val input = case.getString("input")
            val parsed = LinkParser.parse(input)
            if (case.getBoolean("valid")) {
                assertEquals(input, case.getString("link_id"), parsed.shortcode)
                assertEquals(input, case.getString("content_type"), parsed.contentType)
                assertEquals(input, case.getString("url"), parsed.url)
            } else {
                assertNull(input, parsed.shortcode)
            }
        }
    }

    @Test
    fun takesTheLinkOutOfSharedText() {
        assertEquals("https://example.com/a", LinkParser.parse("Look at this: https://example.com/a.").url)
        assertEquals("YT_dQw4w9WgXcQ", LinkParser.parse("Video\nhttps://youtu.be/dQw4w9WgXcQ?si=1").shortcode)
        assertNull(LinkParser.parse("no link here").shortcode)
        assertNull(LinkParser.parse("").shortcode)
    }
}
