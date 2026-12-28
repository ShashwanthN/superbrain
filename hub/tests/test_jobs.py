"""Linked servers and the jobs they take."""

import ast
import re
import threading
import time
import uuid
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from conftest import Actor, Server, expect, make_settings, parallel, picture

from app import links, ratelimit, security
from app.routers import servers as route

SHORT = "https://bit.ly/abc"
INSTAGRAM = "https://www.instagram.com/reel/DUQD-t2DC1D/"
VIDEO = "YT_dQw4w9WgXcW"
VIDEO_URL = "https://youtu.be/dQw4w9WgXcW"


@pytest.fixture
def clock(monkeypatch):
    """Move the clock that leases go by."""
    real = security.now
    offset = [timedelta()]
    monkeypatch.setattr(security, "now", lambda: real() + offset[0])

    def forward(**amount):
        offset[0] += timedelta(**amount)

    return forward


@pytest.fixture
def quick_poll(monkeypatch):
    monkeypatch.setattr(route, "POLL", 0.02)


def setup(hub, url=INSTAGRAM):
    """A group of one, a linked server and one shared link."""
    person = hub.user()
    group = hub.group(person)
    worker = hub.worker(person)
    post = hub.share(person, group, url=url)["posts"][0]
    return person, group, worker, post


def only_post(hub, person):
    posts = hub.posts(person)
    assert len(posts) == 1, posts
    return posts[0]


def thumbnails(hub):
    return {p.name for p in hub.settings.image_dir.iterdir()}


def test_linking_and_unlinking(hub):
    person = hub.user()
    worker = hub.worker(person, "  Attic ")
    assert worker.key.startswith("sbs_")
    listed = expect(person.get("/servers"), 200)["servers"]
    assert listed == [{"id": worker.id, "name": "Attic", "last_seen": None}]
    expect(worker.claim(), 204)
    assert expect(person.get("/servers"), 200)["servers"][0]["last_seen"].endswith("Z")
    for _ in range(9):
        hub.worker(person)
    expect(person.post("/servers", {"name": "One more"}), 409, "too_many_servers")
    expect(person.post("/servers", {"name": " "}), 422, "invalid")
    expect(person.delete(f"/servers/{worker.id}"), 204)
    expect(person.delete(f"/servers/{worker.id}"), 404, "not_found")
    expect(worker.claim(), 401, "unauthorized")


def test_a_job_from_claim_to_result(hub):
    person, group, worker, shared = setup(hub)
    job = worker.job()
    assert (job["url"], job["link_id"], job["attempt"]) == (INSTAGRAM, "DUQD-t2DC1D", 1)
    assert job["lease_until"].endswith("Z")
    expect(worker.claim(), 204)
    assert expect(worker.renew(job), 200)["lease_until"] >= job["lease_until"]
    cursors = hub.changes(person)["cursors"]
    expect(worker.result(job, thumbnail=picture(size=(2000, 1000))), 204)
    post = hub.changes(person, cursors)["posts"][0]
    assert post["id"] == shared["id"] and post["status"] == "ready"
    assert (post["title"], post["summary"], post["tags"], post["category"]) == (
        "A title", "A summary", ["one"], "cooking",
    )
    assert post["analysed_by"] == "Home server"
    path = post["thumbnail_url"].removeprefix("https://hub.test")
    assert hub.client.get(path).headers["content-type"] == "image/webp"
    for reply in (worker.result(job), worker.renew(job), worker.fail(job)):
        expect(reply, 409, "lease_lost")
    expect(person.delete(f"/posts/{post['id']}"), 204)
    assert thumbnails(hub) == set()


def test_only_the_sharers_servers_get_the_job(hub):
    owner, sharer = hub.user(), hub.user()
    group = hub.group(owner, sharer)
    theirs, mine = hub.worker(owner), hub.worker(sharer)
    hub.share(sharer, group)
    expect(theirs.claim(), 204)
    job = mine.job()
    for reply in (theirs.result(job), theirs.renew(job), theirs.fail(job)):
        expect(reply, 409, "lease_lost")
    for job_id in (str(uuid.uuid4()), "nonsense"):
        expect(mine.renew({"id": job_id}), 409, "lease_lost")
    # A second sharer brings their server in once the job is free.
    hub.share(owner, group)
    expect(theirs.claim(), 204)
    expect(mine.fail(job), 204)
    assert theirs.job()["attempt"] == 2


def test_leaving_ends_the_servers_work(hub):
    owner, sharer = hub.user(), hub.user()
    group = hub.group(owner, sharer)
    mine = hub.worker(sharer)
    hub.share(sharer, group)
    job = mine.job()
    expect(sharer.delete(f"/groups/{group}/members/{sharer.id}"), 204)
    for reply in (mine.result(job), mine.renew(job)):
        expect(reply, 409, "lease_lost")
    expect(mine.claim(), 204)
    assert hub.sql("SELECT server_id, attempts FROM jobs") == [(None, 0)]
    assert only_post(hub, owner)["status"] == "waiting"
    hub.add(group, sharer)
    assert mine.job()["attempt"] == 1


def test_undo_while_the_job_runs(hub):
    one, two = hub.user(), hub.user()
    group = hub.group(one, two)
    first, second = hub.worker(one), hub.worker(two)
    share_id = str(uuid.uuid4())
    hub.share(one, group, share_id=share_id)
    job = first.job()
    hub.share(two, group)
    expect(one.delete(f"/shares/{share_id}"), 204)
    expect(first.result(job, thumbnail=picture()), 409, "lease_lost")
    assert thumbnails(hub) == set()
    again = second.job()  # free at once, and the try wasn't counted
    assert (again["id"], again["attempt"]) == (job["id"], 1)


def test_a_result_racing_an_undo(hub):
    person = hub.user()
    group = hub.group(person)
    worker = hub.worker(person)
    outcomes = set()
    for n in range(12):
        share_id = str(uuid.uuid4())
        hub.share(person, group, url=f"https://example.com/{n}", share_id=share_id)
        job = worker.job()
        result, undo = parallel(
            lambda: worker.result(job, thumbnail=picture()),
            lambda: person.delete(f"/shares/{share_id}"),
        )
        assert undo.status_code == 204 and result.status_code in (204, 409), result.text
        outcomes.add(result.status_code)
    assert hub.sql("SELECT count(*) FROM posts") == [(0,)]
    assert hub.sql("SELECT count(*) FROM jobs") == [(0,)]
    assert thumbnails(hub) == set()


def test_servers_claiming_at_once(hub):
    person = hub.user()
    group = hub.group(person)
    workers = [hub.worker(person) for _ in range(6)]
    for n in range(10):
        hub.share(person, group, url=f"https://example.com/{n}")
    taken = []
    for _ in range(2):
        replies = parallel(*[w.claim for w in workers])
        assert all(r.status_code in (200, 204) for r in replies), [r.text for r in replies]
        taken += [r.json() for r in replies if r.status_code == 200]
    while (reply := workers[0].claim()).status_code == 200:
        taken.append(reply.json())
    assert len(taken) == 10 == len({job["id"] for job in taken})
    assert {job["attempt"] for job in taken} == {1}


def test_a_lease_runs_out(hub, clock):
    person, group, worker, _ = setup(hub)
    second = hub.worker(person)
    job = worker.job()
    clock(minutes=14)
    expect(second.claim(), 204)
    expect(worker.renew(job), 200)
    clock(minutes=14)
    expect(second.claim(), 204)
    clock(minutes=2)
    expect(worker.result(job), 409, "lease_lost")
    expect(worker.renew(job), 409, "lease_lost")
    assert second.job()["attempt"] == 2


@pytest.mark.parametrize("noticed_by", ["changes", "claim", "retry"])
def test_the_third_lease_running_out_fails_the_post(hub, clock, noticed_by):
    person, group, worker, post = setup(hub)
    for attempt in (1, 2, 3):
        job = worker.job()
        assert job["attempt"] == attempt
        clock(minutes=16)
    cursors = {group: hub.sql("SELECT change_seq FROM groups")[0][0]}
    if noticed_by == "claim":
        expect(worker.claim(), 204)
        assert hub.sql("SELECT status FROM posts") == [("failed",)]
    if noticed_by == "retry":
        retried = expect(person.post(f"/posts/{post['id']}/retry"), 200)
        assert retried["status"] == "waiting"
        assert worker.job()["attempt"] == 1
        return
    changed = hub.changes(person, cursors)["posts"]
    assert [p["status"] for p in changed] == ["failed"]
    assert hub.sql("SELECT count(*) FROM jobs") == [(0,)]


def test_failing_and_retrying(hub, clock):
    person, group, worker, post = setup(hub)
    job = worker.job()
    expect(worker.fail(job, retry_after=10**9), 204)
    clock(hours=23)
    expect(worker.claim(), 204)
    clock(hours=2)  # a day at most
    job = worker.job()
    assert job["attempt"] == 2
    expect(worker.fail(job), 204)
    job = worker.job()
    expect(worker.fail(job), 204)  # the third try
    assert only_post(hub, person)["status"] == "failed"
    expect(worker.claim(), 204)

    cursors = hub.changes(person)["cursors"]
    assert expect(person.post(f"/posts/{post['id']}/retry"), 200)["status"] == "waiting"
    assert [p["status"] for p in hub.changes(person, cursors)["posts"]] == ["waiting"]
    job = worker.job()
    assert job["attempt"] == 1
    expect(worker.fail(job, retry=False), 204)
    assert only_post(hub, person)["status"] == "failed"
    expect(worker.post(f"/jobs/{job['id']}/fail", json={"retry": True}), 422, "invalid")


def test_results_are_checked_and_cut(hub):
    person, group, worker, _ = setup(hub)
    job = worker.job()
    for fields in (
        {"link_id": "no spaces allowed"},
        {"link_id": VIDEO, "content_type": "youtube"},  # it was already an Instagram ID
        {"content_type": "video"},
        {"title": 5},
        {"tags": "one"},
    ):
        expect(worker.result(job, thumbnail=picture(), **fields), 422, "invalid")
    expect(worker.result(job, thumbnail=b"not a picture"), 422, "invalid")
    expect(worker.post(f"/jobs/{job['id']}/result", files={"result": (None, "{")}), 422, "invalid")
    expect(worker.post(f"/jobs/{job['id']}/result", files={"other": (None, "x")}), 422, "invalid")
    assert thumbnails(hub) == set()

    reply = worker.result(
        job,
        title="t" * 400,
        summary="é" * 30_000 + "\x00",
        tags=["x" * 70, " ", "a", "a"] + [str(n) for n in range(40)],
        category="c" * 70,
        content_type="webpage",  # wrong: the link_id decides
    )
    expect(reply, 204)
    post = only_post(hub, person)
    assert post["content_type"] == "instagram"
    assert (len(post["title"]), len(post["summary"]), len(post["category"])) == (300, 20_000, 60)
    assert len(post["tags"]) == 30 and post["tags"][:3] == ["x" * 60, "a", "0"]


def test_a_server_cannot_give_its_page_the_id_of_another(hub):
    person, group, worker, _ = setup(hub, SHORT)
    page = links.parse("https://example.com/page")
    job = worker.job()
    expect(worker.result(job, link_id=page.link_id), 422, "link_not_allowed")
    for url in ("https://evil.example/", VIDEO_URL):
        expect(worker.result(job, link_id=page.link_id, url=url), 422, "invalid")
    expect(worker.result(job, link_id=page.link_id, url="http://10.0.0.1/"), 422, "link_not_allowed")
    assert only_post(hub, person)["status"] == "waiting"

    expect(worker.result(job, link_id=page.link_id, url=page.url), 204)
    post = only_post(hub, person)
    assert (post["link_id"], post["url"]) == (page.link_id, page.url)


def test_a_server_cannot_move_a_link(hub):
    """Only a short link leads elsewhere, and not once someone else shared it too."""
    owner, other = hub.user(), hub.user()
    group = hub.group(owner, other)
    worker = hub.worker(other)
    evil = links.parse("https://evil.example/login")
    page = "https://bank.example/page"
    hub.share(owner, group, url=page)
    hub.share(other, group, url=page)
    job = worker.job()
    expect(worker.result(job, link_id=evil.link_id, url=evil.url), 422, "invalid")
    expect(worker.result(job), 204)
    assert only_post(hub, owner)["url"] == page

    hub.share(owner, group, url=SHORT)
    hub.share(other, group, url=SHORT)
    expect(worker.result(worker.job(), link_id=evil.link_id, url=evil.url, summary="Short"), 204)
    posts = {p["url"]: p for p in hub.posts(owner)}
    assert set(posts) == {page, SHORT}
    assert posts[SHORT]["summary"] == "Short" and posts[SHORT]["link_id"] == links.parse(SHORT).link_id


def test_the_same_short_links_as_the_server():
    source = Path(__file__).parents[2] / "backend" / "core" / "link_checker.py"
    block = re.search(r"_SHORT_URL_DOMAINS = (\{.*?\})", source.read_text(), re.DOTALL)[1]
    assert ast.literal_eval(block) == links.SHORT_HOSTS
    assert links.is_short("https://www.bit.ly/a") and not links.is_short("https://wow.ly/a")


def test_a_revoked_phone_takes_its_servers_along(hub):
    person, group, worker, _ = setup(hub)
    worker.job()
    hub.ask_for_code(person.email)
    key = expect(hub.verify(person.email, hub.code_for(person.email)), 200)["key"]
    new = Actor(hub.client, SimpleNamespace(id=person.id, email=person.email, name=person.name), key)
    kept = hub.worker(new)
    [old] = [d for d in expect(new.get("/me/devices"), 200)["devices"] if not d["current"]]
    expect(new.delete(f"/me/devices/{old['id']}"), 204)
    expect(worker.claim(), 401, "unauthorized")
    assert [s["id"] for s in expect(new.get("/servers"), 200)["servers"]] == [kept.id]
    assert kept.job()["attempt"] == 2
    # Signing out keeps them.
    expect(new.delete("/auth/session"), 204)
    expect(kept.claim(), 204)


def test_a_short_link_turns_out_to_be_a_video(hub):
    person, group, worker, _ = setup(hub, SHORT)
    expect(worker.result(worker.job(), link_id=VIDEO, url=VIDEO_URL, content_type="youtube"), 204)
    post = only_post(hub, person)
    assert (post["link_id"], post["content_type"]) == (VIDEO, "youtube")
    assert post["url"] == "https://www.youtube.com/watch?v=dQw4w9WgXcW"


@pytest.mark.parametrize("state", ["waiting", "ready", "failed"])
def test_two_posts_that_turn_out_to_be_one_merge(hub, state):
    one, two = hub.user(), hub.user()
    group = hub.group(one, two)
    first, second = hub.worker(one, "First"), hub.worker(two, "Second")
    video = "https://youtu.be/dQw4w9WgXcW"
    original = str(uuid.uuid4())
    kept = hub.share(one, group, url=video, share_id=original)["posts"][0]
    if state == "ready":
        expect(first.result(first.job(), thumbnail=picture(), summary="Kept"), 204)
    elif state == "failed":
        expect(first.fail(first.job(), retry=False), 204)
    elif state == "waiting":
        first_job = first.job()
    mine = str(uuid.uuid4())
    other = hub.share(two, group, url=SHORT, share_id=mine)["posts"][0]
    cursors = hub.changes(one)["cursors"]

    job = second.job()
    reply = second.result(job, thumbnail=picture(), link_id=VIDEO, url=VIDEO_URL, content_type="youtube")
    expect(reply, 204)

    changed = hub.changes(one, cursors)
    assert changed["deleted"] == [{"group_id": group, "post_id": other["id"]}]
    [post] = changed["posts"]
    assert post["id"] == kept["id"] and post["status"] == "ready"
    assert post["url"] == "https://www.youtube.com/watch?v=dQw4w9WgXcW"
    assert [s["person"]["id"] for s in post["sharers"]] == [one.id, two.id]
    assert post["summary"] == ("Kept" if state == "ready" else "A summary")
    assert post["analysed_by"] == ("First" if state == "ready" else "Second")
    assert thumbnails(hub) == {post["thumbnail_url"].rsplit("/", 1)[1]}
    assert hub.sql("SELECT count(*) FROM jobs") == [(0,)]
    if state == "waiting":
        expect(first.result(first_job), 409, "lease_lost")
    # Both shares now lead to the one post.
    expect(two.delete(f"/shares/{mine}"), 204)
    assert [s["person"]["id"] for s in only_post(hub, one)["sharers"]] == [one.id]


def test_waiting_for_work(hub, quick_poll):
    person = hub.user()
    group = hub.group(person)
    worker = hub.worker(person)
    started = time.monotonic()
    expect(worker.claim(wait=0.2), 204)
    assert 0.2 <= time.monotonic() - started < 5
    expect(worker.claim(wait=26), 422, "invalid")

    replies = []
    waiter = threading.Thread(target=lambda: replies.append(worker.claim(wait=20)))
    waiter.start()
    time.sleep(0.2)
    # Nothing is held while it waits.
    assert max(hub.app.state.engine.pool.checkedout() for _ in range(20) if not time.sleep(0.01)) <= 1
    assert min(hub.app.state.engine.pool.checkedout() for _ in range(20) if not time.sleep(0.01)) == 0
    hub.share(person, group)
    waiter.join(10)
    assert replies and replies[0].status_code == 200


def test_a_job_made_by_another_process(hub, database_url, tmp_path, quick_poll):
    person = hub.user()
    group = hub.group(person)
    worker = hub.worker(person)
    other = Server(make_settings(database_url, tmp_path))
    try:
        replies = []
        url = f"{other.url}/v1/jobs/claim"
        waiter = threading.Thread(
            target=lambda: replies.append(
                httpx.post(url, json={"wait": 20}, headers=worker.headers, timeout=30)
            )
        )
        waiter.start()
        time.sleep(0.2)
        hub.share(person, group)
        waiter.join(10)
        assert replies and replies[0].status_code == 200
    finally:
        other.stop()


def test_a_server_that_hangs_up_gets_nothing(hub, quick_poll):
    person = hub.user()
    group = hub.group(person)
    worker = hub.worker(person)
    with pytest.raises(httpx.ReadTimeout):
        worker.client.post("/v1/jobs/claim", json={"wait": 20}, headers=worker.headers, timeout=0.3)
    time.sleep(0.2)
    hub.share(person, group)
    time.sleep(0.2)
    assert hub.sql("SELECT server_id, attempts FROM jobs") == [(None, 0)]


def test_unlinking_while_waiting(hub, quick_poll):
    person = hub.user()
    worker = hub.worker(person)
    replies = []
    waiter = threading.Thread(target=lambda: replies.append(worker.claim(wait=20)))
    waiter.start()
    time.sleep(0.2)
    expect(person.delete(f"/servers/{worker.id}"), 204)
    waiter.join(10)
    assert replies and replies[0].status_code == 401


def test_unlinking_frees_the_job(hub):
    person, group, worker, _ = setup(hub)
    worker.job()
    expect(person.delete(f"/servers/{worker.id}"), 204)
    assert hub.worker(person).job()["attempt"] == 2


def test_a_server_waits_only_twice_at_once(hub, quick_poll):
    worker = hub.worker(hub.user())
    replies = parallel(*[lambda: worker.claim(wait=0.5)] * 5)
    assert sorted(r.status_code for r in replies) == [204, 204, 429, 429, 429]
    expect(worker.claim(), 204)


def test_job_limits(hub, monkeypatch):
    person, group, worker, _ = setup(hub)
    monkeypatch.setitem(ratelimit.LIMITS, "job_claim", (1, 3600))
    monkeypatch.setitem(ratelimit.LIMITS, "job_call", (1, 3600))
    monkeypatch.setitem(ratelimit.LIMITS, "server_create", (1, 86400))  # same window as before
    job = worker.job()
    expect(worker.claim(), 429, "slow_down")
    expect(worker.renew(job), 200)
    expect(worker.result(job), 429, "slow_down")
    expect(person.post("/servers", {"name": "x"}), 429, "slow_down")
