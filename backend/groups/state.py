"""
The state of a group as a pure function of its records (docs/GROUPS_PROTOCOL.md, 4).
No files, no network, no clock: any order of arrival gives the same answer.

Membership comes from the few "control" records. A post depends only on the
records about its own link, the undos that name them, the forgets and the
membership, so a new share never recomputes the others.
"""

from dataclasses import dataclass, field

from groups import links, records

CONTROL = ("charter", "invite", "cancel", "join", "leave", "host", "address")

UNLIMITED = None
NOTHING = -1  # no record of this author counts


def latest(found):
    """Highest t, then lowest ID."""
    return min(found, key=lambda r: (-r.t, r.id), default=None)


def _within(t, limit) -> bool:
    return limit is None or t <= limit


@dataclass
class Membership:
    group: str
    charter: records.Record
    chain: list                  # charters, first to current
    deleted: bool
    owner: str
    epoch: int
    members: dict                # person -> joined_at
    left: dict                   # person -> time of their leave, in this epoch
    past: dict                   # person -> [t, removed]
    invites: list                # usable except for expiry: (invite record)
    hosts: list = field(default_factory=list)   # {id, name, address, person}
    servers: dict = field(default_factory=dict)  # server -> [limit, set of persons]

    def limit(self, person):
        if person in self.members:
            return UNLIMITED
        if person in self.left:
            return self.left[person]
        if person in self.past:
            return self.past[person][0]
        return NOTHING

    def counts(self, record) -> bool:
        return _within(record.t, self.limit(record.author))

    def server_counts(self, record) -> bool:
        entry = self.servers.get(record.author)
        return bool(entry) and _within(record.t, entry[0])

    def was_owner(self, person, t) -> bool:
        """Whether `person` was the owner at time `t`, going by the charters."""
        return _owner_at(self.chain, t) == person

    def ever(self, person) -> bool:
        return (person in self.members or person in self.left or person in self.past
                or any(person in c.d["members"] for c in self.chain))


def _owner_at(chain, t):
    for charter in reversed(chain):
        if charter.t <= t:
            return charter.d["owner"]
    return chain[0].d["owner"]


def _members(chain, control, upto=None):
    """(E, left, accepted joins) under the last charter of `chain`."""
    charter = chain[-1]
    owner, epoch = charter.d["owner"], charter.d["epoch"]
    if upto is not None:
        control = [r for r in control if r.t <= upto]
    by_kind = {kind: [] for kind in CONTROL}
    for r in control:
        by_kind[r.kind].append(r)

    epoch_start = next(c for c in chain if c.d["epoch"] == epoch).t
    removed = {p for p, (_, was_removed) in charter.d["past"].items() if was_removed}
    everyone = set(charter.d["members"]) | {owner}
    leaves, joined = {}, {}
    for r in by_kind["leave"]:
        leaves[r.author] = max(r.t, leaves.get(r.author, 0))
    # Joins from before this epoch can't be checked against it any more
    for r in by_kind["join"]:
        if r.t < epoch_start and r.author in charter.d["members"]:
            joined[r.author] = max(r.t, joined.get(r.author, 0))

    invites = {}
    for r in by_kind["invite"]:
        if r.d["epoch"] == epoch:
            invites.setdefault(r.d["key"], []).append(r)
    cancels = {}
    for r in by_kind["cancel"]:
        cancels.setdefault(r.d["key"], []).append(r)

    def left_at(person):
        t = leaves.get(person)
        if person == owner or t is None or t < joined.get(person, -1):
            return None
        return t

    def cancelled(invite, t):
        return any(t > c.t and (c.author in (invite.author, owner) or _owner_at(chain, c.t) == c.author)
                   for c in cancels.get(invite.d["key"], ()))

    def allows(invite, join):
        person, inviter = join.author, invite.author
        if inviter not in everyone or join.t > invite.d["expires"] or cancelled(invite, join.t):
            return False
        gone = left_at(inviter)
        if gone is not None and join.t > gone:
            return False
        to = invite.d["to"]
        if person in removed and (to != person or inviter != owner):
            return False
        if to is not None:
            return to == person  # a directed invite lets nobody else in, proof or not
        return records.verify(invite.d["key"], records.join_text(charter_group, person), join.d["proof"])

    charter_group = chain[0].id
    waiting, accepted, changed = list(by_kind["join"]), [], True
    while changed:
        changed = False
        for join in list(waiting):
            if any(allows(i, join) for i in invites.get(join.d["key"], ())):
                everyone.add(join.author)
                joined[join.author] = max(join.t, joined.get(join.author, 0))
                accepted.append(join)
                waiting.remove(join)
                changed = True
    left = {p: left_at(p) for p in everyone if left_at(p) is not None}
    return everyone, left, accepted


def _valid_next(chain, charter, control) -> bool:
    previous = chain[-1].d
    d = charter.d
    if d["version"] != previous["version"] + 1 or charter.author != previous["owner"]:
        return False
    if d["epoch"] == previous["epoch"]:
        if set(d["members"]) != set(previous["members"]) or d["past"] != previous["past"]:
            return False
        if d["owner"] != previous["owner"]:
            everyone, left, _ = _members(chain, control, upto=charter.t)
            return d["owner"] in everyone and d["owner"] not in left
        return True
    return d["epoch"] == previous["epoch"] + 1 and d["owner"] in d["members"]


def chain_of(group, control) -> list:
    """The charters from the first to the current one; [] if the first is missing."""
    first = None
    children = {}
    for r in control:
        if r.kind != "charter":
            continue
        if r.g == "":
            if r.id == group:
                first = r
        else:
            children.setdefault(r.d["prev"], []).append(r)
    if first is None:
        return []
    chain = [first]
    while not chain[-1].d["deleted"]:
        current = chain[-1].d
        found = [c for c in children.get(chain[-1].id, ()) if _valid_next(chain, c, control)]
        if not found:
            break
        chain.append(min(found, key=lambda c: (
            not c.d["deleted"], c.d["owner"] == current["owner"],
            c.d["epoch"] == current["epoch"], c.t, c.id)))
    return chain


def membership(group, control) -> Membership | None:
    control = [r for r in control if r.group == group and r.kind in CONTROL]
    chain = chain_of(group, control)
    if not chain:
        return None
    charter = chain[-1]
    owner, epoch = charter.d["owner"], charter.d["epoch"]
    everyone, left, _ = _members(chain, control)

    joins = {}
    for r in control:
        if r.kind == "join":
            joins[r.author] = min(r.t, joins.get(r.author, r.t))
    members = {p: joins.get(p, chain[0].t) for p in everyone if p not in left}
    result = Membership(
        group=group, charter=charter, chain=chain, deleted=charter.d["deleted"], owner=owner,
        epoch=epoch, members=members, left=left, past=dict(charter.d["past"]),
        invites=[])

    cancels = [r for r in control if r.kind == "cancel"]
    result.invites = sorted((
        i for i in control
        if i.kind == "invite" and i.d["epoch"] == epoch and i.author in members
        and not any(c.d["key"] == i.d["key"] and (c.author in (i.author, owner) or result.was_owner(c.author, c.t))
                    for c in cancels)), key=lambda r: (r.t, r.id))

    named = [r for r in control if r.kind == "host"
             and records.verify(r.d["server"], records.host_text(group, r.author), r.d["proof"])
             and result.counts(r)]
    for r in named:
        entry = result.servers.setdefault(r.d["server"], [NOTHING, set()])
        limit = result.limit(r.author)
        entry[0] = None if limit is None or entry[0] is None else max(entry[0], limit)
        entry[1].add(r.author)

    addresses = [r for r in control if r.kind == "address" and result.server_counts(r)]
    newest = {}
    for r in named:
        if r.author in members:
            newest.setdefault((r.author, r.d["server"]), []).append(r)
    for (person, server), found in sorted(newest.items(), key=lambda item: (item[0][1], item[0][0])):
        host = latest(found)
        if not host.d["on"]:
            continue
        moved = latest([a for a in addresses if a.author == server and a.t > host.t])
        result.hosts.append({"id": server, "name": host.d["name"], "person": person,
                             "address": (moved or host).d["address"]})
    return result


# ── Posts ───────────────────────────────────────────────────────────────────

def undone(m: Membership, share, undos, forgotten) -> str | None:
    """
    None if nothing took the share back. "gone" if that is final, so its record
    may be dropped: a forget, or the author's own undo. "hidden" for an owner's
    undo: who the owner was can look different once more records arrive.
    """
    if forgotten.get(share.author, -1) >= share.t:
        return "gone"
    hidden = None
    for undo in undos:
        if undo.author == share.author:
            return "gone"  # a person can always take back their own
        # A former owner's holds for what there was when they made it
        if undo.author == m.owner or (share.t <= undo.t and m.was_owner(undo.author, undo.t)):
            hidden = "hidden"
    return hidden


def post(m: Membership, link: str, found, undos, forgotten) -> dict | None:
    """
    The post of one link, or None. `found` are the records about the link,
    `undos` maps share ID -> undo records, `forgotten` maps person -> time.
    """
    shares = sorted((r for r in found if r.kind == "share" and m.counts(r)
                     and not undone(m, r, undos.get(r.id, ()), forgotten)), key=lambda r: (r.t, r.id))
    if not shares:
        return None
    sharers = {r.author for r in shares}
    summaries = [r for r in found if r.kind == "summary" and m.server_counts(r)]
    best = min(summaries, default=None,
               key=lambda r: (not (m.servers[r.author][1] & sharers), r.t, r.id))
    failed = [r.t for r in found if r.kind == "failed" and m.server_counts(r)]
    retried = [r.t for r in found if r.kind == "retry" and r.author in m.members]
    if best:
        status = "ready"
    else:
        status = "failed" if failed and max(failed) > max(retried, default=-1) else "waiting"
    content_type = links.kind(link)
    d = best.d if best else {}
    analysed_by = None
    if best:
        persons = m.servers[best.author][1]
        analysed_by = {"server": best.author, "person": min(persons & sharers or persons)}
    return {
        "link_id": link,
        "url": links.canonical_url(link) or shares[0].url,
        "content_type": content_type,
        "title": d.get("title") or next((r.d["title"] for r in shares if r.d["title"]), None),
        "summary": d.get("summary"),
        "tags": d.get("tags") or [],
        "category": d.get("category"),
        "thumbnail": d.get("thumbnail"),
        "status": status,
        "analysed_by": analysed_by,
        "shares": [{"id": r.id, "person": r.author, "t": r.t} for r in shares],
    }


def forgets(found) -> dict:
    result = {}
    for r in found:
        if r.kind == "forget":
            result[r.author] = max(r.t, result.get(r.author, 0))
    return result


def profiles(m: Membership, found, forgotten) -> dict:
    """person -> {name, photo}, from their latest counting profile."""
    by_person = {}
    for r in found:
        if r.kind == "profile" and m.counts(r) and r.t > forgotten.get(r.author, -1):
            by_person.setdefault(r.author, []).append(r)
    return {p: dict(latest(rs).d) for p, rs in by_person.items()}


def state(group, found) -> dict | None:
    """Everything, from scratch. The store gets the same answer piece by piece."""
    found = [r for r in {r.id: r for r in found}.values() if r.group == group]
    m = membership(group, found)
    if m is None:
        return None
    forgotten = forgets(found)
    undos, about = {}, {}
    for r in found:
        if r.kind == "undo":
            for share in r.d["shares"]:
                undos.setdefault(share, []).append(r)
        elif r.link:
            about.setdefault(r.link, []).append(r)
    posts = {} if m.deleted else {
        link: p for link, rs in about.items() if (p := post(m, link, rs, undos, forgotten))}
    return {"membership": m, "posts": posts,
            "profiles": {} if m.deleted else profiles(m, found, forgotten)}
