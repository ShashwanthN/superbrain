"""What is new in your groups since the phone last asked."""

import uuid

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from .. import feed, ratelimit, serialize
from ..deps import Db, Phone
from ..models import Block, DeletedPost, Group, JoinRequest, Membership, Post
from ..security import now

router = APIRouter()

PAGE = 200


class ChangesBody(BaseModel):
    cursors: dict[str, int] = Field(default_factory=dict)


@router.post("/changes")
def changes(body: ChangesBody, request: Request, caller: Phone, db: Db):
    me_id = caller.user.id
    ratelimit.hit(db, request, "changes", str(caller.device.id))
    feed.sweep(db, Post.group_id.in_(select(Membership.group_id).where(Membership.user_id == me_id)))
    # One snapshot for counters, posts and markers, so the cursors match the posts.
    db.connection(execution_options={"isolation_level": "REPEATABLE READ"})

    groups = db.scalars(
        select(Group)
        .join(Membership, Membership.group_id == Group.id)
        .where(Membership.user_id == me_id)
        .order_by(Membership.joined_at, Group.id)
        .execution_options(populate_existing=True)
    ).all()
    sent = _cursors(body.cursors)
    cursors, reset, posts, deleted = {}, [], [], []
    room, more = PAGE, False
    for group in groups:
        cursor = sent.get(group.id, 0)
        # Ahead of the hub (a restored database, say): start this group again.
        if not 0 <= cursor <= group.change_seq:
            cursor = 0
            reset.append(str(group.id))
        cursors[str(group.id)] = cursor
        if cursor == group.change_seq:
            continue
        if not room:
            more = True
            continue
        found = _after(db, Post, group.id, cursor, room + 1)
        # A phone starting from nothing has nothing to delete.
        if cursor:
            found += _after(db, DeletedPost, group.id, cursor, room + 1)
        found.sort(key=lambda row: row.seq)
        if len(found) > room:
            found, more = found[:room], True
            cursors[str(group.id)] = found[-1].seq
        else:
            cursors[str(group.id)] = group.change_seq
        room -= len(found)
        for row in found:
            if isinstance(row, Post):
                posts.append(row)
            else:
                deleted.append({"group_id": str(group.id), "post_id": str(row.post_id)})

    settings = request.app.state.settings
    return {
        "groups": serialize.groups(db, settings, groups, me_id),
        "reset": reset,
        "posts": serialize.posts(db, settings, posts),
        "deleted": deleted,
        "cursors": cursors,
        "more": more,
        "incoming_requests": _incoming(db, me_id),
    }


def _cursors(sent: dict[str, int]) -> dict[uuid.UUID, int]:
    found = {}
    for key, value in sent.items():
        try:
            found[uuid.UUID(key)] = value
        except ValueError:
            continue
    return found


def _after(db: Db, table, group_id, cursor: int, limit: int) -> list:
    return list(
        db.scalars(
            select(table)
            .where(table.group_id == group_id, table.seq > cursor)
            .order_by(table.seq)
            .limit(limit)
            .execution_options(populate_existing=True)
        )
    )


def _incoming(db: Db, me_id) -> int:
    """As many as GET /requests would list."""
    return db.scalar(
        select(func.count())
        .select_from(JoinRequest)
        .where(
            JoinRequest.to_id == me_id,
            JoinRequest.status == "open",
            JoinRequest.expires_at > now(),
            JoinRequest.from_id.not_in(select(Block.blocked_id).where(Block.blocker_id == me_id)),
            JoinRequest.from_id.not_in(select(Block.blocker_id).where(Block.blocked_id == me_id)),
        )
    )
