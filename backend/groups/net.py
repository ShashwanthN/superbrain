"""
Requests to other hosts (docs/GROUPS_PROTOCOL.md, 5). Only public addresses
unless GROUPS_ALLOW_LOCAL=1, no redirects, no proxies, bounded replies, and a
reply without the asked server's signature counts as no reply.
"""

import os
import time

import requests
import urllib3

from core.url_guard import public_session
from groups import records

TIMEOUT = 15          # seconds to connect, and between pieces of a reply
MAX_REPLY = 8 * 1024 * 1024
MAX_BLOB = 1024 * 1024


class Unreachable(Exception):
    pass


class NotTaken(Unreachable):
    """It answered, but doesn't have us as a host of the group."""


def allow_local() -> bool:
    return os.getenv("GROUPS_ALLOW_LOCAL") == "1"


def _session() -> requests.Session:
    if not allow_local():
        return public_session()
    session = requests.Session()
    session.trust_env = False
    return session


def _fetch(method, url, body, headers, wait, limit):
    """(status, body, headers). Raises Unreachable."""
    deadline = time.monotonic() + wait + 2 * TIMEOUT  # against a byte at a time
    try:
        with _session() as session:
            response = session.request(
                method, url, data=body, headers={"Accept-Encoding": "identity", **headers},
                timeout=(TIMEOUT, wait + TIMEOUT), allow_redirects=False, stream=True)
            with response:
                data = bytearray()
                for chunk in response.raw.stream(64 * 1024, decode_content=False):
                    data += chunk
                    if len(data) > limit or time.monotonic() > deadline:
                        raise Unreachable("the reply is too large or too slow")
                return response.status_code, bytes(data), response.headers
    except (requests.RequestException, urllib3.exceptions.HTTPError, OSError, ValueError) as e:
        # ValueError: an address the URL guard refuses
        raise Unreachable(type(e).__name__) from None


class Client:
    def __init__(self, config):
        self.config = config
        self._skew = {}  # server -> ms to add to our clock

    def call(self, server, address, method, path, body=b"", wait=0):
        """A signed request to the host `server`. Returns (status, body)."""
        url = records.normalize_origin(address) + path
        key = self.config.key
        for attempt in (1, 2):
            when = records.now_ms() + self._skew.get(server, 0)
            sign = key.sign(records.request_text(method, path, server, when, body))
            status, data, headers = _fetch(method, url, body, {
                "X-SB-Key": key.id, "X-SB-Time": str(when), "X-SB-Sign": sign,
                "Content-Type": "application/octet-stream" if method == "PUT" else "application/json",
            }, wait, MAX_REPLY)
            if not records.verify(server, records.response_text(sign, status, data),
                                  headers.get("X-SB-Sign")):
                raise Unreachable("the reply isn't signed by that server")
            if status == 401 and attempt == 1:
                try:
                    error = records.loads(data.decode())["error"]
                    if error["code"] == "clock" and type(error["time"]) is int:
                        self._skew[server] = error["time"] - records.now_ms()
                        continue
                except (records.Invalid, UnicodeError, KeyError, TypeError):
                    pass
            return status, data

    def json(self, server, address, method, path, value, wait=0):
        """The JSON reply to a request with a JSON body. Raises Unreachable unless 200."""
        import json
        status, data = self.call(server, address, method, path,
                                 json.dumps(value, ensure_ascii=False).encode(), wait)
        if status != 200:
            raise Unreachable(f"HTTP {status}")
        try:
            reply = records.loads(data.decode())
        except (records.Invalid, UnicodeError):
            raise Unreachable("unexpected reply") from None
        if not isinstance(reply, dict):
            raise Unreachable("unexpected reply")
        return reply

    def blob(self, address, name) -> bytes | None:
        """A picture from a host. The caller checks the hash."""
        try:
            status, data, _ = _fetch("GET", f"{records.normalize_origin(address)}/g/v1/blobs/{name}",
                                     None, {}, 0, MAX_BLOB)
        except (Unreachable, ValueError):
            return None
        return data if status == 200 else None
