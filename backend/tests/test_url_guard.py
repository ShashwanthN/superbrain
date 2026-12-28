#!/usr/bin/env python3
"""Tests for SSRF protection across url_guard, link_checker, and webpage_analyzer."""

import io
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from analyzers import webpage_analyzer
from core import link_checker, url_guard
from core.url_guard import BLOCKED_URL_MESSAGE, BlockedURLError, is_public_ip, safe_get


# ---------------------------------------------------------------------------
#  IP classification table
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "addr",
    [
        # Loopback
        "127.0.0.1",
        "127.255.255.254",
        "::1",
        # Private (RFC 1918 / ULA)
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.1.1",
        "fc00::1",
        "fd00::1",
        # Link-local / cloud metadata
        "169.254.169.254",
        "169.254.0.1",
        "fe80::1",
        "fe80::1%eth0",
        # CGNAT 100.64.0.0/10
        "100.64.0.1",
        "100.127.255.254",
        # Multicast
        "224.0.0.1",
        "239.255.255.250",
        "ff02::1",
        "ff05::1",
        # Unspecified / reserved / broadcast / doc / benchmarking
        "0.0.0.0",
        "0.1.2.3",
        "240.0.0.1",
        "255.255.255.255",
        "192.0.2.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "::",
        "100::1",
        "2001:db8::1",
        # IPv4-mapped IPv6 (non-public embedded IPv4)
        "::ffff:127.0.0.1",
        "::ffff:192.168.1.1",
        "::ffff:100.64.0.1",
        "::ffff:169.254.169.254",
        "::ffff:0.0.0.0",
        # 6to4 (non-public embedded IPv4)
        "2002:7f00:0001::",
        "2002:c0a8:0101::",
        "2002:6440:0001::",
        # NAT64 well-known (non-public embedded IPv4)
        "64:ff9b::127.0.0.1",
        "64:ff9b::169.254.169.254",
        "64:ff9b::100.64.0.1",
        # NAT64 local-use (always rejected)
        "64:ff9b:1::127.0.0.1",
        "64:ff9b:1::8.8.8.8",
        # Teredo (always rejected)
        "2001::1",
        "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
        # Deprecated IPv4-compatible IPv6 (is_global=True in Python 3.12!)
        "::127.0.0.1",
        "::8.8.8.8",
    ],
)
def test_non_public_ips_rejected(addr):
    assert is_public_ip(addr) is False


@pytest.mark.parametrize(
    "addr",
    [
        "8.8.8.8",
        "1.1.1.1",
        "93.184.216.34",
        "100.63.255.254",
        "100.128.0.1",
        "172.15.255.255",
        "172.32.0.1",
        "2606:2800:220:1:248:1893:25c8:1946",
        "2001:4860:4860::8888",
        # Embedded public IPv4
        "::ffff:8.8.8.8",
        "2002:0808:0808::",
        "64:ff9b::8.8.8.8",
    ],
)
def test_public_ips_allowed(addr):
    assert is_public_ip(addr) is True


# ---------------------------------------------------------------------------
#  DNS resolution, mixed records, and rebinding defense
# ---------------------------------------------------------------------------

def test_hostname_resolving_to_private_ip_is_blocked():
    def fake_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.50", port))]

    with patch.object(url_guard.socket, "getaddrinfo", side_effect=fake_getaddrinfo) as mock_gai, \
         patch.object(url_guard.socket, "socket") as mock_sock:
        with pytest.raises(BlockedURLError) as exc:
            safe_get("http://evil.example/")

    assert str(exc.value) == BLOCKED_URL_MESSAGE
    assert mock_gai.call_count == 1
    mock_sock.assert_not_called()


def test_hostname_with_mixed_public_and_private_ips_is_blocked():
    def fake_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        return [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", port)),
        ]

    with patch.object(url_guard.socket, "getaddrinfo", side_effect=fake_getaddrinfo) as mock_gai, \
         patch.object(url_guard.socket, "socket") as mock_sock:
        with pytest.raises(BlockedURLError):
            safe_get("http://dual.example/")

    assert mock_gai.call_count == 1
    mock_sock.assert_not_called()


def test_dns_rebinding_single_lookup_and_pinned_connect():
    calls = 0
    connected_to = []
    sent_bytes = []

    def fake_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        nonlocal calls
        calls += 1
        if calls == 1:
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]

    http_reply = (
        b"HTTP/1.1 200 OK\r\n"
        b"Content-Type: text/plain\r\n"
        b"Content-Length: 2\r\n"
        b"Connection: close\r\n"
        b"\r\n"
        b"ok"
    )

    class FakeSocket:
        def __init__(self, af, socktype, proto):
            self._buf = io.BytesIO(http_reply)

        def setsockopt(self, *args, **kwargs):
            pass

        def settimeout(self, timeout):
            pass

        def bind(self, addr):
            pass

        def connect(self, addr):
            connected_to.append(addr)

        def sendall(self, data):
            sent_bytes.append(data)

        def makefile(self, mode="r", *args, **kwargs):
            return io.BufferedReader(self._buf)

        def close(self):
            pass

    with patch.object(url_guard.socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
         patch.object(url_guard.socket, "socket", side_effect=FakeSocket):
        resp = safe_get("http://rebind.example/hello")

    assert resp.status_code == 200
    assert resp.text == "ok"
    assert calls == 1
    assert connected_to == [("93.184.216.34", 80)]
    raw_req = b"".join(sent_bytes)
    assert b"Host: rebind.example\r\n" in raw_req


# ---------------------------------------------------------------------------
#  Redirects with real local HTTP servers (no internet)
# ---------------------------------------------------------------------------

def _start_server(handler_cls):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def test_redirect_to_blocked_ip_and_hostname_stopped():
    secret_hits = []

    class SecretHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            secret_hits.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"secret")

        def log_message(self, *args):
            pass

    secret_srv, secret_port = _start_server(SecretHandler)

    class RedirectHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(302)
            if self.path == "/to-ip":
                self.send_header("Location", f"http://127.0.0.2:{secret_port}/flag")
            elif self.path == "/to-host":
                self.send_header("Location", f"http://internal.test:{secret_port}/flag")
            elif self.path == "/to-file":
                self.send_header("Location", "file:///etc/passwd")
            else:
                self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    redir_srv, redir_port = _start_server(RedirectHandler)

    def fake_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        if host == "allowed.test":
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]
        if host == "internal.test":
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.2", port))]
        raise AssertionError(f"Unexpected DNS lookup for {host}")

    # Allow only 127.0.0.1 (the mock public server) while keeping 127.0.0.2 blocked.
    orig_is_public = url_guard.is_public_ip

    def fake_is_public(addr):
        if str(addr) == "127.0.0.1":
            return True
        return orig_is_public(addr)

    try:
        with patch.object(url_guard.socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             patch.object(url_guard, "is_public_ip", side_effect=fake_is_public):
            for path in ("/to-ip", "/to-host", "/to-file"):
                with pytest.raises(BlockedURLError):
                    safe_get(f"http://allowed.test:{redir_port}{path}")
    finally:
        redir_srv.shutdown()
        redir_srv.server_close()
        secret_srv.shutdown()
        secret_srv.server_close()

    assert secret_hits == []


def test_stream_true_and_proxy_env_ignored():
    class OkHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = b"streamed-body"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    srv, port = _start_server(OkHandler)
    orig_is_public = url_guard.is_public_ip

    def fake_is_public(addr):
        return True if str(addr) == "127.0.0.1" else orig_is_public(addr)

    try:
        with patch.dict("os.environ", {"HTTP_PROXY": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9"}), \
             patch.object(url_guard, "is_public_ip", side_effect=fake_is_public):
            resp = safe_get(f"http://127.0.0.1:{port}/data", stream=True)
            try:
                assert resp.status_code == 200
                assert b"".join(resp.iter_content(chunk_size=4)) == b"streamed-body"
            finally:
                resp.close()
    finally:
        srv.shutdown()
        srv.server_close()


# ---------------------------------------------------------------------------
#  link_checker: static rejection without DNS + baseline shortcode preservation
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "bad_url",
    [
        "http://localhost/",
        "http://localhost./",
        "http://sub.localhost/",
        "http://printer.local/",
        "http://printer.local./",
        "http://metadata.google.internal/",
        "http://router.home.arpa/",
        "http://127.0.0.1:5000/",
        "http://127.0.0.1./",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://2130706433/",
        "http://0x7f000001/",
        "http://017700000001/",
        "http://127.1/",
        "http://127.0.1/",
        "http://0177.0.0.1/",
        "http://[::1]/",
        "http://[::1]:8000/",
        "http://[::ffff:127.0.0.1]/",
        "http://example.com@127.0.0.1/",
        "http://example.com\\@127.0.0.1/",
        "http://\uff11\uff12\uff17.\uff10.\uff10.\uff11/",
        "file:///etc/passwd",
        "ftp://example.com/resource",
    ],
)
def test_validate_link_rejects_without_dns(bad_url):
    def fail_dns(*args, **kwargs):
        raise AssertionError(f"DNS lookup should not have been called for {bad_url}")

    with patch.object(socket, "getaddrinfo", side_effect=fail_dns):
        res = link_checker.validate_link(bad_url)

    assert res["valid"] is False
    assert res["shortcode"] is None
    assert res["error"]


def test_validate_link_short_url_blocked_returns_invalid():
    with patch.object(link_checker, "_resolve_url", side_effect=BlockedURLError(BLOCKED_URL_MESSAGE)):
        res = link_checker.validate_link("https://bit.ly/evil")

    assert res["valid"] is False
    assert res["shortcode"] is None
    assert res["error"] == BLOCKED_URL_MESSAGE


def test_resolve_url_reraises_blocked_error():
    with patch.object(link_checker, "safe_get", side_effect=BlockedURLError(BLOCKED_URL_MESSAGE)):
        with pytest.raises(BlockedURLError):
            link_checker._resolve_url("https://bit.ly/evil")


@pytest.mark.parametrize(
    "url,expected_shortcode",
    [
        ("https://example.com/article", "WP_632538290468e7a3"),
        ("https://techcrunch.com/2024/01/01/some-article/", "WP_9f41c9c5628e2044"),
        ("https://www.reddit.com/r/python/comments/abc123/test/", "WP_c8a5cda1234b40fb"),
        ("https://medium.com/@author/some-post-12345", "WP_43a418707503fc39"),
    ],
)
def test_public_webpage_shortcodes_unchanged(url, expected_shortcode):
    res = link_checker.validate_link(url)
    assert res["valid"] is True
    assert res["content_type"] == "webpage"
    assert res["shortcode"] == expected_shortcode
    assert res["error"] is None


def test_instagram_and_youtube_unchanged():
    ig = link_checker.validate_link("https://www.instagram.com/reel/DUQD-t2DC1D/")
    assert ig == {
        "valid": True,
        "content_type": "instagram",
        "shortcode": "DUQD-t2DC1D",
        "video_id": None,
        "error": None,
        "url": "https://www.instagram.com/reel/DUQD-t2DC1D/",
    }

    yt = link_checker.validate_link("https://www.youtube.com/watch?v=dQw4w9WgXcW")
    assert yt == {
        "valid": True,
        "content_type": "youtube",
        "shortcode": "YT_dQw4w9WgXcW",
        "video_id": "dQw4w9WgXcW",
        "error": None,
        "url": "https://www.youtube.com/watch?v=dQw4w9WgXcW",
    }


# ---------------------------------------------------------------------------
#  webpage_analyzer: host matching + fallback chain stops on BlockedURLError
# ---------------------------------------------------------------------------

def test_platform_host_matching_rejects_spoofed_hosts():
    assert webpage_analyzer._is_reddit("https://www.reddit.com/r/python/") is True
    assert webpage_analyzer._is_reddit("https://redd.it/abc") is True
    assert webpage_analyzer._is_reddit("https://notreddit.com/") is False
    assert webpage_analyzer._is_reddit("https://reddit.com@127.0.0.1/") is False

    assert webpage_analyzer._is_medium("https://safeti.medium.com/post") is True
    assert webpage_analyzer._is_medium("https://towardsdatascience.com/post") is True
    assert webpage_analyzer._is_medium("https://medium.com.evil.com/") is False
    assert webpage_analyzer._is_medium("https://evilmedium.com/") is False
    assert webpage_analyzer._is_medium("https://medium.com@127.0.0.1/") is False

    assert webpage_analyzer._is_hacker_news("https://news.ycombinator.com/item?id=1") is True
    assert webpage_analyzer._is_hacker_news("https://news.ycombinator.com.evil.com/") is False


def test_fetch_page_text_stops_before_any_strategy_on_blocked_host():
    with patch.object(webpage_analyzer, "_fetch_reddit") as m_reddit, \
         patch.object(webpage_analyzer, "_fetch_medium") as m_medium, \
         patch.object(webpage_analyzer, "_fetch_newspaper") as m_news, \
         patch.object(webpage_analyzer, "_fetch_trafilatura") as m_traf, \
         patch.object(webpage_analyzer, "_fetch_wayback") as m_wb, \
         patch.object(webpage_analyzer, "_fetch_beautifulsoup") as m_bs:
        with pytest.raises(BlockedURLError):
            webpage_analyzer.fetch_page_text("http://127.0.0.1:5000/")

    for mock in (m_reddit, m_medium, m_news, m_traf, m_wb, m_bs):
        mock.assert_not_called()


def test_fetch_page_text_stops_fallback_chain_on_dns_blocked_error():
    with patch.object(webpage_analyzer, "safe_get", side_effect=BlockedURLError(BLOCKED_URL_MESSAGE)) as m_get, \
         patch.object(webpage_analyzer, "_fetch_trafilatura") as m_traf, \
         patch.object(webpage_analyzer, "_fetch_wayback") as m_wb, \
         patch.object(webpage_analyzer, "_fetch_beautifulsoup") as m_bs:
        with pytest.raises(BlockedURLError):
            webpage_analyzer.fetch_page_text("http://sneaky.example/article")

    assert m_get.call_count == 1
    m_traf.assert_not_called()
    m_wb.assert_not_called()
    m_bs.assert_not_called()


def test_analyze_webpage_returns_clear_error_for_blocked_url():
    res = webpage_analyzer.analyze_webpage("http://127.0.0.1:5000/")
    assert res["raw_output"] == ""
    assert res["error"] == BLOCKED_URL_MESSAGE
