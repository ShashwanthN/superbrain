#!/usr/bin/env python3
"""instagram.com/share/<code>: the code isn't the post's ID, Instagram redirects to the post."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from core import link_checker  # noqa: E402
from core.url_guard import BlockedURLError  # noqa: E402
from groups import links  # noqa: E402
from tests import test_save_queue as saves  # noqa: E402
from tests.test_group_analysis import analyzer, host  # noqa: E402,F401
from tests.test_save_queue import CODE, URL, client, db  # noqa: E402,F401

SHARE = "https://www.instagram.com/share/DkEXAMPLE"


@pytest.fixture
def instagram(monkeypatch):
    """What Instagram answers: a status and a Location, or an exception."""
    asked = []

    def answer(status, location=None):
        def get(url, **kwargs):
            asked.append(url)
            assert kwargs["allow_redirects"] is False
            assert "User-Agent" not in kwargs.get("headers", {})  # a browser's gets no redirect
            if isinstance(status, Exception):
                raise status
            reply = type("Reply", (), {})()
            reply.status_code, reply.close = status, lambda: None
            reply.headers = {"Location": location} if location else {}
            return reply
        monkeypatch.setattr(link_checker, "safe_get", get)
        return asked
    return answer


@pytest.mark.parametrize("location", [f"https://www.instagram.com/reel/{CODE}/?cnvx=abc", f"/reel/{CODE}/"])
def test_it_is_opened_without_the_tracking_code(instagram, location):
    instagram(302, location)
    found = link_checker.validate_link(f"Look {SHARE}")
    assert found == {"valid": True, "content_type": "instagram", "shortcode": CODE, "video_id": None,
                     "error": None, "url": f"https://www.instagram.com/reel/{CODE}/"}


def test_there_is_no_such_post(instagram):
    instagram(200)
    found = link_checker.validate_link(SHARE)
    assert not found["valid"] and "retry" not in found


@pytest.mark.parametrize("answer", [
    (302, "https://www.instagram.com/accounts/login/"), (302, "https://evil.example/reel/abc/"),
    (302, SHARE), (429,), (503,), (OSError("no network"),)])
def test_no_answer_is_tried_again_later(instagram, answer):
    instagram(*answer)
    found = link_checker.validate_link(SHARE)
    assert not found["valid"] and found["retry"] is True and found["shortcode"] is None


def test_a_refused_address_is_final(instagram):
    instagram(BlockedURLError("blocked"))
    found = link_checker.validate_link(SHARE)
    assert not found["valid"] and "retry" not in found


@pytest.mark.parametrize("url", [URL, "https://www.instagram.com/share/", "https://example.com/share/abc",
                                 "https://www.instagram.com/share/a/b/c"])
def test_other_links_are_not_opened(instagram, url):
    asked = instagram(OSError("no network"))
    link_checker.validate_link(url)
    assert asked == [] and not links.is_short(url)


def test_saving_one_uses_the_posts_id(instagram, client, db):  # noqa: F811
    instagram(302, f"/reel/{CODE}/")
    saves.save(db)
    response = saves.post(client, SHARE)
    assert response.status_code == 200 and response.headers["X-SuperBrain-Shortcode"] == CODE


def test_the_phone_is_told_to_send_it_again(instagram, client, db):  # noqa: F811
    instagram(OSError("no network"))
    response = saves.post(client, SHARE)
    assert response.status_code == 503 and response.headers["Retry-After"]
    assert "X-SuperBrain-Save-State" not in response.headers
    instagram(200)
    assert saves.post(client, SHARE).status_code == 400


def test_a_group_gets_its_summary_under_the_shared_link(instagram, db, host, analyzer):  # noqa: F811
    asked = instagram(OSError("no network"))
    host.share(host.asha, SHARE)
    host.run()
    assert len(asked) == 1  # not again and again
    assert host.written("failed") == [] and host.db.group_jobs() == []

    instagram(302, f"/reel/{CODE}/")
    with host.store.write() as groups:
        groups.execute("DELETE FROM skips")  # a minute later
    host.run()
    summary, = host.written("summary")
    assert summary["link_id"] == links.parse(SHARE).link_id
    assert analyzer.launches == [f"https://www.instagram.com/reel/{CODE}/"]


def test_instagram_is_asked_once(instagram, client, db, host, analyzer):  # noqa: F811
    asked = instagram(302, f"/reel/{CODE}/")
    saves.save(db)
    assert saves.post(client, SHARE).status_code == 200
    instagram(OSError("no network"))
    assert saves.post(client, SHARE).status_code == 200

    host.share(host.asha, SHARE)
    host.run()
    assert len(asked) == 1 and analyzer.launches == []
    assert host.written("summary")[0]["link_id"] == links.parse(SHARE).link_id


def test_a_failed_share_gets_the_summary_once_the_library_has_it(instagram, client, db, host, analyzer):  # noqa: F811
    instagram(302, f"/reel/{CODE}/")
    analyzer.outcome = "fail"
    host.share(host.asha, SHARE)
    host.run()
    assert len(host.written("failed")) == 1 and host.written("summary") == []

    saves.save(db)  # the owner's own save worked later
    host.run()
    assert len(host.written("summary")) == 1
    assert host.store.posts(host.group.id, status="ready") and len(analyzer.launches) == 1
