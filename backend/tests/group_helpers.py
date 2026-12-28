"""Phones and servers for the group tests: keys, records and invites."""

import itertools
import json
import secrets

from groups import records

DAY = 86_400_000
_clock = itertools.count(1)


def later() -> int:
    """A time later than every one given out before, a little in the past."""
    return records.now_ms() - 3_600_000 + next(_clock)


def key() -> records.Key:
    return records.Key(secrets.token_bytes(32))


def rec(who, group, kind, d, t=None) -> records.Record:
    return records.parse(records.sign(who, group, kind, later() if t is None else t, d))


class Group:
    """A group and everything signed for it, in the order it was made."""

    def __init__(self, owner=None, name="Family", t=None):
        self.owner = owner or key()
        self.records = []
        first = rec(self.owner, "", "charter", {
            "version": 1, "prev": None, "nonce": records.b64(secrets.token_bytes(16)),
            "owner": self.owner.id, "name": name, "photo": None, "epoch": 1,
            "members": [self.owner.id], "past": {}, "deleted": False}, t)
        self.id = first.id
        self.records.append(first)
        self.head = first

    def add(self, who, kind, d, t=None):
        record = rec(who, self.id, kind, d, t)
        self.records.append(record)
        return record

    def charter(self, by=None, prev=None, t=None, remove=(), left=(), **changes):
        """The next charter after `prev`. Any of `remove` or `left` raises the epoch."""
        prev = prev or self.head
        d = dict(prev.d, version=prev.d["version"] + 1, prev=prev.id, nonce=None)
        d.update(changes)
        if remove or left:
            gone = {p.id for p in (*remove, *left)}
            at = records.now_ms() - 3_600_000 + next(_clock) if t is None else t
            d["epoch"] = prev.d["epoch"] + 1
            d["members"] = [m for m in d["members"] if m not in gone]
            # For someone who left, the time they left
            left_at = {p.id: max(r.t for r in self.records if r.kind == "leave" and r.author == p.id)
                       for p in left}
            d["past"] = {**d["past"], **{p.id: [at, 1] for p in remove},
                         **{p: [t, 0] for p, t in left_at.items()}}
            d["past"] = {p: v for p, v in d["past"].items() if p not in d["members"]}
        record = rec(by or self.owner, self.id, "charter", d, t)
        self.records.append(record)
        if prev is self.head:
            self.head = record
        return record

    def invite(self, by=None, to=None, epoch=None, days=7, t=None):
        """An invite record and its secret key."""
        secret = key()
        t = later() if t is None else t
        self.add(by or self.owner, "invite", {
            "key": secret.id, "to": to.id if to else None,
            "epoch": epoch or self.head.d["epoch"], "expires": t + int(days * DAY)}, t)
        return secret

    def join(self, who, invite, t=None):
        return self.add(who, "join", {
            "key": invite.id, "proof": invite.sign(records.join_text(self.id, who.id))}, t)

    def member(self, by=None):
        who = key()
        self.join(who, self.invite(by))
        return who

    def profile(self, who, name, photo=None, t=None):
        return self.add(who, "profile", {"name": name, "photo": photo}, t)

    def share(self, who, url, title=None, t=None):
        return self.add(who, "share", {"url": url, "title": title}, t)

    def undo(self, who, *shares, t=None):
        return self.add(who, "undo", {"shares": [s.id for s in shares]}, t)

    def host(self, person, server, address=None, on=True, name="A server", proof=None, t=None):
        return self.add(person, "host", {
            "server": server.id, "name": name, "address": address, "on": on,
            "proof": proof or server.sign(records.host_text(self.id, person.id))}, t)

    def summary(self, server, link, t=None, **fields):
        d = {"link_id": link, "title": "AI title", "summary": "AI summary", "tags": ["one"],
             "category": "food", "thumbnail": None, **fields}
        return self.add(server, "summary", d, t)


class Caller:
    """
    Signed requests to one server, checking that every reply is signed by it.
    `send(method, path, headers, body)` gives (status, headers, body).
    """

    def __init__(self, send, token=None):
        self.send, self.token = send, token
        self._id = None

    @property
    def id(self) -> str:
        if self._id is None:
            self._id = json.loads(self.send("GET", "/g/v1", {}, b"")[2])["id"]
        return self._id

    def signed(self, who, method, path, body=b"", *, to=None, when=None, signed_body=None, check=True):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        when = records.now_ms() if when is None else when
        covered = body if signed_body is None else signed_body
        sign = who.sign(records.request_text(method, path, to or self.id, when, covered))
        status, headers, data = self.send(method, path, {
            "X-SB-Key": who.id, "X-SB-Time": str(when), "X-SB-Sign": sign}, body)
        if check:
            assert records.verify(self.id, records.response_text(sign, status, data),
                                  headers.get("x-sb-sign")), (status, data)
        if headers.get("content-type", "").startswith("application/json"):
            data = json.loads(data)
        return status, data

    def post(self, who, path, body, **kwargs):
        return self.signed(who, "POST", path, body, **kwargs)

    def records(self, who, *found):
        """The results of sending records, which must be answered with 200."""
        status, data = self.post(who, "/g/v1/records", {"records": [r.wire() for r in found]})
        assert status == 200, data
        return [(r["status"], r["code"]) for r in data["results"]]

    def changes(self, who, groups=None):
        status, data = self.post(who, "/g/v1/changes", {"groups": groups or {}})
        assert status == 200, data
        return data

    def owner(self, method, path, body=None):
        """A /host request with the access token. Returns (status, reply)."""
        status, _, data = self.send(method, path, {"X-API-Key": self.token,
                                                   "Content-Type": "application/json"},
                                    b"" if body is None else json.dumps(body).encode())
        return status, json.loads(data) if data else None

    def host_record(self, group, person, address=None, on=True):
        status, proof = self.owner("POST", "/host/proof", {"group": group.id, "person": person.id})
        assert status == 200, proof
        return group.add(person, "host", {
            "server": proof["server"], "name": proof["name"], "address": address or proof["address"],
            "on": on, "proof": proof["proof"]})

    def create(self, group, *more):
        """Host a new group: what was signed for it so far, and our host record."""
        host = self.host_record(group, group.owner)
        status, reply = self.owner("PUT", f"/host/groups/{group.id}",
                                   {"records": [r.wire() for r in group.records[:1]] + [r.wire() for r in more]
                                    + [host.wire()], "peers": []})
        assert status == 200, reply
        return host
