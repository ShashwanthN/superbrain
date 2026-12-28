"""POST /changes: cursors, paging and never missing anything."""

import threading
import uuid

from conftest import expect, parallel
from sqlalchemy import text

from app.routers import changes as route


class Phone:
    """Keeps what a phone would keep."""

    def __init__(self, hub, actor):
        self.hub, self.actor = hub, actor
        self.cursors, self.posts = {}, {}

    def sync(self) -> list[dict]:
        replies = []
        while True:
            reply = self.hub.changes(self.actor, self.cursors)
            replies.append(reply)
            for gone in reply["deleted"]:
                self.posts.pop(gone["post_id"], None)
            for post in reply["posts"]:
                self.posts[post["id"]] = post
            self.cursors = reply["cursors"]
            here = {g["id"] for g in reply["groups"]}
            self.posts = {k: p for k, p in self.posts.items() if p["group_id"] in here}
            if not reply["more"]:
                return replies

    def urls(self):
        return sorted(p["url"] for p in self.posts.values())


def url(n):
    return f"https://example.com/{n}"


def test_only_what_is_new(hub):
    owner, member = hub.user(), hub.user()
    group = hub.group(owner, member)
    empty = hub.changes(member)
    assert empty["cursors"] == {group: 0} and empty["posts"] == [] and not empty["more"]
    assert empty["reset"] == []
    assert [(g["id"], g["role"], g["member_count"]) for g in empty["groups"]] == [(group, "member", 2)]

    hub.share(owner, group, url=url(1))
    first = hub.changes(member, {group: 0})
    assert [p["url"] for p in first["posts"]] == [url(1)] and first["deleted"] == []
    assert hub.changes(member, first["cursors"])["posts"] == []
    hub.share(owner, group, url=url(2))
    assert [p["url"] for p in hub.changes(member, first["cursors"])["posts"]] == [url(2)]


def test_cursors_the_hub_does_not_know(hub):
    person = hub.user()
    group = hub.group(person)
    hub.share(person, group)
    current = hub.changes(person)["cursors"][group]
    for cursor in (current + 1, 10**30, -5):
        reply = hub.changes(person, {group: cursor, str(uuid.uuid4()): 3, "nonsense": 1})
        assert len(reply["posts"]) == 1 and reply["cursors"] == {group: current}
        assert reply["reset"] == [group]
    expect(person.post("/changes", {"cursors": {group: "x"}}), 422, "invalid")
    assert len(expect(person.post("/changes", {}), 200)["posts"]) == 1


def test_after_a_restore_new_posts_still_arrive(hub):
    person = hub.user()
    group = hub.group(person)
    hub.share(person, group, url=url(1))
    phone = Phone(hub, person)
    phone.sync()
    # The database goes back to before the post.
    hub.sql("DELETE FROM posts")
    hub.sql("UPDATE groups SET change_seq = 0")
    hub.share(person, group, url=url(2))
    assert url(2) in [p["url"] for p in hub.changes(person, phone.cursors)["posts"]]


def test_paging_across_groups(hub, monkeypatch):
    monkeypatch.setattr(route, "PAGE", 3)
    person = hub.user()
    one, two = hub.group(person), hub.group(person)
    for n in range(5):
        hub.share(person, one, url=url(f"a{n}"))
        hub.share(person, two, url=url(f"b{n}"))
    phone = Phone(hub, person)
    replies = phone.sync()
    assert [len(r["posts"]) for r in replies] == [3, 3, 3, 1]
    assert [r["more"] for r in replies] == [True, True, True, False]
    assert len(phone.posts) == 10

    # Changes and removals are paged together.
    mine = sorted(phone.posts.values(), key=lambda p: p["url"])
    for post in mine[:4]:
        expect(person.delete(f"/posts/{post['id']}"), 204)
    for n in range(5, 9):
        hub.share(person, one, url=url(f"a{n}"))
    replies = phone.sync()
    assert all(len(r["posts"]) + len(r["deleted"]) <= 3 for r in replies)
    assert phone.urls() == sorted(
        [url(f"a{n}") for n in (4, 5, 6, 7, 8)] + [url(f"b{n}") for n in range(5)]
    )


def test_a_full_page_that_is_exactly_the_end(hub, monkeypatch):
    monkeypatch.setattr(route, "PAGE", 2)
    person = hub.user()
    one, two = hub.group(person), hub.group(person)
    hub.share(person, one, url=url(1))
    hub.share(person, one, url=url(2))
    assert not hub.changes(person)["more"]
    hub.share(person, two, url=url(3))
    first = hub.changes(person)
    assert first["more"] and first["cursors"][two] == 0


def test_nothing_is_missed_while_others_write(hub, monkeypatch):
    monkeypatch.setattr(route, "PAGE", 4)
    reader, first, second = hub.user(), hub.user(), hub.user()
    one, two = hub.group(reader, first, second), hub.group(reader, first, second)
    phone = Phone(hub, reader)
    done = threading.Event()

    def write(actor, name):
        sent = []
        for n in range(20):
            share_id = str(uuid.uuid4())
            # Every third link is one the other writer shares too.
            link = url(n) if n % 3 == 0 else url(f"{name}{n}")
            hub.share(actor, one, two, url=link, share_id=share_id)
            sent.append(share_id)
            if n % 4 == 3:
                expect(actor.delete(f"/shares/{sent[-2]}"), 204)

    def read():
        while not done.is_set():
            phone.sync()

    watcher = threading.Thread(target=read)
    watcher.start()
    try:
        parallel(lambda: write(first, "x"), lambda: write(second, "y"))
    finally:
        done.set()
        watcher.join(30)
    phone.sync()
    everything = Phone(hub, reader)
    everything.sync()
    assert everything.posts and phone.posts == everything.posts


def test_a_share_that_lands_while_changes_are_read(hub, monkeypatch):
    person = hub.user()
    group = hub.group(person)
    hub.share(person, group, url=url(1))
    first = hub.changes(person)
    hub.share(person, group, url=url(2))
    real = route._after

    def share_first(*args):
        # Commits after the counter was read and before the posts are.
        monkeypatch.setattr(route, "_after", real)
        hub.share(person, group, url=url(3))
        return real(*args)

    monkeypatch.setattr(route, "_after", share_first)
    during = hub.changes(person, first["cursors"])
    assert [p["url"] for p in during["posts"]] == [url(2)]  # one snapshot
    assert [p["url"] for p in hub.changes(person, during["cursors"])["posts"]] == [url(3)]


def test_every_change_counts_from_the_one_before(hub):
    """Each takes the group's lock before reading the counter, so none is lost."""
    owner, member = hub.user(), hub.user()
    group = hub.group(owner, member)
    worker = hub.worker(owner)

    def shared():
        link = url(uuid.uuid4().hex)
        return hub.share(owner, group, url=link)["posts"][0]["id"], link

    def claimed():
        shared()
        return worker.job()

    def new_share():
        return lambda: hub.share(owner, group, url=url("new"))

    def second_sharer():
        link = shared()[1]
        return lambda: hub.share(member, group, url=link)

    def undo():
        share_id = str(uuid.uuid4())
        hub.share(owner, group, url=url("undone"), share_id=share_id)
        return lambda: expect(owner.delete(f"/shares/{share_id}"), 204)

    def removal():
        post = shared()[0]
        return lambda: expect(owner.delete(f"/posts/{post}"), 204)

    def result():
        job = claimed()
        return lambda: expect(worker.result(job), 204)

    def failure():
        job = claimed()
        return lambda: expect(worker.fail(job, retry=False), 204)

    def retry():
        post = hub.sql("SELECT id FROM posts WHERE status = 'failed'")[0][0]
        return lambda: expect(owner.post(f"/posts/{post}/retry"), 200)

    def account():
        hub.share(member, group, url=url("theirs"))
        return lambda: expect(member.delete("/me", json={"confirm": "DELETE"}), 204)

    far = 10**15  # beyond the clock, which the counter otherwise follows
    for change in (new_share, second_sharer, undo, removal, result, failure, retry, account):
        hub.sql("DELETE FROM jobs")  # so each claim takes the job just made
        act = change()
        with hub.app.state.engine.connect() as connection:
            connection.execute(text("SELECT 1 FROM groups FOR NO KEY UPDATE"))
            thread = threading.Thread(target=act)
            thread.start()
            thread.join(0.15)
            assert thread.is_alive(), f"{change.__name__} did not wait"
            far += 1000
            connection.execute(text("UPDATE groups SET change_seq = :far"), {"far": far})
            connection.commit()
        thread.join(10)
        counted = hub.sql("SELECT change_seq FROM groups")[0][0]
        assert counted > far, f"{change.__name__} counted from before the lock"


def test_rejoining_starts_from_the_beginning(hub):
    owner, member = hub.user(), hub.user()
    group = hub.group(owner, member)
    hub.share(owner, group, url=url(1))
    phone = Phone(hub, member)
    phone.sync()
    expect(member.delete(f"/groups/{group}/members/{member.id}"), 204)
    phone.sync()
    assert phone.posts == {} and phone.cursors == {}
    hub.share(owner, group, url=url(2))
    hub.add(group, member)
    phone.sync()
    assert phone.urls() == [url(1), url(2)]


def test_incoming_requests_are_counted(hub):
    owner, person = hub.user(), hub.user("sam", public=True)
    group = hub.group(owner)
    assert hub.changes(person)["incoming_requests"] == 0
    expect(owner.post(f"/groups/{group}/requests", {"user_id": person.id}), 201)
    assert hub.changes(person)["incoming_requests"] == 1
    assert hub.changes(owner)["incoming_requests"] == 0
