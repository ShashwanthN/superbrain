"""Finding public profiles, and blocking."""

from fastapi import APIRouter, Request, Response
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert

from .. import membership, ratelimit, serialize, validate
from ..deps import Db, Phone, lock_user
from ..errors import invalid, not_found, unauthorized
from ..models import Block, JoinRequest, User
from ..security import now

router = APIRouter()


@router.get("/people")
def search(request: Request, caller: Phone, db: Db, handle: str = ""):
    prefix = handle.lower()
    if not validate.HANDLE.fullmatch(prefix):
        raise invalid("Search with 3 to 20 letters of a handle")
    ratelimit.hit(db, request, "people", str(caller.user.id))
    me_id = caller.user.id
    rows = db.scalars(
        select(User)
        .where(
            User.is_public,
            User.handle.startswith(prefix, autoescape=True),
            User.id != me_id,
            User.id.not_in(select(Block.blocked_id).where(Block.blocker_id == me_id)),
            User.id.not_in(select(Block.blocker_id).where(Block.blocked_id == me_id)),
        )
        .order_by(User.handle)
        .limit(20)
    )
    settings = request.app.state.settings
    return {"people": [serialize.person(settings, user) for user in rows]}


@router.get("/blocks")
def blocks(caller: Phone, db: Db):
    rows = db.scalars(
        select(Block).where(Block.blocker_id == caller.user.id).order_by(Block.created_at)
    )
    return {"people": [serialize.blocked(block) for block in rows]}


@router.put("/blocks/{user_id}", status_code=204)
def block(user_id: str, caller: Phone, db: Db):
    me_id, other = caller.user.id, validate.path_id(user_id)
    if other == me_id:
        raise invalid("You can't block yourself")
    # Both rows, in one order, so a request can't slip in while we block.
    found = {i: lock_user(db, i) for i in sorted((me_id, other))}
    if found[me_id] is None:
        raise unauthorized()
    them = found[other]
    # Otherwise a block would tell who is behind an ID.
    if them is None or not membership.can_see(db, me_id, them):
        raise not_found()
    db.execute(
        insert(Block)
        .values(
            blocker_id=me_id,
            blocked_id=other,
            created_at=now(),
            name=them.name,
            handle=them.handle,
        )
        .on_conflict_do_nothing()
    )
    membership.close_requests(
        db,
        "cancelled",
        ((JoinRequest.from_id == me_id) & (JoinRequest.to_id == other))
        | ((JoinRequest.from_id == other) & (JoinRequest.to_id == me_id)),
    )
    db.commit()
    return Response(status_code=204)


@router.delete("/blocks/{user_id}", status_code=204)
def unblock(user_id: str, caller: Phone, db: Db):
    db.execute(
        delete(Block).where(
            Block.blocker_id == caller.user.id, Block.blocked_id == validate.path_id(user_id)
        )
    )
    db.commit()
    return Response(status_code=204)
