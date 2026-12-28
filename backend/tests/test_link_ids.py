#!/usr/bin/env python3
"""Shared link-ID cases: validate_link must match shared/link_ids.json offline."""

import json
import socket
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from core import link_checker

_CASES_PATH = Path(__file__).resolve().parents[2] / "shared" / "link_ids.json"
with open(_CASES_PATH, encoding="utf-8") as f:
    CASES = json.load(f)["cases"]


def _case_id(case):
    return repr(case["input"])


@pytest.mark.parametrize("case", CASES, ids=_case_id)
def test_validate_link_matches_shared_cases(case, monkeypatch):
    def fail_dns(*args, **kwargs):
        raise AssertionError(
            f"Network lookup attempted for {case['input']!r}: {args!r}"
        )

    monkeypatch.setattr(socket, "getaddrinfo", fail_dns)

    if case.get("opens"):  # the ID is the phone's; the server opens the link
        post = "https://www.instagram.com/reel/DUQD-t2DC1D/"
        monkeypatch.setattr(link_checker, "_open_instagram_share", {case["url"]: post}.get)
        res = link_checker.validate_link(case["input"])
        assert (res["shortcode"], res["url"]) == ("DUQD-t2DC1D", post)
        return

    res = link_checker.validate_link(case["input"])

    assert res["valid"] is case["valid"]
    assert res["content_type"] == case["content_type"]
    assert res["shortcode"] == case["link_id"]
    assert res["url"] == case["url"]
    if case["valid"]:
        assert res["error"] is None
    else:
        assert res["error"]
