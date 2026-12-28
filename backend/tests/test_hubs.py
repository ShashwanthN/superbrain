"""
The server's side of Groups (hub/API.md): jobs from a hub, "in my library",
and the /hubs and /library routes.

The hub is a small real HTTP server following the contract. main.py is replaced
by a stand-in, so nothing here calls an AI or leaves this machine.
"""

import base64
import io
import json
import logging
import sqlite3
import sys
import threading
import time
import zipfile
from datetime import datetime
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import api  # noqa: E402
import core.database as database_module  # noqa: E402
import reset  # noqa: E402
from core import hub_client  # noqa: E402
from tests.test_save_queue import CODE, OTHER, OTHER_URL, URL, client, db  # noqa: E402,F401

KEY = "sbs_secret-server-key-123"
FIELDS = {"link_id", "url", "title", "summary", "tags", "category", "content_type"}
SECRET = "PRIVATE-TRANSCRIPT"


def picture(width=1200, height=800, fmt="PNG"):
    out = io.BytesIO()
    Image.new("RGB", (width, height), "red").save(out, format=fmt)
    return out.getvalue()


def data_uri(data):
    return "data:image/png;base64," + base64.b64encode(data).decode()


def wait_until(condition, timeout=8):
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


def settle(seconds=0.2):
    """Long enough for several ticks, to show that nothing happens."""
    time.sleep(seconds)


# ── The fake hub ───────────────────────────────────────────────────────────

class FakeHub:
    def __init__(self, port=0):
        self.jobs = []          # waiting to be claimed
        self.requests = []      # (method, path, headers, body)
        self.results = []       # (job_id, result, thumbnail or None)
        self.fails = []         # (job_id, body)
        self.renewals = []
        self.lost = set()       # job ids that answer 409
        self.revoked = False
        self.redirect_to = None
        self.broken_results = False
        self.refuse_results = False
        self.images = {}
        self.port = port
        self.server = None
        self.start()

    @property
    def origin(self):
        return f"http://127.0.0.1:{self.port}"

    def add_job(self, job_id="job-1", url=URL):
        self.jobs.append({"id": job_id, "url": url, "link_id": "x", "attempt": 1,
                          "lease_until": "2030-01-01T00:00:00Z"})

    def paths(self, suffix=""):
        return [r[1] for r in list(self.requests) if r[1].endswith(suffix)]

    def start(self):
        hub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, status, body=None, headers=()):
                data = b"" if body is None else (
                    body if isinstance(body, bytes) else json.dumps(body).encode())
                self.send_response(status)
                for name, value in headers:
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                hub.requests.append(("GET", self.path, dict(self.headers), b""))
                image = hub.images.get(self.path)
                return self.reply(200, image) if image else self.reply(404)

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                hub.requests.append(("POST", self.path, dict(self.headers), body))
                if hub.redirect_to:
                    return self.reply(307, headers=[("Location", hub.redirect_to + self.path)])
                if hub.revoked or self.headers.get("Authorization") != f"Bearer {KEY}":
                    return self.reply(401, {"error": {"code": "unauthorized", "message": "No"}})
                if self.path == "/v1/jobs/claim":
                    if not hub.jobs:
                        return self.reply(204)
                    return self.reply(200, hub.jobs.pop(0))
                _, _, _, job_id, action = self.path.split("/")
                if job_id in hub.lost:
                    return self.reply(409, {"error": {"code": "lease_lost", "message": "Lost"}})
                if action == "renew":
                    hub.renewals.append(job_id)
                    return self.reply(200, {"lease_until": "2030-01-01T00:00:00Z"})
                if action == "fail":
                    hub.fails.append((job_id, json.loads(body)))
                    return self.reply(204)
                if hub.refuse_results:
                    return self.reply(422, {"error": {"code": "invalid", "message": "No"}})
                if hub.broken_results:
                    return self.reply(500)
                message = BytesParser(policy=email_policy).parsebytes(
                    b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body)
                parts = {p.get_param("name", header="content-disposition"): p
                         for p in message.iter_parts()}
                assert set(parts) <= {"result", "thumbnail"}
                thumbnail = parts.get("thumbnail")
                hub.results.append((
                    job_id, json.loads(parts["result"].get_payload(decode=True)),
                    thumbnail.get_payload(decode=True) if thumbnail else None))
                return self.reply(204)

        ThreadingHTTPServer.allow_reuse_address = True
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.server = None


# ── The stand-in for main.py, and the queue and hub threads ────────────────

class Analyzer:
    """Behaves like main.py: saves under the claim it was given."""

    def __init__(self):
        self.launches = []
        self.gate = threading.Event()
        self.gate.set()
        self.outcome = "ok"  # or "fail", "quota"
        self.title = "AI title"
        self.thumbnail = data_uri(picture())

    def popen(self, args, **kwargs):
        analyzer = self
        url, env = args[2], kwargs["env"]
        analyzer.launches.append(url)

        class Process:
            stdout = io.StringIO("")
            stdin = None
            returncode = None
            killed = False

            def wait(self, timeout=None):
                if self.returncode is None:
                    while not analyzer.gate.wait(0.01) and not self.killed:
                        pass
                    self.returncode = -15 if self.killed else analyzer.run(url, env)
                return self.returncode

            def poll(self):
                return self.returncode

            def terminate(self):
                self.killed = True

            kill = terminate

        return Process()

    def run(self, url, env):
        shortcode = api.validate_link(url)["shortcode"]
        database = database_module.Database()
        database.claim = env["SUPERBRAIN_CLAIM"]
        try:
            if self.outcome == "fail":
                return 1
            if self.outcome == "quota":
                database.queue_for_retry(shortcode, url, "instagram", "instagram_rate_limit", 24)
                return 2
            if env["SUPERBRAIN_FORCE"] or not database.check_cache(shortcode):
                save(database, shortcode, url, self.title, thumbnail=self.thumbnail)
            return 0
        finally:
            database.close()


def save(db, shortcode=CODE, url=URL, title="AI title", summary="AI summary",
         thumbnail="", category="food"):
    assert db.save_analysis(
        shortcode, url, "someuser", title, summary, ["#tag"], "Some song", category,
        visual_analysis=SECRET, audio_transcription=SECRET, text_analysis=SECRET,
        likes=4242, thumbnail=thumbnail)


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    for name, value in {"TICK": 0.02, "CLAIM_WAIT": 0, "BACKOFF_BASE": 0.05,
                        "BACKOFF_MAX": 0.15, "BACKOFF_MAX_WITH_JOB": 0.1}.items():
        monkeypatch.setattr(hub_client, name, value)


@pytest.fixture
def analyzer(db, monkeypatch):
    analyzer = Analyzer()
    monkeypatch.setattr(api.subprocess, "Popen", analyzer.popen)
    yield analyzer
    analyzer.gate.set()


@pytest.fixture
def worker(db, analyzer):
    """The queue worker. Request it to have queued links analysed."""
    stop = threading.Event()

    def run():
        database = database_module.Database()
        while not stop.wait(0.02):
            api.process_next_queue_item(database)
        database.close()

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    yield thread
    stop.set()
    analyzer.gate.set()
    thread.join(10)


@pytest.fixture
def start_client(db):
    clients = []

    def start():
        running = hub_client.HubClient(database_module.Database(), lambda: True,
                                       api._STATIC_DIR).start()
        clients.append(running)
        return running

    yield start
    for running in clients:
        running.stop()


@pytest.fixture
def make_hub():
    hubs = []

    def make(port=0):
        hubs.append(FakeHub(port))
        return hubs[-1]

    yield make
    for hub in hubs:
        hub.stop()


@pytest.fixture
def hub(make_hub):
    return make_hub()


def auth():
    return {"X-API-Key": api.API_TOKEN}


def link(client, hub, key=KEY):
    response = client.put("/hubs", headers=auth(), json={
        "origin": hub.origin, "name": "Home", "server_id": "s1", "key": key})
    assert response.status_code == 200, response.text
    return response


def analyze(client, url=URL, **body):
    return client.post("/analyze", json={"url": url, **body}, headers=auth())


def get(client, path):
    response = client.get(path, headers=auth())
    assert response.status_code == 200, response.text
    return response.json()


def hub_status(client):
    return [h["status"] for h in get(client, "/hubs")["hubs"]]


def queue_rows(db):
    return [dict(r) for r in db._conn.execute("SELECT * FROM processing_queue")]


def jobs(db):
    return [dict(r) for r in db._conn.execute("SELECT * FROM hub_jobs")]


def in_library(db, shortcode=CODE):
    return db.check_cache(shortcode)["in_library"]


def assert_nowhere_personal(client, shortcode=CODE):
    epoch = "2000-01-01T00:00:00"
    assert get(client, "/recent")["total"] == 0
    assert get(client, "/recent")["data"] == []
    assert get(client, f"/sync?since={epoch}")["data"] == []
    assert get(client, f"/sync/deleted?since={epoch}")["data"] == []
    assert get(client, "/search?tags=tag")["data"] == []
    assert get(client, "/category/food")["data"] == []
    assert get(client, "/categories")["total"] == 0
    stats = get(client, "/stats")["data"]
    assert stats["total_posts"] == 0 and stats["categories"] == {}
    assert get(client, "/health")["documents"] == 0
    assert get(client, "/export")["posts"] == []
    assert client.get(f"/cache/{shortcode}", headers=auth()).status_code == 404
    assert get(client, f"/analysis-status/{shortcode}")["status"] == "not_found"
    assert_no_queue(client)


def assert_no_queue(client):
    queue = get(client, "/queue-status")
    assert (queue["currently_processing"], queue["queue"], queue["retry_queue"]) == ([], [], [])
    assert (queue["processing_count"], queue["queue_count"], queue["retry_count"]) == (0, 0, 0)
    assert get(client, "/queue/retry")["retry_queue"] == []


# ── A job ──────────────────────────────────────────────────────────────────

def test_job_sends_exactly_the_contract_fields(client, db, hub, analyzer, worker, start_client):
    link(client, hub)
    hub.add_job()
    start_client()
    # The hub has the result a moment before the client forgets the job
    wait_until(lambda: hub.results and not jobs(db) and not queue_rows(db))

    (job_id, result, thumbnail), = hub.results
    assert job_id == "job-1"
    assert result == {"link_id": CODE, "url": URL, "title": "AI title",
                      "summary": "AI summary", "tags": ["#tag"], "category": "food", "content_type": "instagram"}
    image = Image.open(io.BytesIO(thumbnail))
    assert image.format == "JPEG" and image.size == (640, 427)
    sent = b"".join(r[3] for r in hub.requests)
    for private in (SECRET, "Some song", "someuser", "4242"):
        assert private.encode() not in sent
    assert analyzer.launches == [URL]
    assert_nowhere_personal(client)
    assert not in_library(db)


def test_thumbnail_that_fails_does_not_fail_the_job(client, db, hub, analyzer, worker, start_client):
    analyzer.thumbnail = "http://127.0.0.1:1/private.jpg"  # refused by the URL guard
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results)

    assert hub.results[0][2] is None and hub.results[0][1]["title"] == "AI title"


def test_running_hub_job_is_not_shown_or_cancelled(client, db, hub, analyzer, worker, start_client):
    analyzer.gate.clear()
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches)

    assert_no_queue(client)
    assert get(client, "/queue-status")["available_slots"] == 0
    assert get(client, f"/analysis-status/{CODE}")["status"] == "not_found"
    client.delete(f"/queue/{CODE}", headers=auth())
    assert client.delete(f"/post/{CODE}", headers=auth()).status_code == 404

    analyzer.gate.set()
    wait_until(lambda: hub.results)
    assert analyzer.launches == [URL]


def test_lease_is_renewed_while_the_job_runs(client, db, hub, analyzer, worker, start_client,
                                             monkeypatch):
    monkeypatch.setattr(hub_client, "RENEW_EVERY", 0.05)
    analyzer.gate.clear()
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: len(hub.renewals) >= 3)
    analyzer.gate.set()
    wait_until(lambda: hub.results)


# ── Personal saves and hub jobs for the same link ──────────────────────────

def test_saving_a_link_analysed_for_a_group_marks_it(client, db, hub, analyzer, worker, start_client):
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results and not queue_rows(db))
    before = datetime.utcnow().isoformat()

    response = analyze(client)

    assert response.status_code == 200 and response.json()["cached"]
    assert analyzer.launches == [URL]
    assert [p["shortcode"] for p in get(client, f"/sync?since={before}")["data"]] == [CODE]
    assert [p["shortcode"] for p in get(client, "/recent")["data"]] == [CODE]
    assert get(client, f"/cache/{CODE}")["data"]["title"] == "AI title"
    exported = get(client, "/export")["posts"]
    assert [p["shortcode"] for p in exported] == [CODE] and "in_library" not in exported[0]


def test_marking_a_post_puts_it_at_the_top_of_the_feed(client, db):
    db._conn.execute("INSERT INTO processing_queue (shortcode, url, status, hub_only) "
                     "VALUES (?, ?, 'processing', 1)", (CODE, URL))
    save(db)
    db._conn.execute("DELETE FROM processing_queue")
    db._conn.commit()
    save(db, OTHER, OTHER_URL)

    assert analyze(client).status_code == 200

    assert [p["shortcode"] for p in get(client, "/recent")["data"]] == [CODE, OTHER]


@pytest.mark.parametrize("wait", [False, True])
def test_save_while_the_hub_job_runs_analyses_once(client, db, hub, analyzer, worker,
                                                   start_client, wait):
    analyzer.gate.clear()
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches)

    response = analyze(client, wait=wait)

    assert response.status_code == (409 if wait else 202)
    assert response.headers["X-SuperBrain-Save-State"] == "processing"
    assert get(client, "/queue-status")["currently_processing"] == [CODE]
    assert get(client, f"/analysis-status/{CODE}")["status"] == "processing"

    analyzer.gate.set()
    wait_until(lambda: hub.results and not queue_rows(db))
    assert in_library(db) and analyzer.launches == [URL]
    assert get(client, f"/analysis-status/{CODE}")["status"] == "complete"


def test_save_of_a_queued_hub_job_is_a_personal_save(client, db, hub, analyzer, start_client):
    link(client, hub)
    hub.add_job()
    start_client()  # no queue worker: the job stays queued
    wait_until(lambda: queue_rows(db))
    assert_no_queue(client)

    analyze(client, wait=False)

    queue = get(client, "/queue-status")["queue"]
    assert queue == [{"shortcode": CODE, "url": URL, "position": 1}]
    api.process_next_queue_item(db)
    assert in_library(db) and analyzer.launches == [URL]
    wait_until(lambda: hub.results)


@pytest.mark.parametrize("outcome, delay", [("fail", 3600), ("quota", 86400)])
def test_personal_save_keeps_its_own_retry_when_the_job_fails(
        client, db, hub, analyzer, worker, start_client, outcome, delay):
    analyzer.gate.clear()
    analyzer.outcome = outcome
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches)
    analyze(client, wait=False)

    analyzer.gate.set()
    wait_until(lambda: hub.fails and not jobs(db))

    (job_id, body), = hub.fails
    assert body["retry"] is True and abs(body["retry_after"] - delay) < 60
    assert [i["shortcode"] for i in get(client, "/queue/retry")["retry_queue"]] == [CODE]
    assert analyzer.launches == [URL]


def test_direct_save_gets_into_the_library_although_the_hub_is_gone(
        client, db, hub, analyzer, start_client):
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: queue_rows(db))
    hub.stop()

    response = analyze(client)  # takes over the queued hub job

    assert response.status_code == 200 and in_library(db)
    assert analyzer.launches == [URL] and queue_rows(db) == []


def test_failed_direct_save_is_not_analysed_again_for_the_hub(
        client, db, hub, analyzer, start_client):
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: queue_rows(db))
    analyzer.outcome = "fail"

    assert analyze(client).status_code == 400  # takes over the queued job
    wait_until(lambda: hub.fails and not jobs(db))
    settle()

    assert hub.fails[0][1]["retry_after"] == 3600
    assert analyzer.launches == [URL] and queue_rows(db) == []


def test_personal_save_given_up_on_is_not_analysed_again_for_the_hub(
        client, db, hub, analyzer, start_client):
    link(client, hub)
    db.add_to_queue(CODE, URL)
    db._conn.execute("UPDATE processing_queue SET attempts = ?", (api.MAX_ATTEMPTS - 1,))
    db._conn.commit()
    analyzer.outcome = "fail"
    # The job arrived just before the last attempt
    db.add_hub_job(hub.origin, KEY, "job-1", URL, time.time() + 900)
    db.update_hub_job(hub.origin, "job-1", shortcode=CODE)

    api.process_next_queue_item(db)
    start_client()
    wait_until(lambda: hub.fails and not jobs(db))
    settle()

    assert hub.fails[0][1]["retry_after"] == 3600
    assert analyzer.launches == [URL] and queue_rows(db) == []


def test_failed_redo_does_not_withhold_a_result_already_there(client, db, analyzer):
    save(db)
    db.put_hub_link("http://127.0.0.1:1", "h", "s", KEY)
    db.add_hub_job("http://127.0.0.1:1", KEY, "job-1", URL, time.time() + 900)
    db.update_hub_job("http://127.0.0.1:1", "job-1", shortcode=CODE)
    analyzer.outcome = "fail"

    assert analyze(client, force=True).status_code == 400

    assert jobs(db)[0]["fail_reason"] is None


def test_forced_save_takes_over_a_running_redo(client, db, hub, analyzer, worker, start_client):
    save(db, title="My title")
    db._conn.execute("UPDATE analyses SET ai_original = ''")
    db._conn.commit()
    analyzer.gate.clear()
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches)

    assert analyze(client, wait=False, force=True).status_code == 202
    analyzer.gate.set()
    wait_until(lambda: hub.results and not queue_rows(db))

    post = db.check_cache(CODE)
    assert post["title"] == "AI title" and post["ai_original"] is None


# ── Personal saves go first ────────────────────────────────────────────────

def test_no_job_is_claimed_while_a_personal_save_waits(client, db, hub, start_client):
    db.add_to_queue(CODE, URL)
    link(client, hub)
    hub.add_job("job-2", OTHER_URL)
    start_client()
    settle()
    assert hub.paths("/claim") == []

    db.remove_from_queue(CODE)
    wait_until(lambda: jobs(db))


def test_personal_save_runs_before_a_waiting_hub_job(client, db, analyzer):
    db.put_hub_link("http://127.0.0.1:1", "h", "s", KEY)
    db.add_hub_job("http://127.0.0.1:1", KEY, "j", OTHER_URL, time.time() + 900)
    db.add_hub_row("http://127.0.0.1:1", "j", OTHER, OTHER_URL)
    assert db.add_to_queue(CODE, URL) == 1  # the hub job takes no position

    api.process_next_queue_item(db)
    api.process_next_queue_item(db)

    assert analyzer.launches == [URL, OTHER_URL]
    assert in_library(db) and not in_library(db, OTHER)


# ── Edited posts ───────────────────────────────────────────────────────────

def test_a_refused_result_is_not_sent_again(client, db, hub, analyzer, worker, start_client):
    hub.refuse_results = True
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.fails and not jobs(db))

    assert hub.fails[0][0] == "job-1" and hub.fails[0][1]["retry"] is False
    assert len(hub.paths("/result")) == 1


def test_edited_post_sends_what_the_ai_wrote(client, db, hub, analyzer, worker, start_client):
    save(db)
    for update in ({"title": "Mine", "summary": "my private notes"},
                   {"title": "Mine again", "category": "places"}):
        assert client.put(f"/post/{CODE}", json=update, headers=auth()).status_code == 200
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results)

    assert hub.results[0][1] == {
        "link_id": CODE, "url": URL, "title": "AI title", "summary": "AI summary", "tags": ["#tag"],
        "category": "food", "content_type": "instagram"}
    assert analyzer.launches == []
    assert db.check_cache(CODE)["summary"] == "my private notes"


def test_post_edited_before_the_change_is_analysed_again(
        client, db, hub, analyzer, worker, start_client):
    save(db, title="Mine", summary="my private notes")
    db._conn.execute("UPDATE analyses SET ai_original = ''")
    db._conn.commit()
    updated = db.check_cache(CODE)["updated_at"]
    analyzer.title = "Fresh title"
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results and not queue_rows(db))

    assert hub.results[0][1]["title"] == "Fresh title"
    assert b"private notes" not in b"".join(r[3] for r in hub.requests)
    post = db.check_cache(CODE)
    assert (post["title"], post["summary"]) == ("Mine", "my private notes")
    assert post["updated_at"] == updated and post["in_library"]

    hub.add_job("job-2")  # the original is known now
    wait_until(lambda: len(hub.results) == 2)
    assert analyzer.launches == [URL]


def test_forced_reanalysis_clears_the_edit(client, db, analyzer):
    save(db)
    client.put(f"/post/{CODE}", json={"title": "Mine"}, headers=auth())
    assert db.check_cache(CODE)["ai_original"]

    assert analyze(client, force=True).status_code == 200

    assert db.check_cache(CODE)["ai_original"] is None
    assert db.hub_content(CODE)["title"] == "AI title"


def test_migration_of_an_older_database(monkeypatch, tmp_path):
    path = tmp_path / "old.db"
    old = sqlite3.connect(path)
    old.execute("CREATE TABLE analyses (shortcode TEXT PRIMARY KEY, url TEXT, username TEXT, "
                "analyzed_at TEXT, updated_at TEXT, post_date TEXT, likes INTEGER, title TEXT, "
                "summary TEXT, tags TEXT, music TEXT, category TEXT, visual_analysis TEXT, "
                "audio_transcription TEXT, text_analysis TEXT)")
    for code, updated in (("same", "2025-01-01T00:00:00"), ("edited", "2025-02-01T00:00:00")):
        old.execute("INSERT INTO analyses (shortcode, analyzed_at, updated_at, title, category) "
                    "VALUES (?, '2025-01-01T00:00:00', ?, 'T', 'food')", (code, updated))
    old.commit()
    old.close()
    monkeypatch.setattr(database_module, "DB_PATH", path)

    database = database_module.Database()
    assert database.get_total_count() == 2
    assert database.hub_content("same")["title"] == "T"
    assert database.hub_content("edited") is None
    database._conn.execute("UPDATE analyses SET updated_at = '2030' WHERE shortcode = 'same'")
    database._conn.commit()
    database.close()

    again = database_module.Database()  # the marks are made only once
    assert again.check_cache("same")["ai_original"] is None
    again.close()


def test_import_keeps_what_is_known_about_edits(client, db):
    old = {"version": "1.0", "posts": [
        {"shortcode": "plain", "title": "a", "analyzed_at": "2025-01-01", "updated_at": "2025-01-01"},
        {"shortcode": "edited", "title": "b", "analyzed_at": "2025-01-01", "updated_at": "2025-02-01"},
    ]}
    assert client.post("/import", json=old, headers=auth()).status_code == 200
    assert db.hub_content("plain")["title"] == "a"
    assert db.hub_content("edited") is None

    client.put("/post/plain", json={"title": "mine"}, headers=auth())
    backup = get(client, "/export")
    client.post("/import?mode=replace", json=backup, headers=auth())

    assert db.check_cache("plain")["title"] == "mine"
    assert db.hub_content("plain")["title"] == "a"
    assert db.hub_content("edited") is None
    assert db.get_total_count() == 2


def test_import_over_a_post_only_analysed_for_a_group(client, db):
    db.add_library_post(CODE, URL, "group", "s", [], "food", "instagram", "")
    db._conn.execute("UPDATE analyses SET in_library = 0")
    db._conn.commit()

    response = client.post("/import", headers=auth(), json={
        "posts": [{"shortcode": CODE, "title": "from backup"}]})

    assert response.json()["imported_posts"] == 1
    assert [p["title"] for p in get(client, "/recent")["data"]] == ["from backup"]


# ── Lease, outages, keys, restarts ─────────────────────────────────────────

def test_lost_lease_drops_the_job_and_keeps_the_analysis(
        client, db, hub, analyzer, worker, start_client):
    hub.lost.add("job-1")
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches and not jobs(db) and not queue_rows(db))
    assert hub.results == [] and db.check_cache(CODE)

    hub.add_job("job-2")
    wait_until(lambda: hub.results)
    assert analyzer.launches == [URL]


def test_lost_lease_takes_a_waiting_job_out_of_the_queue(
        client, db, hub, start_client, monkeypatch):
    monkeypatch.setattr(hub_client, "RENEW_EVERY", 0.05)
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: queue_rows(db))
    hub.lost.add("job-1")
    wait_until(lambda: not jobs(db) and not queue_rows(db))


def test_result_is_retried_until_the_lease_runs_out(
        client, db, hub, analyzer, worker, start_client, monkeypatch):
    monkeypatch.setattr(hub_client, "LEASE_SECONDS", 0.8)
    monkeypatch.setattr(hub_client, "RENEW_EVERY", 100)  # no renewals
    hub.broken_results = True
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: len(hub.paths("/result")) >= 2)
    wait_until(lambda: not jobs(db))
    assert db.check_cache(CODE) and hub_status(client) in (["ok"], ["unreachable"])


def test_an_endless_reply_is_cut_off(client, db, hub, make_hub, analyzer, worker, start_client):
    link(client, hub)
    hub.jobs.append({"id": "big", "url": URL, "padding": "x" * 200_000})
    start_client()
    wait_until(lambda: hub_status(client) == ["unreachable"])
    assert not jobs(db)
    hub.add_job()
    wait_until(lambda: hub.results)


def test_hub_down_then_back(client, db, hub, make_hub, analyzer, worker, start_client):
    analyzer.gate.clear()
    other = make_hub()
    link(client, hub)
    start_client()
    hub.add_job()
    wait_until(lambda: analyzer.launches)
    port = hub.port
    hub.stop()
    analyzer.gate.set()
    wait_until(lambda: hub_status(client) == ["unreachable"])

    # One hub being down holds up nothing
    link(client, other)
    other.add_job("job-9", OTHER_URL)
    wait_until(lambda: other.results)
    wait_until(lambda: [j["job_id"] for j in jobs(db)] == ["job-1"])

    back = make_hub(port)
    wait_until(lambda: back.results and not jobs(db))
    assert back.results[0][1]["link_id"] == CODE
    assert get(client, "/hubs")["hubs"][0]["last_contact"].endswith("Z")


def test_revoked_key_stops_the_link(client, db, hub, start_client):
    hub.revoked = True
    link(client, hub)
    start_client()
    wait_until(lambda: hub_status(client) == ["revoked"])
    seen = len(hub.requests)
    settle()
    assert len(hub.requests) == seen == 1

    hub.revoked = False
    link(client, hub)  # linking again starts over
    hub.add_job()
    wait_until(lambda: jobs(db))
    assert hub_status(client) == ["ok"]


def test_revoked_halfway_leaves_nothing_behind(client, db, hub, start_client, monkeypatch):
    monkeypatch.setattr(hub_client, "RENEW_EVERY", 0.05)
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: queue_rows(db))
    hub.revoked = True
    wait_until(lambda: hub_status(client) == ["revoked"])
    assert jobs(db) == [] and queue_rows(db) == []


def test_restart_halfway_finishes_the_job(client, db, hub, analyzer, start_client):
    link(client, hub)
    hub.add_job()
    first = start_client()
    wait_until(lambda: queue_rows(db))
    first.stop()
    # The process died while analysing: its claim is nobody's
    db._conn.execute("UPDATE processing_queue SET status = 'processing', claim = 'gone:1'")
    db._conn.commit()
    assert db.recover_interrupted_items() == 1

    start_client()
    wait_until(lambda: hub.renewals)  # the lease is checked at once
    api.process_next_queue_item(db)
    wait_until(lambda: hub.results and not jobs(db))
    assert queue_rows(db) == []


def test_restart_after_the_lease_was_lost(client, db, hub, start_client):
    link(client, hub)
    hub.add_job()
    first = start_client()
    wait_until(lambda: queue_rows(db))
    first.stop()
    hub.lost.add("job-1")

    start_client()
    wait_until(lambda: not jobs(db) and not queue_rows(db))


def test_job_waiting_past_its_lease_is_forgotten(client, db, hub, start_client):
    link(client, hub)
    hub.add_job()
    first = start_client()
    wait_until(lambda: queue_rows(db))
    first.stop()
    hub.stop()
    db._conn.execute("UPDATE hub_jobs SET deadline = 0")
    db._conn.commit()

    start_client()
    wait_until(lambda: not jobs(db) and not queue_rows(db))


def test_only_the_leader_talks_to_hubs(client, db, hub):
    link(client, hub)
    follower = hub_client.HubClient(database_module.Database(), lambda: False,
                                    api._STATIC_DIR).start()
    settle()
    follower.stop()
    assert hub.requests == []


def test_unlink_halfway_stops_the_analysis(client, db, hub, analyzer, worker, start_client):
    analyzer.gate.clear()
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches)

    response = client.delete("/hubs", params={"origin": hub.origin + "/"}, headers=auth())

    assert response.status_code == 204
    assert get(client, "/hubs") == {"hubs": []} and jobs(db) == [] and queue_rows(db) == []
    wait_until(lambda: not api._active_processes)  # stopped, not finished
    seen = len(hub.requests)
    settle()
    assert len(hub.requests) == seen and hub.results == [] and db.check_cache(CODE) is None
    assert client.delete("/hubs?origin=nonsense", headers=auth()).status_code == 204


# ── Failures of a hub-only link ────────────────────────────────────────────

@pytest.mark.parametrize("outcome, delay", [("fail", 3600), ("quota", 86400)])
def test_failure_is_reported_and_leaves_no_local_retry(
        client, db, hub, analyzer, worker, start_client, outcome, delay):
    analyzer.outcome = outcome
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.fails and not jobs(db))
    settle()

    (job_id, body), = hub.fails
    assert job_id == "job-1" and body["retry"] is True and body["reason"]
    assert abs(body["retry_after"] - delay) < 60
    assert queue_rows(db) == [] and analyzer.launches == [URL]
    assert_no_queue(client)


@pytest.mark.parametrize("url", ["http://192.168.1.1/admin", "http://[", "ftp://example.com/x"])
def test_refused_link_is_not_retried(client, db, hub, analyzer, start_client, url):
    link(client, hub)
    hub.add_job(url=url)
    start_client()
    wait_until(lambda: hub.fails and not jobs(db))

    assert hub.fails[0][1]["retry"] is False
    assert queue_rows(db) == [] and analyzer.launches == []


def test_link_already_waiting_to_be_retried(client, db, hub, analyzer, start_client):
    db.queue_for_retry(CODE, URL, "instagram", "instagram_rate_limit", retry_hours=5)
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.fails)

    assert abs(hub.fails[0][1]["retry_after"] - 5 * 3600) < 60
    assert [i["shortcode"] for i in db.get_retry_queue()] == [CODE]


# ── Save to my brain ───────────────────────────────────────────────────────

def library(client, url=URL, **body):
    post = {"url": url, "title": "Group title", "summary": "Group summary", "tags": ["#a"],
            "category": "food", "content_type": "instagram", **body}
    return client.post("/library", json=post, headers=auth())


def test_save_to_my_brain(client, db, hub):
    hub.images["/v1/images/abc.jpg"] = picture(2000, 1000, "JPEG")
    link(client, hub)

    response = library(client, thumbnail_url=f"{hub.origin}/v1/images/abc.jpg")

    assert response.json() == {"shortcode": CODE, "already_saved": False}
    post, = get(client, "/recent")["data"]
    assert (post["title"], post["summary"], post["tags"]) == ("Group title", "Group summary", ["#a"])
    encoded = post["thumbnail"].removeprefix("data:image/jpeg;base64,")
    assert Image.open(io.BytesIO(base64.b64decode(encoded))).size == (640, 320)

    again = library(client, title="Other", summary="Other")
    assert again.json() == {"shortcode": CODE, "already_saved": True}
    assert get(client, "/recent")["data"][0]["title"] == "Group title"


def test_save_to_my_brain_brings_back_a_deleted_post(client, db):
    save(db)
    client.delete(f"/post/{CODE}", headers=auth())

    assert library(client).json()["already_saved"] is False

    assert [p["title"] for p in get(client, "/recent")["data"]] == ["AI title"]
    assert get(client, "/sync/deleted?since=2000")["data"] == []


def test_save_to_my_brain_of_a_post_analysed_for_a_group(client, db, hub, analyzer, worker,
                                                         start_client):
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results and not queue_rows(db))

    assert library(client).json() == {"shortcode": CODE, "already_saved": False}

    assert [p["title"] for p in get(client, "/recent")["data"]] == ["AI title"]
    assert analyzer.launches == [URL]


def test_save_to_my_brain_while_the_hub_job_runs(client, db, hub, analyzer, worker, start_client):
    analyzer.gate.clear()
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: analyzer.launches)

    assert library(client).status_code == 200
    analyzer.gate.set()
    wait_until(lambda: hub.results and not queue_rows(db))

    assert [p["title"] for p in get(client, "/recent")["data"]] == ["Group title"]


def test_group_post_without_a_summary_is_still_analysed_for_a_hub(
        client, db, hub, analyzer, worker, start_client):
    assert library(client, summary=None, title=None, tags=None, category=None).status_code == 200
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results)

    assert hub.results[0][1]["summary"] == "AI summary" and analyzer.launches == [URL]
    assert db.check_cache(CODE)["summary"] == ""


def test_private_thumbnail_addresses(client, db, hub):
    hub.images["/v1/images/abc.jpg"] = picture(fmt="JPEG")
    hub.images["/secret.jpg"] = picture(fmt="JPEG")

    # Not linked, so not trusted
    assert library(client, thumbnail_url=f"{hub.origin}/v1/images/abc.jpg").status_code == 200
    assert hub.requests == [] and db.check_cache(CODE)["thumbnail"] == ""

    # Linked, but only its images
    link(client, hub)
    assert library(client, OTHER_URL, thumbnail_url=f"{hub.origin}/secret.jpg").status_code == 200
    assert hub.requests == [] and db.check_cache(OTHER)["thumbnail"] == ""


def test_save_to_my_brain_checks_and_limits(client, db):
    assert library(client, "http://127.0.0.1/x").status_code == 400
    assert library(client, "nonsense").status_code == 400
    assert client.post("/library", json={"url": URL}).status_code == 401

    library(client, title="t" * 9000, summary="s" * 90000, tags=["x" * 900] * 90,
            category="c" * 900, thumbnail_url="file:///etc/passwd")

    post = db.check_cache(CODE)
    assert (len(post["title"]), len(post["summary"]), len(post["category"])) == (500, 20000, 50)
    assert len(post["tags"]) == 30 and len(post["tags"][0]) == 100 and post["thumbnail"] == ""


# ── Linking, and the key ───────────────────────────────────────────────────

def test_hub_routes(client, db, hub):
    first = link(client, hub).json()
    assert first == {"origin": hub.origin, "name": "Home", "server_id": "s1",
                     "status": "ok", "last_contact": None}
    client.put("/hubs", headers=auth(), json={
        "origin": "HTTPS://Hub.Example.com:443/", "name": "n", "server_id": "2", "key": "sbs_two"})
    replaced = client.put("/hubs", headers=auth(), json={
        "origin": "https://hub.example.com", "name": "New", "server_id": "3", "key": "sbs_three"})
    assert replaced.json()["name"] == "New"
    assert sorted(h["origin"] for h in get(client, "/hubs")["hubs"]) == [
        hub.origin, "https://hub.example.com"]
    for method in ("get", "put", "delete"):
        assert client.request(method, "/hubs?origin=x").status_code == 401


@pytest.mark.parametrize("given, origin", [
    ("hub.example.com", "https://hub.example.com"),
    ("https://hub.example.com/", "https://hub.example.com"),
    ("https://hub.example.com:8443", "https://hub.example.com:8443"),
    ("http://192.168.1.5:8000", "http://192.168.1.5:8000"),
    ("http://10.1.2.3", "http://10.1.2.3"),
    ("http://mac.local:80", "http://mac.local"),
    ("http://localhost:8000", "http://localhost:8000"),
    ("http://[::1]:8000", "http://[::1]:8000"),
])
def test_accepted_hub_addresses(given, origin):
    assert hub_client.normalize_origin(given) == origin


@pytest.mark.parametrize("given", [
    "", "http://hub.example.com", "http://8.8.8.8", "ftp://hub.example.com",
    "https://user:pw@hub.example.com", "https://hub.example.com/path",
    "https://hub.example.com?x=1", "https://hub.example.com#f", "https://hub.exa mple.com",
    "http://2130706433", "http://100.64.0.1", "https://hub.example.com:abc", None, 7,
])
def test_refused_hub_addresses(given):
    with pytest.raises(ValueError):
        hub_client.normalize_origin(given)


@pytest.mark.parametrize("change", [
    {"origin": "http://hub.example.com"}, {"name": None}, {"key": KEY + "\nX: y"},
    {"key": KEY + "é"}, {"key": [KEY]}, {"server_id": "s" * 500}, {"server_id": None},
])
def test_refused_link_requests_never_echo_the_key(client, db, change):
    body = {"origin": "https://hub.example.com", "name": "n", "server_id": "s", "key": KEY, **change}
    response = client.put("/hubs", json=body, headers=auth())
    assert response.status_code == 422 and KEY not in response.text
    assert isinstance(response.json()["detail"], str)
    for bad in (f'"{KEY}"', f'["{KEY}"]', f'{{"key": "{KEY}"}}', f'{{"key": "{KEY}"'):
        response = client.put("/hubs", content=bad, headers=auth())
        assert response.status_code == 422 and KEY not in response.text


def test_the_key_stays_secret(client, db, hub, analyzer, worker, start_client, caplog, tmp_path):
    caplog.set_level(logging.DEBUG, logger="api")
    caplog.set_level(logging.DEBUG, logger="core")
    responses = [link(client, hub)]
    hub.add_job()
    start_client()
    wait_until(lambda: hub.results)
    analyze(client)
    for path in ("/hubs", "/export", "/stats", "/queue-status", "/collections"):
        responses.append(client.get(path, headers=auth()))
    assert all(KEY not in r.text for r in responses)
    archive = client.get("/export?format=zip", headers=auth()).content
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        assert all(KEY.encode() not in z.read(name) for name in z.namelist())
    hub.stop()
    wait_until(lambda: hub_status(client) == ["unreachable"])
    assert KEY not in caplog.text
    assert all(h["Authorization"] == f"Bearer {KEY}" for m, p, h, b in hub.requests)

    backup = tmp_path / "backup.db"
    target = sqlite3.connect(backup)
    db._conn.backup(target)
    target.close()
    reset._remove_hub_keys(backup)
    assert KEY.encode() not in backup.read_bytes()


def test_redirect_from_a_hub_is_not_followed(client, db, hub, make_hub, start_client):
    elsewhere = make_hub()
    hub.redirect_to = elsewhere.origin
    link(client, hub)
    hub.add_job()
    start_client()
    wait_until(lambda: len(hub.requests) >= 2)

    assert elsewhere.requests == [] and hub_status(client) == ["unreachable"]
