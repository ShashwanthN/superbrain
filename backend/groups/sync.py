"""
Copying between the hosts of a group. Any process may send or fetch once (for a
request); only the leader process keeps copying, in HostService.
"""

import json
import logging
import threading
import time

from groups import images, net, records

logger = logging.getLogger(__name__)

# Seconds. Tests shorten them.
TICK = 1.0
WAIT = 25
CATCH_UP = 20
BACKOFF = 2.0
BACKOFF_MAX = 60
WORKING_TTL = 120
BATCH = 50                  # records per push
BATCH_BYTES = 1536 * 1024


class Hosting:
    """This server among the hosts of its groups."""

    def __init__(self, store, config, database):
        self.store, self.config = store, config
        self.client = net.Client(config)
        self._database = database  # makes a core.database.Database
        self._local = threading.local()
        self._sent_blobs = set()   # (server, hash)

    @property
    def library(self):
        """The library database, one connection per thread."""
        if getattr(self._local, "db", None) is None:
            self._local.db = self._database()
        return self._local.db

    def others(self, gid) -> list:
        """[(server, address)] of the other hosts that can be reached."""
        m = self.store.membership(gid)
        if not m:
            return []
        me, found = self.config.id, {}
        for host in m.hosts:
            if host["id"] != me and host["address"]:
                found[host["id"]] = host["address"]
        return sorted(found.items())

    def serving(self, gid) -> bool:
        """
        Whether this server is a host of the group. It may keep a copy after its
        person was removed or left, but then it doesn't answer for the group.
        """
        m = self.store.membership(gid)
        return bool(m) and any(h["id"] == self.config.id for h in m.hosts)

    def ready(self, gid) -> bool:
        """Whether this server may answer for the group."""
        return self.store.caught_up(gid) or not self.others(gid)

    def working(self, gid) -> list:
        return sorted({j["link_id"] for j in self.library.group_jobs()
                       if j["gid"] == gid and j["fail_reason"] is None})

    def heard(self, gid, server, links):
        if isinstance(links, list):
            links = [x for x in links[:200] if records.is_link_id(x)]
            self.store.set_peer(gid, server, working=json.dumps(links), heard=time.time())

    # ── One exchange ────────────────────────────────────────────────────────

    def fetch(self, gid, server, address, after, wait=0):
        """(records of the group, cursor, more, working) from one sync request."""
        reply = self.client.json(server, address, "POST", "/g/v1/sync",
                                 {"group": gid, "after": after, "wait": wait,
                                  "working": self.working(gid)}, wait=wait)
        wires, cursor = reply.get("records"), reply.get("cursor")
        if not isinstance(wires, list) or not isinstance(cursor, str) or len(cursor) > 100:
            raise net.Unreachable("unexpected reply")
        found = []
        for wire in wires[:1000]:
            try:
                record = records.parse(wire)
            except records.Invalid:
                logger.warning("A host sent a record that isn't valid")
                continue
            if record.group == gid:
                found.append(record)
        # An empty page can't have more behind it: that would go round for ever
        return found, cursor, reply.get("more") is True and bool(wires), reply.get("working")

    def pull(self, gid, server, address, wait=0) -> bool:
        """Take what is new at one host. True if there is more."""
        peer = self.store.peer(gid, server)
        found, cursor, more, working = self.fetch(gid, server, address, peer["pulled"], wait)
        if not self.store.hosted(gid):
            return False
        self.store.add(found, source=server)
        self.store.set_peer(gid, server, pulled=cursor)
        self.heard(gid, server, working)
        self.store.set_synced(gid)
        return more

    def send(self, gid, server, address, wires):
        """Post records to a host. Raises net.Unreachable, or net.NotTaken."""
        reply = self.client.json(server, address, "POST", "/g/v1/records", {"records": wires})
        results = reply.get("results")
        if not isinstance(results, list) or any(not isinstance(r, dict) for r in results):
            raise net.Unreachable("unexpected reply")
        if any(r.get("code") == "not_here" for r in results):
            raise net.NotTaken("that host doesn't take this group from us")

    def _send_blobs(self, server, address, wires):
        """A host that nobody can reach has to bring its pictures along."""
        for name in self.store.record_blobs(wires):
            data = self.store.blob(name)
            if data and (server, name) not in self._sent_blobs:
                status, _ = self.client.call(server, address, "PUT", "/g/v1/blobs", data)
                if status != 200:
                    raise net.Unreachable(f"HTTP {status}")
                self._sent_blobs.add((server, name))

    def push(self, gid, server, address, leaving=False):
        """
        Send what a host doesn't get by asking us: all of it when we have no
        address, otherwise only what this server wrote itself. When `leaving`,
        all it hasn't got yet.
        """
        unreachable = not self.config.address
        everything = leaving or unreachable
        peer = self.store.peer(gid, server)
        after = max(peer["pushed"] if unreachable or not leaving else 0,
                    peer["taken"] if everything else 0)
        # Ahead of the rest and by itself, since a new host isn't known to be one
        # and gets no room for more. Not when leaving: that would follow the
        # record that says we stopped.
        mine = [] if leaving else self.store.introduction(gid, self.config.id)
        while True:
            wires, last, more = self.store.records_after(
                gid, after, BATCH, BATCH_BYTES, only=None if everything else self.config.id,
                skip_source=server)
            if not wires:
                return
            if mine:
                self.send(gid, server, address, mine)
                mine = []
            if everything:
                self._send_blobs(server, address, wires)
            self.send(gid, server, address, wires)
            after = last
            self.store.set_peer(gid, server, pushed=after)
            if not more:
                return

    def announce(self):
        """Sign an `address` record for each group that has our old address."""
        address, me = self.config.address, None
        for gid in self.store.groups():
            m = self.store.membership(gid)
            if not m or m.deleted:
                continue
            me = me or self.config.id
            if all(h["address"] == address for h in m.hosts if h["id"] == me):
                continue
            newest = self.store.newest_for_server(gid, me)
            wire = records.sign(self.config.key, gid, "address", max(records.now_ms(), newest + 1),
                                {"address": address})
            self.store.add([records.parse(wire)])

    def catch_up(self, gid):
        """Ask the other hosts once, so that a host that was off learns about removals first."""
        deadline = time.monotonic() + CATCH_UP

        def ask(server, address):
            try:
                while time.monotonic() < deadline and self.pull(gid, server, address):
                    pass
            except net.Unreachable:
                pass
            except Exception as e:
                logger.error("Catching up: %s", type(e).__name__)

        asking = [threading.Thread(target=ask, args=peer, daemon=True) for peer in self.others(gid)]
        for thread in asking:
            thread.start()
        for thread in asking:
            thread.join(max(0, deadline - time.monotonic()))
        if self.store.hosted(gid):
            self.store.mark_caught_up(gid)

    def fetch_blob(self, gid, name) -> bool:
        for _, address in self.others(gid):
            data = self.client.blob(address, name)
            if data and images.blob_hash(data) == name and images.is_stored_blob(data):
                self.store.put_blob(name, data)
                return True
        return False


class HostService:
    """The leader's threads: one asking and one sending per group and host."""

    def __init__(self, hosting, analyser, is_leader):
        self.hosting, self.analyser, self.is_leader = hosting, analyser, is_leader
        self._stop = threading.Event()
        self._workers = {}   # name -> thread
        self._wanted = set()
        self._blob_retry = {}  # hash -> (next try, delay)
        self._thread = None

    def start(self):
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=10)

    def _run(self):
        swept = 0
        while not self._stop.wait(TICK):
            try:
                if not self.is_leader():
                    self._wanted = set()
                    continue
                store = self.hosting.store
                store.apply_pending()
                groups = store.groups()
                if groups:
                    self.hosting.announce()
                wanted = set()
                for gid in groups:
                    if not self.hosting.ready(gid):
                        self._spawn(("catch-up", gid), self.hosting.catch_up, gid)
                        continue
                    for server, address in self.hosting.others(gid):
                        for kind in ("pull", "push"):
                            wanted.add((kind, gid, server, address))
                self._wanted = wanted
                for name in wanted:
                    self._spawn(name, self._copy, name)
                self._spawn("analyse", self.analyser.step)
                if groups:
                    self._spawn("blobs", self._blobs)
                if time.monotonic() - swept > 3600:
                    swept = time.monotonic()
                    store.drop_old_blobs()
            except Exception as e:
                logger.error("Group hosting: %s: %s", type(e).__name__, e)

    def _spawn(self, name, work, *args):
        thread = self._workers.get(name)
        if thread and thread.is_alive():
            return

        def run():
            try:
                work(*args)
            except Exception as e:
                logger.error("Group hosting (%s): %s: %s", name if isinstance(name, str) else name[0],
                             type(e).__name__, e)

        self._workers[name] = threading.Thread(target=run, daemon=True)
        self._workers[name].start()

    def _copy(self, name):
        kind, gid, server, address = name
        failures = 0
        while name in self._wanted and not self._stop.is_set():
            started = time.monotonic()
            try:
                if kind == "push":
                    self.hosting.push(gid, server, address)
                    pause = TICK
                else:
                    serving = self.hosting.serving(gid)
                    more = self.hosting.pull(gid, server, address, wait=WAIT if serving else 0)
                    if not (serving or self.hosting.serving(gid)):
                        pause = BACKOFF_MAX  # only looking whether we are back in
                    else:
                        # An empty long poll that returns at once must not spin
                        pause = 0 if more else max(0, TICK - (time.monotonic() - started))
                failures = 0
            except net.Unreachable as e:
                failures += 1
                if failures == 1:
                    logger.info("A group host can't be reached: %s", e)
                pause = min(BACKOFF * 2 ** min(failures - 1, 16), BACKOFF_MAX)
            self._stop.wait(pause)

    def _blobs(self):
        now = time.monotonic()
        for gid, name in self.hosting.store.missing_blobs():
            due, delay = self._blob_retry.get(name, (0, 5))
            if due > now:
                continue
            if self.hosting.fetch_blob(gid, name):
                self._blob_retry.pop(name, None)
            else:
                self._blob_retry[name] = (now + delay, min(delay * 2, 3600))
