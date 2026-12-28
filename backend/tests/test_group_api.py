"""
The routes of docs/GROUPS_PROTOCOL.md (5, 7, 8) against one server, attacks
included. Nothing here leaves the process.
"""

import asyncio
import base64
import io
import json
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import api  # noqa: E402
from groups import images, net, records, routes, state, store as store_module  # noqa: E402
from groups.config import Config  # noqa: E402
from groups.store import Store  # noqa: E402
from groups.sync import Hosting  # noqa: E402
from tests.group_helpers import DAY, Caller, Group, key, later, rec  # noqa: E402

URL = "https://youtu.be/dQw4w9WgXcQ"
LINK = "YT_dQw4w9WgXcQ"


def picture(width=1200, height=800, fmt="PNG", color="red", **save):
    out = io.BytesIO()
    Image.new("RGB", (width, height), color).save(out, format=fmt, **save)
    return out.getvalue()


@pytest.fixture
def hosting(tmp_path, monkeypatch):
    store = Store(tmp_path / "groups.db")
    config = Config(store, tmp_path / "server.key", tmp_path / "public_address")
    hosting = Hosting(store, config, api.Database)
    monkeypatch.setitem(api.app.state._state, "groups", hosting)
    return hosting


@pytest.fixture
def client(hosting):
    return TestClient(api.app)


@pytest.fixture
def server(client):
    def send(method, path, headers, body):
        reply = client.request(method, path, headers=headers, content=body)
        return reply.status_code, reply.headers, reply.content

    return Caller(send, api.API_TOKEN)


@pytest.fixture
def group(server):
    """A group hosted here, with its owner's profile."""
    group = Group()
    server.create(group, group.profile(group.owner, "Asha"))
    return group


def joiner(server, group, invite=None, name="Ravi"):
    who = key()
    invite = invite or group.invite()
    assert server.records(group.owner, group.records[-1])[0][0] in ("new", "known")
    join, profile = group.join(who, invite), group.profile(who, name)
    assert server.records(who, join, profile) == [("new", None), ("new", None)]
    return who


def view(server, group, who=None):
    found = server.changes(who or group.owner)["groups"]
    return next(g for g in found if g["id"] == group.id)


def member_ids(server, group, who=None):
    return {m["id"] for m in view(server, group, who)["members"]}


def send_charter(server, group, **kwargs):
    charter = group.charter(**kwargs)
    return server.records(group.owner, charter)[0]


# ── This server's owner ─────────────────────────────────────────────────────

def test_creating_a_group_and_the_host_routes(server, client, hosting, group):
    status, info = server.owner("GET", "/host")
    assert status == 200 and info["id"] == server.id and info["daily_limit"] == 30
    assert info["groups"] == [{"id": group.id, "name": "Family", "members": 1, "hosts": 1, "synced_at": None}]
    assert hosting.config.key_file.stat().st_mode & 0o777 == 0o600

    status, info = server.owner("PUT", "/host", {"name": "Home", "daily_limit": 3,
                                                 "address": "https://Home.Example:443/"})
    assert (info["name"], info["address"], info["daily_limit"]) == ("Home", "https://home.example", 3)
    assert view(server, group)["hosts"][0]["address"] == "https://home.example"  # signed and counted

    for bad in ({"address": "http://example.com"}, {"address": "nonsense://x"}, {"daily_limit": -1},
                {"daily_limit": True}, {"name": ""}, {"name": 5}):
        status, reply = server.owner("PUT", "/host", bad)
        assert status == 422 and reply["error"]["code"] == "invalid", bad


def test_the_tunnels_address_counts_unless_one_was_set(server, hosting, group):
    hosting.config.address_file.write_text("https://tunnel.example\n")
    assert server.owner("GET", "/host")[1]["address"] == "https://tunnel.example"
    hosting.announce()
    assert view(server, group)["hosts"][0]["address"] == "https://tunnel.example"
    server.owner("PUT", "/host", {"address": "https://mine.example"})
    assert view(server, group)["hosts"][0]["address"] == "https://mine.example"
    server.owner("PUT", "/host", {"address": None})
    assert view(server, group)["hosts"][0]["address"] == "https://tunnel.example"
    hosting.config.address_file.unlink()
    hosting.announce()
    assert view(server, group)["hosts"][0]["address"] is None


@pytest.mark.parametrize("method, path", [
    ("GET", "/host"), ("PUT", "/host"), ("POST", "/host/proof"),
    ("PUT", "/host/groups/x"), ("DELETE", "/host/groups/x")])
def test_host_routes_need_the_access_token(client, hosting, method, path):
    for headers in ({}, {"X-API-Key": "WRONG123"}):
        assert client.request(method, path, headers=headers, content=b"{}").status_code == 401


def test_a_group_is_only_taken_if_this_server_then_hosts_it(server, hosting):
    group, other = Group(), key()
    wrong = group.host(group.owner, other)  # another server's
    status, reply = server.owner("PUT", f"/host/groups/{group.id}",
                                 {"records": [group.head.wire(), wrong.wire()], "peers": []})
    assert status == 422 and not hosting.store.hosted(group.id)
    # A proof that isn't ours, although it names us
    forged = group.add(group.owner, "host", {
        "server": server.id, "name": "x", "address": None, "on": True,
        "proof": other.sign(records.host_text(group.id, group.owner.id))})
    status, _ = server.owner("PUT", f"/host/groups/{group.id}",
                             {"records": [group.head.wire(), forged.wire()], "peers": []})
    assert status == 422 and not hosting.store.hosted(group.id)
    # An existing group, and nobody to ask
    ours = server.host_record(group, group.owner)
    status, reply = server.owner("PUT", f"/host/groups/{group.id}", {"records": [ours.wire()], "peers": []})
    assert status == 502 and reply["error"]["code"] == "unreachable"


def test_leaving_the_last_host(server, hosting, group):
    status, _ = server.owner("DELETE", f"/host/groups/{group.id}")
    assert status == 204 and hosting.store.groups() == []
    assert hosting.store.db.execute("SELECT COUNT(*) FROM records").fetchone()[0] == 0
    assert server.owner("DELETE", f"/host/groups/{group.id}")[0] == 204


def test_leaving_while_the_other_hosts_are_off(server, hosting, group, monkeypatch):
    other = key()
    host = group.host(group.owner, other, "https://gone.example")
    server.records(group.owner, host)
    monkeypatch.setattr(hosting.client, "call", lambda *a, **k: (_ for _ in ()).throw(net.Unreachable("off")))
    status, reply = server.owner("DELETE", f"/host/groups/{group.id}")
    assert status == 502 and hosting.store.hosted(group.id)
    assert server.owner("DELETE", f"/host/groups/{group.id}?force=true")[0] == 204


# ── Signatures ──────────────────────────────────────────────────────────────

def test_about_is_public(client, server, hosting):
    reply = client.get("/g/v1").json()
    assert reply["protocol"] == 1 and reply["id"] == hosting.config.id
    assert abs(reply["time"] - records.now_ms()) < 5000


def test_requests_must_be_signed_for_this_server_and_now(server, group):
    body = {"groups": {}}
    status, data = server.post(group.owner, "/g/v1/changes", body, to=key().id)  # replayed from elsewhere
    assert status == 401 and data["error"]["code"] == "unauthorized"
    status, data = server.post(group.owner, "/g/v1/changes", body, signed_body=b"{}")  # altered
    assert status == 401
    status, data = server.post(group.owner, "/g/v1/changes", body, when=records.now_ms() - 6 * 60_000)
    assert status == 401 and data["error"]["code"] == "clock"
    assert abs(data["error"]["time"] - records.now_ms()) < 5000


def test_unsigned_requests_are_refused(client, server, group):
    for path in ("/g/v1/records", "/g/v1/changes", "/g/v1/sync", "/g/v1/preview"):
        assert client.post(path, json={}).status_code == 401, path
    assert client.put("/g/v1/blobs", content=picture()).status_code == 401


def test_every_reply_to_a_signed_request_is_signed(server, group):
    # Caller.signed checks each signature
    assert server.signed(group.owner, "GET", "/g/v1/nothing")[0] == 404
    assert server.signed(group.owner, "GET", "/g/v1/records")[0] == 405
    assert server.post(group.owner, "/g/v1/records", b"not json")[0] == 422
    assert server.post(group.owner, "/g/v1/records", {"records": []})[0] == 422
    assert server.post(group.owner, "/g/v1/changes", b"x" * 70_000)[0] == 413


def test_oversized_and_broken_input(server, group):
    status, _ = server.post(group.owner, "/g/v1/records", b" " * (routes.RECORDS_BODY + 1))
    assert status == 413
    share = group.share(group.owner, URL)
    status, _ = server.post(group.owner, "/g/v1/records", {"records": [share.wire()] * 51})
    assert status == 422
    status, data = server.post(group.owner, "/g/v1/records",
                               {"records": [{"p": "x" * 70_000, "s": "y"}, {"p": 1}, None]})
    assert status == 200 and {r["status"] for r in data["results"]} == {"refused"}
    for body in (b"[" * 60_000, {"groups": {"x": None}}, {"groups": []}):
        assert server.post(group.owner, "/g/v1/changes", body)[0] in (422, 500)


# ── Joining and sharing ─────────────────────────────────────────────────────

def test_join_share_and_read(server, group):
    ravi = joiner(server, group)
    share = group.share(ravi, URL, "Song")
    assert server.records(ravi, share) == [("new", None)]
    assert server.records(ravi, share) == [("known", None)]

    reply = server.changes(group.owner)
    assert reply["in"] == [group.id] and not reply["more"]
    post, = reply["posts"]
    assert post["group_id"] == group.id and post["link_id"] == LINK and post["status"] == "waiting"
    assert post["shares"] == [{"id": share.id, "person": ravi.id, "t": share.t}]
    shown, = reply["groups"]
    assert [m["name"] for m in shown["members"]] == ["Asha", "Ravi"]
    assert shown["base"]["next"]["members"] == sorted([group.owner.id, ravi.id])
    assert shown["base"]["members"] == [group.owner.id]

    theirs, = server.changes(ravi)["groups"]
    assert theirs["base"] is None and theirs["invites"] == []

    again = server.changes(group.owner, reply["cursors"])
    assert (again["groups"], again["posts"], again["undone"]) == ([], [], {})


def test_undo_reaches_the_others(server, group):
    ravi = joiner(server, group)
    share = group.share(ravi, URL)
    server.records(ravi, share)
    cursors = server.changes(group.owner)["cursors"]
    server.records(ravi, group.undo(ravi, share))
    reply = server.changes(group.owner, cursors)
    assert reply["undone"] == {group.id: [share.id]} and reply["posts"] == []
    assert server.records(ravi, share) == [("known", None)]
    assert server.changes(group.owner)["posts"] == []


def test_nobody_else_can_write_in_your_name_or_as_a_server(server, group):
    ravi = joiner(server, group)
    share = group.share(group.owner, URL)
    assert server.records(ravi, share) == [("refused", "invalid")]
    summary = group.summary(ravi, LINK)
    assert server.records(ravi, summary) == [("refused", "invalid")]
    mine = group.share(ravi, URL)
    mine_p = {"p": mine.p.replace(URL, "https://youtu.be/aaaaaaaaaaa"), "s": mine.s}
    status, data = server.post(ravi, "/g/v1/records", {"records": [mine_p]})
    assert data["results"][0]["status"] == "refused"


def test_to_a_stranger_the_group_does_not_exist(server, client, group):
    stranger = key()
    reply = server.changes(stranger, {group.id: None})
    assert reply["not_here"] == [group.id] and reply["out"] == {} and reply["groups"] == []
    assert server.records(stranger, group.share(stranger, URL)) == [("refused", "not_here")]
    assert server.records(stranger, group.add(stranger, "forget", {})) == [("refused", "not_here")]
    elsewhere = Group(owner=stranger)
    assert server.records(stranger, elsewhere.share(stranger, URL)) == [("refused", "not_here")]
    status, data = server.post(stranger, "/g/v1/sync", {"group": group.id, "after": None})
    assert status == 404 and data["error"]["code"] == "not_here"
    status, data = server.post(stranger, "/g/v1/preview", {"group": group.id})
    assert status == 404 and data["error"]["code"] == "invite_invalid"


def test_a_removed_person(server, group):
    ravi = joiner(server, group)
    old = group.invite()
    server.records(group.owner, group.records[-1])
    earlier = group.share(ravi, URL)
    server.records(ravi, earlier)

    assert send_charter(server, group, remove=[ravi],
                        members=view(server, group)["base"]["next"]["members"])[0] == "new"
    assert ravi.id not in member_ids(server, group)
    assert server.changes(group.owner)["posts"][0]["shares"][0]["id"] == earlier.id  # it stays

    reply = server.changes(ravi, {group.id: None})
    assert reply["out"] == {group.id: {"version": 2, "reason": "removed"}}
    assert server.records(ravi, group.share(ravi, "https://example.com/x")) == [("refused", "removed")]
    assert server.records(ravi, group.share(ravi, "https://example.com/y", t=earlier.t - 1)) == [
        ("refused", "removed")]
    assert server.records(ravi, group.join(ravi, old)) == [("refused", "removed")]  # an old invite
    fresh = group.invite(epoch=2)
    server.records(group.owner, group.records[-1])
    assert server.records(ravi, group.join(ravi, fresh)) == [("refused", "removed")]
    # Taking their own back stays theirs
    assert server.records(ravi, group.undo(ravi, earlier)) == [("new", None)]

    back = group.invite(to=ravi, epoch=2)
    server.records(group.owner, group.records[-1])
    assert server.records(ravi, group.join(ravi, back)) == [("new", None)]


def test_cancelled_and_expired_invites_at_the_door(server, group):
    invite = group.invite()
    server.records(group.owner, group.records[-1])
    before = later()
    server.records(group.owner, group.add(group.owner, "cancel", {"key": invite.id}))
    who = key()
    assert server.records(who, group.join(who, invite, t=before)) == [("refused", "not_here")]
    old = group.invite(t=records.now_ms() - 8 * DAY)
    server.records(group.owner, group.records[-1])
    assert server.records(who, group.join(who, old, t=records.now_ms() - 7 * DAY - 1000)) == [
        ("refused", "not_here")]


def test_leaving_and_rejoining(server, group):
    ravi = joiner(server, group)
    assert server.records(ravi, group.add(ravi, "leave", {})) == [("new", None)]
    reply = server.changes(ravi, {group.id: None})
    assert reply["out"][group.id]["reason"] == "left" and reply["in"] == []
    assert server.records(ravi, group.share(ravi, URL)) == [("refused", "not_here")]
    invite = group.invite()
    server.records(group.owner, group.records[-1])
    assert server.records(ravi, group.join(ravi, invite)) == [("new", None)]


def test_charters_from_a_phone(server, group):
    ravi = joiner(server, group)
    first = group.head
    attempt = group.charter(by=ravi, name="Mine", prev=first)
    assert server.records(ravi, attempt)[0][0] == "refused"
    assert view(server, group)["name"] == "Family"
    # A rename after someone joined repeats the charter's lists, not the current ones
    base = view(server, group)["base"]
    assert send_charter(server, group, prev=first, name="Renamed",
                        members=base["members"], past=base["past"]) == ("new", None)
    group.head = group.records[-1]
    stale = group.charter(prev=first, name="Late")
    assert server.records(group.owner, stale) == [("refused", "stale")]
    wrong = group.charter(prev=group.records[-2], name="Bad", epoch=7)
    assert server.records(group.owner, wrong) == [("refused", "invalid")]


def test_a_removal_after_a_leave_keeps_the_leavers_shares(server, group):
    ravi, tom = joiner(server, group), joiner(server, group, name="Tom")
    share = group.share(ravi, URL)
    server.records(ravi, share)
    server.records(ravi, group.add(ravi, "leave", {}))
    following = view(server, group)["base"]["next"]
    assert following["past"][ravi.id][1] == 0
    past = {**following["past"], tom.id: [records.now_ms(), 1]}
    charter = group.charter(members=[m for m in following["members"] if m != tom.id], past=past, epoch=2)
    assert server.records(group.owner, charter) == [("new", None)]
    post, = server.changes(group.owner)["posts"]
    assert [s["id"] for s in post["shares"]] == [share.id]


def test_a_former_owner_cannot_write_charters(server, group):
    heir = joiner(server, group)
    old, first = group.owner, group.head
    base = view(server, group)["base"]
    assert send_charter(server, group, owner=heir.id, members=base["members"]) == ("new", None)
    for prev in (first, group.head):
        attempt = group.charter(by=old, prev=prev, deleted=True)
        assert server.records(old, attempt)[0][0] == "refused"
    assert view(server, group, heir)["owner"] == heir.id


def test_deleting_a_group(server, group):
    ravi = joiner(server, group)
    server.records(ravi, group.share(ravi, URL))
    assert send_charter(server, group, deleted=True) == ("new", None)
    reply = server.changes(ravi, {group.id: None})
    assert reply["out"][group.id]["reason"] == "deleted" and reply["posts"] == []
    assert server.records(ravi, group.share(ravi, URL)) == [("refused", "group_deleted")]


def test_full_groups_and_too_many_hosts(server, group, monkeypatch):
    monkeypatch.setattr(store_module, "MAX_MEMBERS", 2)
    joiner(server, group)
    invite = group.invite()
    server.records(group.owner, group.records[-1])
    who = key()
    assert server.records(who, group.join(who, invite)) == [("refused", "group_full")]

    monkeypatch.setattr(store_module, "MAX_HOSTS", 2)
    assert server.records(group.owner, group.host(group.owner, key())) == [("new", None)]
    assert server.records(group.owner, group.host(group.owner, key())) == [("refused", "too_many_hosts")]


def test_a_host_record_needs_that_servers_proof(server, group):
    claimed, thief = key(), key()
    record = group.host(group.owner, claimed, "https://thief.example",
                        proof=thief.sign(records.host_text(group.id, group.owner.id)))
    assert server.records(group.owner, record) == [("refused", "invalid")]
    assert len(view(server, group)["hosts"]) == 1


def test_a_private_address_in_a_host_record_is_not_contacted(server, group, hosting, monkeypatch):
    monkeypatch.delenv("GROUPS_ALLOW_LOCAL", raising=False)
    other = key()
    for address in ("https://127.0.0.1:9", "http://192.168.0.1", "http://localhost:5000"):
        with pytest.raises(net.Unreachable):
            hosting.client.call(other.id, address, "POST", "/g/v1/sync", b"{}")
        assert hosting.client.blob(address, group.id) is None


def test_a_host_can_bring_records_and_only_of_its_groups(server, group):
    peer = key()
    server.records(group.owner, group.host(group.owner, peer))
    friend = key()
    invite = group.invite()
    share_invite = group.records[-1]
    join, share = group.join(friend, invite), group.share(friend, URL)
    other = Group()
    status, data = server.post(peer, "/g/v1/records", {"records": [
        share.wire(), share_invite.wire(), join.wire(), other.share(other.owner, URL).wire()]})
    assert [(r["status"], r["code"]) for r in data["results"]] == [
        ("new", None), ("new", None), ("new", None), ("refused", "not_here")]
    assert server.changes(group.owner)["posts"][0]["shares"][0]["person"] == friend.id
    status, data = server.post(peer, "/g/v1/sync", {"group": group.id, "after": None})
    assert status == 200 and len(data["records"]) == len(group.records) and not data["more"]
    status, data = server.post(peer, "/g/v1/sync", {"group": group.id, "after": data["cursor"], "wait": 1})
    assert data["records"] == []

    # Saying that it stops is the last thing a host may tell
    stop = group.host(group.owner, peer, on=False)
    status, data = server.post(peer, "/g/v1/records", {"records": [stop.wire()]})
    assert data["results"][0]["status"] == "new"
    status, data = server.post(peer, "/g/v1/sync", {"group": group.id, "after": None})
    assert {json.loads(w["p"])["k"] for w in data["records"]} == {"charter", "host"}  # that it stopped, no more
    status, data = server.post(peer, "/g/v1/records", {"records": [group.share(friend, URL).wire()]})
    assert data["results"][0]["status"] == "refused"


def test_catching_up(server, group, hosting, monkeypatch):
    peer = key()
    server.records(group.owner, group.host(group.owner, peer, "https://peer.example"))
    hosting.store.db.execute("UPDATE groups SET caught_up = 'gone:1'")
    for path, body in (("/g/v1/changes", {"groups": {}}),
                       ("/g/v1/records", {"records": [group.share(group.owner, URL).wire()]})):
        status, data = server.post(group.owner, path, body)
        assert status == 503 and data["error"]["code"] == "catching_up", path
    # Hosts are answered: two that just started would otherwise wait for each other
    assert server.post(peer, "/g/v1/sync", {"group": group.id, "after": None})[0] == 200
    hosting.store.mark_caught_up(group.id)
    assert server.post(group.owner, "/g/v1/changes", {"groups": {}})[0] == 200


def test_rate_limits(server, group, hosting):
    for _ in range(3):
        hosting.store.hit("x", 3, 60)
    with pytest.raises(store_module.GroupError) as error:
        hosting.store.hit("x", 3, 60)
    assert error.value.status == 429 and int(error.value.headers["Retry-After"]) > 0


# ── Changes ─────────────────────────────────────────────────────────────────

def test_no_groups_asked_gives_all_of_them_a_page_at_a_time(server, monkeypatch):
    monkeypatch.setattr(routes, "MAX_POSTS", 2)
    who = key()
    made = []
    for n in range(2):
        group = Group(owner=who, name=f"G{n}")
        server.create(group)
        for i in range(3):
            server.records(who, group.share(who, f"https://example.com/{n}/{i}"))
        made.append(group)

    first = server.changes(who)
    assert sorted(first["in"]) == sorted(g.id for g in made) and len(first["groups"]) == 2
    assert first["more"] and len(first["posts"]) == 2 and set(first["cursors"]) == set(first["in"])
    seen, cursors, more = {p["link_id"] for p in first["posts"]}, first["cursors"], True
    for _ in range(6):
        reply = server.changes(who, cursors)
        seen |= {p["link_id"] for p in reply["posts"]}
        cursors, more = reply["cursors"], reply["more"]
        if not more:
            break
    assert len(seen) == 6 and not more
    assert len(server.changes(who, {g.id: "someone-elses.99" for g in made})["groups"]) == 2


def test_asks_and_preview(server, group):
    ravi = joiner(server, group)
    invite = group.invite()
    server.records(group.owner, group.records[-1])
    status, shown = server.post(invite, "/g/v1/preview", {"group": group.id})
    assert status == 200 and shown["invited_by"] == "Asha" and shown["member_count"] == 2
    assert (shown["name"], shown["version"], len(shown["hosts"])) == ("Family", 1, 1)

    other, secret = Group(), key()
    ask = group.add(group.owner, "ask", {"to": ravi.id, "group": other.id, "name": "Trips",
                                         "key": secret.id, "hosts": [], "expires": later() + DAY})
    server.records(group.owner, ask)
    found, = server.changes(ravi)["asks"]
    assert found["from"]["name"] == "Asha" and (found["id"], found["name"]) == (ask.id, "Trips")
    assert server.changes(group.owner)["asks"] == []


# ── Pictures ────────────────────────────────────────────────────────────────

def test_pictures_are_re_encoded(server, client, group):
    exif = Image.Exif()
    exif[0x010E] = "secret place"
    status, data = server.signed(group.owner, "PUT", "/g/v1/blobs", picture(fmt="JPEG", exif=exif))
    assert status == 200
    reply = client.get(f"/g/v1/blobs/{data['hash']}")
    assert records.sha(reply.content) == data["hash"] and b"secret place" not in reply.content
    shown = Image.open(io.BytesIO(reply.content))
    assert shown.format == "WEBP" and max(shown.size) == 512 and not shown.getexif()
    assert client.get("/g/v1/blobs/" + key().id).status_code == 404
    assert client.get("/g/v1/blobs/../x").status_code == 404


def test_pictures_that_are_refused(server, group, monkeypatch):
    assert server.signed(group.owner, "PUT", "/g/v1/blobs", b"GIF89a....")[0] == 422
    assert server.signed(group.owner, "PUT", "/g/v1/blobs", picture(fmt="GIF"))[0] == 422
    assert server.signed(group.owner, "PUT", "/g/v1/blobs", b"x" * (images.MAX_UPLOAD + 1))[0] == 413
    decoded = []
    monkeypatch.setattr(images, "encode", lambda data: decoded.append(data))
    assert server.signed(key(), "PUT", "/g/v1/blobs", picture())[0] == 404  # a stranger
    assert server.signed(group.owner, "PUT", "/g/v1/blobs", picture(), signed_body=b"x")[0] == 401
    assert decoded == []


def test_a_hosts_picture_is_kept_as_it_is(server, group, client):
    peer = key()
    server.records(group.owner, group.host(group.owner, peer))
    data = images.encode(picture())
    status, reply = server.signed(peer, "PUT", "/g/v1/blobs", data)
    assert status == 200 and reply["hash"] == records.sha(data)
    assert server.signed(peer, "PUT", "/g/v1/blobs", picture())[0] == 422  # not a WebP
    assert server.signed(peer, "PUT", "/g/v1/blobs", picture(2000, 2000, "WEBP"))[0] == 422


def test_unnamed_pictures_go_after_a_day(server, group, hosting):
    kept = server.signed(group.owner, "PUT", "/g/v1/blobs", picture(color="red"))[1]["hash"]
    loose = server.signed(group.owner, "PUT", "/g/v1/blobs", picture(color="blue"))[1]["hash"]
    server.records(group.owner, group.profile(group.owner, "Asha", photo=kept))
    hosting.store.drop_old_blobs()
    assert hosting.store.blob(loose)
    hosting.store.db.execute("UPDATE blobs SET added = 0")
    hosting.store.drop_old_blobs()
    assert hosting.store.blob(kept) and hosting.store.blob(loose) is None


# ── Save to my brain, and the invite page ───────────────────────────────────

def library(client, url, **body):
    return client.post("/library", json={"url": url, "title": "T", "summary": "S", **body},
                       headers={"X-API-Key": api.API_TOKEN})


def test_save_to_my_brain_uses_our_own_copy_of_a_picture(
        server, client, group, hosting, tmp_path, monkeypatch):
    database = api.Database()
    monkeypatch.setattr(api, "get_db", lambda: database)
    name = server.signed(group.owner, "PUT", "/g/v1/blobs", picture())[1]["hash"]
    monkeypatch.setattr(hosting.client, "blob", lambda *a: pytest.fail("it has its own copy"))
    url = "https://example.com/library-" + name[:8]
    reply = library(client, url, thumbnail_url=f"http://192.168.1.2:5000/g/v1/blobs/{name}")
    assert reply.status_code == 200
    stored = database.check_cache(reply.json()["shortcode"])["thumbnail"]
    assert stored.startswith("data:image/jpeg;base64,")
    assert Image.open(io.BytesIO(base64.b64decode(stored.partition(",")[2]))).format == "JPEG"


def test_save_to_my_brain_takes_a_hosts_picture_only_if_the_hash_matches(
        server, client, group, hosting, monkeypatch):
    database = api.Database()
    monkeypatch.setattr(api, "get_db", lambda: database)
    peer = key()
    server.records(group.owner, group.host(group.owner, peer, "https://peer.example"))
    data = images.encode(picture(color="green"))
    name, asked = records.sha(data), []
    for n, (sent, kept) in enumerate(((b"other bytes", False), (data, True))):
        monkeypatch.setattr(hosting.client, "blob", lambda *a: asked.append(a) or sent)
        reply = library(client, f"https://example.com/blob-{n}-{name[:8]}",
                        thumbnail_url=f"https://peer.example/g/v1/blobs/{name}")
        stored = database.check_cache(reply.json()["shortcode"])["thumbnail"]
        assert bool(stored) == kept
    assert asked[0] == ("https://peer.example", name)


def test_the_invite_page(client, hosting):
    reply = client.get("/i")
    assert reply.status_code == 200 and "superbrain://invite#" in reply.text
    policy = reply.headers["content-security-policy"]
    assert "default-src 'none'" in policy and "unsafe-inline" not in policy


# ── Found in the security review ────────────────────────────────────────────

@pytest.mark.parametrize("ended", ["cancelled", "expired"])
def test_an_ended_invite_does_not_come_in_as_a_new_host(server, group, ended):
    # A join signed with an old time is only stopped at the door, which a host's
    # request doesn't pass. So whoever sends one has to be a host already.
    start = records.now_ms() - 8 * DAY
    invite = group.invite(t=start, days=30 if ended == "cancelled" else 7)
    server.records(group.owner, group.records[-1])
    if ended == "cancelled":
        server.records(group.owner, group.add(group.owner, "cancel", {"key": invite.id}))
    stranger, own_server = key(), key()
    join, host = group.join(stranger, invite, t=start + 1000), group.host(stranger, own_server)
    assert server.records(stranger, join) == [("refused", "not_here")]
    for sent in ([join, host], [host]):
        assert set(server.records(own_server, *sent)) == {("refused", "not_here")}
    assert member_ids(server, group) == {group.owner.id}
    assert server.post(own_server, "/g/v1/sync", {"group": group.id, "after": None})[0] == 404


def test_someone_outside_learns_nothing_from_refusals(server, group):
    group.host(group.owner, key())  # not sent
    other = Group()
    who = key()
    for there in (group, other):
        invite = key()
        bad = rec(who, there.id, "join", {"key": invite.id, "proof": key().sign("x")})
        good = rec(who, there.id, "join", {
            "key": invite.id, "proof": invite.sign(records.join_text(there.id, who.id))})
        assert server.records(who, bad, good, there.undo(who, there.head), there.add(who, "leave", {})) == [
            ("refused", "not_here")] * 4


def test_many_control_records_stay_cheap(server, group, hosting):
    asha = group.member()
    server.records(group.owner, *group.records[-2:-1])
    server.records(asha, group.records[-1])
    wanted = key()
    batch = [rec(asha, group.id, "invite", {"key": wanted.id, "to": None, "epoch": 1,
                                            "expires": records.now_ms() + DAY + n}) for n in range(1000)]
    batch += [rec(key(), group.id, "join", {"key": wanted.id, "proof": key().sign(str(n))}) for n in range(1000)]
    batch += [rec(asha, group.id, "cancel", {"key": wanted.id}) for _ in range(500)]
    hosting.store.add(batch)
    started = time.monotonic()
    assert server.records(group.owner, *[group.invite() and group.records[-1] for _ in range(20)]) == [
        ("new", None)] * 20
    assert time.monotonic() - started < 8


def test_what_one_person_can_pile_up_is_limited(server, group, monkeypatch):
    asha = group.member()
    server.records(group.owner, group.records[-2])
    server.records(asha, group.records[-1])

    def undo(who, count):
        return rec(who, group.id, "undo", {"shares": [key().id for _ in range(count)]})

    monkeypatch.setattr(store_module, "MAX_UNSEEN_UNDOS", 300)
    assert server.records(asha, undo(asha, 200), undo(asha, 100), undo(asha, 1)) == [
        ("new", None), ("new", None), ("refused", "invalid")]
    share = group.share(asha, "https://example.com/mine")
    assert server.records(asha, share, group.undo(asha, share)) == [("new", None)] * 2
    assert server.records(asha, group.undo(asha, share)) == [("known", None)]

    monkeypatch.setattr(store_module, "MAX_CONTROL", 5)
    sent = []
    for _ in range(6):
        group.invite(by=asha)
        sent.append(group.records[-1])
    assert ("refused", "slow_down") in server.records(asha, *sent)
    monkeypatch.setattr(store_module, "MAX_TAKING_BACK", 2)
    assert server.records(asha, *[group.add(asha, "forget", {}) for _ in range(3)]) == [
        ("new", None), ("new", None), ("refused", "slow_down")]


def test_someone_removed_can_only_take_back_their_own(server, group):
    ravi = group.member()
    share = group.share(ravi, "https://example.com/mine")
    server.records(group.owner, group.records[-3])
    server.records(ravi, *group.records[-2:])
    server.records(group.owner, group.charter(remove=[ravi]))
    assert server.records(ravi, rec(ravi, group.id, "undo", {"shares": [key().id]})) == [("refused", "invalid")]
    assert server.records(ravi, group.undo(ravi, share)) == [("new", None)]


def test_strangers_get_little_room(server, client, group, monkeypatch):
    big = json.dumps({"records": ["x" * 70_000]}).encode()
    assert server.signed(key(), "POST", "/g/v1/records", big)[0] == 413
    assert server.signed(group.owner, "POST", "/g/v1/records", big)[0] == 200
    monkeypatch.setattr(routes, "LARGE_BODIES", 0)
    assert server.signed(group.owner, "POST", "/g/v1/records", big)[0] == 429


def test_undos_cannot_be_chained(server, group):
    ravi = group.member()
    share = group.share(ravi, "https://example.com/mine")
    server.records(group.owner, group.records[-3])
    server.records(ravi, *group.records[-2:])
    first = group.undo(ravi, share)
    assert server.records(ravi, first) == [("new", None)]
    assert server.records(ravi, group.undo(ravi, first)) == [("refused", "invalid")]
    server.records(group.owner, group.charter(remove=[ravi]))
    assert server.records(ravi, group.undo(ravi, first), group.undo(ravi, group.records[-2])) == [
        ("refused", "invalid")] * 2


def test_a_new_host_can_bring_its_persons_join(server, group, monkeypatch):
    # Whoever let that person in may be off, so this server hasn't heard of them
    invite = group.invite()
    server.records(group.owner, group.records[-1])
    friend, theirs = key(), key()
    join, host = group.join(friend, invite), group.host(friend, theirs)
    assert set(server.records(theirs, host)) == {("refused", "not_here")}
    monkeypatch.setattr(routes, "MAX_MEMBERS", 1)
    assert set(server.records(theirs, join, host)) == {("refused", "not_here")}
    monkeypatch.setattr(routes, "MAX_MEMBERS", 100)
    assert server.records(theirs, join, host) == [("new", None)] * 2
    assert member_ids(server, group) == {group.owner.id, friend.id}
    assert server.post(theirs, "/g/v1/sync", {"group": group.id, "after": None})[0] == 200


def test_a_removed_person_does_not_come_back_as_a_host(server, group):
    invite = group.invite()
    server.records(group.owner, group.records[-1])
    ravi, theirs = key(), key()
    join = group.join(ravi, invite)
    server.records(ravi, join)
    server.records(group.owner, group.charter(remove=[ravi]))
    again = group.invite(epoch=2)
    server.records(group.owner, group.records[-1])
    for sent in (join, group.join(ravi, again)):
        assert set(server.records(theirs, sent, group.host(ravi, theirs))) == {("refused", "not_here")}
    assert ravi.id not in member_ids(server, group)


def test_large_bodies_in_someone_elses_name(hosting, group, monkeypatch):
    """Until a body is here, its key is only a claim, so no key gets all the room."""
    async def run():
        go, answers = asyncio.Event(), []

        async def app(scope, receive, send):
            await receive()
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"{}"})

        guard = routes.Signatures(app, lambda: hosting)

        async def slow(who):
            async def receive():
                await go.wait()
                return {"type": "http.request", "body": b"", "more_body": False}

            async def send(message):
                if message["type"] == "http.response.start":
                    answers.append(message["status"])
            await guard({"type": "http", "method": "POST", "path": "/g/v1/records", "headers": [
                (b"x-sb-key", who.encode()), (b"x-sb-time", b"1"), (b"x-sb-sign", b"x"),
                (b"content-length", b"4000000")]}, receive, send)

        # The server's own ID is public, so it doesn't count as someone it knows
        await slow(hosting.config.id)
        assert answers == [413]
        answers.clear()
        waiting = [asyncio.create_task(slow(group.owner.id)) for _ in range(5)]
        while len(answers) < 2:
            await asyncio.sleep(0.01)
        assert answers == [429, 429] and guard._large == {group.owner.id: 3}
        go.set()
        await asyncio.gather(*waiting)
        assert answers[2:] == [401] * 3 and guard._large == {}

    asyncio.run(asyncio.wait_for(run(), 20))


@pytest.mark.parametrize("how", ["removed", "left", "left, then someone else removed"])
def test_a_former_host_learns_why_and_nothing_newer(server, group, how):
    ravi, tom, theirs = key(), key(), key()
    for who in (ravi, tom):
        invite = group.invite()
        server.records(group.owner, group.records[-1])
        server.records(who, group.join(who, invite))
    server.records(ravi, group.host(ravi, theirs, "https://ravi.example"))

    def sync(who=theirs):
        status, data = server.post(who, "/g/v1/sync", {"group": group.id, "after": None, "wait": 5})
        return [records.parse(w) for w in data["records"]] if status == 200 else status

    def members():
        return view(server, group)["base"]["next"]

    def charter(**changes):
        record = group.charter(members=members()["members"], past=members()["past"], **changes)
        assert server.records(group.owner, record) == [("new", None)]
        return record

    first = group.head
    if how == "removed":
        now = members()
        last = group.charter(members=[p for p in now["members"] if p != ravi.id],
                             past={ravi.id: [records.now_ms(), 1]}, epoch=2)
        assert server.records(group.owner, last) == [("new", None)]
        wanted = {first.id, last.id}
    else:
        last = group.add(ravi, "leave", {})
        assert server.records(ravi, last) == [("new", None)]
        wanted = {first.id, last.id}
    if how == "left, then someone else removed":
        last = group.charter(members=[p for p in members()["members"] if p != tom.id],
                             past={**members()["past"], tom.id: [records.now_ms(), 1]}, epoch=2)
        assert server.records(group.owner, last) == [("new", None)]
        wanted.add(last.id)
    group.head = last if last.kind == "charter" else first
    later_on = group.charter(name="Secret plans")
    assert server.records(group.owner, later_on, group.share(group.owner, URL)) == [("new", None)] * 2

    got = sync()
    assert {r.id for r in got if r.kind != "host"} == wanted
    assert later_on.id not in {r.id for r in got}
    assert sync(key()) == 404 and sync(tom) == 404  # neither ever was a host
    # With what it had and this, it comes to the same: it isn't one any more
    before = [r for r in group.records if r.kind in state.CONTROL and r.t < min(
        r.t for r in got if r.id in wanted - {first.id})]
    assert theirs.id not in {h["id"] for h in state.membership(group.id, before + got).hosts}
    assert theirs.id in {h["id"] for h in state.membership(group.id, before).hosts}


def test_a_server_that_is_no_host_any_more_sends_people_elsewhere(server, group):
    ravi = joiner(server, group)
    server.records(group.owner, group.host(group.owner, key(), "https://other.example"))
    server.records(group.owner, server.host_record(group, group.owner, on=False))
    reply = server.changes(ravi, {group.id: None})
    assert reply["not_here"] == [group.id] and reply["in"] == [] and reply["groups"] == []
    assert server.records(ravi, group.share(ravi, URL)) == [("refused", "not_here")]
