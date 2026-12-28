"""Every route, as signed out, outsider, member, owner and blocked person."""

import uuid

import pytest
from conftest import expect, parallel, picture, upload

X = str(uuid.uuid4())

# Every route that needs a phone key.
SIGNED_IN = [
    ("DELETE", "/auth/session"),
    ("GET", "/me"),
    ("PATCH", "/me"),
    ("PUT", "/me/photo"),
    ("DELETE", "/me/photo"),
    ("GET", "/me/devices"),
    ("DELETE", f"/me/devices/{X}"),
    ("GET", "/me/export"),
    ("DELETE", "/me"),
    ("GET", "/people?handle=abc"),
    ("GET", "/blocks"),
    ("PUT", f"/blocks/{X}"),
    ("DELETE", f"/blocks/{X}"),
    ("POST", "/groups"),
    ("GET", "/groups"),
    ("GET", f"/groups/{X}"),
    ("PATCH", f"/groups/{X}"),
    ("PUT", f"/groups/{X}/photo"),
    ("DELETE", f"/groups/{X}/photo"),
    ("DELETE", f"/groups/{X}"),
    ("GET", f"/groups/{X}/members"),
    ("DELETE", f"/groups/{X}/members/{X}"),
    ("POST", f"/groups/{X}/owner"),
    ("POST", f"/groups/{X}/requests"),
    ("GET", "/requests"),
    ("POST", f"/requests/{X}/accept"),
    ("POST", f"/requests/{X}/decline"),
    ("DELETE", f"/requests/{X}"),
    ("POST", f"/groups/{X}/invites"),
    ("GET", f"/groups/{X}/invites"),
    ("DELETE", f"/groups/{X}/invites/{X}"),
    ("POST", "/invites/abc/join"),
    ("PUT", f"/shares/{X}"),
    ("DELETE", f"/shares/{X}"),
    ("DELETE", f"/posts/{X}"),
    ("POST", f"/posts/{X}/retry"),
    ("POST", "/changes"),
    ("POST", "/servers"),
    ("GET", "/servers"),
    ("DELETE", f"/servers/{X}"),
]

# Every route that needs a server key.
SERVER = [
    ("POST", "/jobs/claim"),
    ("POST", f"/jobs/{X}/renew"),
    ("POST", f"/jobs/{X}/result"),
    ("POST", f"/jobs/{X}/fail"),
]

PUBLIC = {
    ("GET", "/v1/hub"),
    ("POST", "/v1/auth/code"),
    ("POST", "/v1/auth/verify"),
    ("GET", "/v1/invites/{code}"),
    ("GET", "/v1/images/{name}"),
    ("GET", "/i/{code}"),
}

# (method, path under the group, body)
MEMBER_ROUTES = [
    ("GET", "", None),
    ("GET", "/members", None),
    ("POST", "/requests", {"user_id": X}),
    ("POST", "/invites", None),
    ("GET", "/invites", None),
    ("DELETE", "/invites/" + X, None),
    ("DELETE", "/members/{self}", None),
]
OWNER_ROUTES = [
    ("PATCH", "", {"name": "New"}),
    ("PUT", "/photo", "file"),
    ("DELETE", "/photo", None),
    ("DELETE", "", None),
    ("POST", "/owner", {"user_id": X}),
    ("DELETE", "/members/" + X, None),
]


def send(actor, method, path, body):
    if body == "file":
        return actor.request(method, path, files=upload(picture()))
    return actor.request(method, path, json=body)


def test_the_route_lists_cover_every_route(hub):
    """A new route has to be added to these lists."""
    listed = set()
    for method, path in SIGNED_IN + SERVER:
        listed.add((method, "/v1" + path.split("?")[0].replace(X, "{}").replace("/abc/", "/{}/")))
    routes = set()

    def walk(items, prefix=""):
        for route in items:
            if hasattr(route, "methods"):
                for method in route.methods - {"HEAD"}:
                    routes.add((method, prefix + route.path))
            else:
                walk(route.original_router.routes, prefix + route.include_context.prefix)

    walk(hub.app.router.routes)
    import re

    wanted = {(m, re.sub(r"\{[^}]*\}", "{}", p)) for m, p in routes - PUBLIC}
    assert wanted == listed


@pytest.mark.parametrize("method,path", SIGNED_IN)
def test_signed_out(hub, method, path):
    for headers in (
        {},
        {"Authorization": "Bearer sbu_wrong"},
        {"Authorization": "Bearer sbs_" + "a" * 43},
        {"Authorization": "Basic abc"},
    ):
        response = hub.client.request(method, "/v1" + path, headers=headers)
        expect(response, 401, "unauthorized")


def test_outsider_and_blocked_person_get_404_everywhere(hub):
    owner, member, outsider, blocked = hub.user(), hub.user(), hub.user(), hub.user()
    group = hub.group(owner, member, blocked)
    expect(owner.delete(f"/groups/{group}/members/{blocked.id}"), 204)
    expect(owner.put(f"/blocks/{blocked.id}"), 204)
    for actor in (outsider, blocked):
        for method, path, body in MEMBER_ROUTES + OWNER_ROUTES:
            path = f"/groups/{group}" + path.replace("{self}", actor.id)
            expect(send(actor, method, path, body), 404, "not_found")
    # Exactly as for a group that doesn't exist, or an ID that isn't one.
    for missing in (X, "nonsense"):
        for method, path, body in MEMBER_ROUTES + OWNER_ROUTES:
            expect(send(owner, method, f"/groups/{missing}" + path.replace("{self}", owner.id), body), 404)
    # A bad body gives an outsider nothing away.
    expect(outsider.patch(f"/groups/{group}", {"name": 5}), 404)
    assert expect(owner.get(f"/groups/{group}"), 200)["name"] == "Family"


def test_member_may_not_do_owner_things(hub):
    owner, member, other = hub.user(), hub.user(), hub.user()
    group = hub.group(owner, member, other)
    for method, path, body in OWNER_ROUTES:
        path = f"/groups/{group}" + path
        expect(send(member, method, path, body), 403, "forbidden")
    expect(member.delete(f"/groups/{group}/members/{other.id}"), 403, "forbidden")
    expect(member.delete(f"/groups/{group}/members/{owner.id}"), 403, "forbidden")
    assert expect(member.get(f"/groups/{group}"), 200)["role"] == "member"
    assert not list(hub.settings.image_dir.glob("*.partial"))


def test_member_and_owner_can_read(hub):
    owner, member = hub.user(), hub.user()
    group = hub.group(owner, member)
    for actor, role in ((owner, "owner"), (member, "member")):
        shown = expect(actor.get(f"/groups/{group}"), 200)
        assert (shown["role"], shown["member_count"], shown["owner"]["id"]) == (role, 2, owner.id)
        assert shown["created_at"].endswith("Z")
        members = expect(actor.get(f"/groups/{group}/members"), 200)["members"]
        assert [(m["person"]["id"], m["role"]) for m in members] == [
            (owner.id, "owner"),
            (member.id, "member"),
        ]
        assert "email" not in members[0]["person"]
        assert [g["id"] for g in expect(actor.get("/groups"), 200)["groups"]] == [group]


def test_a_blocked_member_still_sees_the_shared_group(hub):
    owner, member = hub.user(), hub.user()
    group = hub.group(owner, member)
    expect(owner.put(f"/blocks/{member.id}"), 204)
    expect(member.get(f"/groups/{group}"), 200)
    assert parallel(lambda: member.get(f"/groups/{group}/members"))[0].status_code == 200


@pytest.mark.parametrize("method,path", SERVER)
def test_server_routes_refuse_everyone_else(hub, method, path):
    person = hub.user()
    for headers in (
        {},
        {"Authorization": "Bearer sbs_wrong"},
        {"Authorization": "Basic abc"},
        person.headers,  # a phone key
    ):
        response = hub.client.request(method, "/v1" + path, headers=headers, json={})
        expect(response, 401, "unauthorized")


def test_who_may_touch_a_post(hub):
    owner, sharer, member, outsider = hub.user(), hub.user(), hub.user(), hub.user()
    group = hub.group(owner, sharer, member)
    post = hub.share(sharer, group)["posts"][0]["id"]
    for actor, path in ((outsider, f"/posts/{post}"), (member, f"/posts/{X}"), (member, "/posts/nonsense")):
        expect(actor.delete(path), 404, "not_found")
        expect(actor.post(path + "/retry"), 404, "not_found")
    expect(member.delete(f"/posts/{post}"), 403, "forbidden")
    expect(member.post(f"/posts/{post}/retry"), 403, "forbidden")  # not failed
    # A sharer who left has no access left.
    expect(sharer.delete(f"/groups/{group}/members/{sharer.id}"), 204)
    expect(sharer.delete(f"/posts/{post}"), 404, "not_found")
    expect(sharer.post(f"/posts/{post}/retry"), 404, "not_found")
    expect(owner.delete(f"/posts/{post}"), 204)
    expect(owner.delete(f"/posts/{post}"), 404, "not_found")


def test_a_server_key_opens_nothing_but_jobs(hub):
    person = hub.user()
    worker = hub.worker(person)
    for method, path in SIGNED_IN:
        response = hub.client.request(method, "/v1" + path, headers=worker.headers)
        expect(response, 401, "unauthorized")


def test_servers_are_their_owners_alone(hub):
    owner, other = hub.user(), hub.user()
    worker = hub.worker(owner)
    assert expect(other.get("/servers"), 200) == {"servers": []}
    expect(other.delete(f"/servers/{worker.id}"), 404, "not_found")
    expect(worker.claim(), 204)
