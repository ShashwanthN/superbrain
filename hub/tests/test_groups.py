from conftest import expect, parallel, picture, upload


def test_create_rename_photo_delete(hub):
    owner, member = hub.user(), hub.user()
    for name in ("", "   ", "x" * 51, "a\nb"):
        expect(owner.post("/groups", {"name": name}), 422, "invalid")
    expect(owner.post("/groups", {}), 422, "invalid")
    created = expect(owner.post("/groups", {"name": " Trips "}), 201)
    assert (created["name"], created["role"], created["member_count"], created["photo_url"]) == (
        "Trips", "owner", 1, None,
    )
    group = created["id"]
    hub.add(group, member)
    assert expect(owner.patch(f"/groups/{group}", {"name": "x" * 50}), 200)["name"] == "x" * 50
    url = expect(owner.put(f"/groups/{group}/photo", files=upload(picture())), 200)["photo_url"]
    file = hub.settings.image_dir / url.rsplit("/", 1)[1]
    assert file.is_file()
    assert expect(owner.delete(f"/groups/{group}/photo"), 200)["photo_url"] is None
    assert not file.exists()
    url = expect(owner.put(f"/groups/{group}/photo", files=upload(picture())), 200)["photo_url"]
    hub.invite(member, group)
    expect(owner.delete(f"/groups/{group}"), 204)
    assert not (hub.settings.image_dir / url.rsplit("/", 1)[1]).exists()
    expect(member.get(f"/groups/{group}"), 404)
    assert hub.sql("SELECT count(*) FROM memberships") == [(0,)]
    assert hub.sql("SELECT count(*) FROM invites") == [(0,)]


def test_leaving_removing_and_handing_over(hub):
    owner, member, other, stranger = (hub.user() for _ in range(4))
    group = hub.group(owner, member, other)
    expect(owner.delete(f"/groups/{group}/members/{owner.id}"), 409, "owner_must_hand_over")
    expect(owner.delete(f"/groups/{group}/members/{stranger.id}"), 404)
    expect(owner.delete(f"/groups/{group}/members/nonsense"), 404)
    expect(owner.post(f"/groups/{group}/owner", {"user_id": stranger.id}), 404, "not_found")
    expect(owner.post(f"/groups/{group}/owner", {"user_id": "nonsense"}), 422, "invalid")

    expect(member.delete(f"/groups/{group}/members/{member.id}"), 204)
    expect(member.get(f"/groups/{group}"), 404)
    expect(member.delete(f"/groups/{group}/members/{member.id}"), 404)

    assert expect(owner.post(f"/groups/{group}/owner", {"user_id": owner.id}), 200)["role"] == "owner"
    handed = expect(owner.post(f"/groups/{group}/owner", {"user_id": other.id}), 200)
    assert (handed["role"], handed["owner"]["id"]) == ("member", other.id)
    expect(owner.patch(f"/groups/{group}", {"name": "No"}), 403)
    expect(owner.delete(f"/groups/{group}/members/{owner.id}"), 204)


def test_group_limit_per_person(hub):
    person = hub.user()
    hub.fill_groups(person, 49)
    expect(person.post("/groups", {"name": "Fiftieth"}), 201)
    expect(person.post("/groups", {"name": "One more"}), 409, "too_many_groups")


def test_the_last_group_slot_goes_once(hub):
    person, friend = hub.user(), hub.user()
    code = hub.invite(friend, hub.group(friend))["code"]
    hub.fill_groups(person, 49)
    calls = [lambda: person.post("/groups", {"name": "New"})] * 5
    replies = parallel(*calls, lambda: person.post(f"/invites/{code}/join"))
    assert sum(r.status_code in (200, 201) for r in replies) == 1
    assert all(r.status_code != 409 or r.json()["error"]["code"] == "too_many_groups" for r in replies)
    assert hub.sql("SELECT count(*) FROM memberships WHERE user_id = :i", i=person.id) == [(50,)]


def test_member_limit_and_the_101st_member(hub):
    owner = hub.user(handle="owner", public=True)
    group = hub.group(owner)
    code = hub.invite(owner, group)["code"]
    hub.fill(group, 99)
    asked = hub.user(handle="asked", public=True)
    request = expect(owner.post(f"/groups/{group}/requests", {"user_id": asked.id}), 201)
    joiners = [hub.user() for _ in range(7)]
    calls = [lambda j=j: j.post(f"/invites/{code}/join") for j in joiners]
    replies = parallel(*calls, lambda: asked.post(f"/requests/{request['id']}/accept"))
    assert sorted(r.status_code for r in replies) == [200] + [409] * 7
    assert {r.json()["error"]["code"] for r in replies if r.status_code == 409} == {"group_full"}
    assert expect(owner.get(f"/groups/{group}"), 200)["member_count"] == 100


def test_handing_over_to_someone_who_is_leaving(hub):
    for _ in range(8):
        owner, heir = hub.user(), hub.user()
        group = hub.group(owner, heir)
        handed, left = parallel(
            lambda: owner.post(f"/groups/{group}/owner", {"user_id": heir.id}),
            lambda: heir.delete(f"/groups/{group}/members/{heir.id}"),
        )
        assert (handed.status_code, left.status_code) in ((200, 409), (404, 204))
        assert hub.sql(
            "SELECT count(*) FROM groups g JOIN memberships m ON m.group_id = g.id "
            "AND m.user_id = g.owner_id WHERE g.id = :g", g=group
        ) == [(1,)]


def test_owner_leaving_while_handing_over(hub):
    for _ in range(8):
        owner, heir = hub.user(), hub.user()
        group = hub.group(owner, heir)
        handed, left = parallel(
            lambda: owner.post(f"/groups/{group}/owner", {"user_id": heir.id}),
            lambda: owner.delete(f"/groups/{group}/members/{owner.id}"),
        )
        assert handed.status_code == 200 and left.status_code in (204, 409)


def test_two_handovers_at_once(hub):
    for _ in range(5):
        owner, a, b = hub.user(), hub.user(), hub.user()
        group = hub.group(owner, a, b)
        replies = parallel(
            lambda: owner.post(f"/groups/{group}/owner", {"user_id": a.id}),
            lambda: owner.post(f"/groups/{group}/owner", {"user_id": b.id}),
        )
        assert sorted(r.status_code for r in replies) == [200, 403]


def test_removal_and_account_deletion_at_once(hub):
    for _ in range(5):
        owner, member = hub.user(), hub.user()
        group = hub.group(owner, member)
        removed, deleted = parallel(
            lambda: owner.delete(f"/groups/{group}/members/{member.id}"),
            lambda: member.request("DELETE", "/me", json={"confirm": "DELETE"}),
        )
        assert removed.status_code in (204, 404) and deleted.status_code == 204
