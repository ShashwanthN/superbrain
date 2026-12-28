"""The hub gives links the same IDs as the server and the phone."""

import json
import socket

import pytest
from conftest import ROOT

from app import links
from app.errors import ApiError

CASES = json.loads((ROOT.parent / "shared" / "link_ids.json").read_text(encoding="utf-8"))["cases"]


@pytest.fixture(autouse=True)
def no_lookups(monkeypatch):
    def fail(*args, **kwargs):
        raise AssertionError(f"looked up {args}")

    for name in ("getaddrinfo", "gethostbyname", "gethostbyname_ex"):
        monkeypatch.setattr(socket, name, fail)


def refused(url):
    with pytest.raises(ApiError) as error:
        links.parse(url)
    assert (error.value.status, error.value.code) == (422, "link_not_allowed"), url


@pytest.mark.parametrize("case", CASES, ids=lambda case: repr(case["input"]))
def test_shared_cases(case):
    if not case["valid"]:
        return refused(case["input"])
    link = links.parse(case["input"])
    assert (link.link_id, link.url, link.content_type) == (
        case["link_id"],
        case["url"],
        case["content_type"],
    )


@pytest.mark.parametrize(
    "url",
    [
        "ftp://instagram.com/p/DRWKk5JiL0h/",
        "//youtube.com/watch?v=dQw4w9WgXcW",
        "https://instagram.com/p/YT_dQw4w9WgXcW/",  # would pass for a video
        "https://youtube.com/watch?v=a%20b",
        "https://youtube.com/watch?v=" + "a" * 65,
        "https://example.com/" + "a" * 2048,
        "https://example.com/\x00",
        "https://example.com/\ud800",
        "http://%31%32%37.0.0.1/",
        "http://127。0。0。1/",
        "http://１２７.0.0.1/",
        "http://127.1/",
        "http://0x7f000001/",
        "http://0177.0.0.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://[64:ff9b::7f00:1]/",
        "http://[fe80::1%25en0]/",
        "http://[::1",
        "http://169.254.169.254/latest",
        "http://router.internal./",
        "http://a\\b.example/",
        "http://:80/",
    ],
)
def test_more_that_is_refused(url):
    refused(url)


def test_the_longest_link_allowed():
    url = "https://example.com/" + "a" * (2048 - 20)
    assert links.parse(f"look {url}").url == url


@pytest.mark.parametrize(
    "link_id,kind",
    [
        ("DUQD-t2DC1D", "instagram"),
        ("YT_dQw4w9WgXcW", "youtube"),
        ("WP_632538290468e7a3", "webpage"),
        ("WP_nothex", None),
        ("YT_", None),
        ("a b", None),
        ("../x", None),
        ("", None),
        ("a" * 65, None),
    ],
)
def test_id_shapes(link_id, kind):
    assert links.kind(link_id) == kind
