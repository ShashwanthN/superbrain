import logging
import uuid
from datetime import UTC, datetime

from conftest import code_of, expect, parallel

from app import ratelimit

EMAIL = "asha@example.com"


def wrong(code: str) -> str:
    return f"{(int(code) + 1) % 1_000_000:06d}"


def test_sign_up_sign_in_and_out(hub, make_hub):
    hub = make_hub(signup="open")
    reply = hub.ask_for_code("  Asha@Example.com ")
    assert reply.status_code == 202 and set(reply.json()) == {"request_id"}
    code = hub.code_for(EMAIL)
    assert len(code) == 6 and code.isdigit()

    body = expect(hub.verify(EMAIL, code), 200)
    assert body["key"].startswith("sbu_") and body["is_new"] is True
    user = body["user"]
    assert (user["name"], user["email"], user["handle"], user["is_public"]) == (
        "asha",
        EMAIL,
        None,
        False,
    )
    expect(hub.verify(EMAIL, code), 401, "code_invalid")  # one use

    headers = {"Authorization": "Bearer " + body["key"]}
    assert hub.client.get("/v1/me", headers=headers).json()["id"] == user["id"]

    hub.ask_for_code(EMAIL)
    again = expect(hub.verify(EMAIL, hub.code_for(EMAIL)), 200)
    assert again["is_new"] is False and again["user"]["id"] == user["id"]

    assert hub.client.delete("/v1/auth/session", headers=headers).status_code == 204
    expect(hub.client.get("/v1/me", headers=headers), 401, "unauthorized")
    other = {"Authorization": "Bearer " + again["key"]}
    assert hub.client.get("/v1/me", headers=other).status_code == 200


def test_codes_and_keys_are_stored_hashed(hub):
    person = hub.user()
    hub.ask_for_code(person.email)
    code = hub.code_for(person.email)
    [(stored,)] = hub.sql("SELECT code_hash FROM login_codes")
    assert len(bytes(stored)) == 32 and code.encode() not in bytes(stored)
    [(key_hash,)] = hub.sql("SELECT key_hash FROM devices")
    assert person.key.encode() not in bytes(key_hash)
    [(buckets,)] = hub.sql("SELECT string_agg(bucket, ' ') FROM rate_limits")
    assert person.email not in buckets and "127.0.0.1" not in buckets


def test_closed_sign_up_says_the_same_and_sends_nothing(make_hub):
    hub = make_hub(allowed_emails=frozenset({"friend@example.com"}))
    known = hub.user()
    replies = [
        hub.ask_for_code(address)
        for address in (known.email, "friend@example.com", "stranger@example.com")
    ]
    replies.append(hub.ask_for_code("other@example.com", invite="not-an-invite"))
    assert {(r.status_code, *r.json()) for r in replies} == {(202, "request_id")}
    assert [to for to, _ in hub.outbox.sent] == [known.email, "friend@example.com"]
    # Everyone has a code row, so verify behaves alike; no code matches a stranger's.
    assert hub.sql("SELECT count(*) FROM login_codes") == [(4,)]
    for _ in range(5):
        expect(hub.verify("stranger@example.com", "000000"), 401, "code_invalid")

    body = expect(hub.verify("friend@example.com", hub.code_for("friend@example.com")), 200)
    assert body["is_new"] is True


def test_the_reply_does_not_wait_for_the_mail(hub):
    person = hub.user()
    import threading

    release = threading.Event()

    class Slow:
        sent = []

        def send_code(self, email, code):
            release.wait(10)
            self.sent.append(email)

    hub.app.state.mailer = slow = Slow()
    try:
        reply = hub.client.post("/v1/auth/code", json={"email": person.email})
        assert reply.status_code == 202 and slow.sent == []
    finally:
        release.set()
        hub.app.state.background.drain()
        hub.app.state.mailer = hub.outbox
    assert slow.sent == [person.email]


def test_invite_lets_someone_new_sign_up_without_joining(hub):
    owner = hub.user()
    group = hub.group(owner)
    code = hub.invite(owner, group)["code"]

    hub.ask_for_code(EMAIL, invite=code)
    # The invite must be shown again to make the account.
    expect(hub.verify(EMAIL, hub.code_for(EMAIL)), 401, "code_invalid")
    body = expect(hub.verify(EMAIL, hub.code_for(EMAIL), invite=code), 200)
    headers = {"Authorization": "Bearer " + body["key"]}
    assert hub.client.get("/v1/groups", headers=headers).json() == {"groups": []}


def test_expired_invite_does_not_open_sign_up(hub):
    owner = hub.user()
    code = hub.invite(owner, hub.group(owner))["code"]
    hub.sql("UPDATE invites SET expires_at = now() - interval '1 second'")
    hub.ask_for_code(EMAIL, invite=code)
    assert hub.outbox.sent == []


def test_a_code_belongs_to_its_request_and_expires(hub):
    person = hub.user()
    hub.ask_for_code(person.email)
    first = hub.code_for(person.email)
    hub.ask_for_code(person.email)
    second = hub.code_for(person.email)
    if first != second:
        expect(hub.verify(person.email, first), 401, "code_invalid")
    hub.sql("UPDATE login_codes SET expires_at = now() - interval '1 second'")
    expect(hub.verify(person.email, second), 401, "code_invalid")


def test_a_stranger_cannot_use_up_the_tries(hub):
    person = hub.user()
    hub.ask_for_code(person.email)
    mine, code = hub.request_ids[person.email], hub.code_for(person.email)
    hub.ask_for_code(person.email)  # a stranger asks too, and guesses
    for request_id in [hub.request_ids[person.email], str(uuid.uuid4()), "nonsense"] * 5:
        reply = hub.verify(person.email, wrong(code), request_id=request_id)
        expect(reply, 401, "code_invalid")
    other = hub.user()
    expect(hub.verify(other.email, code, request_id=mine), 401, "code_invalid")
    expect(hub.verify(person.email, code, request_id=mine), 200)
    assert hub.sql("SELECT count(*) FROM login_codes") == [(0,)]


def test_a_stranger_cannot_use_up_the_codes(make_hub):
    hub = make_hub(trusted_proxies=1)

    def ask(address):
        return hub.client.post(
            "/v1/auth/code", json={"email": EMAIL}, headers={"X-Forwarded-For": address}
        ).status_code

    assert [ask("198.51.100.7") for _ in range(15)] == [202] * 5 + [429] * 10
    assert ask("198.51.100.8") == 202
    # From many addresses there is still an end to the mail one person gets.
    assert [ask(f"203.0.113.{i}") for i in range(20)].count(202) == 14
    hub.app.state.background.drain()


def test_five_tries_only(hub):
    person = hub.user()
    hub.ask_for_code(person.email)
    code = hub.code_for(person.email)
    for _ in range(4):
        expect(hub.verify(person.email, wrong(code)), 401, "code_invalid")
    expect(hub.verify(person.email, code), 200)  # the fifth try

    hub.ask_for_code(person.email)
    code = hub.code_for(person.email)
    for _ in range(5):
        expect(hub.verify(person.email, wrong(code)), 401, "code_invalid")
    expect(hub.verify(person.email, code), 401, "code_invalid")


def test_parallel_guesses_cannot_beat_the_limit(hub):
    person = hub.user()
    hub.ask_for_code(person.email)
    code = hub.code_for(person.email)
    replies = parallel(*[lambda: hub.verify(person.email, wrong(code))] * 20)
    assert {r.status_code for r in replies} == {401}
    [(attempts,)] = hub.sql("SELECT attempts FROM login_codes")
    assert attempts == 5
    expect(hub.verify(person.email, code), 401, "code_invalid")


def test_parallel_use_of_the_right_code_signs_in_once(hub):
    for _ in range(3):
        person = hub.user()
        hub.ask_for_code(person.email)
        code = hub.code_for(person.email)
        replies = parallel(*[lambda: hub.verify(person.email, code)] * 4)
        assert sorted(r.status_code for r in replies) == [200, 401, 401, 401]


def test_code_requests_are_limited_per_email_known_or_not(hub):
    person = hub.user()
    for address in (person.email, "nobody@example.com"):
        for _ in range(5):
            expect(hub.ask_for_code(address), 202)
        reply = hub.ask_for_code(address)
        expect(reply, 429, "slow_down")
        assert 0 < int(reply.headers["Retry-After"]) <= 3600


def test_code_requests_are_limited_per_address(hub):
    limit, _ = ratelimit.LIMITS["code_address"]
    replies = [hub.ask_for_code(f"a{i}@example.com") for i in range(limit + 1)]
    assert [r.status_code for r in replies] == [202] * limit + [429]
    # A forged header changes nothing when no proxy is trusted.
    reply = hub.client.post(
        "/v1/auth/code", json={"email": "z@example.com"}, headers={"X-Forwarded-For": "203.0.113.9"}
    )
    expect(reply, 429, "slow_down")


def test_parallel_requests_cannot_beat_a_rate_limit(hub):
    replies = parallel(
        *[lambda: hub.client.post("/v1/auth/code", json={"email": "a@example.com"})] * 15
    )
    assert sorted(r.status_code for r in replies) == [202] * 5 + [429] * 10
    hub.app.state.background.drain()


def test_behind_a_proxy_only_its_entry_counts(make_hub):
    hub = make_hub(trusted_proxies=1)
    limit, _ = ratelimit.LIMITS["code_address"]

    def ask(i, forwarded):
        return hub.client.post(
            "/v1/auth/code",
            json={"email": f"a{i}@example.com"},
            headers={"X-Forwarded-For": forwarded},
        )

    # The client forges the left part; the proxy appends the real address.
    for i in range(limit):
        assert ask(i, f"10.9.{i}.1, 198.51.100.7").status_code == 202
    assert ask(99, "1.2.3.4, 198.51.100.7").status_code == 429
    assert ask(100, "198.51.100.8").status_code == 202
    hub.app.state.background.drain()


def test_addresses_are_grouped(make_hub):
    class Request:
        def __init__(self, peer, header, hops):
            self.client = type("C", (), {"host": peer})
            self.headers = type("H", (), {"getlist": lambda _, name: header})()
            settings = type("S", (), {"trusted_proxies": hops})
            self.app = type("A", (), {"state": type("T", (), {"settings": settings})})

    address = ratelimit.client_address
    assert address(Request("2001:db8::1", [], 0)) == address(Request("2001:db8::ffff", [], 0))
    assert address(Request("10.0.0.1", ["9.9.9.9"], 0)) == "10.0.0.1"
    assert address(Request("10.0.0.1", ["1.1.1.1, 2.2.2.2", "3.3.3.3"], 2)) == "2.2.2.2"
    assert address(Request("10.0.0.1", ["1.1.1.1"], 2)) == "10.0.0.1"
    assert address(Request("10.0.0.1", ["garbage"], 1)) == "10.0.0.1"


def test_bad_input(hub):
    for email in ("", "nope", "a@b", "a b@example.com", "a@example.com,b@example.com", "x\n@a.com"):
        expect(hub.client.post("/v1/auth/code", json={"email": email}), 422, "invalid")
    reply = hub.client.post("/v1/auth/verify", json={"email": EMAIL, "code": 123456})
    expect(reply, 422, "invalid")
    assert "123456" not in reply.text
    expect(hub.verify(EMAIL, "000000", device_name="   "), 422, "invalid")
    assert hub.verify(EMAIL, "not a code").status_code == 401


def test_nothing_secret_is_logged(make_hub, caplog):
    hub = make_hub(access_log=True, signup="open")
    with caplog.at_level(logging.DEBUG):
        hub.ask_for_code(EMAIL)
        code = hub.code_for(EMAIL)
        key = expect(hub.verify(EMAIL, code), 200)["key"]
        headers = {"Authorization": "Bearer " + key}
        group = hub.client.post("/v1/groups", json={"name": "G"}, headers=headers).json()["id"]
        invite = hub.client.post(f"/v1/groups/{group}/invites", headers=headers).json()["code"]
        hub.client.get(f"/v1/invites/{invite}")
        hub.client.get(f"/i/{invite}")
        hub.client.post(f"/v1/invites/{invite}/join", headers=headers)
        hub.client.get("/v1/people?handle=someone", headers=headers)
    server_lines = [r.getMessage() for r in caplog.records if r.name != "httpx" and not r.name.startswith("httpcore")]
    assert any("/i/[hidden]" in line for line in server_lines)
    everything = "\n".join(server_lines)
    for secret in (EMAIL, code, key, invite, "someone"):
        assert secret not in everything


def test_a_failing_mail_server_logs_no_address(hub, caplog):
    person = hub.user()

    class Broken:
        def send_code(self, email, code):
            raise RuntimeError(f"refused {email} {code}")

    hub.app.state.mailer = Broken()
    try:
        expect(hub.ask_for_code(person.email), 202)
    finally:
        hub.app.state.mailer = hub.outbox
    assert "Background job failed: RuntimeError" in caplog.text
    assert person.email not in caplog.text


def test_the_development_setting_logs_the_code_without_the_address(hub, caplog):
    from app.mail import Mailer

    Mailer(hub.settings).send_code(EMAIL, "424242")
    assert "424242" in caplog.text and EMAIL not in caplog.text
    assert "test-secret" not in repr(hub.settings)


def test_the_daily_limit_outlasts_the_hourly_one(hub):
    for _ in range(2):
        for _ in range(5):
            expect(hub.ask_for_code(EMAIL), 202)
        hub.sql("DELETE FROM rate_limits WHERE bucket LIKE 'code_email_hour%'")
    expect(hub.ask_for_code(EMAIL), 429, "slow_down")


def test_last_seen_and_times(hub):
    person = hub.user()
    hub.sql("UPDATE devices SET last_seen = now() - interval '2 days'")
    [device] = expect(person.get("/me/devices"), 200)["devices"]
    seen = datetime.strptime(device["last_seen"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    assert (datetime.now(UTC) - seen).total_seconds() < 60
    assert code_of(hub.client.get("/v1/nothing")) == "not_found"
