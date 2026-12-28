package com.superbrain.mobile.outbox

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlertsTest {
    private val start = 1_000_000_000_000
    private fun share(link: String, at: Long, by: String = "asha", group: String = "g", id: String = "$link|$by") =
        Share(group, id, link, "Title $link", by, at)

    private fun check(
        memory: AlertMemory, shares: List<Share>, now: Long, undone: Set<String> = emptySet(),
        muted: Set<String> = emptySet(), foreground: Boolean = false, answered: Set<String> = setOf("g", "h"),
    ) = checkAlerts(memory, shares, undone, setOf("g", "h"), answered, "me", muted, foreground, now)

    private val first = check(AlertMemory(), listOf(share("old", start - 3_600_000)), start)

    private fun ids(result: AlertResult) = result.announce.values.flatten().map { it.linkId }

    @Test
    fun theFirstRunAnnouncesNothingOld() = assertTrue(first.announce.isEmpty())

    @Test
    fun aYoungShareWaitsAndIsAnnouncedOnceWhateverHostRepeatsIt() {
        val a = share("a", start + 100_000)
        val young = check(first.memory, listOf(a), start + 110_000)
        assertTrue(young.announce.isEmpty())
        // The next host lags and doesn't have it
        val later = check(young.memory, emptyList(), start + 1_000_000)
        assertEquals(listOf("a"), ids(later))
        // A third one, asked from the beginning, sends everything again
        assertTrue(ids(check(later.memory, listOf(a), start + 2_000_000)).isEmpty())
    }

    @Test
    fun anUndoneShareIsNeverAnnounced() {
        val a = share("a", start + 100_000)
        val young = check(first.memory, listOf(a), start + 110_000)
        val undone = check(young.memory, emptyList(), start + 1_000_000, undone = setOf(a.id))
        assertTrue(undone.announce.isEmpty())
        // A host that has not heard of the undo yet
        assertTrue(check(undone.memory, listOf(a), start + 2_000_000).announce.isEmpty())
        // The undo arrived first
        val early = check(first.memory, emptyList(), start + 110_000, undone = setOf(a.id))
        assertTrue(check(early.memory, listOf(a), start + 2_000_000).announce.isEmpty())
    }

    @Test
    fun aGroupNobodyAnsweredForWaits() {
        val young = check(first.memory, listOf(share("a", start + 100_000)), start + 110_000)
        val silent = check(young.memory, emptyList(), start + 1_000_000, answered = emptySet())
        assertTrue(silent.announce.isEmpty())
        assertEquals(listOf("a"), ids(check(silent.memory, emptyList(), start + 1_100_000)))
    }

    @Test
    fun skipsOwnSharesMutedGroupsAndTheForeground() {
        val posts = listOf(share("mine", start + 1000, by = "me"), share("a", start + 1000), share("b", start + 2000, group = "h"))
        val result = check(first.memory, posts, start + 600_000, muted = setOf("h"))
        assertEquals(listOf("a"), ids(result))
        assertTrue(ids(check(result.memory, posts, start + 700_000)).isEmpty())
        val seen = check(first.memory, posts, start + 600_000, foreground = true)
        assertTrue(seen.announce.isEmpty())
        assertTrue(ids(check(seen.memory, posts, start + 700_000)).isEmpty())
    }

    @Test
    fun groupsSeveralLinksAndCountsEachOnce() {
        val posts = listOf(share("a", start + 1000), share("a", start + 2000, by = "ben"), share("b", start + 3000))
        assertEquals(
            mapOf("g" to listOf("a", "b")),
            check(first.memory, posts, start + 600_000).announce.mapValues { e -> e.value.map { it.linkId } },
        )
    }

    @Test
    fun asksAreAnnouncedOnce() {
        fun ask(id: String, from: String = "asha", group: String = "new", expires: Long = start + 10) =
            Ask(id, from, group, expires, setOf("g"))
        val people = mapOf("g" to setOf("asha", "tom"), "h" to setOf("mum"))
        // Mum is only in a group which that host has no part in
        val asks = listOf(
            ask("1"), ask("1"), ask("2", from = "tom"), ask("3", group = "g"), ask("4", expires = start),
            ask("5", from = "mum"), ask("6", from = "nobody"),
        )
        val (new, seen) = checkAsks(emptyMap(), asks, setOf("g"), people, setOf("tom"), start)
        assertEquals(listOf("1"), new.map { it.id })
        assertTrue(checkAsks(seen, asks, setOf("g"), people, setOf("tom"), start).first.isEmpty())
        assertTrue(checkAsks(seen, emptyList(), setOf("g"), people, emptySet(), start + 20).second.isEmpty())
    }

    private val me = personKey(ByteArray(16) { 1 })

    private fun changes(id: String, more: Boolean = false) = """{"in":["g"],"more":$more,"cursors":{"g":"c-$id"},
        "undone":{"g":["gone"]},
        "posts":[{"group_id":"g","link_id":"L","title":null,"shares":[{"id":"$id","person":"p","t":5}]}],
        "asks":[{"id":"q","from":{"id":"p"},"group":"x","expires":9}]}"""

    @Test
    fun asksAnotherHostForAGroupTheFirstDoesNotAnswer() {
        FakeHost(3).use { lost ->
            FakeHost(4).use { good ->
                lost.answer = { Say(body = """{"in":[],"not_here":["g"]}""") }
                var page = 0
                good.answer = { Say(body = changes("s${++page}", more = page == 1)) }
                val group = GroupRef("g", "G", null, listOf(lost.ref, good.ref), false)
                val (all, cursors, answered) = fetchChanges(HostClient(MapMarks()), me, listOf(group)) { host, _ ->
                    "old-$host"
                }
                assertEquals(setOf("g"), answered)
                assertEquals(listOf("s1", "s2"), all.shares.map { it.id })
                assertNull(all.shares[0].title)
                assertEquals(setOf("gone"), all.undone)
                assertEquals("q", all.asks.first().id)
                assertEquals(mapOf((good.key.id to "g") to "c-s2"), cursors)
                // Each host gets its own cursor, and then the one it gave
                val sent = good.got.map { it.json().getJSONObject("groups").getString("g") }
                assertEquals(listOf("old-${good.key.id}", "c-s1"), sent)
            }
        }
    }

    @Test
    fun aGroupCannotSendAnotherGroupsRequestsElsewhere() {
        FakeHost(3).use { real ->
            FakeHost(4).use { trap ->
                real.answer = { Say(body = """{"in":["g"],"cursors":{"g":"1"}}""") }
                val evil = GroupRef("e", "E", null, listOf(HostRef(real.key.id, trap.ref.address)), false)
                val good = GroupRef("g", "G", null, listOf(real.ref), false)
                val (_, _, answered) = fetchChanges(HostClient(MapMarks()), me, listOf(evil, good)) { _, _ -> null }
                assertEquals(setOf("g"), answered)
                assertTrue(trap.got.none { it.json().getJSONObject("groups").has("g") })
            }
        }
    }

    @Test
    fun readsOutAndGroups() {
        val all = Changes()
        val (answered, more) = all.add(JSONObject("""{"out":{"g":{"version":3,"reason":"removed"}},"groups":[{"id":"h","version":2},{"id":"other","version":9}]}"""), setOf("g", "h"))
        assertEquals(setOf("g"), answered)
        assertEquals(false, more)
        assertEquals(3, all.out["g"])
        assertEquals(2, all.groups.getValue("h").getInt("version"))
        assertEquals(setOf("h"), all.groups.keys)  // it doesn't host the other one
    }
}
