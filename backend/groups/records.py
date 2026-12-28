"""
Keys, signatures and the shape of records (docs/GROUPS_PROTOCOL.md, 2 and 3).
No files, no network.
"""

import base64
import functools
import hashlib
import ipaddress
import json
import re
import time
from dataclasses import dataclass
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from groups import links

MAX_CHARTER = 64 * 1024  # bytes of p
MAX_PAYLOAD = 32 * 1024
FUTURE = 10 * 60 * 1000  # ms
MAX_INVITE = 30 * 24 * 3600 * 1000
MAX_TIME = 2 ** 53

SERVER_KINDS = ("address", "summary", "failed")


class Invalid(ValueError):
    """A record or value that is refused. `code` is the protocol's error code."""

    def __init__(self, message="Not a valid record", code="invalid"):
        super().__init__(message)
        self.code = code


def now_ms() -> int:
    return int(time.time() * 1000)


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def unb64(text: str, size: int) -> bytes:
    """`size` bytes from their one canonical spelling."""
    if not isinstance(text, str) or len(text) != (size * 4 + 2) // 3:
        raise Invalid()
    try:
        data = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except ValueError:
        raise Invalid() from None
    # Another spelling of the same key would pass for a second identity
    if len(data) != size or b64(data) != text:
        raise Invalid()
    return data


def sha(data) -> str:
    return b64(hashlib.sha256(data.encode() if isinstance(data, str) else data).digest())


class Key:
    def __init__(self, seed: bytes):
        self.seed = seed
        self._key = Ed25519PrivateKey.from_private_bytes(seed)
        self.id = b64(self._key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))

    def sign(self, text: str) -> str:
        return b64(self._key.sign(text.encode()))


@functools.lru_cache(maxsize=65536)
def _verify(key: str, text: str, signature: str) -> bool:
    try:
        Ed25519PublicKey.from_public_bytes(unb64(key, 32)).verify(unb64(signature, 64), text.encode())
        return True
    except (InvalidSignature, ValueError):
        return False


def verify(key, text, signature) -> bool:
    if not (isinstance(key, str) and isinstance(text, str) and isinstance(signature, str)):
        return False
    try:
        return _verify(key, text, signature)
    except UnicodeError:
        return False


def request_text(method, path, server, when, body: bytes) -> str:
    return f"superbrain-request-1\n{method}\n{path}\n{server}\n{when}\n{sha(body)}"


def response_text(request_sign, status, body: bytes) -> str:
    return f"superbrain-response-1\n{request_sign}\n{status}\n{sha(body)}"


def host_text(group, person) -> str:
    return f"superbrain-host-1\n{group}\n{person}"


def join_text(group, person) -> str:
    return f"superbrain-join-1\n{group}\n{person}"


# ── Addresses ───────────────────────────────────────────────────────────────

_PRIVATE_NETWORKS = tuple(ipaddress.ip_network(n) for n in (
    "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16",
    "100.64.0.0/10",  # Tailscale, which encrypts what it carries
    "::1/128", "fc00::/7", "fe80::/10"))


def normalize_origin(text) -> str:
    """"https://host[:port]" from an address; http only for a local one. Raises ValueError."""
    text = text.strip() if isinstance(text, str) else ""
    if not text or len(text) > 300 or "\\" in text or any(c.isspace() or not c.isprintable() for c in text):
        raise ValueError("Enter a valid address.")
    if "://" not in text:
        text = "https://" + text
    parts = urlsplit(text)
    scheme = parts.scheme.lower()
    if scheme not in ("https", "http"):
        raise ValueError("The address must use https (or http on a local network).")
    if "@" in parts.netloc:
        raise ValueError("The address cannot include a username or password.")
    if parts.path not in ("", "/") or "?" in text or "#" in text:
        raise ValueError("Enter only the address, without a path.")
    port = parts.port  # ValueError if it is not a number
    host = (parts.hostname or "").encode("idna").decode("ascii").lower()
    if ":" in host:
        host = f"[{ipaddress.ip_address(host).compressed}]"
    elif not re.fullmatch(r"[a-z0-9._-]+", host) or re.fullmatch(r"\d+|0x[0-9a-f]+", host):
        raise ValueError("Enter a normal domain name or IP address.")
    if scheme == "http" and not _is_local(host):
        raise ValueError("HTTPS is required for public addresses.")
    default = 443 if scheme == "https" else 80
    return f"{scheme}://{host}" + (f":{port}" if port not in (None, default) else "")


def _is_local(host: str) -> bool:
    host = host.strip("[]").rstrip(".")
    if host == "localhost" or host.endswith((".localhost", ".local")):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return any(ip.version == net.version and ip in net for net in _PRIVATE_NETWORKS)


# ── Fields ──────────────────────────────────────────────────────────────────

def is_id(value) -> bool:
    try:
        unb64(value, 32)
        return True
    except Invalid:
        return False


def _need(ok):
    if not ok:
        raise Invalid()


def _int(value, low=0, high=MAX_TIME):
    return type(value) is int and low <= value < high


def _text(value, limit, low=0):
    if not isinstance(value, str) or not low <= len(value) <= limit:
        return False
    try:
        value.encode()  # a lone surrogate can't be stored or signed
    except UnicodeError:
        return False
    return True


def _opt(check, value):
    return value is None or check(value)


def _ids(value, low, high):
    return (isinstance(value, list) and low <= len(value) <= high
            and all(is_id(v) for v in value) and len(set(value)) == len(value))


def _address(value):
    try:
        normalize_origin(value)
    except ValueError:
        return False
    return "://" in value


def _signature(value):
    try:
        unb64(value, 64)
        return True
    except Invalid:
        return False


def is_link_id(value) -> bool:
    return isinstance(value, str) and links.kind(value) is not None


def _past(value):
    return isinstance(value, dict) and all(
        is_id(k) and isinstance(v, list) and len(v) == 2 and _int(v[0]) and _int(v[1], 0, 2)
        for k, v in value.items())


FIELDS = {
    "charter": {
        "version": lambda v: _int(v, 1), "prev": lambda v: _opt(is_id, v),
        "nonce": lambda v: v is None or (isinstance(v, str) and bool(unb64(v, 16))),
        "owner": is_id, "name": lambda v: _text(v, 100, 1), "photo": lambda v: _opt(is_id, v),
        "epoch": lambda v: _int(v, 1), "members": lambda v: _ids(v, 1, 2000), "past": _past,
        "deleted": lambda v: type(v) is bool},
    "invite": {"key": is_id, "to": lambda v: _opt(is_id, v), "epoch": lambda v: _int(v, 1),
               "expires": _int},
    "cancel": {"key": is_id},
    "join": {"key": is_id, "proof": lambda v: _opt(_signature, v)},
    "leave": {},
    "profile": {"name": lambda v: _text(v, 50, 1), "photo": lambda v: _opt(is_id, v)},
    "share": {"url": lambda v: _text(v, links.MAX_URL, 1), "title": lambda v: v is None or _text(v, 500)},
    "undo": {"shares": lambda v: _ids(v, 1, 200)},
    "retry": {"link_id": is_link_id},
    "host": {"server": is_id, "name": lambda v: _text(v, 100),
             "address": lambda v: _opt(_address, v), "on": lambda v: type(v) is bool,
             "proof": _signature},
    "ask": {"to": is_id, "group": is_id, "name": lambda v: _text(v, 100, 1), "key": is_id,
            "hosts": lambda v: isinstance(v, list) and len(v) <= 10 and all(
                isinstance(h, dict) and set(h) == {"id", "address"} and is_id(h["id"])
                and _opt(_address, h["address"]) for h in v),
            "expires": _int},
    "forget": {},
    "address": {"address": lambda v: _opt(_address, v)},
    "summary": {"link_id": is_link_id, "title": lambda v: v is None or _text(v, 300),
                "summary": lambda v: v is None or _text(v, 20000),
                "tags": lambda v: isinstance(v, list) and len(v) <= 30 and all(_text(t, 60) for t in v),
                "category": lambda v: v is None or _text(v, 60), "thumbnail": lambda v: _opt(is_id, v)},
    "failed": {"link_id": is_link_id, "reason": lambda v: v is None or _text(v, 300)},
}


@dataclass(frozen=True)
class Record:
    id: str
    p: str
    s: str
    group: str  # the group it belongs to: a first charter's own ID
    g: str      # as written
    kind: str
    author: str
    t: int
    d: dict
    link: str | None = None  # the link it is about
    url: str | None = None   # a share's cleaned URL

    def wire(self) -> dict:
        return {"p": self.p, "s": self.s}


def _unique(pairs):
    """Two programs must not read one payload differently."""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise Invalid()
    return result


def _no_constant(_):
    raise Invalid()


def loads(text):
    try:
        return json.loads(text, object_pairs_hook=_unique, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        raise Invalid("Not valid JSON") from None


def parse(wire, *, check_signature=True) -> Record:
    """The record in {"p", "s"}, fully checked except against the clock."""
    _need(isinstance(wire, dict))
    p, s = wire.get("p"), wire.get("s")
    _need(isinstance(p, str) and isinstance(s, str) and len(p) <= MAX_CHARTER)
    try:
        raw = p.encode()
    except UnicodeError:
        raise Invalid() from None
    _need(len(raw) <= MAX_CHARTER)
    body = loads(p)
    _need(isinstance(body, dict) and set(body) == {"v", "g", "k", "a", "t", "d"})
    kind, author, group, t, d = body["k"], body["a"], body["g"], body["t"], body["d"]
    _need(type(body["v"]) is int and body["v"] == 1)
    _need(isinstance(kind, str) and kind in FIELDS)
    _need(len(raw) <= (MAX_CHARTER if kind == "charter" else MAX_PAYLOAD))
    _need(is_id(author) and _int(t) and isinstance(d, dict))
    _need(set(d) == set(FIELDS[kind]))
    _need(all(check(d[name]) for name, check in FIELDS[kind].items()))
    record_id = sha(raw)
    first = kind == "charter" and group == ""
    _need(first or is_id(group))
    if kind == "charter":
        if first:
            _need(d["version"] == 1 and d["prev"] is None and d["epoch"] == 1 and d["owner"] == author
                  and d["members"] == [author] and d["past"] == {} and d["deleted"] is False
                  and d["nonce"] is not None)
        else:
            _need(d["version"] >= 2 and d["prev"] is not None and d["nonce"] is None)
    elif kind == "invite":
        _need(d["expires"] - t <= MAX_INVITE)
    link = url = None
    if kind == "share":
        try:
            found = links.parse(d["url"])
        except links.LinkRefused as e:
            raise Invalid(str(e), "link_not_allowed") from None
        link, url = found.link_id, found.url
    elif kind in ("summary", "failed", "retry"):
        link = d["link_id"]
    if check_signature:
        _need(verify(author, "superbrain-record-1\n" + p, s))
    return Record(record_id, p, s, record_id if first else group, group, kind, author, t, d, link, url)


def sign(key: Key, group: str, kind: str, t: int, d: dict) -> dict:
    p = json.dumps({"v": 1, "g": group, "k": kind, "a": key.id, "t": t, "d": d},
                   ensure_ascii=False, separators=(",", ":"))
    return {"p": p, "s": key.sign("superbrain-record-1\n" + p)}
