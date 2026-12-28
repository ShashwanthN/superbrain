import json

from conftest import expect, parallel, picture, upload


def test_profile(hub):
    person = hub.user()
    expect(person.patch("/me", {"is_public": True}), 422, "handle_required")
    for bad in ("ab", "a" * 21, "Asha", "a-b-c", "abc\n", ""):
        expect(person.patch("/me", {"handle": bad}), 422, "invalid")
    for body in ({"name": ""}, {"name": "x" * 51}, {"name": "a\u0000b"}, {"name": None},
                 {"is_public": "yes"}, {"handle": None}):
        expect(person.patch("/me", body), 422, "invalid")
    changed = expect(
        person.patch("/me", {"handle": "asha_1", "name": " Asha ", "is_public": True, "extra": 1}), 200
    )
    assert (changed["handle"], changed["name"], changed["is_public"]) == ("asha_1", "Asha", True)
    assert expect(person.get("/me"), 200) == changed
    # An unpaired surrogate can't reach the database.
    reply = person.client.patch(
        "/v1/me", content=b'{"name": "\\ud800"}',
        headers=person.headers | {"Content-Type": "application/json"},
    )
    assert reply.status_code == 422
    other = hub.user()
    expect(other.patch("/me", {"handle": "asha_1"}), 409, "handle_taken")
    expect(person.patch("/me", {"handle": "asha_1"}), 200)


def test_two_people_taking_one_handle(hub):
    for i in range(5):
        one, two = hub.user(), hub.user()
        replies = parallel(
            lambda: one.patch("/me", {"handle": f"same_{i}"}),
            lambda: two.patch("/me", {"handle": f"same_{i}"}),
        )
        assert sorted(r.status_code for r in replies) == [200, 409]


def test_photo(hub):
    person = hub.user()
    first = expect(person.put("/me/photo", files=upload(picture())), 200)["photo_url"]
    assert first.startswith("https://hub.test/v1/images/") and first.endswith(".webp")
    name = first.rsplit("/", 1)[1]
    assert (hub.settings.image_dir / name).is_file()
    second = expect(person.put("/me/photo", files=upload(picture("JPEG"))), 200)["photo_url"]
    assert second != first and not (hub.settings.image_dir / name).exists()
    assert expect(person.delete("/me/photo"), 200)["photo_url"] is None
    assert not (hub.settings.image_dir / second.rsplit("/", 1)[1]).exists()


def test_parallel_photo_uploads_leave_one_file(hub):
    person = hub.user()
    before = set(hub.settings.image_dir.iterdir())
    replies = parallel(*[lambda: person.put("/me/photo", files=upload(picture()))] * 4)
    assert {r.status_code for r in replies} == {200}
    assert len(set(hub.settings.image_dir.iterdir()) - before) == 1


def test_devices(hub):
    person, other = hub.user(), hub.user()
    hub.ask_for_code(person.email)
    second = expect(hub.verify(person.email, hub.code_for(person.email), device_name="Tablet"), 200)
    devices = expect(person.get("/me/devices"), 200)["devices"]
    assert [(d["name"], d["current"]) for d in devices] == [("Test phone", True), ("Tablet", False)]
    tablet = devices[1]["id"]
    expect(other.delete(f"/me/devices/{tablet}"), 404, "not_found")
    expect(person.delete("/me/devices/nonsense"), 404)
    expect(person.delete(f"/me/devices/{tablet}"), 204)
    reply = hub.client.get("/v1/me", headers={"Authorization": "Bearer " + second["key"]})
    expect(reply, 401, "unauthorized")


def test_export(hub):
    me = hub.user(handle="me_here", public=True)
    friend = hub.user(handle="friend", public=True, name="Friend")
    nuisance = hub.user(handle="nuisance", public=True)
    group = hub.group(me)
    other = hub.group(friend, me, name="Theirs")
    request = expect(me.post(f"/groups/{group}/requests", {"user_id": friend.id}), 201)
    expect(friend.post(f"/requests/{request['id']}/decline"), 204)
    invite = hub.invite(me, other)
    expect(friend.delete(f"/groups/{other}/members/{me.id}"), 204)
    expect(me.put(f"/blocks/{nuisance.id}"), 204)

    exported = expect(me.get("/me/export"), 200)
    assert exported["user"]["email"] == me.email
    assert [g["name"] for g in exported["groups"]] == ["Family"]
    assert exported["groups"][0]["joined_at"]
    # A sender isn't told that it was declined.
    assert [(r["direction"], r["status"]) for r in exported["requests"]] == [("sent", "closed")]
    assert exported["removed_from"][0]["group_id"] == other
    assert [b["person"]["id"] for b in exported["blocked"]] == [nuisance.id]
    text = json.dumps(exported)
    assert friend.email not in text and invite["code"] not in text and me.key not in text
    theirs = expect(friend.get("/me/export"), 200)
    assert [(r["direction"], r["status"]) for r in theirs["requests"]] == [("received", "declined")]


def test_delete_account(hub):
    me, friend = hub.user(), hub.user()
    shared = hub.group(me, friend, name="Shared")
    alone = hub.group(me, name="Alone")
    theirs = hub.group(friend, me, name="Theirs")
    photo = expect(me.put("/me/photo", files=upload(picture())), 200)["photo_url"]
    alone_photo = expect(me.put(f"/groups/{alone}/photo", files=upload(picture())), 200)["photo_url"]
    hub.invite(me, theirs)
    hub.ask_for_code(me.email)

    for body in ({}, {"confirm": "delete"}):
        expect(me.request("DELETE", "/me", json=body), 422, "invalid")
    reply = me.request("DELETE", "/me", json={"confirm": "DELETE"})
    expect(reply, 409, "owns_groups")
    assert reply.json()["error"]["groups"] == [{"id": shared, "name": "Shared"}]
    expect(me.get("/me"), 200)

    expect(me.post(f"/groups/{shared}/owner", {"user_id": friend.id}), 200)
    expect(me.request("DELETE", "/me", json={"confirm": "DELETE"}), 204)
    expect(me.get("/me"), 401, "unauthorized")
    for url in (photo, alone_photo):
        assert not (hub.settings.image_dir / url.rsplit("/", 1)[1]).exists()
    assert {g["name"] for g in expect(friend.get("/groups"), 200)["groups"]} == {"Shared", "Theirs"}
    assert expect(friend.get(f"/groups/{theirs}"), 200)["member_count"] == 1
    assert expect(friend.get(f"/groups/{theirs}/invites"), 200) == {"invites": []}
    assert hub.sql("SELECT count(*) FROM users") == [(1,)]
    assert hub.sql("SELECT count(*) FROM login_codes") == [(0,)]


def test_deleting_while_someone_joins(hub):
    """The joiner either makes it in first, blocking the deletion, or finds nothing."""
    for _ in range(5):
        owner, joiner = hub.user(), hub.user()
        group = hub.group(owner)
        code = hub.invite(owner, group)["code"]
        deleted, joined = parallel(
            lambda: owner.request("DELETE", "/me", json={"confirm": "DELETE"}),
            lambda: joiner.post(f"/invites/{code}/join"),
        )
        assert (deleted.status_code, joined.status_code) in ((204, 404), (409, 200))


def test_deleting_while_being_handed_a_group(hub):
    for _ in range(5):
        owner, heir = hub.user(), hub.user()
        group = hub.group(owner, heir)
        deleted, handed = parallel(
            lambda: heir.request("DELETE", "/me", json={"confirm": "DELETE"}),
            lambda: owner.post(f"/groups/{group}/owner", {"user_id": heir.id}),
        )
        assert (deleted.status_code, handed.status_code) in ((204, 404), (409, 200))
