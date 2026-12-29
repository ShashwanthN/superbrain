"""
A group's links in the ordinary analysis queue (docs/GROUPS_PROTOCOL.md, 6):
behind the owner's own saves, outside the library, and without the owner's
logins for links only others shared. main.py is replaced by a stand-in.
"""

import base64
import io
import json
import sqlite3
import sys
import threading
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import api  # noqa: E402
import core.database as database_module  # noqa: E402
import instagram.instagram_downloader as downloader  # noqa: E402
from groups import analysis  # noqa: E402
from groups.config import Config  # noqa: E402
from groups.store import Store  # noqa: E402
from groups.sync import Hosting  # noqa: E402
from tests.group_helpers import Group, key  # noqa: E402
from tests.test_save_queue import CODE, OTHER, OTHER_URL, URL, client, db  # noqa: E402,F401

SECRET = "PRIVATE-TRANSCRIPT"
PAGE = "https://example.com/page"


def picture():
    out = io.BytesIO()
    Image.new("RGB", (1200, 800), "red").save(out, format="PNG")
    return out.getvalue()


def save(db, shortcode=CODE, url=URL, title="AI title", summary="AI summary", thumbnail="",
         content_type="instagram"):
    assert db.save_analysis(
        shortcode, url, "someuser", title, summary, ["#tag"], "Some song", "food",
        visual_analysis=SECRET, audio_transcription=SECRET, text_analysis=SECRET,
        likes=4242, thumbnail=thumbnail, content_type=content_type)


class Analyzer:
    """Behaves like main.py: saves under the claim and with the environment it was given."""

    def __init__(self, monkeypatch):
        self.launches, self.envs, self.outcome = [], [], "ok"
        self.thumbnail = "data:image/png;base64," + base64.b64encode(picture()).decode()
        monkeypatch.setattr(api.subprocess, "Popen", self.popen)
        self.monkeypatch = monkeypatch

    def popen(self, args, **kwargs):
        url, env = args[2], kwargs["env"]
        self.launches.append(url)
        self.envs.append(env)
        code = self.run(url, env)

        class Process:
            stdin = None
            returncode = code

            def wait(self, timeout=None):
                return code

            def poll(self):
                return code

            def kill(self):
                pass

            terminate = kill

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
                with self.monkeypatch.context() as patch:
                    patch.setenv("SUPERBRAIN_ANONYMOUS", env["SUPERBRAIN_ANONYMOUS"])
                    save(database, shortcode, url, thumbnail=self.thumbnail,
                         content_type=api.validate_link(url)["content_type"])
            return 0
        finally:
            database.close()


@pytest.fixture
def analyzer(db, monkeypatch):
    return Analyzer(monkeypatch)


class Host:
    """This server hosting one group, driven by hand."""

    def __init__(self, tmp_path, db):
        store = Store(tmp_path / "groups.db")
        config = Config(store, tmp_path / "server.key", tmp_path / "public_address")
        self.hosting = Hosting(store, config, lambda: db)
        self.analyser = analysis.Analyser(self.hosting, tmp_path)
        self.db, self.store = db, store
        self.group = Group()
        self.asha = self.group.owner  # whose server this is
        self.ravi = key()
        store.create(self.group.id)
        invite = self.group.invite()
        self.add(self.group.records[0], self.group.records[-1],
                 self.group.join(self.ravi, invite), self.group.profile(self.ravi, "Ravi"),
                 self.group.host(self.asha, config.key))
        store.mark_caught_up(self.group.id)

    def add(self, *found):
        self.store.add(list(found))

    def share(self, who, url):
        share = self.group.share(who, url)
        self.add(share)
        return share

    def queue(self):
        """Take, identify and queue, without analysing."""
        for _ in range(3):
            self.analyser.step()

    def run(self, turns=4):
        for _ in range(turns):
            self.analyser.step()
            api.process_next_queue_item(self.db)

    def written(self, kind):
        rows = self.store.db.execute("SELECT p FROM records").fetchall()
        return [d["d"] for d in (json.loads(r["p"]) for r in rows) if d["k"] == kind]


@pytest.fixture
def host(tmp_path, db, monkeypatch):
    monkeypatch.setattr(analysis, "AFTER", 0)
    monkeypatch.setattr(analysis, "STEP", 0)
    return Host(tmp_path, db)


def queue_rows(db):
    return [dict(r) for r in db._conn.execute("SELECT * FROM processing_queue")]


def get(client, path):
    return client.get(path, headers={"X-API-Key": api.API_TOKEN}).json()


def post(client, path, body=None, **params):
    return client.post(path, json=body, headers={"X-API-Key": api.API_TOKEN}, params=params)


# ── What a group is told ────────────────────────────────────────────────────

def test_a_summary_has_only_what_a_group_may_see(client, db, host, analyzer):
    host.share(host.asha, URL)
    host.run()

    summary, = host.written("summary")
    assert set(summary) == {"link_id", "title", "summary", "tags", "category", "thumbnail"}
    assert (summary["title"], summary["summary"], summary["tags"]) == ("AI title", "AI summary", ["#tag"])
    assert host.store.blob(summary["thumbnail"])
    for private in (SECRET, "Some song", "someuser", "4242"):
        assert private not in str(summary)
    assert analyzer.launches == [URL] and host.db.group_jobs() == [] and queue_rows(db) == []
    assert get(client, "/recent")["data"] == []  # not in the library
    assert client.get(f"/cache/{CODE}", headers={"X-API-Key": api.API_TOKEN}).status_code == 404


def test_an_edited_post_sends_what_the_ai_wrote(client, db, host, analyzer):
    save(db)
    client.put(f"/post/{CODE}", json={"title": "Mine", "summary": "my private notes"},
               headers={"X-API-Key": api.API_TOKEN})
    host.share(host.asha, URL)
    host.run()

    summary, = host.written("summary")
    assert (summary["title"], summary["summary"]) == ("AI title", "AI summary")
    assert analyzer.launches == [] and db.check_cache(CODE)["summary"] == "my private notes"


def test_a_post_edited_before_edits_were_tracked_is_analysed_again(db, host, analyzer):
    save(db, title="Mine", summary="my private notes")
    db._conn.execute("UPDATE analyses SET ai_original = ''")
    db._conn.commit()
    updated = db.check_cache(CODE)["updated_at"]
    host.share(host.asha, URL)
    host.run()

    assert [s["summary"] for s in host.written("summary")] == ["AI summary"]
    kept = db.check_cache(CODE)
    assert (kept["title"], kept["summary"], kept["updated_at"]) == ("Mine", "my private notes", updated)


# ── Whose logins ────────────────────────────────────────────────────────────

def test_the_owners_logins_are_only_for_the_owners_links(db, host, analyzer, monkeypatch):
    monkeypatch.setenv("INSTAGRAM_USERNAME", "owner")
    monkeypatch.setenv("INSTAGRAM_PASSWORD", "secret")
    host.share(host.ravi, URL)
    host.run()
    host.share(host.asha, OTHER_URL)
    host.run()

    theirs, own = analyzer.envs
    assert theirs["SUPERBRAIN_ANONYMOUS"] == "1"
    assert "INSTAGRAM_USERNAME" not in theirs and "INSTAGRAM_PASSWORD" not in theirs
    assert own["SUPERBRAIN_ANONYMOUS"] == "" and own["INSTAGRAM_PASSWORD"] == "secret"
    assert len(host.written("summary")) == 2


def test_the_anonymous_downloader_reads_no_login(monkeypatch, tmp_path):
    session = tmp_path / ".instaloader_session"
    session.write_text("x")
    monkeypatch.setattr(downloader, "IL_SESSION_FILE", session)
    monkeypatch.setattr(downloader, "_load_credentials", lambda: pytest.fail("read the credentials"))

    class Loader:
        def __init__(self, **kwargs):
            self.context = None

        def load_session_from_file(self, *args):
            pytest.fail("loaded the owner's session")

    reached = []

    def from_shortcode(*args):
        reached.append(True)
        raise ConnectionError("no network in tests")

    import instaloader
    monkeypatch.setattr(instaloader, "Instaloader", Loader)
    monkeypatch.setattr(instaloader.Post, "from_shortcode", from_shortcode)
    monkeypatch.chdir(tmp_path)
    try:
        downloader.download_instagram_content(URL, anonymous=True)
    except ConnectionError:
        pass
    assert reached


def test_what_was_made_with_the_owners_login_is_not_given_for_others_links(db, host, analyzer):
    save(db)  # the owner's own save, with their Instagram login
    host.share(host.ravi, URL)
    host.run()

    assert host.written("summary") == [] and host.written("failed") == []
    assert analyzer.launches == [] and host.db.group_jobs() == []


def test_what_needed_no_login_is_given_for_others_links(db, host, analyzer):
    code = api.validate_link(PAGE)["shortcode"]
    save(db, code, PAGE, content_type="webpage")
    host.share(host.ravi, PAGE)
    host.run()

    assert len(host.written("summary")) == 1 and analyzer.launches == []


def test_links_of_others_count_against_the_daily_limit(db, host, analyzer):
    host.hosting.store.set_meta("daily_limit", 1)
    host.share(host.ravi, URL)
    host.share(host.ravi, OTHER_URL)
    host.run(8)
    assert len(analyzer.launches) == 1

    host.share(host.asha, PAGE)  # the owner's own don't count
    host.run()
    assert analyzer.launches[-1] == PAGE


def test_others_links_wait_their_turn(db, host, analyzer, monkeypatch):
    monkeypatch.setattr(analysis, "AFTER", 3600)
    host.share(host.ravi, URL)
    host.run()
    assert analyzer.launches == []

    host.share(host.asha, OTHER_URL)  # the owner's: at once
    host.run()
    assert analyzer.launches == [OTHER_URL]


def test_a_link_another_host_is_working_on_is_left_to_it(db, host, analyzer):
    share = host.share(host.ravi, URL)
    other = key()
    host.add(host.group.host(host.ravi, other))
    host.hosting.heard(host.group.id, other.id, [share.link])
    host.run()

    assert analyzer.launches == []


# ── Failures ────────────────────────────────────────────────────────────────

def test_a_failed_analysis_is_reported(db, host, analyzer):
    analyzer.outcome = "fail"
    host.share(host.ravi, URL)
    host.run()

    failed, = host.written("failed")
    assert failed == {"link_id": CODE, "reason": "The analysis failed"}
    assert analyzer.launches == [URL] and queue_rows(db) == [] and host.db.group_jobs() == []


def test_a_usage_limit_is_left_to_another_host(db, host, analyzer):
    analyzer.outcome = "quota"
    host.share(host.ravi, URL)
    host.run(8)

    assert host.written("failed") == [] and len(analyzer.launches) == 1
    assert queue_rows(db) == [] and host.db.group_jobs() == []


def test_a_link_already_waiting_to_be_retried_keeps_its_retry(db, host, analyzer):
    db.queue_for_retry(CODE, URL, "instagram", "instagram_rate_limit", retry_hours=5)
    host.share(host.ravi, URL)
    host.run()

    assert analyzer.launches == [] and host.written("failed") == []
    assert [i["shortcode"] for i in db.get_retry_queue()] == [CODE]


# ── The owner's own saves ───────────────────────────────────────────────────

def test_personal_saves_run_first_and_stay_personal(client, db, host, analyzer):
    host.share(host.asha, OTHER_URL)
    host.queue()
    assert [r["group_only"] for r in queue_rows(db)] == [1]
    assert get(client, "/queue-status")["queue"] == []

    assert db.add_to_queue(CODE, URL) == 1  # the group's row takes no position
    host.run()

    assert analyzer.launches == [URL, OTHER_URL]
    assert [p["shortcode"] for p in get(client, "/recent")["data"]] == [CODE]


def test_saving_a_link_queued_for_a_group_makes_it_personal(client, db, host, analyzer):
    host.share(host.ravi, URL)
    host.queue()

    post(client, "/analyze", {"url": URL, "wait": False})
    host.run()

    assert [p["shortcode"] for p in get(client, "/recent")["data"]] == [CODE]
    assert analyzer.envs[0]["SUPERBRAIN_ANONYMOUS"] == ""  # the owner asked
    assert len(analyzer.launches) == 1


def test_saving_a_link_analysed_for_a_group_brings_it_into_the_library(client, db, host, analyzer):
    host.share(host.asha, URL)
    host.run()

    reply = post(client, "/analyze", {"url": URL})

    assert reply.status_code == 200 and reply.json()["cached"] and analyzer.launches == [URL]
    exported = get(client, "/export")["posts"]
    assert [p["shortcode"] for p in exported] == [CODE]
    assert not {"in_library", "private_source"} & set(exported[0])


def test_save_to_my_brain_of_a_post_analysed_for_a_group(client, db, host, analyzer):
    host.share(host.asha, URL)
    host.run()

    reply = post(client, "/library", {"url": URL, "title": "Group title", "summary": "Group summary"})

    assert reply.json() == {"shortcode": CODE, "already_saved": False}
    assert [p["title"] for p in get(client, "/recent")["data"]] == ["AI title"]


def test_a_post_that_needs_no_summary_any_more_leaves_the_queue(db, host, analyzer):
    share = host.share(host.asha, URL)
    host.queue()
    assert queue_rows(db)

    host.add(host.group.undo(host.asha, share))
    host.analyser.step()

    assert queue_rows(db) == [] and host.db.group_jobs() == []


def test_leaving_a_group_drops_its_queued_links(db, host, analyzer):
    host.share(host.asha, URL)
    host.queue()

    host.store.delete_group(host.group.id)
    db.drop_group_jobs(host.group.id)

    assert queue_rows(db) == [] and host.db.group_jobs() == []


# ── Databases from before ───────────────────────────────────────────────────

def test_migration_of_a_database_with_hub_links(monkeypatch, tmp_path):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE processing_queue (shortcode TEXT PRIMARY KEY, url TEXT, status TEXT, "
                 "position INTEGER, added_at TEXT, started_at TEXT, updated_at TEXT, "
                 "hub_only INTEGER DEFAULT 0)")
    conn.execute("INSERT INTO processing_queue (shortcode, url, status, hub_only) "
                 "VALUES ('mine', 'u', 'queued', 0), ('theirs', 'u', 'queued', 1)")
    conn.execute("CREATE TABLE hub_links (origin TEXT, key TEXT)")
    conn.execute("INSERT INTO hub_links VALUES ('https://hub', 'sbs_old-hub-key')")
    conn.execute("CREATE TABLE hub_jobs (job_id TEXT)")
    conn.commit()
    conn.close()
    monkeypatch.setattr(database_module, "DB_PATH", path)

    for _ in range(2):  # and again, as every later start does
        database = database_module.Database()
        assert [r["shortcode"] for r in database._conn.execute("SELECT * FROM processing_queue")] == ["mine"]
        tables = {r[0] for r in database._conn.execute("SELECT name FROM sqlite_master")}
        assert "group_jobs" in tables and not {"hub_links", "hub_jobs"} & tables
        database.close()
    assert not any(b"sbs_old-hub-key" in f.read_bytes() for f in tmp_path.iterdir() if f.is_file())


def test_migration_of_a_database_without_edit_tracking(monkeypatch, tmp_path):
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
    assert database.ai_content("same")["title"] == "T" and database.ai_content("edited") is None
    # Where it came from is unknown, so an Instagram post counts as made with a login
    assert database.group_content("same")["private"]
    database.close()


def test_import_keeps_what_is_known_about_edits(client, db):
    old = {"version": "1.0", "posts": [
        {"shortcode": "plain", "title": "a", "analyzed_at": "2025-01-01", "updated_at": "2025-01-01"},
        {"shortcode": "edited", "title": "b", "analyzed_at": "2025-01-01", "updated_at": "2025-02-01"},
    ]}
    assert post(client, "/import", old).status_code == 200
    assert db.ai_content("plain")["title"] == "a" and db.ai_content("edited") is None

    client.put("/post/plain", json={"title": "mine"}, headers={"X-API-Key": api.API_TOKEN})
    backup = get(client, "/export")
    post(client, "/import", backup, mode="replace")

    assert db.check_cache("plain")["title"] == "mine" and db.ai_content("plain")["title"] == "a"
    assert db.ai_content("edited") is None and db.get_total_count() == 2


def test_steps_in_new_threads_share_one_library_connection(tmp_path, db):
    host = Host(tmp_path, db)
    opened = []
    host.hosting._database = lambda: opened.append(1) or db

    for _ in range(3):
        thread = threading.Thread(target=host.analyser.step)
        thread.start()
        thread.join()

    assert len(opened) == 1


def test_a_failed_link_of_others_never_gets_what_the_owners_login_saw(db, host, analyzer):
    analyzer.outcome = "fail"
    host.share(host.ravi, URL)
    host.run()
    db._conn.execute("DELETE FROM processing_queue")
    save(db)  # with the owner's login
    host.run()
    assert len(host.written("failed")) == 1 and host.written("summary") == []
