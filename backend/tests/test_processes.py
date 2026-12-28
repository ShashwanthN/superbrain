"""
The server runs several processes (uvicorn --workers). These tests start real
second processes against a temporary database; the only analysis they ever
launch is tests/stub_analysis.py.
"""

import json
import os
import queue
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import api  # noqa: E402
import core.database as database_module  # noqa: E402
from core.token_file import write_token  # noqa: E402
from tests.test_save_queue import CODE, OTHER, OTHER_URL, URL, client, db  # noqa: E402,F401

HELPER = str(Path(__file__).with_name("process_helper.py"))
Popen = subprocess.Popen  # the db fixture blocks it; the helper stubs main.py itself


class Server:
    def __init__(self, directory, *flags, stub_seconds=0.2):
        env = {**os.environ,
               "DATABASE_PATH": str(directory / "superbrain.db"),
               "TOKEN_FILE": str(directory / "token.txt"),
               "STUB_LOG": str(directory / "stub.log"),
               "STUB_SECONDS": str(stub_seconds)}
        self.process = Popen(
            [sys.executable, HELPER, *flags], env=env, text=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.replies = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.process.stdout:
            if line.startswith("@@"):
                self.replies.put(json.loads(line[2:]))

    def reply(self):
        return self.replies.get(timeout=20)

    def send(self, *words):
        self.process.stdin.write(" ".join(words) + "\n")
        self.process.stdin.flush()

    def ask(self, *words):
        self.send(*words)
        return self.reply()

    def kill(self):
        self.process.kill()
        self.process.wait(timeout=10)


@pytest.fixture
def start(tmp_path):
    servers = []

    def start(*flags, ready=True, **kwargs):
        server = Server(tmp_path, *flags, **kwargs)
        servers.append(server)
        if ready:
            server.reply()
        return server

    yield start
    for server in servers:
        server.kill()


def wait_until(condition, timeout=10):
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.05)


def stub_events(tmp_path):
    log = tmp_path / "stub.log"
    return [line.split() for line in log.read_text().splitlines()] if log.exists() else []


def test_only_a_dead_processs_work_is_recovered(db, start):
    other = start()
    assert other.ask("leader")  # first one up
    worker = start()
    assert worker.ask("claim", CODE, URL)

    assert db.recover_interrupted_items() == 0
    assert db.get_queue_item(CODE)["status"] == "processing"
    assert not db.mark_processing(CODE, URL)

    other.kill()
    worker.kill()

    assert db.recover_interrupted_items() == 1
    assert [i["shortcode"] for i in db.get_queue()] == [CODE]


def test_interrupted_row_from_an_older_database_is_recovered(monkeypatch, tmp_path):
    path = tmp_path / "old.db"
    old = sqlite3.connect(path)
    old.execute("CREATE TABLE processing_queue (shortcode TEXT PRIMARY KEY, url TEXT, "
                "status TEXT, position INTEGER, added_at TEXT, started_at TEXT, updated_at TEXT)")
    old.execute("INSERT INTO processing_queue (shortcode, url, status) VALUES (?, ?, 'processing')",
                (CODE, URL))
    old.commit()
    old.close()
    monkeypatch.setattr(database_module, "DB_PATH", path)

    database = database_module.Database()

    assert database.recover_interrupted_items() == 1
    assert database.get_queue_item(CODE)["force"] == 0
    database.close()


def test_one_leader_and_another_takes_over(db, start):
    first, second = start(), start()
    assert [first.ask("leader"), second.ask("leader")] == [True, False]

    first.kill()

    wait_until(lambda: second.ask("leader"))


def test_killed_process_takes_its_analysis_with_it_and_the_link_is_redone(db, start, tmp_path):
    first = start(stub_seconds=2)
    assert first.ask("leader")
    start(stub_seconds=2)
    db.add_to_queue(CODE, URL)
    wait_until(lambda: stub_events(tmp_path))

    first.kill()

    wait_until(lambda: db.check_cache(CODE) and not db.get_queue_item(CODE))
    time.sleep(0.3)
    assert [e[0] for e in stub_events(tmp_path)] == ["start", "start", "end"]


def test_idle_worker_picks_up_a_link_quickly(client, db, start, tmp_path):
    server = start()
    assert server.ask("leader")
    queued_at = time.time()

    client.post("/analyze", json={"url": URL, "wait": False},
                headers={"X-API-Key": api.API_TOKEN})

    wait_until(lambda: stub_events(tmp_path))
    assert float(stub_events(tmp_path)[0][4]) - queued_at < 2.5


def test_delete_from_another_process_stops_the_analysis(client, db, start, tmp_path):
    server = start(stub_seconds=30)
    assert server.ask("leader")
    db.add_to_queue(CODE, URL)
    wait_until(lambda: stub_events(tmp_path))

    client.delete(f"/post/{CODE}", headers={"X-API-Key": api.API_TOKEN})

    # The slot is free again only once the worker has stopped waiting for it
    db.add_to_queue(OTHER, OTHER_URL)
    wait_until(lambda: len(stub_events(tmp_path)) == 2)
    assert [e[1] for e in stub_events(tmp_path)] == [CODE, OTHER]
    assert not db.check_cache(CODE)
    assert not db.get_queue_item(CODE)


def test_token_reset_reaches_every_process(client, db, start, monkeypatch, tmp_path):
    other = start()
    monkeypatch.setattr(api, "TOKEN_FILE", tmp_path / "token.txt")
    monkeypatch.setattr(api, "API_TOKEN", api.API_TOKEN)
    old = api.current_token()
    assert other.ask("auth", old) == 200

    new = client.post("/reset/api-token", headers={"X-API-Key": old}).json()["new_token"]

    assert other.ask("auth", old) == 401
    assert other.ask("auth", new) == 200
    if os.name != "nt":
        assert (tmp_path / "token.txt").stat().st_mode & 0o777 == 0o600


def test_half_written_token_file_is_ignored(client, monkeypatch, tmp_path):
    monkeypatch.setattr(api, "TOKEN_FILE", tmp_path / "token.txt")
    monkeypatch.setattr(api, "API_TOKEN", api.API_TOKEN)
    write_token(api.TOKEN_FILE, "ABCD1234")
    assert client.get("/queue-status", headers={"X-API-Key": "ABCD1234"}).status_code == 200

    api.TOKEN_FILE.write_text("ABC")

    assert client.get("/queue-status", headers={"X-API-Key": "ABC"}).status_code == 401
    assert client.get("/queue-status", headers={"X-API-Key": "ABCD1234"}).status_code == 200


@pytest.mark.parametrize("existing", ["", "legacy-token-that-is-too-long"])
def test_processes_starting_together_agree_on_one_token(start, tmp_path, existing):
    if existing:
        (tmp_path / "token.txt").write_text(existing)
    servers = [start("--wait-for-go", ready=False) for _ in range(6)]
    for server in servers:
        assert server.reply() == "ready"

    for server in servers:
        server.send("go")
    started = [server.reply() for server in servers]

    assert all(s["connected"] for s in started)
    assert {s["token"] for s in started} == {(tmp_path / "token.txt").read_text()}
