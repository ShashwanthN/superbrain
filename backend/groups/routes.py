"""
The group routes (docs/GROUPS_PROTOCOL.md, 5, 7 and 8): /g/v1 for phones and
hosts, /i for invite links, /host for this server's owner.

`app.state.groups` is the sync.Hosting they work on.
"""

import asyncio
import base64
import hashlib
import json
import logging
import time

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response

from groups import images, net, records
from groups.store import MAX_MEMBERS, GroupError, Refused

logger = logging.getLogger(__name__)

SMALL_BODY = 64 * 1024
SYNC_BODY = 128 * 1024
RECORDS_BODY = 4 * 1024 * 1024
BODY_TIME = 60          # seconds for a whole body to arrive
LARGE_BODIES = 16       # read at the same time, and only from people and hosts we know
LARGE_EACH = 3          # of those, for one key: until the body is here, anyone can claim it
CLOCK_SLACK = 5 * 60 * 1000
MAX_WAIT = 25
POLL = 0.3
MAX_POSTS = 200
ORDER = {"charter": 0, "invite": 1, "join": 2, "host": 3}


def error_response(e: GroupError) -> JSONResponse:
    return JSONResponse({"error": {"code": e.code, "message": e.message, **e.extra}},
                        status_code=e.status, headers=e.headers)


def _hosting(request: Request):
    return request.app.state.groups


def _not_here():
    return GroupError(404, "not_here", "This server doesn't have that group for you")


def _invalid(message="Not a valid request"):
    return GroupError(422, "invalid", message)


def _catching_up():
    return GroupError(503, "catching_up", "Just started, try again shortly", {"Retry-After": "5"})


# ── Signed requests and replies ─────────────────────────────────────────────

class Signatures:
    """
    Around /g/v1: limits a body before reading it, checks the signature before a
    route does any work, and signs every reply to a signed request.
    """

    def __init__(self, app, hosting):
        self.app = app
        self.hosting = hosting  # called for the current one
        self._large = {}  # key -> how many large bodies of theirs are being read

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] != "http" or not (path == "/g/v1" or path.startswith("/g/v1/")) \
                or scope["method"] == "OPTIONS":
            return await self.app(scope, receive, send)
        headers = {k.decode("latin-1"): v.decode("latin-1") for k, v in scope["headers"]}
        sign = headers.get("x-sb-sign", "")
        signed = 0 < len(sign) <= 100 and all(c.isalnum() or c in "-_" for c in sign) and sign.isascii()

        start, body = {}, bytearray()

        async def keep(message):
            if message["type"] == "http.response.start":
                start.update(message)
            else:
                body.extend(message.get("body", b""))

        try:
            incoming = await self._check(scope, receive, headers, signed)
            await self.app(scope, incoming, keep)
        except GroupError as e:
            await error_response(e)(scope, receive, keep)
        except Exception as e:
            logger.error("Group request failed: %s: %s", type(e).__name__, e)
            start.clear()
            body.clear()
            await error_response(GroupError(500, "server_error", "Something went wrong"))(scope, receive, keep)

        out = list(start.get("headers", []))
        if signed:
            key = self.hosting().config.key
            reply = key.sign(records.response_text(sign, start["status"], bytes(body)))
            out.append((b"x-sb-sign", reply.encode()))
        await send({"type": "http.response.start", "status": start["status"], "headers": out})
        await send({"type": "http.response.body", "body": bytes(body)})

    async def _check(self, scope, receive, headers, signed):
        """The `receive` to hand on, with the signer in scope["sb_key"]."""
        path = scope["path"]
        key, when, sign = headers.get("x-sb-key"), headers.get("x-sb-time", ""), headers.get("x-sb-sign")
        claimed = key is not None
        limit = SMALL_BODY
        if claimed:
            if not (signed and records.is_id(key) and when.isdigit() and len(when) <= 16):
                raise GroupError(401, "unauthorized", "Missing or wrong signature")
            if path == "/g/v1/records":
                limit = RECORDS_BODY
            elif path == "/g/v1/sync":
                limit = SYNC_BODY
            elif path == "/g/v1/blobs":
                limit = images.MAX_UPLOAD
            # The signature is over the body, so whoever isn't known gets little
            # room. Joining, or introducing oneself as a new host, fits in it.
            if limit > SMALL_BODY and not await asyncio.to_thread(self._known, key):
                if path == "/g/v1/blobs":
                    raise _not_here()
                limit = SMALL_BODY
        length = headers.get("content-length", "")
        if length.isdigit() and int(length) > limit:
            raise GroupError(413, "invalid", "The request is too large")
        if limit == SMALL_BODY or (length.isdigit() and int(length) <= SMALL_BODY):
            data = await self._read(receive, min(limit, SMALL_BODY))
        else:
            if sum(self._large.values()) >= LARGE_BODIES or self._large.get(key, 0) >= LARGE_EACH:
                raise GroupError(429, "slow_down", "Busy, try again shortly", {"Retry-After": "5"})
            self._large[key] = self._large.get(key, 0) + 1
            try:
                data = await self._read(receive, limit)
            finally:
                self._large[key] -= 1
                if not self._large[key]:
                    del self._large[key]

        if claimed:
            target = scope.get("raw_path", path.encode()).decode("latin-1").split("?")[0]
            if scope.get("query_string"):
                target += "?" + scope["query_string"].decode("latin-1")
            server = self.hosting().config.id
            if not records.verify(key, records.request_text(
                    scope["method"], target, server, when, bytes(data)), sign):
                raise GroupError(401, "unauthorized", "Missing or wrong signature")
            now = records.now_ms()
            if abs(now - int(when)) > CLOCK_SLACK:
                raise GroupError(401, "clock", "Your clock is off", time=now)
            scope["sb_key"] = key

        replayed = False

        async def replay():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": bytes(data), "more_body": False}
            return await receive()

        return replay

    @staticmethod
    async def _read(receive, limit) -> bytearray:
        data = bytearray()
        try:
            async with asyncio.timeout(BODY_TIME):
                while True:
                    message = await receive()
                    if message["type"] != "http.request":
                        return data
                    data += message.get("body", b"")
                    if len(data) > limit:
                        raise GroupError(413, "invalid", "The request is too large")
                    if not message.get("more_body"):
                        return data
        except TimeoutError:
            raise _invalid("The request took too long to arrive") from None

    def _known(self, key) -> bool:
        if key == self.hosting().config.id:
            return False  # everyone can look it up, and it never asks itself
        store = self.hosting().store
        for gid in store.groups():
            m = store.membership(gid)
            if m and (key in m.members or any(h["id"] == key for h in m.hosts)):
                return True
        return False


def signer(request: Request) -> str:
    key = request.scope.get("sb_key")
    if not key:
        raise GroupError(401, "unauthorized", "Missing or wrong signature")
    return key


async def raw_body(request: Request) -> bytes:
    return await request.body()


def _object(data: bytes) -> dict:
    try:
        value = records.loads(data.decode())
    except (records.Invalid, UnicodeError):
        raise _invalid("Not valid JSON") from None
    if not isinstance(value, dict):
        raise _invalid()
    return value


router = APIRouter()


# ── For anyone ──────────────────────────────────────────────────────────────

@router.get("/g/v1")
def about(request: Request):
    config = _hosting(request).config
    return {"id": config.id, "name": config.name, "protocol": 1, "time": records.now_ms()}


@router.get("/g/v1/blobs/{name}")
def get_blob(name: str, request: Request):
    data = _hosting(request).store.blob(name) if records.is_id(name) else None
    if data is None:
        raise GroupError(404, "not_here", "No such picture")
    return Response(data, media_type="image/webp",
                    headers={"Cache-Control": "public, max-age=31536000, immutable"})


@router.post("/g/v1/preview")
def preview(request: Request, key: str = Depends(signer), data: bytes = Depends(raw_body)):
    hosting, store = _hosting(request), _hosting(request).store
    gid = _object(data).get("group")
    store.hit(f"preview:{key}", 120, 3600)
    m = store.membership(gid) if isinstance(gid, str) else None
    now = records.now_ms()
    found = [i for i in m.invites if i.d["key"] == key and i.d["expires"] > now] if m and not m.deleted else []
    if not found or not hosting.serving(gid):
        raise GroupError(404, "invite_invalid", "This invite is no longer valid")
    if not hosting.ready(gid):
        raise _catching_up()
    view = store.view(gid)
    invite = found[-1]
    by = next((p["name"] for p in view["members"] if p["id"] == invite.author), "")
    return {"name": view["name"], "photo": view["photo"], "member_count": len(view["members"]),
            "invited_by": by, "expires": invite.d["expires"], "version": view["version"],
            "hosts": view["hosts"]}


_PAGE_STYLE = ("body{font-family:system-ui,sans-serif;max-width:24rem;margin:15vh auto;padding:0 1rem;"
               "text-align:center}a{display:inline-block;margin-top:1rem;padding:.8rem 1.4rem;"
               "border-radius:.6rem;background:#222;color:#fff;text-decoration:none}[hidden]{display:none}")
_PAGE_SCRIPT = ('var p=location.hash.slice(1),a=document.getElementById("open");'
                'if(/^[A-Za-z0-9_-]+$/.test(p)){a.href="superbrain://invite#"+p;a.hidden=false}'
                'else{document.getElementById("text").textContent="This invite link isn\'t complete."}')


def _csp_hash(text):
    return base64.b64encode(hashlib.sha256(text.encode()).digest()).decode()


INVITE_PAGE = (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width,initial-scale=1">'
    '<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">'
    f"<title>Group invite</title><style>{_PAGE_STYLE}</style></head><body>"
    '<h1>Group invite</h1><p id="text">You\'re invited to a SuperBrain group.</p>'
    f'<a id="open" hidden>Open in SuperBrain</a><script>{_PAGE_SCRIPT}</script></body></html>')
INVITE_HEADERS = {
    "Content-Security-Policy": (
        f"default-src 'none'; script-src 'sha256-{_csp_hash(_PAGE_SCRIPT)}'; "
        f"style-src 'sha256-{_csp_hash(_PAGE_STYLE)}'; base-uri 'none'; form-action 'none'; "
        "frame-ancestors 'none'"),
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
}


@router.get("/i")
def invite_page():
    return HTMLResponse(INVITE_PAGE, headers=INVITE_HEADERS)


# ── Records ─────────────────────────────────────────────────────────────────

@router.post("/g/v1/records")
def post_records(request: Request, key: str = Depends(signer), data: bytes = Depends(raw_body)):
    hosting, store = _hosting(request), _hosting(request).store
    wires = _object(data).get("records")
    if not isinstance(wires, list) or not 1 <= len(wires) <= 50:
        raise _invalid("Send 1 to 50 records")
    results = [None] * len(wires)
    found = []  # (position, record)
    for position, wire in enumerate(wires):
        try:
            found.append((position, records.parse(wire)))
        except records.Invalid as e:
            p = wire.get("p") if isinstance(wire, dict) else None
            record_id = records.sha(p.encode("utf-8", "replace")) if isinstance(p, str) else None
            results[position] = {"id": record_id, "status": "refused", "code": e.code}
    found.sort(key=lambda item: (ORDER.get(item[1].kind, 9), item[1].t))

    def hosts(gid):
        m = store.membership(gid)
        return {h["id"] for h in m.hosts} if m else set()

    def introduced(gid):
        """
        Whether a member we know says that this server hosts the group. If their
        join comes along, its invite has to work right now, as when a phone
        sends it: the rules only go by the join's own time.
        """
        m = store.membership(gid)
        if not m:
            return False
        now = records.now_ms()
        usable = {i.d["key"] for i in m.invites if i.d["expires"] + records.FUTURE >= now}
        known = set(m.members)
        if len(known) < MAX_MEMBERS:
            known |= {r.author for _, r in found
                      if r.group == gid and r.kind == "join" and r.d["key"] in usable}
        return any(r.group == gid and r.kind == "host" and r.d["server"] == key
                   and r.author in known for _, r in found)

    groups = {r.group for _, r in found}
    is_host = any(key in hosts(gid) for gid in groups) or any(
        r.kind == "host" and r.d["server"] == key and r.author != key for _, r in found)
    if is_host:
        store.hit(f"host:{key}", 6000, 3600)
        with store.write() as db:
            for gid in groups:
                part = [(i, r) for i, r in found if r.group == gid]
                before = key in hosts(gid)
                if not before and not introduced(gid):
                    for position, r in part:
                        results[position] = {"id": r.id, "status": "refused", "code": "not_here"}
                    continue
                db.execute("SAVEPOINT one_group")
                added = store.add([r for _, r in part], source=key)
                if before or key in hosts(gid):  # stopping is something a host tells too
                    db.execute("RELEASE one_group")
                else:
                    db.execute("ROLLBACK TO one_group")
                    db.execute("RELEASE one_group")
                    added = [{"id": r.id, "status": "refused", "code": "not_here"} for _, r in part]
                for (position, _), result in zip(part, added):
                    results[position] = result
    else:
        store.hit(f"records:{key}", 600, 3600)
        if any(store.hosted(gid) and not hosting.ready(gid) for gid in groups):
            raise _catching_up()
        serving = {gid for gid in groups if hosting.serving(gid)}
        for position, record in found:
            results[position] = store.add_from_person(key, record) if record.group in serving else {
                "id": record.id, "status": "refused", "code": "not_here"}
    return {"results": results}


@router.put("/g/v1/blobs")
def put_blob(request: Request, key: str = Depends(signer), data: bytes = Depends(raw_body)):
    hosting, store = _hosting(request), _hosting(request).store
    person = host = False
    for gid in store.groups():
        m = store.membership(gid)
        if m:
            person = person or key in m.members
            host = host or any(h["id"] == key for h in m.hosts)
    if not (person or host):
        raise _not_here()
    store.hit(f"blob:{key}", 30 if person else 1000, 3600)
    if person:
        try:
            data = images.encode(data)
        except records.Invalid as e:
            raise _invalid(str(e)) from None
        except images.Busy:
            raise GroupError(429, "slow_down", "Busy, try again shortly", {"Retry-After": "10"}) from None
    elif not images.is_stored_blob(data):
        # A host passes a picture on as it is: re-encoding would rename it
        raise _invalid("Not a group picture")
    name = images.blob_hash(data)
    store.put_blob(name, data)
    return {"hash": name}


# ── Changes ─────────────────────────────────────────────────────────────────

def _out_reason(store, m, gid, key):
    """Why someone who was in the group isn't, or None if they never were."""
    joined = store.db.execute("SELECT 1 FROM records WHERE gid = ? AND author = ? AND kind = 'join'",
                              (gid, key)).fetchone()
    if not (m.ever(key) or joined):
        return None
    if m.deleted:
        return "deleted"
    if key in m.past and m.past[key][1]:
        return "removed"
    return "left" if key in m.left or key in m.past else "removed"


@router.post("/g/v1/changes")
def changes(request: Request, key: str = Depends(signer), data: bytes = Depends(raw_body)):
    hosting, store = _hosting(request), _hosting(request).store
    asked = _object(data).get("groups")
    if not isinstance(asked, dict) or len(asked) > 500 or not all(
            records.is_id(g) and (c is None or isinstance(c, str)) for g, c in asked.items()):
        raise _invalid()
    store.hit(f"changes:{key}", 1200, 3600)
    reply = {"in": [], "groups": [], "posts": [], "undone": {}, "out": {}, "not_here": [],
             "cursors": {}, "more": False, "asks": []}
    mine = {}
    for gid in sorted(set(store.groups()) | set(asked)):
        m = store.membership(gid)
        member = bool(m) and key in m.members and not m.deleted
        reason = None if member or not m else _out_reason(store, m, gid, key)
        if (member or (reason and gid in asked)) and not hosting.ready(gid):
            raise _catching_up()
        if member and not hosting.serving(gid):
            member = False  # another host knows more
        if member:
            mine[gid] = m
        elif gid in asked:
            if reason:
                reply["out"][gid] = {"version": m.charter.d["version"], "reason": reason}
            else:
                reply["not_here"].append(gid)

    now = records.now_ms()
    snapshot = int(store.meta("seq"))  # anything written meanwhile comes again
    for gid, m in mine.items():
        reply["in"].append(gid)
        after = store.seq_of(asked.get(gid))
        row, view = store.group_row(gid), store.view(gid)
        if view is None:
            continue
        if not after or row["view_seq"] > after:
            group = dict(view)
            if key != m.owner:
                group["invites"] = [i for i in group["invites"] if i["by"] == key]
                group["base"] = None
            reply["groups"].append(group)
        room = MAX_POSTS - len(reply["posts"])
        found = store.posts(gid, after, room + 1)
        reply["posts"] += [post for post, _, _ in found[:room]]
        gone = store.undone(gid, after)
        if gone:
            reply["undone"][gid] = gone
        if len(found) > room:
            reply["more"] = True
            reply["cursors"][gid] = store.cursor(found[room - 1][1] if room else after)
        else:
            reply["cursors"][gid] = store.cursor(snapshot)

        people = {p["id"]: p for p in view["members"]}
        for ask in store.asks(gid):
            d = ask.d
            if d["to"] != key or d["expires"] <= now or ask.author not in m.members:
                continue
            there = store.membership(d["group"])
            if there and key in there.members:
                continue
            author = people[ask.author]
            reply["asks"].append({
                "id": ask.id, "from": {k: author[k] for k in ("id", "name", "photo")},
                "group": d["group"], "name": d["name"], "key": d["key"], "hosts": d["hosts"],
                "expires": d["expires"]})
    return reply


# ── Copying between hosts ───────────────────────────────────────────────────

@router.post("/g/v1/sync")
async def sync(request: Request, key: str = Depends(signer), data: bytes = Depends(raw_body)):
    hosting, store = _hosting(request), _hosting(request).store
    body = _object(data)
    gid, after, wait = body.get("group"), body.get("after"), body.get("wait", 0)
    if not isinstance(gid, str) or not (after is None or isinstance(after, str)) \
            or type(wait) not in (int, float) or not 0 <= wait <= MAX_WAIT:
        raise _invalid()

    def is_host():
        m = store.membership(gid)
        return bool(m) and any(h["id"] == key for h in m.hosts)

    def left_out():
        """What a server that was a host gets instead: why it isn't one now."""
        wires = store.farewell(gid, key)
        if not wires:
            raise _not_here()
        return {"records": wires, "cursor": store.cursor(store.seq_of(after)), "more": False, "working": []}

    def begin():
        if not is_host():
            return None
        seq = store.seq_of(after)
        store.set_peer(gid, key, taken=seq)
        hosting.heard(gid, key, body.get("working"))
        return seq

    def look(seq):
        return store.records_after(gid, seq) if is_host() else None

    seq = await asyncio.to_thread(begin)
    if seq is None:
        return await asyncio.to_thread(left_out)
    deadline = time.monotonic() + wait
    while True:
        found = await asyncio.to_thread(look, seq)
        if found is None:
            return await asyncio.to_thread(left_out)
        wires, last, more = found
        if wires or time.monotonic() >= deadline:
            break
        await asyncio.sleep(POLL)
    working = await asyncio.to_thread(hosting.working, gid)
    return {"records": wires, "cursor": store.cursor(last), "more": more, "working": working}


# ── This server's owner ─────────────────────────────────────────────────────

def _host_info(hosting) -> dict:
    store, config = hosting.store, hosting.config
    groups = []
    for gid in store.groups():
        view, row = store.view(gid), store.group_row(gid)
        if view:
            groups.append({"id": gid, "name": view["name"], "members": len(view["members"]),
                           "hosts": len(view["hosts"]), "synced_at": row["synced_at"]})
    return {"id": config.id, "name": config.name, "address": config.address,
            "daily_limit": config.daily_limit, "groups": groups}


def _host_group(hosting, gid, body):
    store, config = hosting.store, hosting.config
    wires, peers = body.get("records"), body.get("peers", [])
    if not records.is_id(gid) or not isinstance(wires, list) or not 1 <= len(wires) <= 50 \
            or not isinstance(peers, list) or len(peers) > 10:
        raise _invalid()
    try:
        found = [records.parse(w) for w in wires]
    except records.Invalid as e:
        raise GroupError(422, e.code, str(e)) from None
    if any(r.group != gid for r in found):
        raise _invalid("Those records are of another group")
    me = config.id
    ours = [r for r in found if r.kind == "host" and r.d["server"] == me and r.d["on"]
            and records.verify(me, records.host_text(gid, r.author), r.d["proof"])]
    new = not store.hosted(gid)

    def apply(more=(), source=None):
        """All or nothing: the group is only kept if this server is then a host."""
        with store.write():
            store.create(gid)
            store.add(list(more), source=source)
            store.add(found)
            m = store.membership(gid)
            if not m or not any(h["id"] == me for h in m.hosts):
                raise Refused("not_a_host")

    try:
        done = not new or any(r.kind == "charter" and r.g == "" for r in found)
        if done:
            try:
                apply()
            except Refused:
                # Our copy may be from before the person was let back in
                if new or not ours or not peers:
                    raise
                done = False
        if not done:
            if not ours:
                raise _invalid("Send this server's host record")
            answered = False
            for peer in peers:
                try:
                    server, address = peer["id"], records.normalize_origin(peer["address"])
                    if not records.is_id(server) or server == me:
                        continue
                    hosting.send(gid, server, address, [r.wire() for r in found])
                    remote, cursor, more = [], None, True
                    while more and len(remote) < 60_000:
                        page, cursor, more, _ = hosting.fetch(gid, server, address, cursor)
                        remote += page
                    apply(remote, server)
                    store.set_peer(gid, server, pulled=cursor)
                    store.set_synced(gid)
                    break
                except (KeyError, TypeError, ValueError):
                    raise _invalid("Not a valid host address") from None
                except (net.NotTaken, Refused):
                    answered = True
                except net.Unreachable:
                    pass
            else:
                if answered:
                    raise _invalid("That host doesn't have you as a member of this group")
                raise GroupError(502, "unreachable", "No host of this group answered")
    except Refused:
        raise _invalid("These records don't make this server a host of the group") from None
    if new:
        store.mark_caught_up(gid)
    hosting.announce()
    return {"id": gid, "name": store.view(gid)["name"]}


def _leave_group(hosting, gid, force):
    store = hosting.store
    if not records.is_id(gid) or not store.hosted(gid):
        return
    others = hosting.others(gid)
    answered = 0
    for server, address in others:
        try:
            hosting.push(gid, server, address, leaving=True)
            answered += 1
        except net.NotTaken:
            answered += 1  # it already knows that we stopped
        except net.Unreachable:
            pass
    if others and not answered and not force:
        raise GroupError(502, "unreachable", "No other host answered, so nothing was deleted")
    store.delete_group(gid)
    hosting.library.drop_group_jobs(gid)


def owner_router(verify_token) -> APIRouter:
    """The /host routes, behind the server's access token."""
    owner = APIRouter(dependencies=[Depends(verify_token)])

    async def body(request: Request) -> dict:
        data = bytearray()
        async for chunk in request.stream():
            data += chunk
            if len(data) > RECORDS_BODY:
                raise GroupError(413, "invalid", "The request is too large")
        return _object(bytes(data))

    @owner.get("/host")
    def get_host(request: Request):
        return _host_info(_hosting(request))

    @owner.put("/host")
    def put_host(request: Request, value: dict = Depends(body)):
        hosting = _hosting(request)
        updates = {}
        if "name" in value:
            name = value["name"]
            if not isinstance(name, str) or not 0 < len(name.strip()) <= 100:
                raise _invalid("A name has 1 to 100 characters")
            updates["name"] = name.strip()
        if "address" in value:
            # null or "" goes back to the tunnel's address, if there is one
            try:
                updates["address"] = records.normalize_origin(value["address"]) if value["address"] else None
            except ValueError as e:
                raise _invalid(str(e)) from None
        if "daily_limit" in value:
            limit = value["daily_limit"]
            if type(limit) is not int or not 0 <= limit <= 1000:
                raise _invalid("The daily limit is 0 to 1000")
            updates["daily_limit"] = limit
        for name, new in updates.items():
            hosting.store.set_meta(name, new)
        hosting.announce()
        return _host_info(hosting)

    @owner.post("/host/proof")
    def proof(request: Request, value: dict = Depends(body)):
        config = _hosting(request).config
        gid, person = value.get("group"), value.get("person")
        if not (records.is_id(gid) and records.is_id(person)):
            raise _invalid()
        return {"server": config.id, "name": config.name, "address": config.address,
                "proof": config.key.sign(records.host_text(gid, person))}

    @owner.put("/host/groups/{gid}")
    def host_group(gid: str, request: Request, value: dict = Depends(body)):
        return _host_group(_hosting(request), gid, value)

    @owner.delete("/host/groups/{gid}", status_code=204)
    def leave_group(gid: str, request: Request, force: bool = False):
        _leave_group(_hosting(request), gid, force)
        return Response(status_code=204)

    return owner
