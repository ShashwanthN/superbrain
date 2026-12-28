"""Link IDs: the rules of `validate_link` in core/link_checker.py, without a network.

A host only reads the text of a shared link. It never opens one and never looks its
host up, so short links, Instagram's share links among them, keep the ID of the short
address. shared/link_ids.json holds
the examples this is tested against.
"""

import hashlib
import ipaddress
import re
import socket
import unicodedata
from dataclasses import dataclass
from urllib.parse import parse_qs, urlparse


MAX_URL = 2048

_URL_IN_TEXT = re.compile(r'https?://[^\s"<>]+', re.IGNORECASE)

_INSTAGRAM_HOSTS = ("instagram.com", "www.instagram.com", "instagr.am", "www.instagr.am")
_YOUTUBE_HOSTS = (
    "youtube.com", "www.youtube.com", "m.youtube.com",
    "youtu.be", "www.youtu.be",
    "youtube-nocookie.com", "www.youtube-nocookie.com",
)

# The same shorteners as in link_checker.py; a test compares the two.
SHORT_HOSTS = frozenset(
    {
        "share.google", "goo.gl", "bit.ly", "t.co", "tinyurl.com", "ow.ly", "buff.ly",
        "short.gy", "rb.gy", "shorturl.at", "is.gd", "v.gd", "cutt.ly",
    }
)

# As in link_checker.py: the code isn't the post's ID, only Instagram knows which post it is
_INSTAGRAM_SHARE = re.compile(r"/share/(?:(?:p|reel|reels|tv)/)?[A-Za-z0-9_-]+/?")

_LOCAL_NAMES = ("localhost", "local", "internal", "home.arpa")
_PRIVATE_IPV4 = tuple(
    ipaddress.IPv4Network(network)
    for network in (
        "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
        "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15",
        "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
    )
)
_NAT64 = ipaddress.IPv6Network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.IPv6Network("64:ff9b:1::/48")
_IPV4_COMPATIBLE = ipaddress.IPv6Network("::/96")
_SIXTOFOUR = ipaddress.IPv6Network("2002::/16")
_TEREDO = ipaddress.IPv6Network("2001::/32")


@dataclass(frozen=True)
class Link:
    link_id: str
    url: str  # cleaned
    content_type: str  # "instagram", "youtube" or "webpage"


class LinkRefused(ValueError):
    pass


def _refused(message: str = "That isn't a public web link"):
    return LinkRefused(message)


def kind(link_id: str) -> str | None:
    """Which content type an ID belongs to, or None if it isn't a valid ID."""
    if re.fullmatch(r"YT_[A-Za-z0-9_-]{1,64}", link_id):
        return "youtube"
    if re.fullmatch(r"WP_[0-9a-f]{16}", link_id):
        return "webpage"
    # An Instagram shortcode must not pass for one of the other two.
    if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", link_id) and not link_id.startswith(("YT_", "WP_")):
        return "instagram"
    return None


def is_short(url: str) -> bool:
    """Whether a server opens this link to find the one behind it."""
    parsed = urlparse(url)
    host = parsed.netloc.lower()
    return _is_instagram_share(parsed) or any(host == short or host.endswith("." + short) for short in SHORT_HOSTS)


def _is_instagram_share(parsed) -> bool:
    return parsed.netloc in _INSTAGRAM_HOSTS and bool(_INSTAGRAM_SHARE.fullmatch(parsed.path))


def canonical_url(link_id: str) -> str | None:
    """The address an Instagram or YouTube ID stands for."""
    match kind(link_id):
        case "youtube":
            return f"https://www.youtube.com/watch?v={link_id[3:]}"
        case "instagram":
            return f"https://www.instagram.com/p/{link_id}/"
    return None


def parse(text: str) -> Link:
    """The link in `text`; LinkRefused if there is none a group accepts."""
    url = text.strip()
    try:
        # A URL has no whitespace. Text around one is dropped.
        if urlparse(url).scheme not in ("http", "https") or re.search(r"\s", url):
            found = _URL_IN_TEXT.findall(url)
            if found:
                url = found[0].rstrip(".,);")
        if len(url) > MAX_URL:
            raise _refused("That link is too long")
        if any(unicodedata.category(c) in ("Cc", "Cs") for c in url):
            raise _refused()
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise _refused()
        _check_host(parsed)
    except LinkRefused:
        raise
    except ValueError:  # urlparse rejects some addresses outright
        raise _refused() from None

    if parsed.netloc in _INSTAGRAM_HOSTS and not _is_instagram_share(parsed):
        match = re.search(r"/(?:p|reel|reels|tv)/([A-Za-z0-9_-]+)", parsed.path)
        if not match or kind(match[1]) != "instagram":
            raise _refused("That isn't an Instagram post or reel")
        return Link(match[1], url, "instagram")

    video = _youtube_id(parsed)
    if video is not None:
        link_id = f"YT_{video}"
        if kind(link_id) != "youtube":
            raise _refused()
        return Link(link_id, canonical_url(link_id), "youtube")

    return Link("WP_" + hashlib.sha256(url.encode()).hexdigest()[:16], url, "webpage")


def _youtube_id(parsed) -> str | None:
    host = parsed.netloc.lower()
    if host not in _YOUTUBE_HOSTS:
        return None
    if "youtu.be" in host:
        match = re.match(r"^/([A-Za-z0-9_-]{11})", parsed.path)
        return match[1] if match else None
    query = parse_qs(parsed.query)
    if "/watch" in parsed.path and "v" in query:
        return query["v"][0]
    match = re.match(r"^/(?:shorts|embed|v|live|e)/([A-Za-z0-9_-]{11})", parsed.path)
    return match[1] if match else None


def _check_host(parsed) -> None:
    """Refuse local names and non-public addresses, however they are spelled."""
    host = parsed.hostname
    if "\\" in parsed.netloc or not host or "%" in host:
        raise _refused()
    host = host.rstrip(".")
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii").rstrip(".").lower()
        except UnicodeError:
            raise _refused() from None
    if not host or any(host == name or host.endswith("." + name) for name in _LOCAL_NAMES):
        raise _refused()
    address = _ip(host)
    if address is not None and not _is_public(address):
        raise _refused()


def _ip(host: str):
    """An IP address in any spelling the system accepts. Parsing only, no lookup."""
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    try:
        return ipaddress.IPv4Address(socket.inet_aton(host))  # 127.1, 0x7f000001, ...
    except OSError:
        return None


def _is_public(ip) -> bool:
    if ip.version == 6:
        if ip.scope_id:
            return False
        if ip.ipv4_mapped is not None:
            return _is_public(ip.ipv4_mapped)
        if ip in _NAT64:
            return _is_public(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
        if ip in _SIXTOFOUR:
            return ip.sixtofour is not None and _is_public(ip.sixtofour)
        if ip in _NAT64_LOCAL or ip in _TEREDO or ip in _IPV4_COMPATIBLE:
            return False
    elif any(ip in network for network in _PRIVATE_IPV4):
        return False
    return ip.is_global and not (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )
