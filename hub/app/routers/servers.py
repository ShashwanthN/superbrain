"""Linked SuperBrain servers, and the jobs they take.

A server only ever sees jobs for posts its owner shared into a group they're still in.
"""

import asyncio
import uuid
from collections import Counter
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import Engine, delete, func, select, update
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .. import feed, images, links, membership, ratelimit, security, serialize, validate
from ..deps import Db, Phone, ServerKey, lock_group, lock_user
from ..errors import ApiError, invalid, not_found, unauthorized
from ..models import Device, Group, Job, Membership, Post, PostSharer, Server, ShareTarget

router = APIRouter()

MAX_SERVERS = 10
THUMBNAIL_SIDE = 720
POLL = 1.0  # seconds between looks for work while a server waits
MAX_RETRY_AFTER = 86400
MAX_CLAIMS = 2  # open at once per server: a new connection beside one that hung

_claims: Counter = Counter()  # by server, in this process


class ServerBody(BaseModel):
    name: str = Field(max_length=300)


class ClaimBody(BaseModel):
    wait: float = Field(0, ge=0, le=25)


class FailBody(BaseModel):
    reason: str
    retry: bool
    retry_after: int = Field(0, ge=0)


class Result(BaseModel):
    """Over-long text and extra tags are cut off rather than refused."""

    link_id: str = Field(max_length=80)
    url: str | None = Field(None, max_length=20_000)  # needed if link_id is new
    title: str | None = None
    summary: str | None = None
    tags: list[str] | None = None
    category: str | None = None
    content_type: Literal["instagram", "youtube", "webpage"]  # the link_id decides


# --- servers, for their owner's phone ---


@router.post("/servers", status_code=201)
def create(body: ServerBody, request: Request, caller: Phone, db: Db):
    name = validate.line(body.name, 50, "Name")
    me_id = caller.user.id
    ratelimit.hit(db, request, "server_create", str(me_id))
    gone = lock_user(db, me_id) is None
    if gone or db.get(Device, caller.device.id, populate_existing=True) is None:
        raise unauthorized()
    if db.scalar(select(func.count()).where(Server.user_id == me_id)) >= MAX_SERVERS:
        raise ApiError(409, "too_many_servers", f"You can link {MAX_SERVERS} servers at most")
    key = security.new_server_key()
    server = Server(
        user_id=me_id,
        device_id=caller.device.id,
        name=name,
        key_hash=security.token_hash(key),
        created_at=security.now(),
    )
    db.add(server)
    db.commit()
    return {"id": str(server.id), "name": name, "key": key}


@router.get("/servers")
def mine(caller: Phone, db: Db):
    rows = db.scalars(
        select(Server).where(Server.user_id == caller.user.id).order_by(Server.created_at)
    )
    return {
        "servers": [
            {
                "id": str(s.id),
                "name": s.name,
                "last_seen": serialize.time(s.last_seen) if s.last_seen else None,
            }
            for s in rows
        ]
    }


@router.delete("/servers/{server_id}", status_code=204)
def remove(server_id: str, caller: Phone, db: Db):
    gone = db.scalar(
        delete(Server)
        .where(Server.id == validate.path_id(server_id), Server.user_id == caller.user.id)
        .returning(Server.id)
    )
    if gone is None:
        raise not_found()
    db.commit()  # its jobs are free again
    return Response(status_code=204)


# --- jobs, for the server ---


def claiming(request: Request, server: ServerKey, db: Db) -> Server:
    ratelimit.hit(db, request, "job_claim", str(server.id))
    return server


def working(request: Request, server: ServerKey, db: Db) -> Server:
    ratelimit.hit(db, request, "job_call", str(server.id))
    return server


@router.post("/jobs/claim")
async def claim(body: ClaimBody, request: Request, server: Server = Depends(claiming)):
    """Long poll. While waiting it holds no database connection and no thread."""
    if _claims[server.id] >= MAX_CLAIMS:
        raise ApiError(
            429, "slow_down", "This server is already waiting", headers={"Retry-After": "5"}
        )
    _claims[server.id] += 1
    try:
        return await _wait_for_job(body, request, server)
    finally:
        _claims[server.id] -= 1
        if not _claims[server.id]:
            del _claims[server.id]


async def _wait_for_job(body: ClaimBody, request: Request, server: Server):
    engine = request.app.state.engine
    clock = asyncio.get_running_loop().time
    deadline = clock() + body.wait
    first = True
    # A server that hung up must not be given work.
    while not await request.is_disconnected():
        job = await run_in_threadpool(_claim, engine, server.id, server.user_id, first)
        if job is not None:
            return job
        left = deadline - clock()
        if left <= 0:
            break
        first = False
        await asyncio.sleep(min(POLL, left))
    return Response(status_code=204)


def _claim(engine: Engine, server_id, user_id, sweep: bool) -> dict | None:
    """Take the oldest free job, if there is one. SKIP LOCKED keeps claims apart."""
    with Session(engine, expire_on_commit=False) as db:
        if sweep:
            theirs = select(PostSharer.post_id).where(PostSharer.user_id == user_id)
            feed.sweep(db, Post.id.in_(theirs))
        # Gone if unlinked while waiting. The lock holds off an unlink until commit.
        held = {"read": True, "key_share": True}
        if db.get(Server, server_id, with_for_update=held) is None:
            raise unauthorized()
        at = security.now()
        row = db.execute(
            select(Job, Post.url, Post.link_id)
            .join(Post, Post.id == Job.post_id)
            .join(PostSharer, (PostSharer.post_id == Post.id) & (PostSharer.user_id == user_id))
            .join(
                Membership,
                (Membership.group_id == Post.group_id) & (Membership.user_id == user_id),
            )
            .where(feed.free(at), Job.attempts < feed.MAX_ATTEMPTS, Job.available_at <= at)
            .order_by(Job.available_at, Job.id)
            .limit(1)
            .with_for_update(of=Job, skip_locked=True)
        ).first()
        if row is None:
            return None
        job, url, link_id = row
        job.server_id = server_id
        job.lease_until = at + feed.LEASE
        job.attempts += 1
        db.commit()
        return {
            "id": str(job.id),
            "url": url,
            "link_id": link_id,
            "attempt": job.attempts,
            "lease_until": serialize.time(job.lease_until),
        }


def _lost() -> ApiError:
    return ApiError(409, "lease_lost", "This job is no longer yours")


def _leased(db: Session, server: Server, job_id: str) -> tuple[Group, Post, Job]:
    """The job, if this server still holds it; its group and row are then locked."""
    try:
        wanted = uuid.UUID(job_id)
    except ValueError:
        raise _lost() from None
    group_id = db.scalar(
        select(Post.group_id)
        .join(Job, Job.post_id == Post.id)
        .where(Job.id == wanted, Job.server_id == server.id)
    )
    group = lock_group(db, group_id) if group_id else None
    if group is None:
        raise _lost()
    row = db.execute(
        select(Job, Post)
        .join(Post, Post.id == Job.post_id)
        .where(Job.id == wanted)
        .with_for_update(of=Job)
        .execution_options(populate_existing=True)
    ).first()
    if row is None:
        raise _lost()
    job, post = row
    if (
        job.server_id != server.id
        or job.lease_until <= security.now()
        or not membership.is_member(db, group.id, server.user_id)
        or db.get(PostSharer, (post.id, server.user_id), populate_existing=True) is None
    ):
        raise _lost()
    return group, post, job


@router.post("/jobs/{job_id}/renew")
def renew(job_id: str, db: Db, server: Server = Depends(working)):
    _, _, job = _leased(db, server, job_id)
    job.lease_until = security.now() + feed.LEASE
    db.commit()
    return {"lease_until": serialize.time(job.lease_until)}


@router.post("/jobs/{job_id}/fail", status_code=204)
def fail(job_id: str, body: FailBody, db: Db, server: Server = Depends(working)):
    group, post, job = _leased(db, server, job_id)
    if body.retry and job.attempts < feed.MAX_ATTEMPTS:
        wait = min(body.retry_after, MAX_RETRY_AFTER)
        job.server_id = job.lease_until = None
        job.available_at = security.now() + timedelta(seconds=wait)
    else:
        feed.fail_post(db, group, post, job)
    db.commit()
    return Response(status_code=204)


def holding(job_id: str, db: Db, server: Server = Depends(working)) -> Server:
    """A first look, before megabytes are read and decoded. _leased decides."""
    try:
        wanted = uuid.UUID(job_id)
    except ValueError:
        raise _lost() from None
    held = db.scalar(
        select(Job.id).where(
            Job.id == wanted, Job.server_id == server.id, Job.lease_until > security.now()
        )
    )
    db.commit()  # gives the connection back while the body arrives
    if held is None:
        raise _lost()
    return server


# The form is read only after the server has been checked.
async def result_form(request: Request, server: Server = Depends(holding)):
    async with request.form(max_files=1, max_fields=5) as form:
        text = form.get("result")
        if not isinstance(text, str):
            raise invalid("Send the result as a multipart field called result")
        upload = form.get("thumbnail")
        if isinstance(upload, str):
            raise invalid("The thumbnail has to be a file")
        data = None if upload is None else await upload.read(images.MAX_BYTES + 1)
    return server, text, data


def _parse(text: str) -> Result:
    try:
        result = Result.model_validate_json(text)
    except ValidationError as error:
        field = ".".join(str(part) for part in error.errors()[0]["loc"])
        raise invalid(f"Invalid result: {field}" if field else "Invalid result") from None
    if links.kind(result.link_id) is None:
        raise invalid("Invalid result: link_id")
    result.title = validate.cleaned(result.title, 300)
    result.summary = validate.cleaned(result.summary, 20_000, lines=True)
    result.category = validate.cleaned(result.category, 60)
    tags = (validate.cleaned(tag, 60) for tag in result.tags or [])
    result.tags = list(dict.fromkeys(tag for tag in tags if tag))[:30]
    return result


@router.post("/jobs/{job_id}/result", status_code=204)
def post_result(job_id: str, request: Request, db: Db, form=Depends(result_form)):
    server, text, data = form
    result = _parse(text)
    directory = request.app.state.settings.image_dir
    # Decoded before any lock; on disk before the database points to it.
    new = None if data is None else images.save(directory, data, THUMBNAIL_SIDE)
    try:
        unused = _apply(db, server, job_id, result, new)
        db.commit()
    except Exception:
        images.remove(directory, new)
        raise
    images.remove(directory, *unused)
    return Response(status_code=204)


def _apply(db: Session, server: Server, job_id: str, result: Result, new: str | None) -> set:
    """Put the result on its post. Returns the image files no post uses afterwards."""
    group, post, job = _leased(db, server, job_id)
    link = other = None
    if result.link_id != post.link_id:
        # Only a short link can turn out to be something else.
        if not links.is_short(post.url):
            raise invalid("Invalid result: link_id differs from the job's")
        # Worked out here, so a server can't pass its page off as another one.
        link = links.parse(result.url or "")
        if link.link_id != result.link_id:
            raise invalid("Invalid result: link_id doesn't belong to url")
        # Where it leads is only this server's word. That is enough for what its owner
        # shared, but must not put another address under someone else's name.
        if _shared_by_others(db, post, server):
            link = None
        else:
            other = db.scalar(
                select(Post)
                .where(Post.group_id == group.id, Post.link_id == result.link_id)
                .execution_options(populate_existing=True)
            )

    files = {new}
    if other is None:
        target = post
        if link is not None:
            post.link_id, post.content_type = link.link_id, link.content_type
            post.url = links.canonical_url(link.link_id) or link.url
    else:
        target = other
        files.add(post.thumbnail)
        _merge(db, group, post, into=target)
    files.add(target.thumbnail)

    if target.status == "ready":  # the post that was merged into keeps its own result
        target.thumbnail = target.thumbnail or new or (post.thumbnail if other else None)
    else:
        db.execute(delete(Job).where(Job.post_id == target.id))
        target.status = "ready"
        target.title = result.title or target.title or (post.title if other else None)
        target.summary = result.summary
        target.tags = result.tags
        target.category = result.category
        target.analysed_by = server.name
        target.thumbnail = new or target.thumbnail or (post.thumbnail if other else None)
    feed.touch(group, target)
    return files - {target.thumbnail, None}


def _shared_by_others(db: Session, post: Post, server: Server) -> bool:
    others = select(PostSharer.user_id).where(
        PostSharer.post_id == post.id, PostSharer.user_id != server.user_id
    )
    return db.scalar(others.limit(1)) is not None


def _merge(db: Session, group: Group, source: Post, into: Post) -> None:
    """Move everyone who shared `source` to `into`, then delete `source`."""
    theirs = {
        s.user_id: s
        for s in db.scalars(select(PostSharer).where(PostSharer.post_id == into.id))
    }
    for sharer in db.scalars(select(PostSharer).where(PostSharer.post_id == source.id)).all():
        kept = theirs.get(sharer.user_id)
        if kept is None:
            # An update, not a new row: it takes no lock on the person.
            sharer.post_id = into.id
        else:
            kept.shared_at = min(kept.shared_at, sharer.shared_at)
    db.flush()
    db.execute(update(ShareTarget).where(ShareTarget.post_id == source.id).values(post_id=into.id))
    into.created_at = min(into.created_at, source.created_at)
    feed.delete_post(db, group, source)
