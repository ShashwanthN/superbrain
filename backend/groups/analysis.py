"""
Who writes a summary (docs/GROUPS_PROTOCOL.md, 6), through the ordinary queue.

A waiting post becomes a job in the library database (group_jobs). The link is
queued as a group-only row unless the library already has a text that may be
shared; api.py analyses it, and the result leaves here as a signed `summary`.
Runs in the leader process only.
"""

import hashlib
import json
import logging
import time
from datetime import datetime

from core.link_checker import open_link
from core.thumbnails import make_thumbnail
from groups import images, links, records

logger = logging.getLogger(__name__)

# Seconds. Tests shorten them.
AFTER = 120           # before taking a link nobody of ours shared
STEP = 180            # more, for each host before us
WORKING_TTL = 120
FAILURE_RETRY = 60 * 60
MIN_WAIT_RETRY = 5 * 60     # the local queue looks at retries every 150 s
OPEN_RETRY = 60             # after a short link could not be opened
MAX_RETRY_AFTER = 86400
PRIVATE_RETRY = 86400


def rank(link, servers, me) -> int:
    """How many hosts come before us for this link."""
    order = sorted(servers, key=lambda s: hashlib.sha256((link + s).encode()).digest())
    return order.index(me)


def retry_seconds(row, minimum=1) -> int:
    """How long until a queue row's retry."""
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


class Analyser:
    def __init__(self, hosting, static_dir):
        self.hosting = hosting
        self.store, self.config = hosting.store, hosting.config
        self.static_dir = static_dir
        self._db = None
        self._offered = set()  # (group, link) sent by _send_finished

    @property
    def db(self):
        """
        One connection for all steps: each step runs in a new thread, which
        would open its own. Two steps never run at the same time.
        """
        if self._db is None or not self._db.is_connected():
            self._db = self.hosting.library
        return self._db

    def step(self):
        if not self.store.groups() and not self.db.group_jobs():
            return
        for job in self.db.group_jobs():
            self._advance(job)
        self.db.mark_anonymous_group_rows()
        self.db.drop_orphan_group_rows()
        self._send_finished()
        self._take_new()

    def _persons(self, m) -> set:
        """Whose server this is, in this group."""
        return {h["person"] for h in m.hosts if h["id"] == self.config.id}

    def _own(self, m, post) -> bool:
        return bool(self._persons(m) & {s["person"] for s in post["shares"]})

    def _advance(self, job):
        gid, link = job["gid"], job["link_id"]
        m = self.store.membership(gid)
        post = self.store.post(gid, link) if m and not m.deleted else None
        if not post or post["status"] != "waiting":
            self.db.remove_group_job(gid, link)
            return
        own = self._own(m, post)
        if own != bool(job["own"]):
            self.db.update_group_job(gid, link, own=int(own))
        if job["fail_reason"] is not None:
            if job["transient"]:  # a usage limit: another host may manage
                self._skip(gid, link, job["retry_after"] or FAILURE_RETRY)
            else:
                self._write(gid, "failed", {"link_id": link, "reason": job["fail_reason"]})
            self.db.remove_group_job(gid, link)
        elif job["shortcode"] is None:
            self._identify(job, post)
        else:
            self._finish(job, own)

    def _identify(self, job, post):
        try:
            result = open_link(self.db, post["url"])
        except ValueError:
            result = {"valid": False}
        if result["valid"]:
            self.db.update_group_job(job["gid"], job["link_id"],
                                     shortcode=result["shortcode"], url=result["url"])
        elif result.get("retry"):
            logger.info("Can't open %s for a group now: %s", post["url"], result["error"])
            self._skip(job["gid"], job["link_id"], OPEN_RETRY)
            self.db.remove_group_job(job["gid"], job["link_id"])
        else:
            self.db.update_group_job(job["gid"], job["link_id"], fail_reason="This link can't be analysed")

    def _finish(self, job, own):
        gid, link, shortcode = job["gid"], job["link_id"], job["shortcode"]
        content = self.db.group_content(shortcode)
        if content:
            if own or not content["private"]:
                self._deliver(gid, link, content)
            else:
                # Made with the owner's login: not for a link only others shared
                self._skip(gid, link, PRIVATE_RETRY)
            self.db.remove_group_job(gid, link)
            return
        row = self.db.get_queue_item(shortcode)
        if row is None:
            self.db.add_group_row(gid, link, shortcode, job["url"])
        elif row["status"] == "retry":
            seconds, reason = retry_seconds(row, MIN_WAIT_RETRY), wait_reason(row)
            # A group-only row in this state was left by a stopped process. A
            # personal one stays: its retry is the owner's.
            if not self.db.fail_group_row(shortcode, reason, seconds, transient="limit" in reason):
                self.db.update_group_job(gid, link, fail_reason=reason, retry_after=seconds,
                                         transient=int("limit" in reason))

    def _skip(self, gid, link, seconds):
        with self.store.write() as db:
            db.execute("INSERT OR REPLACE INTO skips VALUES (?, ?, ?)", (gid, link, time.time() + seconds))

    def _skipped(self, gid) -> set:
        with self.store.write() as db:
            db.execute("DELETE FROM skips WHERE until < ?", (time.time(),))
        return {r["link"] for r in self.store.db.execute("SELECT link FROM skips WHERE gid = ?", (gid,))}

    def _write(self, gid, kind, d):
        wire = records.sign(self.config.key, gid, kind, records.now_ms(), d)
        self.store.add([records.parse(wire)])
        post = self.store.post(gid, d["link_id"])
        if post and post["status"] == "waiting":  # not taken: don't write it again and again
            self._skip(gid, d["link_id"], FAILURE_RETRY)

    def _deliver(self, gid, link, content):
        thumbnail = None
        picture = make_thumbnail(content["thumbnail"], self.static_dir)
        if picture:
            try:
                data = images.encode(picture)
                thumbnail = images.blob_hash(data)
                self.store.put_blob(thumbnail, data)
            except (records.Invalid, images.Busy):
                thumbnail = None
        d = {"link_id": link, "title": content["title"][:300] or None,
             "summary": content["summary"][:20000] or None,
             "tags": [t[:60] for t in content["tags"][:30]],
             "category": content["category"][:60] or None, "thumbnail": thumbnail}
        for name in ("title", "summary", "category"):
            if d[name]:
                d[name] = d[name].encode("utf-8", "replace").decode()
        d["tags"] = [t.encode("utf-8", "replace").decode() for t in d["tags"]]
        # A record is 32 KB at most, which some 20,000 characters don't fit
        while d["summary"] and len(json.dumps(d, ensure_ascii=False).encode()) > records.MAX_PAYLOAD - 1024:
            d["summary"] = d["summary"][:len(d["summary"]) * 9 // 10] or None
        self._write(gid, "summary", d)
        logger.info("Sent a summary of %s to a group", link)

    def _send_finished(self):
        """
        Send what the library has by now for posts that failed or were put off:
        the owner's own save of the link is tried again, and may work later.
        """
        taken = {(j["gid"], j["link_id"]) for j in self.db.group_jobs()} | self._offered
        for gid in self.store.groups():
            m = self.store.membership(gid)
            if not m or m.deleted or not self._persons(m) or not self.hosting.ready(gid):
                continue
            for post in (p for status in ("failed", "waiting") for p, _, _ in self.store.posts(gid, status=status)):
                link = post["link_id"]
                if (gid, link) in taken:
                    continue
                shortcode = self._known_shortcode(post["url"])
                content = shortcode and self.db.group_content(shortcode)
                if content and (self._own(m, post) or not content["private"]):
                    self._offered.add((gid, link))
                    self._deliver(gid, link, content)

    def _known_shortcode(self, url):
        """The library's ID for a link, or None if that takes the network."""
        url = self.db.opened_share(url) or url
        try:
            return None if links.is_short(url) else links.parse(url).link_id
        except ValueError:
            return None

    def _take_new(self):
        jobs = self.db.group_jobs()
        taken = {(j["gid"], j["link_id"]) for j in jobs}
        others = []
        for gid in self.store.groups():
            m = self.store.membership(gid)
            if not m or m.deleted or not self._persons(m) or not self.hosting.ready(gid):
                continue
            busy = self.store.heard_working(gid, WORKING_TTL) | self._skipped(gid)
            for post, _, since in self.store.posts(gid, status="waiting"):
                link = post["link_id"]
                if (gid, link) in taken or link in busy:
                    continue
                if self._own(m, post):
                    self.db.add_group_job(gid, link, post["url"], own=True)
                else:
                    others.append((since or 0, gid, link, post["url"], {h["id"] for h in m.hosts}))

        # One link for others at a time, and only with nothing else to do
        if any(not j["own"] for j in jobs) or not self.db.queue_is_idle():
            return
        since_day = time.time() - 86400
        used = self.store.db.execute("SELECT COUNT(*) FROM runs WHERE at > ?", (since_day,)).fetchone()[0]
        if used >= self.config.daily_limit:
            return
        for since, gid, link, url, servers in sorted(others):
            if time.time() - since >= AFTER + STEP * rank(link, servers, self.config.id):
                with self.store.write() as db:
                    db.execute("DELETE FROM runs WHERE at <= ?", (since_day,))
                    db.execute("INSERT INTO runs VALUES (?, ?, ?)", (gid, link, time.time()))
                self.db.add_group_job(gid, link, url, own=False)
                return
