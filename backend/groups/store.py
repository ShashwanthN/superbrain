"""
What a host keeps, in its own SQLite file: the records, and what follows from
them (posts, the group view), updated in the same transaction. Every server
process may read and write it.

Stored records are exactly the bytes received. The sequence number is one counter
for the file; sync and changes cursors are "<instance>.<sequence>".
"""

import functools
import json
import os
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from core.process_lock import ProcessLock, claim_is_alive, lock_dir, new_claim
from groups import records, state

MAX_GROUP_RECORDS = 50_000
MAX_MEMBERS = 100
MAX_HOSTS = 10
MAX_GROUPS = 100          # hosted by one server
MAX_PENDING = 1000        # per group, records dated in the future
ALWAYS_KEPT = ("charter", "forget", "undo", "leave")  # even in a full group, up to twice its size
# What one person may add from a phone, over the life of a group. Nobody needs
# near as many, and each costs every host space or work.
MAX_CONTROL = 2000        # invites, joins, hosts...
MAX_TAKING_BACK = 100     # leaves and forgets
MAX_UNSEEN_UNDOS = 1000   # shares undone that this host doesn't know
DAY = 86400

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS groups (
    gid TEXT PRIMARY KEY, version TEXT, sig TEXT, view TEXT, view_seq INTEGER DEFAULT 0,
    deleted INTEGER DEFAULT 0, count INTEGER DEFAULT 0, caught_up TEXT, synced_at INTEGER);
CREATE TABLE IF NOT EXISTS records (
    gid TEXT, id TEXT, kind TEXT, author TEXT, t INTEGER, link TEXT, p TEXT, s TEXT,
    seq INTEGER, source TEXT, PRIMARY KEY (gid, id));
CREATE INDEX IF NOT EXISTS idx_records_seq ON records (gid, seq);
CREATE INDEX IF NOT EXISTS idx_records_kind ON records (gid, kind);
CREATE INDEX IF NOT EXISTS idx_records_link ON records (gid, link);
CREATE INDEX IF NOT EXISTS idx_records_author ON records (gid, author);
CREATE TABLE IF NOT EXISTS undos (gid TEXT, share TEXT, undo TEXT, PRIMARY KEY (gid, share, undo));
CREATE TABLE IF NOT EXISTS dropped (gid TEXT, id TEXT, PRIMARY KEY (gid, id));
CREATE TABLE IF NOT EXISTS undone (gid TEXT, share TEXT, seq INTEGER, PRIMARY KEY (gid, share));
CREATE INDEX IF NOT EXISTS idx_undos_undo ON undos (gid, undo);
CREATE INDEX IF NOT EXISTS idx_undone_seq ON undone (gid, seq);
CREATE TABLE IF NOT EXISTS posts (
    gid TEXT, link TEXT, body TEXT, status TEXT, seq INTEGER, updated INTEGER,
    waiting_since REAL, PRIMARY KEY (gid, link));
CREATE INDEX IF NOT EXISTS idx_posts_seq ON posts (gid, seq);
CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, data BLOB, added REAL);
CREATE TABLE IF NOT EXISTS blob_refs (gid TEXT, record TEXT, hash TEXT, PRIMARY KEY (gid, record, hash));
CREATE INDEX IF NOT EXISTS idx_blob_refs ON blob_refs (hash);
CREATE TABLE IF NOT EXISTS peers (
    gid TEXT, server TEXT, pulled TEXT, pushed INTEGER DEFAULT 0, taken INTEGER DEFAULT 0,
    working TEXT, heard REAL, PRIMARY KEY (gid, server));
CREATE TABLE IF NOT EXISTS pending (
    gid TEXT, id TEXT, p TEXT, s TEXT, source TEXT, t INTEGER, PRIMARY KEY (gid, id));
CREATE TABLE IF NOT EXISTS hits (bucket TEXT PRIMARY KEY, count INTEGER, ends REAL);
CREATE TABLE IF NOT EXISTS runs (gid TEXT, link TEXT, at REAL);
CREATE TABLE IF NOT EXISTS skips (gid TEXT, link TEXT, until REAL, PRIMARY KEY (gid, link));
"""
GROUP_TABLES = ("groups", "records", "undos", "dropped", "undone", "posts", "blob_refs", "peers",
                "pending", "runs", "skips")


class GroupError(Exception):
    """An error as the protocol sends it."""

    def __init__(self, status, code, message, headers=None, **extra):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message
        self.headers, self.extra = headers or {}, extra


class Refused(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


@functools.lru_cache(maxsize=20000)
def _parsed(p: str, s: str) -> records.Record:
    return records.parse({"p": p, "s": s}, check_signature=False)  # checked on arrival


def _dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _marks(items) -> str:
    return ",".join("?" * len(items))


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self._local = threading.local()
        self._members = {}  # gid -> (version, Membership)
        self.locks = lock_dir(self.path)
        with ProcessLock(self.locks / "schema.lock"):
            db = self.db
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            db.execute("INSERT OR IGNORE INTO meta VALUES ('instance', ?)", (secrets.token_hex(6),))
            db.execute("INSERT OR IGNORE INTO meta VALUES ('seq', '0')")
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
        self.instance = self.meta("instance")

    @property
    def db(self) -> sqlite3.Connection:
        db = getattr(self._local, "db", None)
        if db is None:
            db = sqlite3.connect(str(self.path), timeout=30, isolation_level=None)
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA secure_delete=ON")  # what people delete should be gone
            self._local.db = db
        return db

    @contextmanager
    def write(self):
        """One write transaction. Nested uses join the outer one."""
        if self.db.in_transaction:
            yield self.db
            return
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield self.db
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        self.db.execute("COMMIT")

    def _next(self) -> int:
        self.db.execute("UPDATE meta SET value = value + 1 WHERE key = 'seq'")
        return int(self.meta("seq"))

    # ── Settings ────────────────────────────────────────────────────────────

    def meta(self, key, default=None):
        row = self.db.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default

    def set_meta(self, key, value):
        with self.write() as db:
            if value is None:
                db.execute("DELETE FROM meta WHERE key = ?", (key,))
            else:
                db.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, str(value)))

    def cursor(self, seq) -> str:
        return f"{self.instance}.{seq}"

    def seq_of(self, cursor) -> int:
        """The sequence number in one of our cursors; 0, the beginning, for any other."""
        instance, _, seq = str(cursor or "").partition(".")
        if instance != self.instance or not seq.isdigit() or len(seq) > 18:
            return 0
        return int(seq) if int(seq) <= int(self.meta("seq")) else 0

    def hit(self, bucket, limit, window):
        """Count one use; raise 429 once over the limit."""
        now = time.time()
        with self.write() as db:
            db.execute("DELETE FROM hits WHERE ends < ?", (now,))
            db.execute("INSERT INTO hits VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1",
                       (bucket, now + window))
            row = db.execute("SELECT count, ends FROM hits WHERE bucket = ?", (bucket,)).fetchone()
        if row["count"] > limit:
            raise GroupError(429, "slow_down", "Too many tries, wait a little",
                             headers={"Retry-After": str(max(1, int(row["ends"] - now)))})

    # ── Reading ─────────────────────────────────────────────────────────────

    def groups(self) -> list:
        return [r["gid"] for r in self.db.execute("SELECT gid FROM groups ORDER BY gid")]

    def hosted(self, gid) -> bool:
        return self.db.execute("SELECT 1 FROM groups WHERE gid = ?", (gid,)).fetchone() is not None

    def group_row(self, gid):
        return self.db.execute("SELECT * FROM groups WHERE gid = ?", (gid,)).fetchone()

    def _records(self, where, args) -> list:
        return [_parsed(r["p"], r["s"]) for r in
                self.db.execute(f"SELECT p, s FROM records WHERE {where}", args)]

    def _control(self, gid) -> list:
        return self._records(f"gid = ? AND kind IN ({_marks(state.CONTROL)})", (gid, *state.CONTROL))

    def membership(self, gid) -> state.Membership | None:
        row = self.db.execute("SELECT version FROM groups WHERE gid = ?", (gid,)).fetchone()
        if row is None:
            return None
        cached = self._members.get(gid)
        if cached is None or cached[0] != row["version"]:
            cached = (row["version"], state.membership(gid, self._control(gid)))
            self._members[gid] = cached
        return cached[1]

    def view(self, gid):
        row = self.group_row(gid)
        return json.loads(row["view"]) if row and row["view"] else None

    def post(self, gid, link):
        row = self.db.execute("SELECT * FROM posts WHERE gid = ? AND link = ?", (gid, link)).fetchone()
        return self._post_of(row) if row else None

    def _post_of(self, row) -> dict:
        return {"group_id": row["gid"], **json.loads(row["body"]), "updated": row["updated"]}

    def posts(self, gid, after=0, limit=-1, status=None) -> list:
        """(post, seq, waiting_since), oldest change first."""
        rows = self.db.execute(
            "SELECT * FROM posts WHERE gid = ? AND seq > ? AND (? IS NULL OR status = ?) "
            "ORDER BY seq LIMIT ?", (gid, after, status, status, limit))
        return [(self._post_of(r), r["seq"], r["waiting_since"]) for r in rows]

    def undone(self, gid, after=0) -> list:
        return [r["share"] for r in self.db.execute(
            "SELECT share FROM undone WHERE gid = ? AND seq > ? ORDER BY seq", (gid, after))]

    def records_after(self, gid, after, limit=500, size=2 * 1024 * 1024, only=None, skip_source=None):
        """([{p, s}], last seq, more). `only` is an author, to send just their records."""
        rows = self.db.execute(
            "SELECT p, s, seq FROM records WHERE gid = ? AND seq > ? AND (? IS NULL OR author = ?) "
            "AND (? IS NULL OR source IS NOT ?) ORDER BY seq LIMIT ?",
            (gid, after, only, only, skip_source, skip_source, limit + 1)).fetchall()
        out, last, used = [], after, 0
        for row in rows:
            used += len(row["p"].encode()) + len(row["s"])
            if len(out) == limit or (out and used > size):
                return out, last, True
            out.append({"p": row["p"], "s": row["s"]})
            last = row["seq"]
        return out, last, False

    def introduction(self, gid, server) -> list:
        """What tells another host that this server is one: its `host` records and the joins behind them."""
        mine = [r for r in self._records("gid = ? AND kind = 'host'", (gid,)) if r.d["server"] == server][-10:]
        joins = [r for r in self._records("gid = ? AND kind = 'join'", (gid,)) if r.author in {h.author for h in mine}]
        return [r.wire() for r in joins[-10:] + mine]

    def farewell(self, gid, server) -> list:
        """
        For a server that was a host: the records that show it isn't one any more,
        and nothing about what came after. [] if it never was one.
        """
        m = self.membership(gid)
        persons = m.servers[server][1] if m and server in m.servers else ()
        if not persons:
            return []
        last = 0  # the charter up to which it has to know
        for person in persons:
            if person in m.left:
                last = max([last] + [i for i, c in enumerate(m.chain) if c.t <= m.left[person]])
            elif person not in m.members:
                at = len(m.chain) - 1
                while at and m.chain[at - 1].d["past"].get(person) == m.past.get(person):
                    at -= 1
                last = max(last, at)
        theirs = [r for r in self._records("gid = ? AND kind IN ('host', 'leave')", (gid,))
                  if r.author in persons and (r.kind == "leave" or r.d["server"] == server)]
        return [r.wire() for r in m.chain[:last + 1] + theirs]

    def newest_for_server(self, gid, server) -> int:
        """The latest time in a host or address record about a server."""
        found = self._records("gid = ? AND kind IN ('host', 'address')", (gid,))
        return max((r.t for r in found
                    if (r.d["server"] if r.kind == "host" else r.author) == server), default=0)

    def asks(self, gid) -> list:
        return self._records("gid = ? AND kind = 'ask'", (gid,))

    # ── Adding records ──────────────────────────────────────────────────────

    def create(self, gid):
        with self.write() as db:
            if db.execute("SELECT COUNT(*) FROM groups").fetchone()[0] >= MAX_GROUPS:
                raise GroupError(422, "invalid", "This server hosts too many groups")
            db.execute("INSERT OR IGNORE INTO groups (gid, version) VALUES (?, ?)", (gid, secrets.token_hex(8)))

    def add(self, found, source=None) -> list:
        """
        Add records from a host, checked as records but not as anyone's request.
        Returns a result for each, in order.
        """
        now = records.now_ms()
        results, changes = [], {}
        with self.write():
            for record in found:
                if not self.hosted(record.group):
                    results.append(_result(record, "refused", "not_here"))
                    continue
                if record.t > now + records.FUTURE:
                    self._keep_for_later(record, source)
                    results.append(_result(record, "new"))
                    continue
                try:
                    added = self._insert(record, source, changes)
                    results.append(_result(record, "new" if added else "known"))
                except Refused as e:
                    results.append(_result(record, "refused", e.code))
            for gid, change in changes.items():
                self._settle(gid, change)
        return results

    def _keep_for_later(self, record, source):
        # Its sender won't offer it again, and a host's clock may only be wrong
        if record.t > records.now_ms() + DAY * 1000:
            return
        count = self.db.execute("SELECT COUNT(*) FROM pending WHERE gid = ?", (record.group,)).fetchone()[0]
        if count < MAX_PENDING:
            self.db.execute("INSERT OR IGNORE INTO pending VALUES (?, ?, ?, ?, ?, ?)",
                            (record.group, record.id, record.p, record.s, source, record.t))

    def apply_pending(self):
        due = records.now_ms() + records.FUTURE
        rows = self.db.execute("SELECT * FROM pending WHERE t <= ?", (due,)).fetchall()
        for row in rows:
            with self.write() as db:
                db.execute("DELETE FROM pending WHERE gid = ? AND id = ?", (row["gid"], row["id"]))
                self.add([_parsed(row["p"], row["s"])], row["source"])

    def _insert(self, record, source, changes) -> bool:
        gid, db = record.group, self.db
        key = (gid, record.id)
        if (db.execute("SELECT 1 FROM records WHERE gid = ? AND id = ?", key).fetchone()
                or db.execute("SELECT 1 FROM dropped WHERE gid = ? AND id = ?", key).fetchone()):
            return False
        row = self.group_row(gid)
        if row["deleted"] and record.kind not in state.CONTROL:
            raise Refused("group_deleted")
        if row["count"] >= MAX_GROUP_RECORDS * (2 if record.kind in ALWAYS_KEPT else 1):
            raise Refused("group_full")
        change = changes.setdefault(gid, {"control": False, "view": False, "links": set(), "undos": []})
        if record.kind == "profile":
            forgot = db.execute("SELECT MAX(t) FROM records WHERE gid = ? AND author = ? AND kind = 'forget'",
                                (gid, record.author)).fetchone()[0]
            if forgot is not None and record.t <= forgot:
                db.execute("INSERT INTO dropped VALUES (?, ?)", key)
                return False
        db.execute("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                   (gid, record.id, record.kind, record.author, record.t, record.link,
                    record.p, record.s, self._next(), source))
        db.execute("UPDATE groups SET count = count + 1 WHERE gid = ?", (gid,))
        for name in ("photo", "thumbnail"):
            if record.kind in ("charter", "profile", "summary") and record.d.get(name):
                db.execute("INSERT OR IGNORE INTO blob_refs VALUES (?, ?, ?)", (gid, record.id, record.d[name]))

        if record.kind in state.CONTROL:
            change["control"] = True
            db.execute("UPDATE groups SET version = ? WHERE gid = ?", (secrets.token_hex(8), gid))
        if record.link:
            change["links"].add(record.link)
        elif record.kind == "profile":
            change["view"] = True
        elif record.kind == "undo":
            for share in record.d["shares"]:
                db.execute("INSERT OR IGNORE INTO undos VALUES (?, ?, ?)", (gid, share, record.id))
            change["links"] |= self._links_of(gid, record.d["shares"])
            change["undos"].append(record)
        elif record.kind == "forget":
            change["view"] = True
            for old in self._records("gid = ? AND author = ? AND kind = 'profile' AND t <= ?",
                                     (gid, record.author, record.t)):
                self._drop(gid, old.id)
            change["links"] |= {r["link"] for r in db.execute(
                "SELECT DISTINCT link FROM records WHERE gid = ? AND author = ? AND kind = 'share'",
                (gid, record.author))}
        return True

    def _links_of(self, gid, shares) -> set:
        found = set()
        for start in range(0, len(shares), 500):
            part = shares[start:start + 500]
            found |= {r["link"] for r in self.db.execute(
                f"SELECT link FROM records WHERE gid = ? AND kind = 'share' AND id IN ({_marks(part)})",
                (gid, *part))}
        return found

    def _drop(self, gid, record_id):
        db = self.db
        db.execute("INSERT OR IGNORE INTO dropped VALUES (?, ?)", (gid, record_id))
        db.execute("DELETE FROM records WHERE gid = ? AND id = ?", (gid, record_id))
        db.execute("DELETE FROM blob_refs WHERE gid = ? AND record = ?", (gid, record_id))
        db.execute("UPDATE groups SET count = count - 1 WHERE gid = ?", (gid,))

    def _mark_undone(self, gid, share):
        if not self.db.execute("SELECT 1 FROM undone WHERE gid = ? AND share = ?", (gid, share)).fetchone():
            self.db.execute("INSERT INTO undone VALUES (?, ?, ?)", (gid, share, self._next()))

    # ── What follows from the records ───────────────────────────────────────

    def _settle(self, gid, change):
        links = set(change["links"])
        if change["control"]:
            links |= self._settle_members(gid)
        m = self.membership(gid)
        if m is None:
            return
        if m.deleted:
            self._clear_deleted(gid)
        else:
            forgotten = {r["author"]: r["t"] for r in self.db.execute(
                "SELECT author, MAX(t) AS t FROM records WHERE gid = ? AND kind = 'forget' GROUP BY author",
                (gid,))}
            for undo in change["undos"]:
                # The owner's undos are believed before the share arrives
                if undo.author == m.owner:
                    for share in undo.d["shares"]:
                        self._mark_undone(gid, share)
            for link in links:
                self._settle_post(gid, m, link, forgotten)
        if change["control"] or change["view"]:
            self._settle_view(gid, m)

    def _settle_members(self, gid) -> set:
        """The links whose post a change of membership can alter."""
        m = self.membership(gid)
        if m is None:
            return set()
        tenures = []
        for charter in m.chain:
            if not tenures or tenures[-1][0] != charter.d["owner"]:
                tenures.append([charter.d["owner"], charter.t])
        people = set(m.members) | set(m.left) | set(m.past)
        sig = {"tenures": tenures, "deleted": m.deleted,
               "limits": {p: m.limit(p) for p in sorted(people)},
               "servers": {s: [e[0], sorted(e[1])] for s, e in sorted(m.servers.items())}}
        row = self.group_row(gid)
        old = json.loads(row["sig"]) if row["sig"] else None
        self.db.execute("UPDATE groups SET sig = ?, deleted = ? WHERE gid = ?",
                        (_dumps(sig), int(m.deleted), gid))
        if old is None or old["tenures"] != sig["tenures"] or old["deleted"] != sig["deleted"]:
            return {r["link"] for r in self.db.execute(
                "SELECT DISTINCT link FROM records WHERE gid = ? AND link IS NOT NULL", (gid,))}
        changed = [p for p in set(old["limits"]) | set(sig["limits"])
                   if old["limits"].get(p, state.NOTHING) != sig["limits"].get(p, state.NOTHING)]
        changed += [s for s in set(old["servers"]) | set(sig["servers"])
                    if old["servers"].get(s) != sig["servers"].get(s)]
        if not changed:
            return set()
        links = {r["link"] for r in self.db.execute(
            f"SELECT DISTINCT link FROM records WHERE gid = ? AND link IS NOT NULL "
            f"AND author IN ({_marks(changed)})", (gid, *changed))}
        for undo in self._records(f"gid = ? AND kind = 'undo' AND author IN ({_marks(changed)})",
                                  (gid, *changed)):
            links |= self._links_of(gid, undo.d["shares"])
        return links

    def _clear_deleted(self, gid):
        """Keep the charters and what tells who was in the group."""
        db = self.db
        gone = f"kind NOT IN ({_marks(state.CONTROL)})"
        db.execute(f"DELETE FROM blob_refs WHERE gid = ? AND record IN "
                   f"(SELECT id FROM records WHERE gid = ? AND {gone})", (gid, gid, *state.CONTROL))
        removed = db.execute(f"DELETE FROM records WHERE gid = ? AND {gone}", (gid, *state.CONTROL)).rowcount
        db.execute("UPDATE groups SET count = count - ? WHERE gid = ?", (removed, gid))
        for table in ("posts", "undos", "undone", "pending"):
            db.execute(f"DELETE FROM {table} WHERE gid = ?", (gid,))

    def _settle_post(self, gid, m, link, forgotten):
        found = self._records("gid = ? AND link = ?", (gid, link))
        shares = [r for r in found if r.kind == "share"]
        undos = {}
        for share in shares:
            for row in self.db.execute(
                    "SELECT r.p, r.s FROM undos u JOIN records r ON r.gid = u.gid AND r.id = u.undo "
                    "WHERE u.gid = ? AND u.share = ?", (gid, share.id)).fetchall():
                undos.setdefault(share.id, []).append(_parsed(row["p"], row["s"]))
        new = state.post(m, link, found, undos, forgotten)
        row = self.db.execute("SELECT * FROM posts WHERE gid = ? AND link = ?", (gid, link)).fetchone()
        old = json.loads(row["body"]) if row else None
        alive = {s["id"] for s in new["shares"]} if new else set()
        for share in shares:
            why = state.undone(m, share, undos.get(share.id, ()), forgotten)
            if why:
                self._mark_undone(gid, share.id)
            if why == "gone":
                self._drop(gid, share.id)
        for share in (old or {}).get("shares", ()):
            if share["id"] not in alive:
                self._mark_undone(gid, share["id"])
        for share in alive:
            self.db.execute("DELETE FROM undone WHERE gid = ? AND share = ?", (gid, share))
        if new is None:
            self.db.execute("DELETE FROM posts WHERE gid = ? AND link = ?", (gid, link))
        elif new != old:
            since = row["waiting_since"] if row and row["status"] == "waiting" else time.time()
            self.db.execute("INSERT OR REPLACE INTO posts VALUES (?, ?, ?, ?, ?, ?, ?)",
                            (gid, link, _dumps(new), new["status"], self._next(), records.now_ms(),
                             since if new["status"] == "waiting" else None))

    def _settle_view(self, gid, m):
        forgotten = {r.author: r.t for r in sorted(
            self._records("gid = ? AND kind = 'forget'", (gid,)), key=lambda r: r.t)}
        profiles = state.profiles(m, self._records("gid = ? AND kind = 'profile'", (gid,)), forgotten)
        view = view_of(m, profiles)
        text = _dumps(view)
        if self.group_row(gid)["view"] != text:
            self.db.execute("UPDATE groups SET view = ?, view_seq = ? WHERE gid = ?",
                            (text, self._next(), gid))

    # ── Requests from phones ────────────────────────────────────────────────

    def add_from_person(self, person, record) -> dict:
        """One record a phone sends, which must be its own. Returns its result."""
        try:
            with self.write():
                return self._add_from_person(person, record)
        except Refused as e:
            return _result(record, "refused", e.code)

    def _add_from_person(self, person, record):
        gid, d = record.group, record.d
        if record.author != person or record.kind in records.SERVER_KINDS:
            raise Refused("invalid")
        m = self.membership(gid)
        if m is None:
            raise Refused("not_here")
        key = (gid, record.id)
        if (self.db.execute("SELECT 1 FROM records WHERE gid = ? AND id = ?", key).fetchone()
                or self.db.execute("SELECT 1 FROM dropped WHERE gid = ? AND id = ?", key).fetchone()):
            if not (m.ever(person) or record.kind == "join"):
                raise Refused("not_here")
            return _result(record, "known")
        member = person in m.members
        outsider = "removed" if m.past.get(person, (0, 0))[1] else "not_here"
        now = records.now_ms()
        if record.t > now + records.FUTURE:
            raise Refused("invalid")
        if m.deleted:
            raise Refused("group_deleted" if m.ever(person) else "not_here")

        kind = record.kind
        if kind == "join":
            # The rules go by the record's own time; at the door the clock counts
            usable = any(i.d["key"] == d["key"] and i.d["expires"] + records.FUTURE >= now for i in m.invites)
            if not member and not usable:
                raise Refused(outsider)
            if d["proof"] is not None and not records.verify(
                    d["key"], records.join_text(gid, person), d["proof"]):
                raise Refused("invalid" if member else outsider)
        elif kind in ("leave", "forget", "undo"):
            # Taking things back stays open to people who are no longer in
            if not (member or self.db.execute(
                    "SELECT 1 FROM records WHERE gid = ? AND author = ? LIMIT 1", (gid, person)).fetchone()):
                raise Refused(outsider)
            if kind == "undo" and person != m.owner:
                part = d["shares"]
                if self.db.execute(
                        f"SELECT 1 FROM records WHERE gid = ? AND id IN ({_marks(part)}) AND author != ?",
                        (gid, *part, person)).fetchone():
                    raise Refused("invalid")
            if kind == "undo":
                # An undo of an undo would let a chain of them grow for ever
                if self.db.execute(
                        f"SELECT 1 FROM records WHERE gid = ? AND id IN ({_marks(d['shares'])}) AND kind != 'share'",
                        (gid, *d["shares"])).fetchone():
                    raise Refused("invalid")
                unseen = self._unseen(gid, person, d["shares"])
                if unseen is None:
                    return _result(record, "known")  # all of it is undone already
                # Someone who left may take back what they shared, not name others
                if unseen and (not member or unseen + self._unseen_undos(gid, person) > MAX_UNSEEN_UNDOS):
                    raise Refused("invalid")
            elif self._count(gid, person, ("leave", "forget")) >= MAX_TAKING_BACK:
                raise Refused("slow_down")
        elif not member:
            raise Refused(outsider)
        elif kind == "charter":
            if d["prev"] != m.charter.id:
                raise Refused("stale")
        elif kind == "invite":
            if d["epoch"] != m.epoch:
                raise Refused("stale")
        elif kind == "cancel":
            authors = {r.author for r in self._records("gid = ? AND kind = 'invite'", (gid,))
                       if r.d["key"] == d["key"]}
            if person != m.owner and authors and person not in authors:
                raise Refused("invalid")
        elif kind == "host":
            if not records.verify(d["server"], records.host_text(gid, person), d["proof"]):
                raise Refused("invalid")
            if d["on"] and len({h["id"] for h in m.hosts} | {d["server"]}) > MAX_HOSTS:
                raise Refused("too_many_hosts")

        if kind in state.CONTROL and self._count(gid, person, state.CONTROL) >= MAX_CONTROL \
                and kind not in ("charter", "leave"):
            raise Refused("slow_down")

        changes = {}
        self._insert(record, None, changes)
        for group, change in changes.items():
            self._settle(group, change)
        after = self.membership(gid)
        if kind == "charter" and after.charter.id != record.id:
            raise Refused("invalid")  # raising rolls it back
        if kind == "join":
            if person not in after.members:
                raise Refused(outsider)
            if not member and len(after.members) > MAX_MEMBERS:
                raise Refused("group_full")
        return _result(record, "new")

    def _count(self, gid, person, kinds) -> int:
        return self.db.execute(
            f"SELECT COUNT(*) FROM records WHERE gid = ? AND author = ? AND kind IN ({_marks(kinds)})",
            (gid, person, *kinds)).fetchone()[0]

    def _unseen(self, gid, person, shares):
        """How many of these shares this host doesn't know. None if they are all undone by `person`."""
        unseen, new = 0, False
        for share in set(shares):
            if self.db.execute("SELECT 1 FROM dropped WHERE gid = ? AND id = ?", (gid, share)).fetchone():
                continue
            if self.db.execute("SELECT 1 FROM undos u JOIN records r ON r.gid = u.gid AND r.id = u.undo "
                               "WHERE u.gid = ? AND u.share = ? AND r.author = ?",
                               (gid, share, person)).fetchone():
                continue
            new = True
            if not self.db.execute("SELECT 1 FROM records WHERE gid = ? AND id = ? AND kind = 'share'",
                                   (gid, share)).fetchone():
                unseen += 1
        return unseen if new else None

    def _unseen_undos(self, gid, person) -> int:
        return self.db.execute(
            "SELECT COUNT(*) FROM records r JOIN undos u ON u.gid = r.gid AND u.undo = r.id "
            "WHERE r.gid = ? AND r.author = ? AND r.kind = 'undo' "
            "AND NOT EXISTS (SELECT 1 FROM records s WHERE s.gid = u.gid AND s.id = u.share AND s.kind = 'share') "
            "AND NOT EXISTS (SELECT 1 FROM dropped d WHERE d.gid = u.gid AND d.id = u.share)",
            (gid, person)).fetchone()[0]

    # ── Hosting ─────────────────────────────────────────────────────────────

    def delete_group(self, gid):
        with self.write() as db:
            for table in GROUP_TABLES:
                db.execute(f"DELETE FROM {table} WHERE gid = ?", (gid,))
            db.execute("DELETE FROM blobs WHERE hash NOT IN (SELECT hash FROM blob_refs) AND added < ?",
                       (time.time() - DAY,))
        self._members.pop(gid, None)

    def mark_caught_up(self, gid):
        with self.write() as db:
            db.execute("UPDATE groups SET caught_up = ? WHERE gid = ?", (new_claim(self.locks), gid))

    def caught_up(self, gid) -> bool:
        """Whether a process that is still running asked the other hosts since it started."""
        row = self.group_row(gid)
        return bool(row) and claim_is_alive(self.locks, row["caught_up"])

    def set_synced(self, gid):
        with self.write() as db:
            db.execute("UPDATE groups SET synced_at = ? WHERE gid = ?", (records.now_ms(), gid))

    def peer(self, gid, server):
        row = self.db.execute("SELECT * FROM peers WHERE gid = ? AND server = ?", (gid, server)).fetchone()
        return dict(row) if row else {"pulled": None, "pushed": 0, "taken": 0, "working": None, "heard": None}

    def set_peer(self, gid, server, **fields):
        with self.write() as db:
            if not self.hosted(gid):
                return
            db.execute("INSERT OR IGNORE INTO peers (gid, server) VALUES (?, ?)", (gid, server))
            names = ", ".join(f"{k} = ?" for k in fields)
            db.execute(f"UPDATE peers SET {names} WHERE gid = ? AND server = ?", (*fields.values(), gid, server))

    def heard_working(self, gid, within) -> set:
        """Link IDs another host said it is analysing."""
        found = set()
        for row in self.db.execute("SELECT working FROM peers WHERE gid = ? AND heard > ?",
                                   (gid, time.time() - within)):
            found |= set(json.loads(row["working"] or "[]"))
        return found

    # ── Blobs ───────────────────────────────────────────────────────────────

    def blob(self, name):
        row = self.db.execute("SELECT data FROM blobs WHERE hash = ?", (name,)).fetchone()
        return bytes(row["data"]) if row else None

    def put_blob(self, name, data):
        with self.write() as db:
            db.execute("INSERT INTO blobs VALUES (?, ?, ?) ON CONFLICT(hash) DO UPDATE SET added = excluded.added",
                       (name, data, time.time()))

    def missing_blobs(self) -> list:
        """(gid, hash) named by a record and not here."""
        return [(r["gid"], r["hash"]) for r in self.db.execute(
            "SELECT DISTINCT gid, hash FROM blob_refs WHERE hash NOT IN (SELECT hash FROM blobs)")]

    def record_blobs(self, wires) -> list:
        """The blobs a batch of records names."""
        found = []
        for wire in wires:
            record = _parsed(wire["p"], wire["s"])
            if record.kind in ("charter", "profile", "summary"):
                found += [record.d[n] for n in ("photo", "thumbnail") if record.d.get(n)]
        return found

    def drop_old_blobs(self):
        with self.write() as db:
            db.execute("DELETE FROM blobs WHERE hash NOT IN (SELECT hash FROM blob_refs) AND added < ?",
                       (time.time() - DAY,))


def _result(record, status, code=None) -> dict:
    return {"id": record.id, "status": status, "code": code}


def view_of(m: state.Membership, profiles) -> dict:
    """
    The protocol's Group, with every invite and the owner's `base`: the current
    charter's lists, for a next one in the same epoch, and in `next` those as of
    now, for one that starts a new epoch.
    """
    def person(pid):
        profile = profiles.get(pid) or {}
        return {"id": pid, "name": profile.get("name") or "", "photo": profile.get("photo")}

    past = dict(m.past)
    past.update({p: [t, 0] for p, t in m.left.items()})
    d = m.charter.d
    return {
        "id": m.group, "name": d["name"], "photo": d["photo"], "owner": m.owner, "version": d["version"],
        "epoch": m.epoch, "created_at": m.chain[0].t,
        "members": [{**person(p), "joined_at": t}
                    for p, t in sorted(m.members.items(), key=lambda item: (item[1], item[0]))],
        "hosts": m.hosts,
        "invites": [{"key": i.d["key"], "by": i.author, "to": i.d["to"], "expires": i.d["expires"]}
                    for i in m.invites],
        "base": {"prev": m.charter.id, "members": d["members"], "past": d["past"],
                 "next": {"members": sorted(m.members),
                          "past": {p: past[p] for p in sorted(past) if p not in m.members}}},
    }
