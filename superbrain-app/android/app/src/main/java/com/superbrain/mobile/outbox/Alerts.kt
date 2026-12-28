package com.superbrain.mobile.outbox

import org.json.JSONObject

/*
 * Which new shares and requests the background check announces, however the hosts' answers
 * differ (section 5, "How a phone merges replies of different hosts"). Pure Kotlin.
 */

data class Share(
    val groupId: String,
    /** The share record's ID. */
    val id: String,
    val linkId: String,
    val title: String?,
    val sharerId: String,
    val sharedAt: Long,
)

data class AlertMemory(
    /** Only shares made after this are ever announced, per group. */
    val floors: Map<String, Long> = emptyMap(),
    /** Shares seen but not yet a minute old. */
    val pending: List<Share> = emptyList(),
    /** Share ID to share time, for everything already dealt with. */
    val announced: Map<String, Long> = emptyMap(),
    /** Share ID to when a host said it was undone. */
    val undone: Map<String, Long> = emptyMap(),
)

data class AlertResult(val memory: AlertMemory, val announce: Map<String, List<Share>>)

const val ALERT_DELAY_MS = 60_000L
private const val KEEP_MS = 14L * 24 * 3600 * 1000

/**
 * @param shares every share on the new or changed posts
 * @param undone share IDs hosts said were undone
 * @param groups IDs of every group the user is in
 * @param answered those a host told everything about this time; the others' shares wait, since
 *   an undo may not have arrived
 */
fun checkAlerts(
    memory: AlertMemory,
    shares: List<Share>,
    undone: Set<String>,
    groups: Set<String>,
    answered: Set<String>,
    me: String,
    muted: Set<String>,
    foreground: Boolean,
    now: Long,
): AlertResult {
    // A group seen for the first time (including on the first run) starts from now
    val floors = groups.associateWith { memory.floors[it] ?: (now - ALERT_DELAY_MS) }
    val gone = undone.associateWith { now } + memory.undone.filterValues { it > now - KEEP_MS }
    val candidates = (memory.pending + shares)
        .filter { share ->
            val floor = floors[share.groupId] ?: return@filter false
            share.sharerId != me &&
                share.sharedAt > maxOf(floor, now - KEEP_MS) &&
                share.id !in memory.announced && share.id !in gone
        }
        .associateBy { it.id }.values

    val (mature, waiting) = candidates.partition { it.groupId in answered && now - it.sharedAt > ALERT_DELAY_MS }
    val announced = memory.announced.filterValues { it > now - KEEP_MS } + mature.associate { it.id to it.sharedAt }
    // In the foreground the user is looking at the app; muted groups stay quiet for good
    val announce = if (foreground) emptyMap() else
        mature.filter { it.groupId !in muted }
            .sortedBy { it.sharedAt }
            .distinctBy { it.groupId to it.linkId }
            .groupBy { it.groupId }
    return AlertResult(AlertMemory(floors, waiting, announced, gone), announce)
}

/** @param via the groups that the host which passed it on has a part in */
data class Ask(val id: String, val from: String, val group: String, val expires: Long, val via: Set<String>)

/**
 * @param seen request ID to when it expires, for those already dealt with
 * @param members the people known in each group. Whoever asks has to be in one of [Ask.via]
 * @return the requests to announce now, and the new [seen]
 */
fun checkAsks(
    seen: Map<String, Long>, asks: List<Ask>, groups: Set<String>, members: Map<String, Set<String>>,
    blocked: Set<String>, now: Long,
): Pair<List<Ask>, Map<String, Long>> {
    val new = asks.filter { ask -> ask.via.any { ask.from in members[it].orEmpty() } }
        .distinctBy { it.id }
        .filter { it.id !in seen && it.expires > now && it.group !in groups && it.from !in blocked }
    return new to seen.filterValues { it > now } + new.associate { it.id to it.expires }
}

/** One host's answers to POST /g/v1/changes, added up. */
class Changes {
    val shares = mutableListOf<Share>()
    val undone = mutableSetOf<String>()
    val asks = mutableListOf<Ask>()
    /** Group ID to the Group object. */
    val groups = mutableMapOf<String, JSONObject>()
    val out = mutableMapOf<String, Int>()
    val cursors = mutableMapOf<String, String>()

    /**
     * @param from the groups this host has a part in. What it says about others doesn't count
     * @return the groups this page answers for, and whether there are more pages
     */
    fun add(body: JSONObject, from: Set<String>): Pair<Set<String>, Boolean> {
        val answered = mutableSetOf<String>()
        body.optJSONArray("in")?.let { answered += it.strings().filter(from::contains) }
        body.optJSONObject("out")?.let { left ->
            left.keys().asSequence().filter(from::contains).forEach {
                out[it] = left.getJSONObject(it).optInt("version")
                answered += it
            }
        }
        body.optJSONArray("groups")?.objects()?.filter { it.getString("id") in from }
            ?.forEach { groups[it.getString("id")] = it }
        body.optJSONArray("posts")?.objects()?.filter { it.getString("group_id") in from }?.forEach { post ->
            post.getJSONArray("shares").objects().forEach {
                shares += Share(
                    post.getString("group_id"), it.getString("id"), post.getString("link_id"), post.text("title"),
                    it.getString("person"), it.getLong("t"),
                )
            }
        }
        body.optJSONObject("undone")?.let { byGroup ->
            byGroup.keys().asSequence().filter(from::contains).forEach { undone += byGroup.getJSONArray(it).strings() }
        }
        body.optJSONObject("cursors")?.let { map -> map.keys().forEach { cursors[it] = map.getString(it) } }
        body.optJSONArray("asks")?.objects()?.forEach {
            asks += Ask(
                it.getString("id"), it.getJSONObject("from").getString("id"), it.getString("group"),
                it.getLong("expires"), from,
            )
        }
        return answered to body.optBoolean("more")
    }
}

/**
 * Asks hosts until every group has been answered for, each with all the groups it has a part in.
 *
 * @param cursor the stored cursor of a (host ID, group ID)
 * @return what they said, the new cursors per (host ID, group ID), and the groups fully answered
 */
fun fetchChanges(
    client: HostClient,
    key: Key,
    groups: List<GroupRef>,
    cursor: (String, String) -> String?,
): Triple<Changes, Map<Pair<String, String>, String>, Set<String>> {
    val all = Changes()
    val cursors = mutableMapOf<Pair<String, String>, String>()
    val pending = groups.mapTo(mutableSetOf()) { it.id }
    // By address too: what one group says about where a server is doesn't count for another
    val hosts = groups.flatMap { it.hosts }.distinct()
    for (host in client.ordered(hosts)) {
        val theirs = groups.filter { host in it.hosts }.map { it.id }.toSet()
        val asked = theirs.filter { it in pending }
        if (asked.isEmpty()) continue
        val at = asked.associateWithTo(mutableMapOf()) { cursor(host.id, it) }
        for (page in 1..20) {
            val body = JSONObject().put(
                "groups", JSONObject().apply { at.forEach { (group, value) -> put(group, value ?: JSONObject.NULL) } },
            )
            val reply = client.ask(host, key, "POST", "/g/v1/changes", body.toString().toByteArray()).reply
            if (reply == null || reply.status != 200) break
            // One host's malformed answer must not stop the others
            val (answered, more) = runCatching { all.add(reply.json()!!, theirs) }.getOrNull() ?: break
            asked.forEach { group ->
                all.cursors[group]?.let {
                    at[group] = it
                    cursors[host.id to group] = it
                }
            }
            all.cursors.clear()
            if (!more) {
                pending -= answered.filter { it in asked }.toSet()
                break
            }
        }
    }
    return Triple(all, cursors, groups.map { it.id }.toSet() - pending)
}
