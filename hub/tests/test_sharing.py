"""Sharing, undoing, removing posts, and what deletion takes with it."""

import uuid

from conftest import expect, parallel, picture, upload

from app import ratelimit

URL = "https://example.com/a"
INSTAGRAM = "https://www.instagram.com/reel/DUQD-t2DC1D/"


def who(post):
    return [s["person"]["id"] for s in post["sharers"]]


def counter(hub, group):
    return hub.sql("SELECT change_seq FROM groups WHERE id = :g", g=group)[0][0]


def count(hub, table):
    return hub.sql(f"SELECT count(*) FROM {table}")[0][0]


def test_sharing_to_two_groups(hub):
    person = hub.user()
    one, two = hub.group(person), hub.group(person)
    reply = hub.share(person, one, two, url=f"look  {INSTAGRAM} wow", title=" A\nreel ")
    assert reply["skipped"] == [] and [p["group_id"] for p in reply["posts"]] == [one, two]
    post = reply["posts"][0]
    assert {k: post[k] for k in ("link_id", "url", "title", "content_type", "status")} == {
        "link_id": "DUQD-t2DC1D",
        "url": INSTAGRAM,
        "title": "A reel",
        "content_type": "instagram",
        "status": "waiting",
    }
    assert who(post) == [person.id] and post["tags"] == [] and post["summary"] is None
    assert post["thumbnail_url"] is None and post["analysed_by"] is None
    assert count(hub, "jobs") == 2


def test_bad_shares(hub):
    person = hub.user()
    group = hub.group(person)

    def put(body, share_id=None):
        return person.put(f"/shares/{share_id or uuid.uuid4()}", json=body)

    for url in ("http://192.168.1.1/", "not a link", "ftp://example.com/x"):
        expect(put({"url": url, "group_ids": [group]}), 422, "link_not_allowed")
    for body in (
        {"url": URL, "group_ids": []},
        {"url": URL, "group_ids": [group, str(uuid.uuid4()), str(uuid.uuid4())]},
        {"url": URL, "group_ids": ["x"]},
        {"url": URL},
        {"group_ids": [group]},
    ):
        expect(put(body), 422, "invalid")
    expect(put({"url": URL, "group_ids": [group]}, "nonsense"), 422, "invalid")
    expect(person.delete("/shares/nonsense"), 204)
    assert count(hub, "shares") == 0 and count(hub, "posts") == 0
    long = hub.share(person, group, group, title="t" * 1000)
    assert len(long["posts"]) == 1 and long["posts"][0]["title"] == "t" * 300


def test_the_same_share_again_changes_nothing(hub):
    owner, person = hub.user(), hub.user()
    mine = hub.group(person)
    later = hub.group(owner)
    share_id = str(uuid.uuid4())
    first = hub.share(person, mine, later, share_id=share_id)
    assert first["skipped"] == [later] and len(first["posts"]) == 1
    before = counter(hub, mine)

    # Joining in between doesn't send it to the group that was skipped.
    hub.add(later, person)
    assert hub.share(person, mine, later, share_id=share_id) == first
    # Another body under the same ID is ignored.
    again = hub.share(person, mine, later, share_id=share_id, url="https://example.com/b")
    assert again == first
    assert counter(hub, mine) == before and counter(hub, later) == 0

    # Leaving in between: that group's post is no longer shown.
    hub.add(mine, owner)
    expect(person.post(f"/groups/{mine}/owner", {"user_id": owner.id}), 200)
    expect(person.delete(f"/groups/{mine}/members/{person.id}"), 204)
    assert hub.share(person, mine, later, share_id=share_id) == {"posts": [], "skipped": [mine, later]}
    assert count(hub, "posts") == 1


def test_a_share_with_only_skipped_groups_is_done(hub):
    owner, person = hub.user(), hub.user()
    group = hub.group(owner)
    unknown = str(uuid.uuid4())
    share_id = str(uuid.uuid4())
    for _ in range(2):
        reply = hub.share(person, group, unknown, share_id=share_id)
        assert reply == {"posts": [], "skipped": [group, unknown]}
    expect(person.delete(f"/shares/{share_id}"), 204)


def test_the_same_share_twice_at_once(hub):
    person = hub.user()
    group, other = hub.group(person), hub.group(person)
    for n in range(8):
        share_id = str(uuid.uuid4())
        body = {"url": f"https://example.com/{n}", "group_ids": [group, other]}
        replies = parallel(*[lambda: person.put(f"/shares/{share_id}", json=body)] * 3)
        assert [r.status_code for r in replies] == [200, 200, 200], replies[0].text
        assert replies[0].json() == replies[1].json() == replies[2].json()
    assert [count(hub, t) for t in ("posts", "post_sharers", "jobs", "shares")] == [16, 16, 16, 8]


def test_two_people_share_one_link_at_once(hub):
    one, two = hub.user(), hub.user()
    a, b = hub.group(one, two), hub.group(two, one)
    for n in range(8):
        url = f"https://example.com/{n}"
        # Opposite group order, which would deadlock if locks followed the request.
        parallel(lambda: hub.share(one, a, b, url=url), lambda: hub.share(two, b, a, url=url))
    posts = hub.posts(one)
    assert len(posts) == 16 and all(sorted(who(p)) == sorted([one.id, two.id]) for p in posts)
    assert count(hub, "jobs") == 16


def test_share_ids_belong_to_their_maker(hub):
    one, two = hub.user(), hub.user()
    a, b = hub.group(one), hub.group(two)
    share_id = str(uuid.uuid4())
    hub.share(one, a, share_id=share_id, url="https://example.com/secret")
    reply = hub.share(two, b, share_id=share_id, url="https://example.com/own")
    assert [p["url"] for p in reply["posts"]] == ["https://example.com/own"]
    third = hub.user()
    expect(third.delete(f"/shares/{share_id}"), 204)
    expect(two.delete(f"/shares/{share_id}"), 204)
    assert [p["url"] for p in hub.posts(one)] == ["https://example.com/secret"]
    assert hub.posts(two) == []


def test_undo_before_the_share(hub):
    person = hub.user()
    group = hub.group(person)
    share_id = str(uuid.uuid4())
    expect(person.delete(f"/shares/{share_id}"), 204)
    expect(person.delete(f"/shares/{share_id}"), 204)
    assert hub.share(person, group, share_id=share_id) == {"posts": [], "skipped": []}
    assert count(hub, "posts") == 0 and counter(hub, group) == 0


def test_undo_racing_its_share(hub):
    person = hub.user()
    group = hub.group(person)
    for n in range(20):
        share_id = str(uuid.uuid4())
        body = {"url": f"https://example.com/{n}", "group_ids": [group]}
        put, undo = parallel(
            lambda: person.put(f"/shares/{share_id}", json=body),
            lambda: person.delete(f"/shares/{share_id}"),
        )
        assert (put.status_code, undo.status_code) == (200, 204), put.text
    assert [count(hub, t) for t in ("posts", "post_sharers", "jobs", "share_targets")] == [0, 0, 0, 0]
    assert hub.sql("SELECT count(*) FROM shares WHERE url IS NOT NULL") == [(0,)]


def test_undo_keeps_the_post_for_the_others(hub):
    one, two = hub.user(), hub.user()
    group = hub.group(one, two)
    worker = hub.worker(one)
    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    hub.share(one, group, share_id=first, title="Mine")
    expect(worker.result(worker.job()), 204)
    post = hub.share(two, group, share_id=second)["posts"][0]
    assert who(post) == [one.id, two.id] and post["status"] == "ready"
    cursors = hub.changes(one)["cursors"]

    expect(one.delete(f"/shares/{first}"), 204)
    changed = hub.changes(one, cursors)
    assert [who(p) for p in changed["posts"]] == [[two.id]] and changed["deleted"] == []
    assert changed["posts"][0]["summary"] == "A summary"
    assert hub.share(one, group, share_id=first) == {"posts": [], "skipped": []}

    expect(two.delete(f"/shares/{second}"), 204)
    gone = hub.changes(one, changed["cursors"])
    assert gone["posts"] == [] and gone["deleted"] == [{"group_id": group, "post_id": post["id"]}]


def test_undoing_one_of_two_shares_of_a_link(hub):
    person = hub.user()
    group = hub.group(person)
    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    hub.share(person, group, share_id=first)
    before = counter(hub, group)
    hub.share(person, group, share_id=second)
    assert counter(hub, group) == before and count(hub, "post_sharers") == 1
    expect(person.delete(f"/shares/{second}"), 204)
    assert count(hub, "posts") == 1 and counter(hub, group) == before
    expect(person.delete(f"/shares/{first}"), 204)
    assert count(hub, "posts") == 0


def test_removing_posts(hub):
    owner, one, two = hub.user(), hub.user(), hub.user()
    group = hub.group(owner, one, two)
    share_id = str(uuid.uuid4())
    post = hub.share(one, group, share_id=share_id)["posts"][0]["id"]
    hub.share(two, group)
    expect(one.delete(f"/posts/{post}"), 204)
    assert [who(p) for p in hub.posts(owner)] == [[two.id]]
    expect(one.delete(f"/posts/{post}"), 403, "forbidden")  # no longer a sharer
    assert hub.share(one, group, share_id=share_id) == {"posts": [], "skipped": []}
    # Shared again, then the old share undone: the new one stays.
    hub.share(one, group)
    expect(one.delete(f"/shares/{share_id}"), 204)
    assert sorted(who(hub.posts(owner)[0])) == sorted([one.id, two.id])
    expect(owner.delete(f"/posts/{post}"), 204)
    assert hub.posts(owner) == [] and count(hub, "jobs") == 0


def test_sharers_who_leave_stay_named(hub):
    owner, leaver, removed = hub.user(), hub.user(name="Lee"), hub.user()
    group = hub.group(owner, leaver, removed)
    share_id = str(uuid.uuid4())
    hub.share(leaver, group, share_id=share_id)
    hub.share(removed, group)
    expect(leaver.delete(f"/groups/{group}/members/{leaver.id}"), 204)
    expect(owner.delete(f"/groups/{group}/members/{removed.id}"), 204)
    expect(owner.put(f"/blocks/{leaver.id}"), 204)  # blocks hide nothing in a group
    post = hub.posts(owner)[0]
    assert who(post) == [leaver.id, removed.id] and post["sharers"][0]["person"]["name"] == "Lee"
    assert hub.changes(leaver) == {
        "groups": [], "reset": [], "posts": [], "deleted": [], "cursors": {}, "more": False,
        "incoming_requests": 0,
    }
    # Their own share can still be taken back.
    expect(leaver.delete(f"/shares/{share_id}"), 204)
    assert who(hub.posts(owner)[0]) == [removed.id]


def test_share_limit(hub, monkeypatch):
    person = hub.user()
    group = hub.group(person)
    monkeypatch.setitem(ratelimit.LIMITS, "share", (2, 3600))
    hub.share(person, group)
    expect(person.delete(f"/shares/{uuid.uuid4()}"), 204)
    body = {"url": URL, "group_ids": [group]}
    reply = person.put(f"/shares/{uuid.uuid4()}", json=body)
    expect(reply, 429, "slow_down")
    assert int(reply.headers["retry-after"]) > 0
    expect(person.delete(f"/shares/{uuid.uuid4()}"), 429, "slow_down")


def test_export_lists_shares_and_servers_without_keys(hub):
    person = hub.user()
    group = hub.group(person)
    worker = hub.worker(person, "Attic")
    sent, undone = str(uuid.uuid4()), str(uuid.uuid4())
    hub.share(person, group, share_id=sent, title="Hi")
    hub.share(person, group, share_id=undone, url="https://example.com/gone")
    expect(person.delete(f"/shares/{undone}"), 204)
    reply = person.get("/me/export")
    export = expect(reply, 200)
    assert worker.key not in reply.text and "key" not in export["servers"][0]
    assert [(s["id"], s["name"]) for s in export["servers"]] == [(worker.id, "Attic")]
    first, second = export["shares"]
    assert (first["share_id"], first["url"], first["title"], first["group_ids"]) == (sent, URL, "Hi", [group])
    assert first["undone_at"] is None
    assert (second["share_id"], second["url"], second["group_ids"]) == (undone, None, [])
    assert second["undone_at"]
    assert "gone" not in reply.text


def ready(hub, owner, group, url):
    """A post with a thumbnail, shared by `owner`."""
    worker = hub.worker(owner)
    hub.share(owner, group, url=url)
    expect(worker.result(worker.job(), thumbnail=picture()), 204)
    expect(owner.delete(f"/servers/{worker.id}"), 204)


def files(hub):
    return {p.name for p in hub.settings.image_dir.iterdir()}


def test_deleting_a_group_takes_its_posts_along(hub):
    owner, member = hub.user(), hub.user()
    group, kept = hub.group(owner, member), hub.group(owner, member)
    expect(owner.put(f"/groups/{group}/photo", files=upload(picture())), 200)
    before = files(hub)
    ready(hub, member, group, URL)
    alone, both = str(uuid.uuid4()), str(uuid.uuid4())
    hub.share(member, group, share_id=alone, url="https://example.com/b")
    hub.share(member, group, kept, share_id=both, url="https://example.com/c")
    expect(owner.delete(f"/groups/{group}"), 204)
    assert not files(hub) & before and len(files(hub) - before) == 0
    assert [count(hub, t) for t in ("posts", "jobs", "share_targets", "deleted_posts")] == [1, 1, 1, 0]
    assert hub.sql("SELECT count(*) FROM shares WHERE url IS NOT NULL") == [(1,)]
    assert hub.share(member, group, share_id=alone) == {"posts": [], "skipped": [group]}
    again = hub.share(member, group, kept, share_id=both)
    assert again["skipped"] == [group] and [p["group_id"] for p in again["posts"]] == [kept]


def test_deleting_an_account(hub):
    gone, friend, third = hub.user(), hub.user(), hub.user()
    solo = hub.group(gone)
    ready(hub, gone, solo, "https://example.com/solo")
    shared = hub.group(friend, gone, third)
    left = hub.group(friend, gone)
    ready(hub, gone, shared, "https://example.com/only-mine")
    ready(hub, gone, left, "https://example.com/left")
    expect(gone.delete(f"/groups/{left}/members/{gone.id}"), 204)
    hub.share(gone, shared, url="https://example.com/both")
    hub.share(third, shared, url="https://example.com/both")
    worker = hub.worker(gone)
    job = worker.job()  # in the middle of a job
    cursors = hub.changes(friend)["cursors"]
    thumbnails = files(hub)
    assert len(thumbnails) == 3

    expect(gone.delete("/me", json={"confirm": "DELETE"}), 204)

    assert files(hub) == set()
    after = hub.changes(friend, cursors)
    assert [(p["url"], who(p)) for p in after["posts"]] == [("https://example.com/both", [third.id])]
    assert sorted(d["group_id"] for d in after["deleted"]) == sorted([shared, left])
    assert [count(hub, t) for t in ("posts", "jobs", "shares", "servers", "share_targets")] == [1, 1, 1, 0, 1]
    expect(worker.renew(job), 401, "unauthorized")


def test_deleting_an_account_while_others_share(hub):
    owner, gone = hub.user(), hub.user()
    group = hub.group(owner, gone)
    hub.share(gone, group)
    replies = parallel(
        lambda: gone.delete("/me", json={"confirm": "DELETE"}),
        lambda: owner.put(f"/shares/{uuid.uuid4()}", json={"url": URL, "group_ids": [group]}),
    )
    assert [r.status_code for r in replies] == [204, 200], replies[1].text
    assert [who(p) for p in hub.posts(owner)] == [[owner.id]]
