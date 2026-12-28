package com.superbrain.mobile.outbox

/* Which new shares the background check announces. Pure Kotlin. */

data class Share(
    val groupId: String,
    val postId: String,
    val title: String?,
    val sharerId: String,
    val sharerName: String,
    val sharedAt: Long,
) {
    val key: String get() = "$postId|$sharerId"
}

data class AlertMemory(
    /** Only shares made after this are ever announced, per group. */
    val floors: Map<String, Long> = emptyMap(),
    /** Shares seen but not yet a minute old. */
    val pending: List<Share> = emptyList(),
    /** Share key to share time, for everything already dealt with. */
    val announced: Map<String, Long> = emptyMap(),
)

data class AlertResult(val memory: AlertMemory, val announce: Map<String, List<Share>>)

const val ALERT_DELAY_MS = 60_000L
private const val KEEP_MS = 14L * 24 * 3600 * 1000

/**
 * @param posts every share on the new or changed posts
 * @param replaced IDs of posts in [posts] or deleted: their pending shares are dropped first,
 *   so an undone share is forgotten
 * @param groups IDs of every group the user is in
 * @param reset IDs of groups whose cursor the hub did not know: they start from now again
 * @param now the hub's clock
 */
fun checkAlerts(
    memory: AlertMemory,
    posts: List<Share>,
    replaced: Set<String>,
    groups: Set<String>,
    userId: String,
    muted: Set<String>,
    foreground: Boolean,
    now: Long,
    reset: Set<String> = emptySet(),
): AlertResult {
    // A group seen for the first time (including on the first run) starts from now
    val floors = groups.associateWith { group ->
        memory.floors[group]?.takeIf { group !in reset } ?: (now - ALERT_DELAY_MS)
    }
    val candidates = (memory.pending.filter { it.postId !in replaced && it.groupId !in reset } + posts)
        .filter { share ->
            val floor = floors[share.groupId] ?: return@filter false
            share.sharerId != userId &&
                share.sharedAt > maxOf(floor, now - KEEP_MS) &&
                share.key !in memory.announced
        }
        .associateBy { it.key }.values

    val (mature, young) = candidates.partition { now - it.sharedAt > ALERT_DELAY_MS }
    val announced = memory.announced.filterValues { it > now - KEEP_MS } +
        mature.associate { it.key to it.sharedAt }
    // In the foreground the user is looking at the app; muted groups stay quiet for good
    val announce = if (foreground) emptyMap() else
        mature.filter { it.groupId !in muted }
            .sortedBy { it.sharedAt }
            .distinctBy { it.postId }
            .groupBy { it.groupId }
    return AlertResult(AlertMemory(floors, young, announced), announce)
}
