package com.superbrain.mobile.outbox

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AlertsTest {
    private val start = 1_000_000_000_000
    private fun share(post: String, at: Long, by: String = "asha", group: String = "g") =
        Share(group, post, "Title $post", by, by, at)

    private fun check(
        memory: AlertMemory, posts: List<Share>, now: Long, replaced: Set<String> = posts.map { it.postId }.toSet(),
        muted: Set<String> = emptySet(), foreground: Boolean = false,
    ) = checkAlerts(memory, posts, replaced, setOf("g", "h"), "me", muted, foreground, now)

    private val first = check(AlertMemory(), listOf(share("old", start - 3_600_000)), start)

    private fun ids(result: AlertResult) = result.announce.values.flatten().map { it.postId }

    @Test
    fun theFirstRunAnnouncesNothingOld() = assertTrue(first.announce.isEmpty())

    @Test
    fun aYoungShareWaitsForALaterCheck() {
        val young = check(first.memory, listOf(share("a", start + 100_000)), start + 110_000)
        assertTrue(young.announce.isEmpty())
        val later = check(young.memory, emptyList(), start + 1_000_000)
        assertEquals(listOf("a"), ids(later))
        assertTrue(ids(check(later.memory, listOf(share("a", start + 100_000)), start + 2_000_000)).isEmpty())
    }

    @Test
    fun anUndoneShareIsNeverAnnounced() {
        val young = check(first.memory, listOf(share("a", start + 100_000)), start + 110_000)
        val later = check(young.memory, emptyList(), start + 1_000_000, replaced = setOf("a"))
        assertTrue(later.announce.isEmpty())
    }

    @Test
    fun aResetGroupStartsFresh() {
        val young = check(first.memory, listOf(share("a", start + 100_000)), start + 110_000)
        val restored = listOf(share("old", start + 90_000), share("older", start - 5_000))
        val result = checkAlerts(
            young.memory, restored, setOf("old", "older"), setOf("g", "h"), "me", emptySet(), false,
            start + 1_000_000, reset = setOf("g"),
        )
        assertTrue(result.announce.isEmpty())
        assertTrue(result.memory.pending.isEmpty())
    }

    @Test
    fun skipsOwnSharesMutedGroupsAndTheForeground() {
        val posts = listOf(share("mine", start + 1000, by = "me"), share("a", start + 1000), share("b", start + 2000, group = "h"))
        val result = check(first.memory, posts, start + 600_000, muted = setOf("h"))
        assertEquals(listOf("a"), ids(result))
        // Muted shares do not turn up when the group is unmuted
        assertTrue(ids(check(result.memory, posts, start + 700_000)).isEmpty())
        val seen = check(first.memory, posts, start + 600_000, foreground = true)
        assertTrue(seen.announce.isEmpty())
        assertTrue(ids(check(seen.memory, posts, start + 700_000)).isEmpty())
    }

    @Test
    fun groupsSeveralPostsAndCountsEachOnce() {
        val posts = listOf(share("a", start + 1000), share("a", start + 2000, by = "ben"), share("b", start + 3000))
        assertEquals(mapOf("g" to listOf("a", "b")), check(first.memory, posts, start + 600_000).announce.mapValues { e -> e.value.map { it.postId } })
    }
}
