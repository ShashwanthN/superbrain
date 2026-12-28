#!/usr/bin/env python3
"""
SSRF guard for outbound HTTP requests to untrusted URLs.

Provides:
  - BlockedURLError(ValueError)
  - is_public_ip(addr) -> bool
  - check_url_host(url) -> None
  - safe_get(url, **kwargs) -> requests.Response
  - public_session() -> requests.Session
"""

import ipaddress
import socket
import sys
import weakref
from urllib.parse import urlparse

import requests
import urllib3
from requests.adapters import HTTPAdapter
from urllib3.connection import HTTPConnection, HTTPSConnection
from urllib3.exceptions import ConnectTimeoutError, NameResolutionError, NewConnectionError
from urllib3.util.connection import _set_socket_options
from urllib3.util.timeout import _DEFAULT_TIMEOUT


BLOCKED_URL_MESSAGE = "Links to private or local network addresses are not allowed"
DEFAULT_TIMEOUT = 15

_ALLOWED_SCHEMES = ("http", "https")

_BLOCKED_HOST_SUFFIXES = (
    ".localhost",
    ".local",
    ".internal",
    ".home.arpa",
)

_BLOCKED_HOST_EXACT = {
    "localhost",
    "local",
    "internal",
    "home.arpa",
}

_BLOCKED_IPV4_NETWORKS = (
    ipaddress.IPv4Network("0.0.0.0/8"),       # "this" network (RFC 1122)
    ipaddress.IPv4Network("10.0.0.0/8"),      # private (RFC 1918)
    ipaddress.IPv4Network("100.64.0.0/10"),   # CGNAT (RFC 6598)
    ipaddress.IPv4Network("127.0.0.0/8"),     # loopback (RFC 1122)
    ipaddress.IPv4Network("169.254.0.0/16"),  # link-local / cloud metadata (RFC 3927)
    ipaddress.IPv4Network("172.16.0.0/12"),   # private (RFC 1918)
    ipaddress.IPv4Network("192.0.0.0/24"),    # IETF protocol assignments
    ipaddress.IPv4Network("192.0.2.0/24"),    # TEST-NET-1
    ipaddress.IPv4Network("192.168.0.0/16"),  # private (RFC 1918)
    ipaddress.IPv4Network("198.18.0.0/15"),   # benchmarking
    ipaddress.IPv4Network("198.51.100.0/24"), # TEST-NET-2
    ipaddress.IPv4Network("203.0.113.0/24"),  # TEST-NET-3
    ipaddress.IPv4Network("224.0.0.0/4"),     # multicast
    ipaddress.IPv4Network("240.0.0.0/4"),     # reserved / broadcast
)

_NAT64_WELL_KNOWN = ipaddress.IPv6Network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.IPv6Network("64:ff9b:1::/48")
_IPV4_COMPATIBLE = ipaddress.IPv6Network("::/96")
_SIXTOFOUR = ipaddress.IPv6Network("2002::/16")
_TEREDO = ipaddress.IPv6Network("2001::/32")


class BlockedURLError(ValueError):
    """Raised when a URL resolves to or targets a disallowed address or scheme."""


def parse_ip_literal(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """
    Parse an IP address literal, including odd OS-accepted IPv4 spellings such as
    decimal integers (2130706433), hex (0x7f000001), octal (0177.0.0.1), and
    shortened forms (127.1, 127.0.1), as well as bracketed IPv6 and trailing dots.

    Returns None if *host* is not an IP literal.
    """
    if not host:
        return None

    h = host.strip()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    h = h.rstrip(".")
    if not h:
        return None

    try:
        return ipaddress.ip_address(h)
    except ValueError:
        pass

    if not h.isascii():
        try:
            h = h.encode("idna").decode("ascii")
        except UnicodeError:
            return None
        try:
            return ipaddress.ip_address(h)
        except ValueError:
            pass

    # Handle POSIX inet_aton spellings (decimal/hex/octal, 1-4 parts).
    try:
        return ipaddress.IPv4Address(socket.inet_aton(h))
    except OSError:
        return None


def is_public_ip(addr: str | ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """
    Return True only for globally routable unicast IP addresses.

    Handles Python 3.12 ipaddress quirks (e.g. multicast and NAT64 reporting
    is_global=True) and evaluates embedded IPv4 addresses for IPv4-mapped,
    NAT64 well-known, and 6to4 addresses. Rejects Teredo, local NAT64, and
    deprecated IPv4-compatible IPv6 addresses outright.
    """
    if isinstance(addr, str):
        parsed = parse_ip_literal(addr)
        if parsed is None:
            return False
        ip = parsed
    else:
        ip = addr

    if ip.version == 4:
        if (
            ip.is_loopback
            or ip.is_private
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
            or not ip.is_global
        ):
            return False
        return not any(ip in net for net in _BLOCKED_IPV4_NETWORKS)

    # IPv6
    if ip.scope_id:
        return False

    if ip.ipv4_mapped is not None:
        return is_public_ip(ip.ipv4_mapped)

    if ip in _NAT64_LOCAL:
        return False

    if ip in _NAT64_WELL_KNOWN:
        embedded = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        return is_public_ip(embedded)

    if ip in _SIXTOFOUR:
        embedded = ip.sixtofour
        return embedded is not None and is_public_ip(embedded)

    if ip in _TEREDO:
        return False

    if ip in _IPV4_COMPATIBLE:
        return False

    if (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    ):
        return False

    return True


def _validate_host_string(raw_host: str) -> str:
    """
    Validate a hostname/IP string without DNS resolution.
    Returns the normalized host string (brackets and trailing dots stripped).
    """
    if not raw_host:
        raise BlockedURLError(BLOCKED_URL_MESSAGE)

    host = raw_host.strip()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    host = host.rstrip(".").lower()

    if not host:
        raise BlockedURLError(BLOCKED_URL_MESSAGE)

    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii").rstrip(".").lower()
        except UnicodeError:
            raise BlockedURLError(BLOCKED_URL_MESSAGE)

    if host in _BLOCKED_HOST_EXACT or host.endswith(_BLOCKED_HOST_SUFFIXES):
        raise BlockedURLError(BLOCKED_URL_MESSAGE)

    ip = parse_ip_literal(host)
    if ip is not None:
        if not is_public_ip(ip):
            raise BlockedURLError(BLOCKED_URL_MESSAGE)
        return str(ip)

    return host


def check_url_host(url: str) -> None:
    """
    Validate URL scheme and host without performing any DNS lookup.
    Raises BlockedURLError for disallowed schemes, local hostnames, or
    non-public literal IP addresses (including odd spellings and userinfo tricks).
    """
    if not url or not isinstance(url, str):
        raise BlockedURLError("Invalid URL")

    try:
        parsed = urlparse(url)
    except Exception:
        raise BlockedURLError("Invalid URL")

    if parsed.scheme.lower() not in _ALLOWED_SCHEMES:
        raise BlockedURLError("URL must use http or https")

    # Reject backslashes in netloc to avoid parser-confusion attacks.
    if "\\" in parsed.netloc:
        raise BlockedURLError(BLOCKED_URL_MESSAGE)

    # Use parsed.hostname (strips userinfo, port, and IPv6 brackets).
    if not parsed.hostname:
        raise BlockedURLError("Invalid URL — no domain found")

    _validate_host_string(parsed.hostname)


def _safe_new_conn(conn) -> socket.socket:
    """
    Resolve the connection host once, verify every returned IP is public, and
    connect directly to the checked sockaddr tuple.

    Leaving conn.host / conn.server_hostname untouched preserves the HTTP Host
    header, TLS SNI, and certificate hostname verification.
    """
    raw_host = getattr(conn, "_dns_host", None) or conn.host
    host = _validate_host_string(raw_host)

    try:
        addrinfo = socket.getaddrinfo(host, conn.port, socket.AF_UNSPEC, socket.SOCK_STREAM)
    except socket.gaierror as e:
        raise NameResolutionError(conn.host, conn, e) from e

    if not addrinfo:
        raise NewConnectionError(conn, f"Failed to resolve host: {conn.host}")

    checked: list[tuple[int, int, int, str, tuple]] = []
    for af, socktype, proto, canonname, sa in addrinfo:
        try:
            addr = ipaddress.ip_address(sa[0])
        except ValueError:
            raise BlockedURLError(BLOCKED_URL_MESSAGE)
        if not is_public_ip(addr):
            raise BlockedURLError(BLOCKED_URL_MESSAGE)
        checked.append((af, socktype, proto, canonname, sa))

    err: OSError | None = None
    for af, socktype, proto, _canonname, sa in checked:
        sock: socket.socket | None = None
        try:
            sock = socket.socket(af, socktype, proto)
            _set_socket_options(sock, conn.socket_options)
            if conn.timeout is not _DEFAULT_TIMEOUT and conn.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(conn.timeout)
            if conn.source_address:
                sock.bind(conn.source_address)
            sock.connect(sa)
            sys.audit("http.client.connect", conn, conn.host, conn.port)
            return sock
        except OSError as e:
            if sock is not None:
                sock.close()
            err = e

    if isinstance(err, TimeoutError):
        raise ConnectTimeoutError(
            conn,
            f"Connection to {conn.host} timed out. (connect timeout={conn.timeout})",
        ) from err
    if err is not None:
        raise NewConnectionError(conn, f"Failed to establish a new connection: {err}") from err
    raise NewConnectionError(conn, f"Failed to establish a new connection to {conn.host}")


class _SafeHTTPConnection(HTTPConnection):
    def _new_conn(self) -> socket.socket:
        return _safe_new_conn(self)


class _SafeHTTPSConnection(HTTPSConnection):
    def _new_conn(self) -> socket.socket:
        return _safe_new_conn(self)


class _SafeHTTPConnectionPool(urllib3.HTTPConnectionPool):
    ConnectionCls = _SafeHTTPConnection


class _SafeHTTPSConnectionPool(urllib3.HTTPSConnectionPool):
    ConnectionCls = _SafeHTTPSConnection


class _SafeHTTPAdapter(HTTPAdapter):
    def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
        super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)
        self.poolmanager.pool_classes_by_scheme = {
            "http": _SafeHTTPConnectionPool,
            "https": _SafeHTTPSConnectionPool,
        }

    def proxy_manager_for(self, proxy, **proxy_kwargs):
        raise BlockedURLError("Proxies are not allowed")


class _SafeSession(requests.Session):
    def __init__(self):
        super().__init__()
        self.trust_env = False
        self.adapters.clear()
        adapter = _SafeHTTPAdapter()
        self.mount("http://", adapter)
        self.mount("https://", adapter)

    def send(self, request, **kwargs):
        check_url_host(request.url)
        return super().send(request, **kwargs)


def public_session() -> requests.Session:
    """A session that only reaches public addresses, without proxies from the environment."""
    return _SafeSession()


def safe_get(url: str, **kwargs) -> requests.Response:
    """
    Drop-in replacement for requests.get() for untrusted URLs.

    - Only allows http and https schemes.
    - Ignores proxy environment variables (trust_env=False) and caller proxies.
    - Resolves DNS once per connection, rejects if any returned address is not
      publicly routable, and connects to the checked IP directly while keeping
      the original hostname for Host header, TLS SNI, and cert verification.
    - Validates every redirect hop while keeping requests' default redirect limit.
    - Sets a default timeout when none is provided.
    - Raises BlockedURLError directly without wrapping or retrying.
    - Works with stream=True without leaking sessions.
    """
    check_url_host(url)
    if kwargs.get("timeout") is None:
        kwargs["timeout"] = DEFAULT_TIMEOUT
    kwargs["proxies"] = {}
    stream = bool(kwargs.get("stream", False))

    session = _SafeSession()
    if not stream:
        with session:
            return session.get(url, **kwargs)

    try:
        resp = session.get(url, **kwargs)
    except BaseException:
        session.close()
        raise

    finalizer = weakref.finalize(resp, session.close)
    orig_close = resp.close

    def _close_with_session():
        try:
            orig_close()
        finally:
            finalizer()

    resp.close = _close_with_session
    return resp
