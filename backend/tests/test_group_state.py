"""
The records and the state function (docs/GROUPS_PROTOCOL.md, 2 to 4), and that
the store reaches the same state in any order of arrival.
"""

import json
import random
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from groups import links, records, state  # noqa: E402
from groups.store import Store  # noqa: E402
from tests.group_helpers import DAY, Group, key, later, rec  # noqa: E402

SHARED = Path(__file__).resolve().parents[2] / "shared"
VECTORS = json.loads((SHARED / "group_records.json").read_text(encoding="utf-8"))
URL = "https://youtu.be/dQw4w9WgXcQ"
LINK = "YT_dQw4w9WgXcQ"
PAGE = "https://example.com/a"


def of(group, extra=()):
    return state.state(group.id, [*group.records, *extra])


def members(group):
    return set(of(group)["membership"].members)


def posts(group):
    return of(group)["posts"]


def sharers(group, link=LINK):
    post = posts(group).get(link)
    return [s["person"] for s in post["shares"]] if post else []


# ── Keys, shapes and the shared examples ───────────────────────────────────

def test_shared_examples():
    for person in VECTORS["people"]:
        assert records.Key(records.unb64(person["seed"], 32)).id == person["id"]
    for example in VECTORS["records"]:
        parsed = records.parse(example)
        assert (parsed.id, parsed.kind) == (example["id"], example["kind"])
    request = VECTORS["request"]
    assert records.verify(request["by"], records.request_text(
        request["method"], request["path"], request["to"], request["time"], request["body"].encode()),
        request["sign"])
    reply = VECTORS["response"]
    assert records.verify(VECTORS["server"]["id"], records.response_text(
        reply["request_sign"], reply["status"], reply["body"].encode()), reply["sign"])
    proof = VECTORS["host_proof"]
    assert records.verify(VECTORS["server"]["id"],
                          records.host_text(proof["group"], proof["person"]), proof["proof"])
    invite = VECTORS["invite"]
    assert records.verify(invite["key"], records.join_text(invite["group"], invite["person"]), invite["proof"])

    found = [records.parse(r) for r in VECTORS["records"]]
    result = state.state(found[0].id, found)
    assert set(result["membership"].members) == {p["id"] for p in VECTORS["people"]}
    assert result["posts"] == {}  # the only share was undone


def test_link_ids_match_the_shared_examples():
    examples = json.loads((SHARED / "link_ids.json").read_text(encoding="utf-8"))
    cases = examples["cases"] if isinstance(examples, dict) and "cases" in examples else examples
    checked = 0
    for case in cases:
        link_id = case.get("link_id") or case.get("id")
        text = case.get("url") or case.get("input")
        if link_id and text:
            assert links.parse(text).link_id == link_id, text
            checked += 1
    assert checked


def payload(who, group, kind, d, t=None, **extra):
    body = {"v": 1, "g": group, "k": kind, "a": who.id, "t": t or later(), "d": d, **extra}
    p = json.dumps(body, separators=(",", ":"))
    return {"p": p, "s": who.sign("superbrain-record-1\n" + p)}


def refused(wire, code="invalid"):
    with pytest.raises(records.Invalid) as error:
        records.parse(wire)
    assert error.value.code == code


def test_forged_and_altered_records_are_refused():
    group, other = Group(), key()
    share = group.share(group.owner, URL)
    refused({"p": share.p.replace("dQw4w9WgXcQ", "aaaaaaaaaaa"), "s": share.s})
    refused({"p": share.p, "s": other.sign("superbrain-record-1\n" + share.p)})
    refused({"p": share.p, "s": group.owner.sign(share.p)})  # no purpose line
    refused({"p": share.p + " ", "s": share.s})
    # Signed by someone else, naming the owner as author
    p = share.p
    refused({"p": p, "s": other.sign("superbrain-record-1\n" + p)})


def test_the_shape_is_exact():
    who, gid = key(), Group().id
    d = {"url": URL, "title": None}
    records.parse(payload(who, gid, "share", d))
    refused(payload(who, gid, "share", d, extra=1))
    refused(payload(who, gid, "share", {**d, "more": 1}))
    refused(payload(who, gid, "share", {"url": URL}))
    refused(payload(who, gid, "nonsense", {}))
    refused(payload(who, gid, "share", d, t=True))
    refused(payload(who, gid, "share", d, t=1.5))
    refused(payload(who, gid, "share", {"url": URL, "title": "t" * 501}))
    refused(payload(who, gid, "share", {"url": URL, "title": "\ud800"}))
    refused(payload(who, gid, "share", {"url": URL, "title": "x" * 40_000}))
    refused(payload(who, gid, "undo", {"shares": [gid] * 2}))
    refused(payload(who, gid, "profile", {"name": "", "photo": None}))
    refused(payload(who, gid, "invite", {"key": who.id, "to": None, "epoch": 1,
                                         "expires": later() + 31 * DAY}))
    refused({"p": "[" * 100_000, "s": "x"})
    text = payload(who, gid, "leave", {})["p"].replace('"v":1', '"v":1,"v":1')
    refused({"p": text, "s": who.sign("superbrain-record-1\n" + text)})
    # One spelling per key: the last character has spare bits
    other = who.id[:-1] + chr(ord(who.id[-1]) + 1)
    assert not records.is_id(other)


@pytest.mark.parametrize("url", ["http://192.168.1.1/admin", "http://localhost/x", "ftp://example.com/",
                                 "http://[::1]/", "http://2130706433/", "https://instagram.com/someone/"])
def test_links_that_are_not_allowed(url):
    refused(payload(key(), Group().id, "share", {"url": url, "title": None}), "link_not_allowed")


def test_charter_limits():
    assert Group(name="n" * 100)
    with pytest.raises(records.Invalid):
        Group(name="n" * 101)


# ── Charters ───────────────────────────────────────────────────────────────

def test_only_the_owner_writes_the_next_charter():
    group = Group()
    member = group.member()
    group.charter(by=member, name="Taken", prev=group.head)
    assert of(group)["membership"].charter.d["name"] == "Family"


def test_a_charter_must_follow_its_rules():
    group = Group()
    member = group.member()
    first = group.head
    for changes in (dict(version=3), dict(epoch=3), dict(members=[group.owner.id, member.id]),
                    dict(past={member.id: [1, 1]}), dict(owner=key().id)):
        bad = rec(group.owner, group.id, "charter",
                  {**first.d, "version": 2, "prev": first.id, "nonce": None, "name": "Bad", **changes})
        assert of(group, [bad])["membership"].charter.d["name"] == "Family", changes


def test_ownership_passes_to_a_member_and_a_former_owners_charter_is_ignored():
    group = Group()
    heir = group.member()
    old = group.owner
    group.charter(owner=heir.id)
    assert of(group)["membership"].owner == heir.id
    group.charter(by=old, name="Mine again")  # after the current one
    group.head = group.records[-2]
    assert of(group)["membership"].charter.d["name"] == "Family"
    group.charter(by=heir, name="Theirs")
    assert of(group)["membership"].charter.d["name"] == "Theirs"


@pytest.mark.parametrize("winner", ["deleted", "owner", "epoch", "time", "id"])
def test_two_charters_after_the_same_one(winner):
    group = Group()
    heir, other = group.member(), group.member()
    first, t = group.head, later()
    base = {**first.d, "version": 2, "prev": first.id, "nonce": None,
            "members": [group.owner.id]}
    raised = {**base, "epoch": 2, "members": [group.owner.id, heir.id, other.id]}
    make = lambda d, at, name: rec(group.owner, group.id, "charter", {**d, "name": name}, at)  # noqa: E731
    if winner == "deleted":
        a, b = make({**base, "deleted": True}, t + 5, "a"), make({**raised, "owner": heir.id}, t, "b")
    elif winner == "owner":
        a, b = make({**base, "owner": heir.id}, t + 5, "a"), make(raised, t, "b")
    elif winner == "epoch":
        a, b = make(raised, t + 5, "a"), make(base, t, "b")
    elif winner == "time":
        a, b = make(base, t, "a"), make(base, t + 5, "b")
    else:
        a, b = sorted((make(base, t, "x"), make(base, t, "y")), key=lambda r: r.id)
    for order in ([a, b], [b, a]):
        assert of(group, order)["membership"].charter.id == a.id


def test_a_deleted_group_has_no_posts_and_is_final():
    group = Group()
    group.share(group.owner, URL)
    deleted = group.charter(deleted=True)
    group.charter(deleted=False, name="Back")
    result = of(group)
    assert result["membership"].deleted and result["membership"].charter.id == deleted.id
    assert result["posts"] == {}


# ── Members ────────────────────────────────────────────────────────────────

def test_joining_needs_a_right_proof_and_a_live_invite():
    group = Group()
    invite = group.invite()
    good, bad, late = key(), key(), key()
    group.join(good, invite)
    group.add(bad, "join", {"key": invite.id, "proof": invite.sign(records.join_text(group.id, good.id))})
    group.join(late, invite, t=later() + 8 * DAY)
    assert members(group) == {group.owner.id, good.id}


def test_cancelled_invites():
    group = Group()
    friend = group.member()
    mine = group.invite(by=friend)
    early, late, other = key(), key(), key()
    group.join(early, mine)
    group.add(other, "cancel", {"key": mine.id})  # neither author nor owner
    group.add(group.owner, "cancel", {"key": mine.id})
    group.join(late, mine)
    assert early.id in members(group) and late.id not in members(group)


def test_members_invite_and_joins_chain_in_any_order():
    group = Group()
    a = group.member()
    b = group.member(by=a)
    c = group.member(by=b)
    stranger = key()
    group.member(by=stranger)
    assert members(group) == {group.owner.id, a.id, b.id, c.id}


def test_invite_from_someone_who_left():
    group = Group()
    friend = group.member()
    invite = group.invite(by=friend)
    before, after = key(), key()
    group.join(before, invite)
    group.add(friend, "leave", {})
    group.join(after, invite)
    assert members(group) == {group.owner.id, before.id}


def test_leaving_and_coming_back():
    group = Group()
    friend = group.member()
    group.add(friend, "leave", {})
    assert friend.id not in members(group)
    group.join(friend, group.invite())
    assert friend.id in members(group)
    group.add(group.owner, "leave", {})  # doesn't apply to the owner
    assert group.owner.id in members(group)


def test_a_directed_invite_is_only_for_that_person():
    group = Group()
    friend, other = key(), key()
    invite = group.invite(to=friend)
    group.add(other, "join", {"key": invite.id, "proof": invite.sign(records.join_text(group.id, other.id))})
    group.add(friend, "join", {"key": invite.id, "proof": None})
    assert members(group) == {group.owner.id, friend.id}


def test_after_a_removal_old_invites_are_over_and_only_the_owner_asks_back():
    group = Group()
    friend, gone = group.member(), group.member()
    old = group.invite()
    base = of(group)["membership"]
    group.charter(remove=[gone], members=sorted(base.members))
    assert members(group) == {group.owner.id, friend.id}

    newcomer = key()
    group.join(newcomer, old)  # an old invite
    open_invite = group.invite(by=friend)
    group.join(gone, open_invite)  # removed: any invite won't do
    directed = group.invite(by=friend, to=gone)
    group.join(gone, directed)
    assert members(group) == {group.owner.id, friend.id}

    second = key()  # a new identity gets in like anyone, but the old key doesn't
    group.join(second, open_invite)
    group.join(gone, group.invite(to=gone))
    assert members(group) == {group.owner.id, friend.id, second.id, gone.id}


def test_someone_who_left_and_was_then_left_out_can_join_again():
    group = Group()
    friend, other = group.member(), group.member()
    group.add(friend, "leave", {})
    group.charter(remove=[other], left=[friend], members=sorted(of(group)["membership"].members | {}))
    group.join(friend, group.invite())
    assert friend.id in members(group)


# ── Whose records count ────────────────────────────────────────────────────

def test_records_count_up_to_the_limit():
    group = Group()
    leaver, gone, stranger = group.member(), group.member(), key()
    group.share(leaver, URL)
    group.share(gone, PAGE)
    group.add(leaver, "leave", {})
    group.share(leaver, "https://example.com/after-leaving")
    group.charter(remove=[gone], left=[leaver], members=sorted(of(group)["membership"].members))
    group.share(gone, "https://example.com/after-removal")
    group.share(stranger, "https://example.com/stranger")
    assert {p["url"] for p in posts(group).values()} == {"https://www.youtube.com/watch?v=dQw4w9WgXcQ", PAGE}


def test_backdated_records():
    """A removed person can sign an old time. Their limit is all that holds it."""
    group = Group()
    gone = group.member()
    before = later()
    group.charter(remove=[gone], members=sorted(of(group)["membership"].members))
    group.share(gone, PAGE, t=before)
    assert len(posts(group)) == 1  # what a host passes on from before counts
    group.share(gone, URL)
    assert len(posts(group)) == 1


def test_invite_host_ask_and_retry_need_a_current_member():
    group = Group()
    server, gone = key(), group.member()
    group.host(gone, server, "https://a.example")
    group.share(group.owner, URL)
    group.add(server, "failed", {"link_id": LINK, "reason": None})
    assert posts(group)[LINK]["status"] == "failed"
    group.add(gone, "leave", {})
    group.add(gone, "retry", {"link_id": LINK})
    assert of(group)["membership"].hosts == []


# ── Hosts ──────────────────────────────────────────────────────────────────

def test_a_server_counts_only_with_its_own_proof():
    group = Group()
    server, thief, friend = key(), key(), group.member()
    group.host(friend, server, "https://a.example", proof=thief.sign(records.host_text(group.id, friend.id)))
    group.host(friend, server, proof=server.sign(records.host_text(group.id, group.owner.id)))
    group.share(group.owner, URL)
    group.summary(server, LINK)
    assert of(group)["membership"].hosts == [] and posts(group)[LINK]["status"] == "waiting"


def test_the_latest_host_record_and_address_count():
    group = Group()
    server = key()
    group.host(group.owner, server, "https://a.example", name="Home")
    assert of(group)["membership"].hosts == [
        {"id": server.id, "name": "Home", "person": group.owner.id, "address": "https://a.example"}]
    group.add(server, "address", {"address": "https://b.example"})
    assert of(group)["membership"].hosts[0]["address"] == "https://b.example"
    group.add(server, "address", {"address": None})
    assert of(group)["membership"].hosts[0]["address"] is None
    group.host(group.owner, server, "https://c.example")
    assert of(group)["membership"].hosts[0]["address"] == "https://c.example"
    group.host(group.owner, server, on=False)
    assert of(group)["membership"].hosts == []


# ── Posts ──────────────────────────────────────────────────────────────────

def test_one_post_per_link_with_its_url_and_title():
    group = Group()
    friend = group.member()
    group.share(group.owner, "https://www.youtube.com/shorts/dQw4w9WgXcQ")
    group.share(friend, URL, "Second")
    group.share(friend, "https://bit.ly/abc", "Short")
    found = posts(group)
    post = found[LINK]
    assert post["url"] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ" and post["content_type"] == "youtube"
    assert post["title"] == "Second" and [s["person"] for s in post["shares"]] == [group.owner.id, friend.id]
    assert found[links.parse("https://bit.ly/abc").link_id]["url"] == "https://bit.ly/abc"


def test_undo_by_the_sharer_or_the_owner():
    group = Group()
    friend, other = group.member(), group.member()
    share = group.share(friend, URL)
    group.undo(other, share)
    assert sharers(group) == [friend.id]
    for who in (friend, group.owner):
        assert state.state(group.id, [*group.records, rec(who, group.id, "undo",
                                                          {"shares": [share.id]})])["posts"] == {}
    # Whatever the times
    group.undo(friend, share, t=share.t - 100)
    assert posts(group) == {}


def test_a_former_owners_undo_holds_only_for_what_they_could_see():
    group = Group()
    heir = group.member()
    old = group.owner
    share = group.share(heir, URL)
    group.undo(old, share)
    group.charter(owner=heir.id)
    assert posts(group) == {}  # done while owner
    again = group.share(heir, PAGE)
    group.undo(old, again)
    assert len(posts(group)) == 1  # not any more


def test_forget():
    group = Group()
    friend = group.member()
    group.profile(friend, "Ravi")
    group.share(friend, URL)
    group.add(friend, "leave", {})
    group.add(friend, "forget", {})  # even after leaving
    result = of(group)
    assert result["posts"] == {} and friend.id not in result["profiles"]
    group.join(friend, group.invite())
    group.share(friend, URL)
    assert sharers(group) == [friend.id]  # what came after stays


def test_which_summary_and_status():
    group = Group()
    friend = group.member()
    mine, theirs = key(), key()
    group.host(group.owner, mine)
    group.host(friend, theirs)
    group.share(friend, URL, "Shared title")
    assert posts(group)[LINK]["status"] == "waiting"
    group.add(mine, "failed", {"link_id": LINK, "reason": "no"})
    assert posts(group)[LINK]["status"] == "failed"
    group.add(friend, "retry", {"link_id": LINK})
    assert posts(group)[LINK]["status"] == "waiting"
    group.summary(mine, LINK, title="Earlier")
    group.summary(theirs, LINK, title=None)
    post = posts(group)[LINK]
    # The sharer's own server is believed first, although it was later
    assert post["analysed_by"] == {"server": theirs.id, "person": friend.id}
    assert post["status"] == "ready" and post["title"] == "Shared title"


# ── The store: the same state in any order ─────────────────────────────────

def history(seed):
    """A random group: joins, removals, leaves, forks, undos, forgets, summaries, hosts."""
    rng = random.Random(seed)
    group = Group()
    people, servers, shares, invites = [group.owner], [], [], []
    links_ = [URL, PAGE, "https://example.com/b", "https://www.instagram.com/p/DRWKk5JiL0h/",
              "https://example.com/c"]
    invites.append(group.invite())

    def owner_key():
        m = state.state(group.id, group.records)["membership"]
        return next(p for p in people if p.id == m.owner), m

    for _ in range(rng.randint(40, 110)):
        owner, m = owner_key()
        who = rng.choice(people)
        action = rng.choices(
            ["join", "invite", "share", "undo", "leave", "remove", "rename", "transfer", "fork",
             "forget", "summary", "failed", "retry", "host", "address", "cancel", "profile", "delete"],
            [12, 6, 22, 9, 4, 4, 3, 2, 3, 2, 9, 4, 3, 7, 3, 2, 3, 0.2])[0]
        if action == "join":
            who = rng.choice(people[1:] + [key()] * 3) if len(people) > 1 else key()
            if who not in people:
                people.append(who)
            group.join(who, rng.choice(invites[-4:]))
        elif action == "invite":
            to = rng.choice(people) if rng.random() < 0.2 else None
            invites.append(group.invite(by=rng.choice([who, owner]), to=to, epoch=m.epoch))
        elif action == "share":
            shares.append(group.share(who, rng.choice(links_), rng.choice([None, "T"])))
        elif action == "undo" and shares:
            share = rng.choice(shares)
            author = next(p for p in people if p.id == share.author)
            group.undo(rng.choice([author, owner, who]), share)
        elif action == "leave":
            group.add(who, "leave", {})
        elif action == "remove" and len(m.members) > 1:
            gone = rng.choice([p for p in people if p.id in m.members and p != owner])
            group.head = m.charter
            group.charter(by=owner, remove=[gone], members=sorted(m.members))
        elif action == "rename":
            group.head = m.charter
            group.charter(by=owner, name=f"Name {rng.randint(0, 99)}")
        elif action == "transfer" and len(m.members) > 1:
            heir = rng.choice([p for p in people if p.id in m.members and p != owner])
            group.head = m.charter
            group.charter(by=owner, owner=heir.id)
        elif action == "fork" and len(m.chain) > 1:
            earlier = rng.choice(m.chain[-3:-1])
            author = next(p for p in people if p.id == earlier.d["owner"])
            group.charter(by=author, prev=earlier, name="Fork")
        elif action == "forget":
            group.add(who, "forget", {})
        elif action == "host":
            server = rng.choice(servers) if servers and rng.random() < 0.6 else key()
            if server not in servers:
                servers.append(server)
            group.host(who, server, rng.choice([None, "https://a.example"]), on=rng.random() < 0.8)
        elif action == "address" and servers:
            group.add(rng.choice(servers), "address", {"address": rng.choice([None, "https://b.example"])})
        elif action in ("summary", "failed") and servers:
            link = links.parse(rng.choice(links_)).link_id
            if action == "summary":
                group.summary(rng.choice(servers), link, title=rng.choice([None, "S"]))
            else:
                group.add(rng.choice(servers), "failed", {"link_id": link, "reason": None})
        elif action == "retry":
            group.add(who, "retry", {"link_id": links.parse(rng.choice(links_)).link_id})
        elif action == "cancel":
            group.add(rng.choice([who, owner]), "cancel", {"key": rng.choice(invites).id})
        elif action == "profile":
            group.profile(who, f"P{rng.randint(0, 9)}")
        elif action == "delete" and rng.random() < 0.3:
            group.head = m.charter
            group.charter(by=owner, deleted=True)
    return group


def comparable(result):
    m = result["membership"]
    return {
        "charter": m.charter.id, "owner": m.owner, "members": m.members, "left": m.left,
        "hosts": m.hosts, "invites": [i.id for i in m.invites],
        "posts": result["posts"], "profiles": result["profiles"],
    }


def from_store(store, gid):
    m = store.membership(gid)
    posts_ = {p["link_id"]: {k: v for k, v in p.items() if k not in ("group_id", "updated")}
              for p, _, _ in store.posts(gid)}
    view = store.view(gid)
    return comparable({"membership": m, "posts": posts_, "profiles": {}}) | {
        "view": view, "profiles": None}


def arrive(tmp_path, name, group, order, rng):
    store = Store(tmp_path / f"{name}.db")
    store.create(group.id)
    start = 0
    while start < len(order):
        size = rng.choice([1, 1, 2, 5, 20, len(order)])
        store.add(order[start:start + size])
        start += size
    return store


@pytest.mark.parametrize("seed", range(60))
def test_any_order_and_any_batches_give_the_same_state(tmp_path, seed):
    group = history(seed)
    expected = state.state(group.id, group.records)
    rng = random.Random(seed + 1000)
    views, undone = [], []
    for attempt in range(4):
        order = list(group.records)
        if attempt == 1:
            order.reverse()
        elif attempt > 1:
            rng.shuffle(order)
        store = arrive(tmp_path, f"{attempt}", group, order, rng)
        found = from_store(store, group.id)
        for field in ("charter", "owner", "members", "left", "hosts", "invites", "posts"):
            assert found[field] == comparable(expected)[field], (field, attempt)
        views.append(found["view"])
        live = {s["id"] for p in expected["posts"].values() for s in p["shares"]}
        assert not live & set(store.undone(group.id))  # nothing shown is reported as undone
    assert all(v == views[0] for v in views)
    profiles = {p: v["name"] for p, v in expected["profiles"].items()}
    assert {p["id"]: p["name"] for p in views[0]["members"]} == {
        p: profiles.get(p, "") for p in expected["membership"].members}


def test_the_histories_reach_what_they_claim():
    reached = set()
    for seed in range(60):
        result = state.state((g := history(seed)).id, g.records)
        m = result["membership"]
        statuses = {p["status"] for p in result["posts"].values()}
        reached |= statuses
        reached |= {name for name, ok in {
            "epoch": m.epoch > 2, "members": len(m.members) > 3, "left": bool(m.left),
            "removed": any(v[1] for v in m.past.values()), "hosts": len(m.hosts) > 1,
            "owner": m.owner != m.chain[0].author, "deleted": m.deleted}.items() if ok}
    assert reached >= {"ready", "waiting", "failed", "epoch", "members", "left", "removed", "hosts", "owner"}


def test_what_is_taken_back_is_dropped_and_stays_out(tmp_path):
    group = Group()
    friend = group.member()
    share, other = group.share(friend, URL), group.share(friend, PAGE)
    profile = group.profile(friend, "Ravi")
    store = arrive(tmp_path, "a", group, group.records, random.Random(1))
    undo = group.undo(friend, share)
    store.add([undo])
    ids = lambda: {r[0] for r in store.db.execute("SELECT id FROM records")}  # noqa: E731
    assert share.id not in ids() and other.id in ids()
    assert store.undone(group.id) == [share.id]
    assert store.add([share])[0]["status"] == "known" and share.id not in ids()

    forget = group.add(friend, "forget", {})
    store.add([forget])
    assert not {other.id, profile.id} & ids()
    assert set(store.undone(group.id)) == {share.id, other.id}
    assert store.posts(group.id) == []


def test_a_deleted_group_keeps_only_what_tells_who_was_in(tmp_path):
    group = Group()
    group.share(group.owner, URL)
    group.profile(group.owner, "Asha")
    group.charter(deleted=True)
    store = arrive(tmp_path, "a", group, group.records, random.Random(1))
    assert {r[0] for r in store.db.execute("SELECT kind FROM records")} == {"charter"}
    late = group.share(group.owner, PAGE)
    assert store.add([late])[0]["code"] == "group_deleted"


def test_records_from_the_future_wait_their_turn(tmp_path, monkeypatch):
    group = Group()
    store = arrive(tmp_path, "a", group, group.records, random.Random(1))
    soon = group.share(group.owner, URL, t=records.now_ms() + 20 * 60_000)
    assert store.add([soon], source="peer")[0]["status"] == "new"
    assert store.posts(group.id) == []
    real = records.now_ms
    monkeypatch.setattr(records, "now_ms", lambda: real() + 15 * 60_000)
    store.apply_pending()
    assert len(store.posts(group.id)) == 1


def test_a_new_share_stays_cheap_in_a_big_group(tmp_path):
    group = Group()
    friend = group.member()
    for n in range(10_000):
        group.share(friend if n % 2 else group.owner, f"https://example.com/{n}")
    store = Store(tmp_path / "big.db")
    store.create(group.id)
    started = time.perf_counter()
    store.add(group.records)
    loaded = time.perf_counter() - started

    more = [group.share(friend, f"https://example.com/more/{n}") for n in range(100)]
    started = time.perf_counter()
    for record in more:
        store.add([record])
    each = (time.perf_counter() - started) / len(more)
    assert len(store.posts(group.id)) == 10_100
    assert each < 0.05, f"{each:.3f}s a share; loading took {loaded:.1f}s"


@pytest.mark.parametrize("host", ["192.168.1.5", "10.0.0.1", "100.64.0.1", "100.127.255.254"])
def test_plain_http_to_a_private_address(host):
    assert records.normalize_origin(f"http://{host}:8820") == f"http://{host}:8820"


@pytest.mark.parametrize("host", ["8.8.8.8", "100.63.255.255", "100.128.0.1", "example.com"])
def test_no_plain_http_to_a_public_address(host):
    with pytest.raises(ValueError):
        records.normalize_origin(f"http://{host}:8820")
