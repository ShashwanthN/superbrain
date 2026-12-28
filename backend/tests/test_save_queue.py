#!/usr/bin/env python3
"""
Regression tests for lost saves: an accepted link must never silently vanish.

Every test runs against a temporary SQLite file with `subprocess.Popen`
replaced, so nothing here launches a real analysis.
"""

import asyncio
import io
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import core.database as database_module  # noqa: E402
import api  # noqa: E402

URL = "https://www.instagram.com/p/AAAAAAAAAAA/"
CODE = "AAAAAAAAAAA"
OTHER_URL = "https://www.instagram.com/p/BBBBBBBBBBB/"
OTHER = "BBBBBBBBBBB"


@pytest.fixture
def db(monkeypatch, tmp_path):
    monkeypatch.setattr(database_module, "DB_PATH", tmp_path / "superbrain.db")
    database = database_module.Database()
    monkeypatch.setattr(database_module, "_db_instance", database)
    # The running worker thread holds its own reference, so it never sees this
    monkeypatch.setattr(api, "db", database)

    def no_real_analysis(*args, **kwargs):
        raise AssertionError("test tried to launch a subprocess")

    monkeypatch.setattr(api.subprocess, "Popen", no_real_analysis)
    yield database
    database.close()


@pytest.fixture
def client(db):
    return TestClient(api.app)


def fake_analysis(monkeypatch, returncode=0, on_run=None, stdout="", timeout=False):
    """Replace main.py with a fake process; returns the list of launches."""
    launches = []

    class FakeProcess:
        def __init__(self, args, **kwargs):
            launches.append((args, kwargs))
            self.stdout = io.StringIO(stdout)
            self.returncode = None
            self._timeout = timeout

        def wait(self, timeout=None):
            if self._timeout:
                self._timeout = False
                self.returncode = -9
                raise subprocess.TimeoutExpired("main.py", timeout)
            if self.returncode is None:
                if on_run:
                    on_run()
                self.returncode = returncode
            return self.returncode

        def poll(self):
            return self.returncode

        def kill(self):
            pass

        terminate = kill

    monkeypatch.setattr(api.subprocess, "Popen", FakeProcess)
    return launches


def save(db, shortcode=CODE, url=URL):
    db.save_analysis(shortcode, url, "user", "Title", "Summary", ["tag"], "", "other")


def post(client, url=URL, **body):
    return client.post("/analyze", json={"url": url, **body},
                       headers={"X-API-Key": api.API_TOKEN})


def status(db, shortcode=CODE):
    row = db.get_queue_item(shortcode)
    return row["status"] if row else None


def assert_save_headers(response, state, shortcode=CODE):
    assert response.headers["X-SuperBrain-Shortcode"] == shortcode
    assert response.headers["X-SuperBrain-Save-State"] == state


# ── /analyze ───────────────────────────────────────────────────────────────

def test_busy_server_keeps_the_queued_link(client, db):
    assert db.mark_processing(OTHER, OTHER_URL)

    response = post(client)

    assert response.status_code == 503
    assert "queued (position: 1)" in response.json()["detail"]
    assert status(db) == "queued"
    assert status(db, OTHER) == "processing"
    assert_save_headers(response, "queued")


def test_duplicate_of_running_analysis_is_not_deleted(client, db):
    assert db.mark_processing(CODE, URL)

    response = post(client)

    assert response.status_code == 409
    assert status(db) == "processing"
    assert_save_headers(response, "processing")


def test_direct_analysis_holds_a_row_and_releases_it(client, db, monkeypatch):
    seen = []

    def run():
        seen.append(status(db))
        save(db)

    fake_analysis(monkeypatch, on_run=run)

    response = post(client)

    assert response.status_code == 200
    assert seen == ["processing"]
    assert status(db) is None
    assert response.json()["data"]["shortcode"] == CODE
    assert_save_headers(response, "complete")


def test_crashed_direct_analysis_is_recoverable(db):
    assert db.mark_processing(CODE, URL)

    assert db.recover_interrupted_items() == 1
    assert [i["shortcode"] for i in db.get_queue()] == [CODE]


def test_only_one_claim_at_a_time(db):
    assert db.mark_processing(CODE, URL)
    assert not db.mark_processing(OTHER, OTHER_URL)
    assert not db.mark_processing(CODE, URL)
    assert db.get_processing() == [CODE]


def test_cached_response_has_shortcode_and_headers(client, db):
    save(db)

    response = post(client)

    assert response.status_code == 200
    assert response.json()["cached"] is True
    assert response.json()["data"]["shortcode"] == CODE
    assert_save_headers(response, "complete")


def test_quota_exit_keeps_retry_row(client, db, monkeypatch):
    fake_analysis(monkeypatch, returncode=2, on_run=lambda: db.queue_for_retry(
        CODE, URL, "instagram", "quota"))

    response = post(client)

    assert response.status_code == 202
    assert status(db) == "retry"
    assert_save_headers(response, "retry")


def test_failed_analysis_releases_the_row(client, db, monkeypatch):
    fake_analysis(monkeypatch, returncode=1, stdout="❌ Download failed!\n")

    response = post(client)

    assert response.status_code == 400
    assert response.json()["detail"] == "❌ Download failed!"
    assert status(db) is None
    assert_save_headers(response, "failed")


def test_missing_result_is_500_and_releases_the_row(client, db, monkeypatch):
    fake_analysis(monkeypatch)

    async def no_sleep(_):
        pass

    monkeypatch.setattr(api.asyncio, "sleep", no_sleep)

    response = post(client)

    assert response.status_code == 500
    assert status(db) is None
    assert_save_headers(response, "failed")


def test_timeout_releases_the_row(client, db, monkeypatch):
    fake_analysis(monkeypatch)

    async def timed_out(awaitable, timeout):
        await awaitable
        raise asyncio.TimeoutError

    monkeypatch.setattr(api.asyncio, "wait_for", timed_out)

    response = post(client)

    assert response.status_code == 504
    assert status(db) is None
    assert_save_headers(response, "failed")


def test_no_save_headers_on_bad_url_or_bad_token(client, db):
    for response in (
        post(client, url="not a url"),
        client.post("/analyze", json={"url": URL}, headers={"X-API-Key": "WRONG"}),
    ):
        assert response.status_code in (400, 401)
        assert "X-SuperBrain-Shortcode" not in response.headers
        assert "X-SuperBrain-Save-State" not in response.headers


def test_cors_exposes_save_headers(client):
    response = client.get("/ping", headers={"Origin": "http://example.com"})

    exposed = response.headers["access-control-expose-headers"]
    assert "X-SuperBrain-Shortcode" in exposed
    assert "X-SuperBrain-Save-State" in exposed


def test_resubmitting_a_queued_link_keeps_its_position(client, db):
    assert db.mark_processing("CCCCCCCCCCC", URL)
    db.add_to_queue(CODE, URL)
    db.add_to_queue(OTHER, OTHER_URL)

    response = post(client)

    assert response.status_code == 503
    assert "position: 1)" in response.json()["detail"]
    assert [i["shortcode"] for i in db.get_queue()] == [CODE, OTHER]


def test_add_to_queue_returning_zero_is_409(client, db, monkeypatch):
    assert db.mark_processing(OTHER, OTHER_URL)
    monkeypatch.setattr(db, "add_to_queue", lambda *a: 0)
    removed = []
    monkeypatch.setattr(db, "remove_from_queue", removed.append)

    response = post(client)

    assert response.status_code == 409
    assert removed == []


def test_force_on_running_analysis_keeps_cached_record(client, db):
    save(db)
    assert db.mark_processing(CODE, URL)

    response = post(client, force=True)

    assert response.status_code == 409
    assert db.check_cache(CODE)
    assert status(db) == "processing"


def test_cancelled_request_does_not_strand_the_row(db, monkeypatch):
    import threading
    started, finish = threading.Event(), threading.Event()

    def run():
        started.set()
        finish.wait(5)
        save(db)

    fake_analysis(monkeypatch, on_run=run)

    async def scenario():
        request = asyncio.create_task(api.analyze_instagram(
            api.AnalyzeRequest(url=URL), api.Response(), token=api.API_TOKEN))
        await asyncio.to_thread(started.wait, 5)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        finish.set()
        await asyncio.wait(set(api._analysis_tasks), timeout=5)

    asyncio.run(scenario())

    assert status(db) is None
    assert db.check_cache(CODE)


# ── queue worker ───────────────────────────────────────────────────────────

def test_worker_keeps_retry_row_after_quota_exit(db, monkeypatch):
    db.add_to_queue(CODE, URL)
    fake_analysis(monkeypatch, returncode=2, on_run=lambda: db.queue_for_retry(
        CODE, URL, "instagram", "quota"))

    api.process_next_queue_item(db)

    assert status(db) == "retry"


def test_worker_removes_completed_item(db, monkeypatch):
    db.add_to_queue(CODE, URL)
    fake_analysis(monkeypatch, on_run=lambda: save(db))

    api.process_next_queue_item(db)

    assert status(db) is None


def test_worker_retries_when_nothing_was_saved(db, monkeypatch):
    db.add_to_queue(CODE, URL)
    fake_analysis(monkeypatch)

    api.process_next_queue_item(db)

    assert status(db) == "retry"


def test_worker_waits_while_slot_is_taken(db):
    assert db.mark_processing(OTHER, OTHER_URL)
    db.add_to_queue(CODE, URL)

    api.process_next_queue_item(db)  # the fixture fails any launch

    assert status(db) == "queued"


def test_worker_never_leaves_output_in_a_pipe(db, monkeypatch):
    db.add_to_queue(CODE, URL)
    launches = fake_analysis(monkeypatch)

    api.process_next_queue_item(db)

    kwargs = launches[0][1]
    assert subprocess.PIPE not in (kwargs["stdout"], kwargs["stderr"])


@pytest.mark.parametrize("failure", [
    {"returncode": 1}, {"returncode": -9}, {"timeout": True}, {"returncode": 2},
])
def test_worker_retries_three_times_then_drops(db, monkeypatch, failure):
    fake_analysis(monkeypatch, **failure)
    db.add_to_queue(CODE, URL)

    for attempt in (1, 2):
        api.process_next_queue_item(db)
        row = db.get_queue_item(CODE)
        assert (row["status"], row["attempts"]) == ("retry", attempt)
        assert CODE not in api._active_processes
        db.add_to_queue(CODE, URL)  # what the retry drain does

    api.process_next_queue_item(db)

    assert status(db) is None


def test_worker_reschedules_when_launch_fails(db, monkeypatch):
    db.add_to_queue(CODE, URL)

    def broken(*args, **kwargs):
        raise OSError("no python")

    monkeypatch.setattr(api.subprocess, "Popen", broken)

    api.process_next_queue_item(db)

    assert status(db) == "retry"


def test_worker_does_not_resurrect_a_deleted_post(db, monkeypatch):
    db.add_to_queue(CODE, URL)

    # delete_post pops the process first and removes the row afterwards
    fake_analysis(monkeypatch, returncode=-15,
                  on_run=lambda: api._active_processes.pop(CODE))

    api.process_next_queue_item(db)

    assert status(db) == "processing"  # left for delete_post to remove


def test_worker_leaves_a_removed_row_removed(db, monkeypatch):
    db.add_to_queue(CODE, URL)
    fake_analysis(monkeypatch, returncode=-9,
                  on_run=lambda: db.remove_from_queue(CODE))

    api.process_next_queue_item(db)

    assert status(db) is None


# ── /analysis-status ───────────────────────────────────────────────────────

def test_analysis_status_reports_retry(client, db):
    db.queue_for_retry(CODE, URL, "instagram", "quota")

    response = client.get(f"/analysis-status/{CODE}", headers={"X-API-Key": api.API_TOKEN})

    assert response.json()["status"] == "retry"


def test_analysis_status_not_found_is_authoritative(client, db):
    """The app fails its placeholder on this, so a running link must never get it."""
    headers = {"X-API-Key": api.API_TOKEN}
    assert client.get(f"/analysis-status/{CODE}", headers=headers).json() == {
        "status": "not_found", "shortcode": CODE, "authoritative": True}
    db.mark_processing(CODE, URL)
    assert client.get(f"/analysis-status/{CODE}", headers=headers).json()["status"] == "processing"
