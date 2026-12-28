"""Sharing links into groups, undoing that, and removing or retrying posts."""

import uuid

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from .. import feed, images, links, ratelimit, serialize, validate
from ..deps import Caller, Db, Phone, PostMember, lock_group, lock_user, member_group
from ..errors import forbidden, invalid, unauthorized
from ..models import Group, Job, Post, PostSharer, Share, ShareTarget
from ..security import now

router = APIRouter()


class ShareBody(BaseModel):
    url: str = Field(max_length=20_000)
    title: str | None = Field(None, max_length=20_000)
    group_ids: list[uuid.UUID] = Field(min_length=1, max_length=2)


@router.put("/shares/{share_id}")
def share(share_id: str, body: ShareBody, request: Request, caller: Phone, db: Db):
    try:
        wanted = uuid.UUID(share_id)
    except ValueError:
        raise invalid("A share ID is a UUID") from None
    me_id = caller.user.id
    ratelimit.hit(db, request, "share", str(me_id))
    # Holding the person makes their shares and undos happen one at a time.
    if lock_user(db, me_id) is None:
        raise unauthorized()
    group_ids = list(dict.fromkeys(body.group_ids))
    row = db.get(Share, (me_id, wanted), populate_existing=True)
    if row is None:
        row = _record(db, caller, wanted, body, group_ids)
    reply = _reply(request, db, caller, row, group_ids)
    db.commit()
    return reply


def _record(db: Session, caller: Caller, share_id, body: ShareBody, group_ids) -> Share:
    """The first time a share ID arrives."""
    link = links.parse(body.url)
    title = validate.cleaned(body.title, 300)
    me_id = caller.user.id
    # Every group is locked before anything changes, in one order.
    groups = {i: member_group(db, caller, i, lock=True) for i in sorted(group_ids)}
    row = Share(user_id=me_id, share_id=share_id, url=link.url, title=title, created_at=now())
    db.add(row)
    db.flush()
    for group_id in group_ids:
        if groups[group_id] is not None:
            post = _add(db, groups[group_id], me_id, link, title)
            db.add(ShareTarget(user_id=me_id, share_id=share_id, group_id=group_id, post_id=post.id))
    db.flush()
    return row


def _add(db: Session, group: Group, user_id, link: links.Link, title: str | None) -> Post:
    """One post per link in a group; a second person joins its sharers."""
    post = db.scalar(
        select(Post)
        .where(Post.group_id == group.id, Post.link_id == link.link_id)
        .execution_options(populate_existing=True)
    )
    at = now()
    if post is None:
        post = Post(
            id=uuid.uuid4(),
            group_id=group.id,
            link_id=link.link_id,
            url=link.url,
            content_type=link.content_type,
            title=title,
            seq=feed.bump(group),
            created_at=at,
            updated_at=at,
        )
        db.add(post)
        db.flush()
        db.add(PostSharer(post_id=post.id, user_id=user_id, shared_at=at))
        db.add(Job(post_id=post.id, available_at=at))
    elif db.get(PostSharer, (post.id, user_id), populate_existing=True) is None:
        db.add(PostSharer(post_id=post.id, user_id=user_id, shared_at=at))
        post.title = post.title or title
        feed.touch(group, post)
    db.flush()
    return post


def _reply(request: Request, db: Db, caller: Caller, row: Share, group_ids) -> dict:
    """What this share led to, as far as the caller may see it now."""
    if row.undone_at is not None:
        return {"posts": [], "skipped": []}
    targets = {
        t.group_id: t
        for t in db.scalars(
            select(ShareTarget)
            .where(ShareTarget.user_id == row.user_id, ShareTarget.share_id == row.share_id)
            .execution_options(populate_existing=True)
        )
    }
    posts, skipped = [], []
    for group_id in group_ids:
        target = targets.get(group_id)
        if target is None or member_group(db, caller, group_id) is None:
            skipped.append(str(group_id))
        elif target.post_id is not None:
            post = db.get(Post, target.post_id, populate_existing=True)
            if post is not None:
                posts.append(post)
    return {
        "posts": serialize.posts(db, request.app.state.settings, posts),
        "skipped": skipped,
    }


@router.delete("/shares/{share_id}", status_code=204)
def undo(share_id: str, request: Request, caller: Phone, db: Db):
    done = Response(status_code=204)
    try:
        wanted = uuid.UUID(share_id)
    except ValueError:
        return done
    me_id = caller.user.id
    ratelimit.hit(db, request, "share", str(me_id))
    if lock_user(db, me_id) is None:
        raise unauthorized()
    row = db.get(Share, (me_id, wanted), populate_existing=True)
    if row is None:
        # The undo arrived first: remember it, and the share will do nothing.
        at = now()
        db.add(Share(user_id=me_id, share_id=wanted, created_at=at, undone_at=at))
        db.commit()
        return done
    if row.undone_at is not None:
        return done

    mine = (ShareTarget.user_id == me_id, ShareTarget.share_id == wanted)
    files = []
    for group_id in sorted(db.scalars(select(ShareTarget.group_id).where(*mine))):
        group = lock_group(db, group_id)
        # Read after the lock: the post may have been merged or removed.
        post_id = db.scalar(
            select(ShareTarget.post_id).where(*mine, ShareTarget.group_id == group_id)
        )
        if group is None or post_id is None:
            continue
        other = db.scalar(
            select(ShareTarget.share_id)
            .where(
                ShareTarget.user_id == me_id,
                ShareTarget.share_id != wanted,
                ShareTarget.post_id == post_id,
            )
            .limit(1)
        )
        if other is None:  # another share of theirs may still hold the post
            post = db.get(Post, post_id, populate_existing=True)
            files.append(feed.remove_sharer(db, group, post, me_id))
    db.execute(delete(ShareTarget).where(*mine))
    row.undone_at, row.url, row.title = now(), None, None
    db.commit()
    images.remove(request.app.state.settings.image_dir, *files)
    return done


@router.delete("/posts/{post_id}", status_code=204)
def remove_post(request: Request, access: PostMember, db: Db):
    """The owner removes the post; a sharer removes their own share."""
    post = access.lock_post()
    me_id = access.caller.user.id
    if access.is_owner:
        file = feed.delete_post(db, access.group, post)
    elif db.get(PostSharer, (post.id, me_id), populate_existing=True) is not None:
        db.execute(
            update(ShareTarget)
            .where(ShareTarget.user_id == me_id, ShareTarget.post_id == post.id)
            .values(post_id=None)
        )
        file = feed.remove_sharer(db, access.group, post, me_id)
    else:
        raise forbidden("Only the owner or someone who shared it can remove this")
    db.commit()
    images.remove(request.app.state.settings.image_dir, file)
    return Response(status_code=204)


@router.post("/posts/{post_id}/retry")
def retry(request: Request, access: PostMember, db: Db):
    ratelimit.hit(db, request, "post_retry", str(access.caller.user.id))
    feed.sweep(db, Post.id == access.post_id)  # its last lease may just have run out
    post = access.lock_post()
    if post.status != "failed":
        raise forbidden("Only a failed post can be tried again")
    post.status = "waiting"
    db.add(Job(post_id=post.id, available_at=now()))
    feed.touch(access.group, post)
    db.flush()
    reply = serialize.posts(db, request.app.state.settings, [post])[0]
    db.commit()
    return reply
