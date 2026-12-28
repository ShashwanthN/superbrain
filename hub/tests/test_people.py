from conftest import expect, parallel

from app import ratelimit


def names(response):
    return [p["handle"] for p in expect(response, 200)["people"]]


def test_search_finds_public_profiles_by_prefix(hub):
    me = hub.user(handle="ash_me", public=True)
    hub.user(handle="ash", public=True)
    hub.user(handle="ashley", public=True)
    hub.user(handle="ash_private")
    hub.user(handle="bash", public=True)
    assert names(me.get("/people?handle=ash")) == ["ash", "ashley"]
    assert names(me.get("/people?handle=ASH")) == ["ash", "ashley"]
    assert names(me.get("/people?handle=ash_")) == []  # _ is not a wildcard
    for bad in ("", "as", "a%25h", "a b"):
        expect(me.get(f"/people?handle={bad}"), 422, "invalid")
    expect(me.get("/people"), 422, "invalid")
    person = expect(me.get("/people?handle=ashl"), 200)["people"][0]
    assert set(person) == {"id", "handle", "name", "photo_url"}


def test_search_returns_twenty_and_is_limited(hub):
    me = hub.user()
    for i in range(22):
        hub.user(handle=f"many{i:02d}", public=True)
    assert len(names(me.get("/people?handle=many"))) == 20
    limit, _ = ratelimit.LIMITS["people"]
    replies = [me.get("/people?handle=many").status_code for _ in range(limit)]
    assert replies[-1] == 429


def test_blocking(hub):
    me = hub.user(handle="me_me", public=True)
    them = hub.user(handle="them", public=True)
    mine, theirs = hub.group(me), hub.group(them)
    to_them = expect(me.post(f"/groups/{mine}/requests", {"user_id": them.id}), 201)
    to_me = expect(them.post(f"/groups/{theirs}/requests", {"user_id": me.id}), 201)

    expect(me.put(f"/blocks/{them.id}"), 204)
    expect(me.put(f"/blocks/{them.id}"), 204)
    assert [p["id"] for p in expect(me.get("/blocks"), 200)["people"]] == [them.id]
    assert expect(them.get("/blocks"), 200) == {"people": []}
    for actor in (me, them):
        assert expect(actor.get("/requests"), 200) == {"incoming": [], "sent": []}
    expect(me.post(f"/requests/{to_me['id']}/accept"), 404)
    expect(them.post(f"/requests/{to_them['id']}/accept"), 404)
    # Neither finds the other, and the blocked person isn't told.
    assert names(them.get("/people?handle=me_")) == []
    assert names(me.get("/people?handle=the")) == []
    expect(them.post(f"/groups/{theirs}/requests", {"user_id": me.id}), 404, "not_found")
    expect(me.post(f"/groups/{mine}/requests", {"user_id": them.id}), 404, "not_found")

    expect(them.delete(f"/blocks/{me.id}"), 204)  # not theirs to lift
    assert names(them.get("/people?handle=me_")) == []
    expect(me.delete(f"/blocks/{them.id}"), 204)
    assert names(them.get("/people?handle=me_")) == ["me_me"]
    expect(them.post(f"/groups/{theirs}/requests", {"user_id": me.id}), 201)


def test_a_block_reveals_nobody(hub):
    me, them, gone = hub.user(), hub.user("asha", name="Asha"), hub.user()
    expect(me.put(f"/blocks/{them.id}"), 404, "not_found")  # private, and we share nothing
    group = hub.group(me, them)
    expect(me.put(f"/blocks/{them.id}"), 204)
    expect(them.delete(f"/groups/{group}/members/{them.id}"), 204)
    expect(them.patch("/me", {"name": "New name", "handle": "asha2"}), 200)
    expected = {"id": them.id, "name": "Asha", "handle": "asha", "photo_url": None}
    assert expect(me.get("/blocks"), 200)["people"] == [expected]
    assert expect(me.get("/me/export"), 200)["blocked"][0]["person"] == expected
    # Someone who left is still named under what they shared.
    hub.add(group, gone)
    hub.share(gone, group)
    expect(gone.delete(f"/groups/{group}/members/{gone.id}"), 204)
    expect(me.put(f"/blocks/{gone.id}"), 204)


def test_someone_who_asked_can_be_blocked(hub):
    me, them = hub.user("me_public", public=True), hub.user()
    request = expect(them.post(f"/groups/{hub.group(them)}/requests", {"user_id": me.id}), 201)
    expect(me.post(f"/requests/{request['id']}/decline"), 204)
    expect(me.put(f"/blocks/{them.id}"), 204)


def test_bad_blocks(hub):
    me = hub.user()
    expect(me.put(f"/blocks/{me.id}"), 422, "invalid")
    expect(me.put("/blocks/nonsense"), 404)
    expect(me.put("/blocks/00000000-0000-0000-0000-000000000000"), 404)


def test_blocking_while_being_asked(hub):
    for _ in range(5):
        me = hub.user(public=False)
        hub.sql("UPDATE users SET handle = 'h_' || left(md5(id::text), 8), is_public = true WHERE id = :i", i=me.id)
        them = hub.user()
        group = hub.group(them)
        hub.group(me, them)
        parallel(
            lambda: me.put(f"/blocks/{them.id}"),
            lambda: them.post(f"/groups/{group}/requests", {"user_id": me.id}),
        )
        assert hub.sql("SELECT count(*) FROM requests WHERE status = 'open' AND to_id = :i", i=me.id) == [(0,)]


def test_both_block_each_other_at_once(hub):
    for _ in range(5):
        one, two = hub.user(), hub.user()
        hub.group(one, two)
        replies = parallel(lambda: one.put(f"/blocks/{two.id}"), lambda: two.put(f"/blocks/{one.id}"))
        assert [r.status_code for r in replies] == [204, 204]
