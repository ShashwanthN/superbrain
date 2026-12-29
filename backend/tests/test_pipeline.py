#!/usr/bin/env python3
"""The steps of an Instagram analysis (main.py): what runs at the same time, and what is cut short."""

import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import main  # noqa: E402
from core import database  # noqa: E402
from instagram import instagram_downloader  # noqa: E402

URL = "https://www.instagram.com/reel/PIPELINE123/"
REPORT = "📌 TITLE:\nA title\n\n📝 SUMMARY:\nA summary\n\n📂 CATEGORY:\nfood\n"


@pytest.fixture
def post(tmp_path, monkeypatch):
    folder = tmp_path / "post"
    folder.mkdir()
    for name in ("a.mp4", "a_audio.mp3", "b.jpg", "c.jpg", "info.txt"):
        (folder / name).write_text("Username: @someone")
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "test.db")
    db = database.Database()
    monkeypatch.setattr(main, "get_db", lambda: db)
    monkeypatch.setattr(main, "_jpg_to_thumbnail", lambda path: "")
    monkeypatch.setattr(main.sys, "argv", ["main.py", URL])
    monkeypatch.setattr(instagram_downloader, "download_instagram_content", lambda url, anonymous: str(folder))
    return db


def test_the_steps_run_at_the_same_time(post, monkeypatch):
    seen = {}

    def run_script(script, args, timeout=None):
        time.sleep(0.3)
        name = Path(script).stem
        seen.setdefault(name, []).append(timeout)
        return (False, "", "stopped") if name == "music_identifier" else (True, f"{name} {Path(args[0]).name}", "")

    def summary(results, url):
        assert [i["file"] for i in results["visual"]] == ["a.mp4"] + sorted(i["file"] for i in results["visual"])[1:]
        assert len(results["visual"]) == 3 and results["audio_transcription"] and results["text"]
        assert results["music_identification"] == []
        return REPORT

    monkeypatch.setattr(main, "find_spec", lambda name: None)
    monkeypatch.setattr(main, "run_script", run_script)
    monkeypatch.setattr(main, "generate_final_summary", summary)
    started = time.monotonic()
    main.main()

    assert time.monotonic() - started < 1  # six steps of 0.3 s
    assert seen["music_identifier"] == [main.MUSIC_LIMIT] and seen["visual_analyze"] == [None] * 3
    assert post.check_cache("PIPELINE123")["title"] == "A title"


def test_a_step_is_stopped_at_its_limit(tmp_path):
    script = tmp_path / "slow.py"
    script.write_text("import time; time.sleep(30)")
    started = time.monotonic()
    assert main.run_script(str(script), [], 0.5) == (False, "", "stopped after 0.5 s")
    assert time.monotonic() - started < 5
