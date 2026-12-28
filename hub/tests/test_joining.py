import base64
import hashlib
import re
from datetime import datetime
from urllib.parse import parse_qs, urlsplit

from conftest import expect, parallel, picture, upload


def people(hub):
    owner = hub.user(handle="owner", public=True, name="Owen")
    member = hub.user(handle="member", public=True)
    target = hub.user(handle="target", public=True)
    return owner, member, target, hub.group(owner, member)


def ask(actor, group, who):
    return actor.post(f"/groups/{group}/requests", {"user_id": who.id})


def test_request_and_accept(hub):
    owner, member, target, group = people(hub)
    created = expect(ask(member, group, target), 201)
    assert (created["from"]["id"], created["to"]["id"]) == (member.id, target.id)
    assert created["group"] == {"id": group, "name": "Family", "photo_url": None, "member_count": 2}
    life = datetime.fromisoformat(created["expires_at"]) - datetime.fromisoformat(created["created_at"])
    assert life.days == 14
    again = ask(owner, group, target)
    assert (again.status_code, again.json()["id"]) == (200, created["id"])

    assert expect(target.get("/requests"), 200)["incoming"] == [created]
    assert expect(member.get("/requests"), 200)["sent"] == [created]
    assert expect(owner.get("/requests"), 200) == {"incoming": [], "sent": []}
    expect(target.get(f"/groups/{group}"), 404)  # nobody joins until they accept

    # Others can't touch it; the other party may see it but not answer it.
    expect(owner.post(f"/requests/{created['id']}/accept"), 404)
    expect(owner.post(f"/requests/{created['id']}/decline"), 404)
    expect(owner.delete(f"/requests/{created['id']}"), 404)
    expect(member.post(f"/requests/{created['id']}/accept"), 403, "forbidden")
    expect(member.post(f"/requests/{created['id']}/decline"), 403, "forbidden")
    expect(target.delete(f"/requests/{created['id']}"), 403, "forbidden")

    joined = expect(target.post(f"/requests/{created['id']}/accept"), 200)
    assert (joined["id"], joined["role"], joined["member_count"]) == (group, "member", 3)
    expect(target.post(f"/requests/{created['id']}/accept"), 404)
    expect(ask(member, group, target), 409, "already_member")
    expect(ask(member, group, member), 409, "already_member")


def test_who_cannot_be_asked(hub):
    owner, member, _, group = people(hub)
    private = hub.user(handle="private")
    expect(ask(member, group, private), 404, "not_found")
    expect(member.post(f"/groups/{group}/requests", {"user_id": "00000000-0000-0000-0000-000000000000"}), 404)
    expect(member.post(f"/groups/{group}/requests", {"user_id": "nonsense"}), 422, "invalid")


def test_decline_cancel_and_expiry(hub):
    owner, member, target, group = people(hub)
    first = expect(ask(member, group, target), 201)["id"]
    expect(target.post(f"/requests/{first}/decline"), 204)
    expect(target.post(f"/requests/{first}/accept"), 404)
    second = expect(ask(member, group, target), 201)["id"]
    expect(member.delete(f"/requests/{second}"), 204)
    expect(target.post(f"/requests/{second}/accept"), 404)
    third = expect(ask(member, group, target), 201)["id"]
    hub.sql("UPDATE requests SET expires_at = now() - interval '1 second'")
    assert expect(target.get("/requests"), 200)["incoming"] == []
    expect(target.post(f"/requests/{third}/accept"), 404)
    fourth = expect(ask(owner, group, target), 201)["id"]
    assert fourth != third
    expect(target.post("/requests/nonsense/accept"), 404)


def test_accepting_twice_at_once(hub):
    owner, _, _, group = people(hub)
    for i in range(5):
        target = hub.user(handle=f"twice{i}", public=True)
        request = expect(ask(owner, group, target), 201)["id"]
        replies = parallel(*[lambda: target.post(f"/requests/{request}/accept")] * 3)
        assert sorted(r.status_code for r in replies) == [200, 404, 404]


def test_two_members_asking_at_once(hub):
    owner, member, _, group = people(hub)
    for i in range(5):
        target = hub.user(handle=f"both{i}", public=True)
        replies = parallel(lambda: ask(owner, group, target), lambda: ask(member, group, target))
        assert sorted(r.status_code for r in replies) == [200, 201]
        assert replies[0].json()["id"] == replies[1].json()["id"]


def test_a_request_ends_when_its_sender_leaves(hub):
    owner, member, target, group = people(hub)
    request = expect(ask(member, group, target), 201)["id"]
    expect(member.delete(f"/groups/{group}/members/{member.id}"), 204)
    assert expect(target.get("/requests"), 200)["incoming"] == []
    expect(target.post(f"/requests/{request}/accept"), 404)


def test_removed_people_come_back_only_through_the_owner(hub):
    owner, member, target, group = people(hub)
    hub.add(group, target)
    code = hub.invite(member, group)["code"]
    expect(owner.delete(f"/groups/{group}/members/{target.id}"), 204)
    expect(target.post(f"/invites/{code}/join"), 404, "invite_invalid")
    code = hub.invite(member, group)["code"]
    expect(target.post(f"/invites/{code}/join"), 403, "removed_from_group")
    expect(ask(member, group, target), 403, "forbidden")
    request = expect(ask(owner, group, target), 201)["id"]
    expect(target.post(f"/requests/{request}/accept"), 200)
    # Coming back clears it: leaving by choice leaves the links open.
    expect(target.delete(f"/groups/{group}/members/{target.id}"), 204)
    expect(target.post(f"/invites/{code}/join"), 200)


def test_a_former_owners_request_does_not_bring_someone_back(hub):
    owner, member, target, group = people(hub)
    hub.add(group, target)
    expect(owner.delete(f"/groups/{group}/members/{target.id}"), 204)
    old = expect(ask(owner, group, target), 201)["id"]
    expect(owner.post(f"/groups/{group}/owner", {"user_id": member.id}), 200)
    expect(target.post(f"/requests/{old}/accept"), 404)
    new = expect(ask(member, group, target), 201)["id"]
    assert new != old
    expect(target.post(f"/requests/{new}/accept"), 200)


def test_invites(hub):
    owner, member, target, group = people(hub)
    expect(owner.put(f"/groups/{group}/photo", files=upload(picture())), 200)
    invite = hub.invite(member, group)
    assert set(invite) == {"id", "code", "url", "expires_at"}
    assert invite["url"] == f"https://hub.test/i/{invite['code']}"
    assert len(base64.urlsafe_b64decode(invite["code"] + "==")) >= 16
    [(stored,)] = hub.sql("SELECT code_hash FROM invites")
    assert bytes(stored) == hashlib.sha256(invite["code"].encode()).digest()

    seen = expect(hub.client.get(f"/v1/invites/{invite['code']}"), 200)
    assert seen["group"]["name"] == "Family" and seen["group"]["member_count"] == 2
    assert seen["group"]["photo_url"].startswith("https://hub.test/v1/images/")
    assert seen["invited_by"] == {"name": member.name}
    assert set(seen) == {"group", "invited_by", "expires_at"}
    life = datetime.fromisoformat(seen["expires_at"]) - datetime.now().astimezone()
    assert life.days == 6

    mine = hub.invite(owner, group)
    listed = expect(member.get(f"/groups/{group}/invites"), 200)["invites"]
    assert [(i["id"], i["created_by"]["id"]) for i in listed] == [(invite["id"], member.id)]
    assert "code" not in listed[0]
    everyone = expect(owner.get(f"/groups/{group}/invites"), 200)["invites"]
    assert {i["id"] for i in everyone} == {invite["id"], mine["id"]}

    joined = expect(target.post(f"/invites/{invite['code']}/join"), 200)
    assert (joined["id"], joined["member_count"]) == (group, 3)
    assert expect(target.post(f"/invites/{invite['code']}/join"), 200)["member_count"] == 3


def test_a_removal_ends_every_invite(hub):
    owner, member, target = hub.user(), hub.user(), hub.user()
    group = hub.group(owner, member, target)
    elsewhere = hub.invite(owner, hub.group(owner))
    codes = [hub.invite(person, group)["code"] for person in (owner, member, target)]
    expect(target.delete(f"/groups/{group}/members/{target.id}"), 204)  # leaving ends theirs only
    seen = [hub.client.get(f"/v1/invites/{code}").status_code for code in codes]
    assert seen == [200, 200, 404]
    hub.add(group, target)
    expect(owner.delete(f"/groups/{group}/members/{target.id}"), 204)
    for code in codes:
        # The same person with a new account
        expect(hub.user().post(f"/invites/{code}/join"), 404, "invite_invalid")
    expect(target.get(f"/invites/{elsewhere['code']}"), 200)


def test_cancelling_invites(hub):
    owner, member, target, group = people(hub)
    third = hub.user()
    hub.add(group, third)
    other_group = hub.group(target)
    theirs = hub.invite(member, group)
    elsewhere = hub.invite(target, other_group)
    expect(third.delete(f"/groups/{group}/invites/{theirs['id']}"), 404)
    expect(owner.delete(f"/groups/{group}/invites/{elsewhere['id']}"), 404)
    expect(owner.delete(f"/groups/{group}/invites/nonsense"), 404)
    expect(member.delete(f"/groups/{group}/invites/{theirs['id']}"), 204)
    expect(hub.client.get(f"/v1/invites/{theirs['code']}"), 404, "invite_invalid")
    expect(target.post(f"/invites/{theirs['code']}/join"), 404, "invite_invalid")
    by_third = hub.invite(third, group)
    expect(owner.delete(f"/groups/{group}/invites/{by_third['id']}"), 204)
    expect(hub.client.get(f"/v1/invites/{elsewhere['code']}"), 200)


def test_an_invite_stops_when_its_creator_leaves_or_it_expires(hub):
    owner, member, target, group = people(hub)
    for leaver in (member, owner):
        code = hub.invite(member, group)["code"]
        expect(leaver.delete(f"/groups/{group}/members/{member.id}"), 204)
        expect(target.post(f"/invites/{code}/join"), 404, "invite_invalid")
        hub.add(group, member)
        expect(target.post(f"/invites/{code}/join"), 404, "invite_invalid")
    code = hub.invite(owner, group)["code"]
    hub.sql("UPDATE invites SET expires_at = now() - interval '1 second'")
    expect(hub.client.get(f"/v1/invites/{code}"), 404, "invite_invalid")
    expect(target.post(f"/invites/{code}/join"), 404, "invite_invalid")
    assert expect(owner.get(f"/groups/{group}/invites"), 200) == {"invites": []}


def test_joining_while_the_invite_is_cancelled_or_twice(hub):
    owner, _, _, group = people(hub)
    for _ in range(5):
        joiner = hub.user()
        invite = hub.invite(owner, group)
        url = f"/invites/{invite['code']}/join"
        replies = parallel(lambda: joiner.post(url), lambda: joiner.post(url))
        assert [r.status_code for r in replies] == [200, 200]
        late = hub.user()
        joined, cancelled = parallel(
            lambda: late.post(url), lambda: owner.delete(f"/groups/{group}/invites/{invite['id']}")
        )
        assert cancelled.status_code == 204 and joined.status_code in (200, 404)


def test_invite_page(hub):
    owner = hub.user()
    group = hub.group(owner, name='<script>alert("x")</script>&')
    code = hub.invite(owner, group)["code"]
    reply = hub.client.get(f"/i/{code}")
    assert reply.status_code == 200 and reply.headers["content-type"].startswith("text/html")
    assert "<script" not in reply.text
    assert "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;" in reply.text
    csp = reply.headers["content-security-policy"]
    assert "default-src 'none'" in csp and "unsafe" not in csp and "script-src" not in csp
    style = re.search(r"<style>(.*?)</style>", reply.text).group(1)
    assert base64.b64encode(hashlib.sha256(style.encode()).digest()).decode() in csp
    assert reply.headers["referrer-policy"] == "no-referrer"
    assert "noindex" in reply.headers["x-robots-tag"] and 'content="noindex' in reply.text
    assert reply.headers["x-content-type-options"] == "nosniff"
    link = re.search(r'href="([^"]*)"', reply.text).group(1).replace("&amp;", "&")
    assert link.startswith("superbrain://invite?")
    assert parse_qs(urlsplit(link).query) == {"hub": ["https://hub.test"], "code": [code]}


def test_invite_page_for_a_bad_code(hub):
    for code in ("nope", "%3Cscript%3E", "a" * 3000):
        reply = hub.client.get(f"/i/{code}")
        assert reply.status_code == 404 and "no longer valid" in reply.text
        assert "<script" not in reply.text and code not in reply.text
        assert "default-src 'none'" in reply.headers["content-security-policy"]
        assert reply.headers["referrer-policy"] == "no-referrer"


def test_looking_at_invites_is_limited(hub):
    replies = [hub.client.get("/v1/invites/x").status_code for _ in range(120)]
    assert set(replies) == {404}
    expect(hub.client.get("/v1/invites/x"), 429, "slow_down")
    page = hub.client.get("/i/x")
    assert page.status_code == 429 and page.headers["retry-after"]
