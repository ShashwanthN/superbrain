"""
Three real server processes hosting one group: two with an address, one that
only calls out. Everything stays on 127.0.0.1; analyses are stubbed.
"""

import io
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from core.link_checker import validate_link  # noqa: E402
from groups import analysis, links, records  # noqa: E402
from groups.store import Store  # noqa: E402
from tests.group_helpers import Caller, Group, key  # noqa: E402

HELPER = str(Path(__file__).with_name("group_server.py"))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_until(condition, timeout=20):
    deadline = time.monotonic() + timeout
    while True:
        try:
            found = condition()
        except (AssertionError, httpx.TransportError, StopIteration):
            found = None
        if found:
            return found
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.1)


class Server(Caller):
    def __init__(self, directory: Path, reachable=True):
        directory.mkdir()
        self.directory, self.port = directory, free_port()
        self.address = f"http://127.0.0.1:{self.port}" if reachable else None
        self.process = None
        self.http = httpx.Client(base_url=f"http://127.0.0.1:{self.port}", timeout=20, trust_env=False)
        super().__init__(self._send)
        self.start()
        self.token = (directory / "token.txt").read_text().strip()
        if self.address:
            assert self.owner("PUT", "/host", {"address": self.address})[0] == 200

    def _send(self, method, path, headers, body):
        reply = self.http.request(method, path, headers=headers, content=body)
        return reply.status_code, reply.headers, reply.content

    def start(self):
        env = {**os.environ,
               "DATABASE_PATH": str(self.directory / "superbrain.db"),
               "TOKEN_FILE": str(self.directory / "token.txt"),
               "GROUPS_KEY_FILE": str(self.directory / "server.key"),
               "PUBLIC_ADDRESS_FILE": str(self.directory / "public_address"),
               "GROUPS_ALLOW_LOCAL": "1",
               "STUB_LOG": str(self.directory / "stub.log"), "STUB_SECONDS": "0.3"}
        with open(self.directory / "server.log", "a") as log:
            self.process = subprocess.Popen([sys.executable, HELPER, str(self.port)], env=env,
                                            stdout=log, stderr=log)

        def up():
            assert self.process.poll() is None, (self.directory / "server.log").read_text()[-3000:]
            return self.http.get("/g/v1").status_code == 200

        wait_until(up, 30)

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=10)

    def analysed(self) -> list:
        log = self.directory / "stub.log"
        lines = log.read_text().splitlines() if log.exists() else []
        return [line.split()[1] for line in lines if line.startswith("start ")]

    def state(self, who, gid):
        """What a member sees here, without what differs between hosts."""
        reply = self.changes(who)
        group = next(g for g in reply["groups"] if g["id"] == gid)
        posts = sorted((p["link_id"], p["status"], p["title"], sorted(s["id"] for s in p["shares"]))
                       for p in reply["posts"] if p["group_id"] == gid)
        return (group["name"], group["owner"], sorted(m["id"] for m in group["members"]),
                sorted(h["id"] for h in group["hosts"]), posts)

    def post_of(self, who, url):
        link = links.parse(url).link_id
        return next((p for p in self.changes(who)["posts"] if p["link_id"] == link), None)


class World:
    """A, B (reachable) and C (not), hosting one group of its owner's, Ravi, Tom and Mo."""

    def __init__(self, directory):
        self.a = Server(directory / "a")
        self.b = Server(directory / "b")
        self.c = Server(directory / "c", reachable=False)
        self.servers = [self.a, self.b, self.c]
        self.group = group = Group()
        self.asha = group.owner
        self.a.create(group, group.profile(self.asha, "Asha"))
        self.ravi, self.tom, self.mo = key(), key(), key()
        for who, name in ((self.ravi, "Ravi"), (self.tom, "Tom"), (self.mo, "Mo")):
            invite = group.invite()
            self.a.records(self.asha, group.records[-1])
            results = self.a.records(who, group.join(who, invite), group.profile(who, name))
            assert results == [("new", None)] * 2, results
        self.add_host(self.b, self.ravi)
        self.add_host(self.c, self.tom)
        for server in self.servers:
            wait_until(lambda: len(server.state(self.asha, group.id)[3]) == 3)

    def add_host(self, server, person):
        status, proof = server.owner("POST", "/host/proof", {"group": self.group.id, "person": person.id})
        assert status == 200 and proof["address"] == server.address
        record = self.group.add(person, "host", {
            "server": proof["server"], "name": proof["name"], "address": server.address,
            "on": True, "proof": proof["proof"]})
        status, reply = server.owner("PUT", f"/host/groups/{self.group.id}", {
            "records": [record.wire()], "peers": [{"id": self.a.id, "address": self.a.address}]})
        assert status == 200, reply

    def agree(self, *servers):
        """All of these servers come to show the same, and return it."""
        def same():
            found = [s.state(self.asha, self.group.id) for s in servers or self.servers]
            return found[0] if all(f == found[0] for f in found) else None

        return wait_until(same)

    def analysed(self) -> list:
        return sorted(code for s in self.servers for code in s.analysed())

    def stop(self):
        for server in getattr(self, "servers", []):
            server.stop()


@pytest.fixture(scope="module")
def world(tmp_path_factory):
    world = World.__new__(World)
    try:
        world.__init__(tmp_path_factory.mktemp("hosts"))
        yield world
    finally:
        world.stop()


def code(url):
    return validate_link(url)["shortcode"]


def ready(server, who, url):
    post = server.post_of(who, url)
    return post if post and post["status"] == "ready" else None


def test_a_share_spreads_and_is_analysed_once(world):
    url = "https://example.com/from-mo"  # nobody with a server shared it
    assert world.a.records(world.mo, world.group.share(world.mo, url)) == [("new", None)]
    for server in world.servers:
        wait_until(lambda: ready(server, world.asha, url), 40)
    time.sleep(3)  # long enough for the other hosts' turns to come
    assert world.analysed() == [code(url)]
    assert world.agree()[4][0][1:3] == ("ready", "Stubbed")
    for server in world.servers:  # not in anybody's library
        reply = server.http.get("/recent", headers={"X-API-Key": server.token})
        assert reply.status_code == 200 and url not in reply.text


def test_a_sharers_own_server_analyses_it(world):
    url = "https://example.com/from-ravi"
    before = len(world.b.analysed())
    assert world.a.records(world.ravi, world.group.share(world.ravi, url)) == [("new", None)]
    for server in world.servers:
        wait_until(lambda: ready(server, world.asha, url), 40)
    assert world.b.analysed()[before:] == [code(url)]
    assert world.analysed().count(code(url)) == 1


def test_a_host_without_an_address_takes_requests_too(world):
    url = "https://example.com/sent-to-c"
    photo = io.BytesIO()
    Image.new("RGB", (64, 64), "blue").save(photo, format="PNG")
    status, data = world.c.signed(world.tom, "PUT", "/g/v1/blobs", photo.getvalue())
    assert status == 200
    profile = world.group.profile(world.tom, "Tom", photo=data["hash"])
    share = world.group.share(world.tom, url)
    assert world.c.records(world.tom, profile, share) == [("new", None)] * 2
    wait_until(lambda: world.a.post_of(world.asha, url) and world.b.post_of(world.asha, url))
    for server in (world.a, world.b):  # the picture has to be brought or fetched
        wait_until(lambda: server.http.get(f"/g/v1/blobs/{data['hash']}").status_code == 200)
    for server in world.servers:
        wait_until(lambda: ready(server, world.asha, url), 40)
    assert world.analysed().count(code(url)) == 1
    world.agree()


def test_a_host_that_was_off_catches_up(world):
    url = "https://example.com/while-b-was-off"
    world.b.stop()
    share = world.group.share(world.ravi, url)
    assert world.a.records(world.ravi, share) == [("new", None)]
    wait_until(lambda: world.c.post_of(world.asha, url))
    world.b.start()
    wait_until(lambda: world.b.post_of(world.asha, url))
    for server in world.servers:
        wait_until(lambda: ready(server, world.asha, url), 40)
    # Once, or twice if another host's turn came before B was up again
    assert world.analysed().count(code(url)) in (1, 2)
    world.agree()


def test_another_host_takes_a_turn_when_the_first_is_off(world):
    servers = {s.id: s for s in world.servers}
    for n in range(200):
        url = f"https://example.com/turns-{n}"
        if analysis.rank(links.parse(url).link_id, servers, world.a.id) != 0 \
                and analysis.rank(links.parse(url).link_id, servers, world.b.id) == 0:
            break
    world.b.stop()
    assert world.a.records(world.mo, world.group.share(world.mo, url)) == [("new", None)]
    wait_until(lambda: ready(world.a, world.asha, url) and ready(world.c, world.asha, url), 40)
    assert world.analysed().count(code(url)) == 1
    world.b.start()
    wait_until(lambda: ready(world.b, world.asha, url))
    assert world.analysed().count(code(url)) == 1


def test_a_removal_reaches_a_host_before_it_answers(world):
    group = world.group
    world.agree()
    world.b.stop()
    base = next(g for g in world.a.changes(world.asha)["groups"] if g["id"] == group.id)["base"]["next"]
    past = {**base["past"], world.mo.id: [records.now_ms(), 1]}
    charter = group.charter(members=[m for m in base["members"] if m != world.mo.id], past=past, epoch=2)
    assert world.a.records(world.asha, charter) == [("new", None)]
    world.b.start()

    def first_answer():
        status, reply = world.b.post(world.mo, "/g/v1/changes", {"groups": {group.id: None}})
        if status == 503:
            assert reply["error"]["code"] == "catching_up"
            return None
        return reply

    reply = wait_until(first_answer)
    assert reply["out"] == {group.id: {"version": 2, "reason": "removed"}} and reply["groups"] == []
    assert world.b.records(world.mo, group.share(world.mo, "https://example.com/late")) == [
        ("refused", "removed")]
    state = world.agree()
    assert world.mo.id not in state[2] and len(state[4]) >= 5  # what Mo shared stays


def test_a_host_that_stops_is_left_alone(world):
    status, proof = world.c.owner("POST", "/host/proof", {"group": world.group.id, "person": world.tom.id})
    assert status == 200
    record = world.group.add(world.tom, "host", {
        "server": proof["server"], "name": proof["name"], "address": None, "on": False,
        "proof": proof["proof"]})
    assert world.c.records(world.tom, record) == [("new", None)]
    assert world.c.owner("DELETE", f"/host/groups/{world.group.id}")[0] == 204
    for server in (world.a, world.b):
        wait_until(lambda: len(server.state(world.asha, world.group.id)[3]) == 2)
    assert world.c.owner("GET", "/host")[1]["groups"] == []


def test_someone_let_back_in_hosts_again_at_once(world):
    # Their server still has the copy from when they were removed, and asks for the news
    group, ravi = world.group, world.ravi
    base = next(g for g in world.a.changes(world.asha)["groups"] if g["id"] == group.id)["base"]["next"]
    epoch = group.head.d["epoch"] + 1
    assert world.a.records(world.asha, group.charter(
        members=[m for m in base["members"] if m != ravi.id],
        past={**base["past"], ravi.id: [records.now_ms(), 1]}, epoch=epoch)) == [("new", None)]
    wait_until(lambda: group.id in world.b.changes(ravi, {group.id: None})["out"])
    invite = group.invite(to=ravi, epoch=epoch)
    assert world.a.records(world.asha, group.records[-1]) == [("new", None)]
    assert world.a.records(ravi, group.join(ravi, invite)) == [("new", None)]
    world.add_host(world.b, ravi)
    assert world.b.changes(ravi)["in"] == [group.id]
    world.agree(world.a, world.b)


def test_a_long_poll_sees_what_another_process_wrote(world):
    group, peer = Group(), key()
    world.a.create(group)
    world.a.records(group.owner, group.host(group.owner, peer))
    status, first = world.a.post(peer, "/g/v1/sync", {"group": group.id, "after": None})
    assert status == 200 and not first["more"]
    share = group.share(group.owner, "https://example.com/written-elsewhere")
    elsewhere = Store(world.a.directory / "groups.db")
    later_on = threading.Timer(1, lambda: elsewhere.add([records.parse(share.wire())]))
    later_on.start()
    started = time.monotonic()
    status, reply = world.a.post(peer, "/g/v1/sync",
                                 {"group": group.id, "after": first["cursor"], "wait": 15})
    later_on.join()

    assert status == 200 and [w["p"] for w in reply["records"]] == [share.p]
    assert 0.8 < time.monotonic() - started < 6
