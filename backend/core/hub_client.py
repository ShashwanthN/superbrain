"""
Takes analysis jobs from the hubs this server is linked to, and sends results.

The contract is hub/API.md, "Servers". Only the leader process talks to hubs.
Jobs are kept in SQLite and analysed by the ordinary queue (api.py), so a
restart or a new leader carries on where the last one stopped.

A job goes: claimed -> queued as a hub-only row (unless the text is known
already) -> result or fail sent -> forgotten. Its lease is renewed while it
waits or runs, not while its result can't be delivered, so that it lapses.

The hub key is a secret: nothing here logs it, or an exception's text (which
can quote a request header).
"""

import asyncio
import ipaddress
import json
import logging
import re
import threading
import time
from datetime import datetime
from urllib.parse import urlsplit

import httpx

from core.link_checker import validate_link
from core.thumbnails import make_thumbnail

logger = logging.getLogger(__name__)
logging.getLogger("httpx").setLevel(logging.WARNING)  # not a line per long poll

# Seconds. Tests shorten them.
TICK = 1.0
CLAIM_WAIT = 25
REQUEST_TIMEOUT = 20
BACKOFF_BASE = 2.0
BACKOFF_MAX = 300
BACKOFF_MAX_WITH_JOB = 30   # a result should arrive before its lease lapses
LEASE_SECONDS = 15 * 60
RENEW_EVERY = 5 * 60
FAILURE_RETRY = 60 * 60
MIN_WAIT_RETRY = 5 * 60     # the local queue looks at retries every 150 s
MAX_RETRY_AFTER = 86400
MAX_REPLY = 64 * 1024  # bytes; real ones are a few hundred

_JOB_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_PRIVATE_NETWORKS = tuple(ipaddress.ip_network(n) for n in (
    "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16",
    "::1/128", "fc00::/7", "fe80::/10"))


def normalize_origin(text) -> str:
    """
    "https://hub.example.com" from a hub address, by the app's rules
    (superbrain-app/src/services/hubAddress.ts). Raises ValueError.
    """
    text = (text or "").strip() if isinstance(text, str) else ""
    if not text or len(text) > 300 or "\\" in text or any(c.isspace() or not c.isprintable() for c in text):
        raise ValueError("Enter a valid hub address.")
    if "://" not in text:
        text = "https://" + text
    parts = urlsplit(text)
    scheme = parts.scheme.lower()
    if scheme not in ("https", "http"):
        raise ValueError("Hub address must use https (or http on a local network).")
    if "@" in parts.netloc:
        raise ValueError("Hub address cannot include a username or password.")
    if parts.path not in ("", "/") or "?" in text or "#" in text:
        raise ValueError("Enter only the hub address, without a path.")
    port = parts.port  # ValueError if it is not a number
    host = (parts.hostname or "").encode("idna").decode("ascii").lower()
    if ":" in host:
        host = f"[{ipaddress.ip_address(host).compressed}]"
    elif not re.fullmatch(r"[a-z0-9._-]+", host) or re.fullmatch(r"\d+|0x[0-9a-f]+", host):
        raise ValueError("Enter a normal domain name or IP address.")
    if scheme == "http" and not _is_local(host):
        raise ValueError("HTTPS is required for public hubs.")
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


class _Revoked(Exception):
    pass


class _LeaseLost(Exception):
    pass


class _Refused(Exception):
    pass


class _SlowDown(Exception):
    pass


class _Unreachable(Exception):
    pass


class HubClient:
    """One thread with one task per linked hub, so a slow hub holds up no other."""

    def __init__(self, database, is_leader, static_dir):
        self.db = database  # its own connection; only this thread uses it
        self.is_leader = is_leader
        self.static_dir = static_dir
        self._stop = threading.Event()
        self._thread = None
        self._failures: dict = {}  # origin -> requests failed in a row

    def start(self):
        self._thread = threading.Thread(target=lambda: asyncio.run(self._run()), daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=10)

    async def _run(self):
        tasks: dict = {}  # (origin, key) -> task
        while not self._stop.is_set():
            try:
                wanted = {}
                if self.db.is_connected() and self.is_leader():
                    wanted = {(link["origin"], link["key"]): link for link in self.db.hub_links()
                              if link["status"] != "revoked"}
                    self.db.drop_orphan_hub_rows()
                for name in list(tasks):
                    if name not in wanted:
                        tasks.pop(name).cancel()  # unlinked: drop the long poll at once
                    elif tasks[name].done():
                        del tasks[name]
                for name, link in wanted.items():
                    if name not in tasks:
                        tasks[name] = asyncio.create_task(self._serve(link))
            except Exception as e:
                logger.error("Hub client error: %s", e)
            await asyncio.sleep(TICK)
        for task in tasks.values():
            task.cancel()
        await asyncio.gather(*tasks.values(), return_exceptions=True)

    async def _serve(self, link):
        origin, key = link["origin"], link["key"]
        async with httpx.AsyncClient(
            base_url=f"{origin}/v1", headers={
                "Authorization": f"Bearer {key}", "Accept-Encoding": "identity"},
            follow_redirects=False,  # or the key could be sent elsewhere
            trust_env=False, timeout=REQUEST_TIMEOUT,
        ) as http:
            self._failures[origin] = 0
            unverified = None  # jobs left from before: check their leases at once
            while True:
                pause = TICK
                try:
                    jobs = self.db.hub_jobs(origin)
                    if unverified is None:
                        unverified = {job["job_id"] for job in jobs}
                    for job in jobs:
                        await self._step(http, link, job, unverified)
                    if not jobs and self.db.queue_is_idle():
                        await self._claim(http, link)
                except _Revoked:
                    logger.warning("Hub %s refused this server's key: link revoked", origin)
                    self.db.revoke_hub_link(origin, key)
                    return
                except _SlowDown as e:
                    pause = e.args[0]
                except _Unreachable as e:
                    self._failures[origin] += 1
                    if self._failures[origin] == 1:
                        logger.warning("Hub %s unreachable: %s", origin, e)
                    self.db.set_hub_status(origin, key, "unreachable")
                    limit = BACKOFF_MAX_WITH_JOB if self.db.hub_jobs(origin) else BACKOFF_MAX
                    pause = min(BACKOFF_BASE * 2 ** min(self._failures[origin] - 1, 16), limit)
                except Exception as e:
                    logger.error("Hub %s: unexpected %s", origin, type(e).__name__)
                    pause = BACKOFF_MAX_WITH_JOB
                await asyncio.sleep(pause)

    async def _request(self, http, link, path, **kwargs):
        """POST to the hub. Returns the status and the body."""
        body = bytearray()
        try:
            async with http.stream("POST", path, **kwargs) as response:
                async for chunk in response.aiter_raw():
                    body += chunk
                    if len(body) > MAX_REPLY:
                        raise _Unreachable("reply too large")
        except httpx.HTTPError as e:
            raise _Unreachable(type(e).__name__) from None
        code = response.status_code
        if code == 401:
            raise _Revoked()
        if code in (404, 409) and path != "/jobs/claim":
            raise _LeaseLost()
        if code == 422 and path.endswith("/result"):
            raise _Refused()
        if code == 429:
            wait = response.headers.get("Retry-After", "")
            raise _SlowDown(min(int(wait), BACKOFF_MAX) if wait.isdigit() else BACKOFF_BASE)
        if not 200 <= code < 300:  # redirects included
            raise _Unreachable(f"HTTP {code}")
        self._failures[link["origin"]] = 0
        self.db.set_hub_status(link["origin"], link["key"], "ok")
        return code, bytes(body)

    async def _claim(self, http, link):
        code, body = await self._request(http, link, "/jobs/claim", json={"wait": CLAIM_WAIT},
                                         timeout=CLAIM_WAIT + REQUEST_TIMEOUT)
        if code == 204:
            return
        try:
            job = json.loads(body)
            job_id, url = job["id"], job["url"]
            if not _JOB_ID.fullmatch(job_id) or not isinstance(url, str) or len(url) > 4096:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise _Unreachable("unexpected reply") from None
        self.db.add_hub_job(link["origin"], link["key"], job_id, url, time.time() + LEASE_SECONDS)
        logger.info("Hub job %s from %s", job_id, link["origin"])

    async def _step(self, http, link, job, unverified):
        """Move one job on. Called every tick until the job is forgotten."""
        origin, job_id = link["origin"], job["job_id"]
        if time.time() > job["deadline"]:
            logger.warning("Hub job %s: the lease ran out", job_id)
            self.db.remove_hub_job(origin, job_id)
            return
        try:
            if job["fail_reason"] is None and job["shortcode"] is None:
                await self._identify(link, job)
            elif job["fail_reason"] is not None:
                await self._request(http, link, f"/jobs/{job_id}/fail", json={
                    "reason": job["fail_reason"], "retry": bool(job["retry"]),
                    "retry_after": job["retry_after"]})
                self.db.remove_hub_job(origin, job_id)
            else:
                content = self.db.hub_content(job["shortcode"])
                if content:
                    await self._deliver(http, link, job, content)
                elif self._keep_queued(link, job):
                    due = job["deadline"] - time.time() <= LEASE_SECONDS - RENEW_EVERY
                    if due or job_id in unverified:
                        await self._request(http, link, f"/jobs/{job_id}/renew")
                        self.db.update_hub_job(origin, job_id, deadline=time.time() + LEASE_SECONDS)
                        unverified.discard(job_id)
        except _Refused:  # sending it again can't help
            self.db.update_hub_job(origin, job_id, retry=0, retry_after=0,
                                   fail_reason="The hub refused the result")
        except _LeaseLost:
            # The analysis is kept, so a later attempt is instant
            logger.warning("Hub job %s: lease lost", job_id)
            self.db.remove_hub_job(origin, job_id)
            self.db.drop_orphan_hub_rows()

    async def _identify(self, link, job):
        try:
            result = await asyncio.to_thread(validate_link, job["url"])  # opens short links
        except ValueError:  # an address that can't even be parsed
            result = {"valid": False}
        if result["valid"]:
            self.db.update_hub_job(link["origin"], job["job_id"],
                                   shortcode=result["shortcode"], url=result["url"])
        else:
            self.db.update_hub_job(link["origin"], job["job_id"], retry=0, retry_after=0,
                                   fail_reason="This link can't be analysed")

    def _keep_queued(self, link, job) -> bool:
        """See that the link is in the queue. False if the job has failed instead."""
        row = self.db.get_queue_item(job["shortcode"])
        if row is None:
            self.db.add_hub_row(link["origin"], job["job_id"], job["shortcode"], job["url"])
        elif row["status"] == "retry":
            seconds = retry_seconds(row, MIN_WAIT_RETRY)
            # A hub-only row in this state was left by a stopped process. A
            # personal one stays: its retry is the owner's.
            if not self.db.fail_hub_row(job["shortcode"], wait_reason(row), seconds):
                self.db.update_hub_job(link["origin"], job["job_id"], retry=1,
                                       retry_after=seconds, fail_reason=wait_reason(row))
            return False
        return True

    async def _deliver(self, http, link, job, content):
        thumbnail = await asyncio.to_thread(
            make_thumbnail, content.pop("thumbnail"), self.static_dir)
        result = {"link_id": job["shortcode"], "url": job["url"], **content}
        # A part without a file name is a form field, and keeps the body multipart
        parts = [("result", (None, json.dumps(result)))]
        if thumbnail:
            parts.append(("thumbnail", ("thumbnail.jpg", thumbnail, "image/jpeg")))
        await self._request(http, link, f"/jobs/{job['job_id']}/result", files=parts)
        self.db.remove_hub_job(link["origin"], job["job_id"])
        logger.info("Hub job %s done", job["job_id"])


def retry_seconds(row, minimum=1) -> int:
    """How long until a queue row's retry, for the hub."""
    try:
        seconds = (datetime.fromisoformat(row["retry_after"]) - datetime.utcnow()).total_seconds()
    except (TypeError, ValueError):
        seconds = FAILURE_RETRY
    return int(max(minimum, min(round(seconds), MAX_RETRY_AFTER)))


def wait_reason(row) -> str:
    reason = row["reason"] or ""
    if "quota" in reason or "rate_limit" in reason:
        return "The server has reached a usage limit"
    return "The analysis failed"
