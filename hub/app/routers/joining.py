"""Getting people into a group: requests and invite links."""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import membership, ratelimit, serialize, validate
from ..deps import Db, Member, Phone, lock_group, lock_user
from ..errors import ApiError, forbidden, not_found, unauthorized
from ..models import Block, Group, Invite, JoinRequest, Membership, User
from ..security import new_invite_code, now, token_hash

router = APIRouter()

REQUEST_LIFE = timedelta(days=14)
INVITE_LIFE = timedelta(days=7)


class RequestBody(BaseModel):
    user_id: uuid.UUID


# --- requests ---


@router.post("/groups/{group_id}/requests", status_code=201)
def ask(body: RequestBody, request: Request, response: Response, access: Member, db: Db):
    me_id = access.caller.user.id
    ratelimit.hit(db, request, "request_create", str(me_id))
    # Both people, in one order, before the group.
    people = {i: lock_user(db, i) for i in sorted({me_id, body.user_id})}
    if people[me_id] is None:
        raise unauthorized()
    target = people[body.user_id]
    if target is None:
        raise not_found()
    group = access.lock()
    if membership.is_member(db, group.id, target.id):
        raise ApiError(409, "already_member", "They are already in this group")
    if not target.is_public or membership.blocked_either_way(db, me_id, target.id):
        raise not_found()
    removed = membership.was_removed(db, group.id, target.id)
    if removed and not access.is_owner:
        raise forbidden("Only the owner can ask this person back")

    at = now()
    membership.close_requests(db, "expired", JoinRequest.expires_at <= at, JoinRequest.to_id == target.id)
    open_one = db.scalar(
        select(JoinRequest).where(
            JoinRequest.group_id == group.id,
            JoinRequest.to_id == target.id,
            JoinRequest.status == "open",
        )
    )
    if open_one is not None and removed and open_one.from_id != group.owner_id:
        # A former owner's request no longer lets a removed person in.
        open_one.status = "cancelled"
        db.flush()
        open_one = None
    if open_one is None:
        row = JoinRequest(
            group_id=group.id,
            from_id=me_id,
            to_id=target.id,
            created_at=at,
            expires_at=at + REQUEST_LIFE,
        )
        db.add(row)
    else:
        row = open_one
        response.status_code = 200
    db.commit()
    return serialize.requests(db, request.app.state.settings, [row])[0]


@router.get("/requests")
def open_requests(request: Request, caller: Phone, db: Db):
    me_id = caller.user.id
    rows = db.scalars(
        select(JoinRequest)
        .where(
            (JoinRequest.from_id == me_id) | (JoinRequest.to_id == me_id),
            JoinRequest.status == "open",
            JoinRequest.expires_at > now(),
        )
        .order_by(JoinRequest.created_at)
    ).all()
    hidden = set(db.scalars(select(Block.blocked_id).where(Block.blocker_id == me_id)))
    hidden |= set(db.scalars(select(Block.blocker_id).where(Block.blocked_id == me_id)))
    rows = [r for r in rows if r.from_id not in hidden and r.to_id not in hidden]
    shaped = serialize.requests(db, request.app.state.settings, rows)
    return {
        "incoming": [s for r, s in zip(rows, shaped, strict=True) if r.to_id == me_id],
        "sent": [s for r, s in zip(rows, shaped, strict=True) if r.from_id == me_id],
    }


def _open_request(db: Session, request_id: str, me_id: uuid.UUID, as_field: str) -> JoinRequest:
    """An open request that the caller may answer as `as_field`, locked."""
    row = db.scalar(
        select(JoinRequest)
        .where(JoinRequest.id == validate.path_id(request_id))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if (
        row is None
        or me_id not in (row.from_id, row.to_id)
        or row.status != "open"
        or row.expires_at <= now()
    ):
        raise not_found()
    if getattr(row, as_field) != me_id:
        raise forbidden()
    return row


@router.post("/requests/{request_id}/accept")
def accept(request_id: str, request: Request, caller: Phone, db: Db):
    me_id = caller.user.id
    # Which group it is, read without a lock: person, group, then the request.
    group_id = db.scalar(
        select(JoinRequest.group_id).where(
            JoinRequest.id == validate.path_id(request_id),
            (JoinRequest.from_id == me_id) | (JoinRequest.to_id == me_id),
        )
    )
    if group_id is None:
        raise not_found()
    if lock_user(db, me_id) is None:
        raise unauthorized()
    group = lock_group(db, group_id)
    if group is None:
        raise not_found()
    row = _open_request(db, request_id, me_id, "to_id")
    if membership.blocked_either_way(db, row.from_id, me_id):
        raise not_found()
    if membership.was_removed(db, group.id, me_id) and row.from_id != group.owner_id:
        raise not_found()
    if membership.is_member(db, group.id, me_id):
        row.status = "accepted"
    else:
        membership.add_member(db, group, me_id)
    db.commit()
    return serialize.group(db, request.app.state.settings, group, me_id)


def _end(db: Session, request_id: str, me_id: uuid.UUID, as_field: str, status: str) -> Response:
    _open_request(db, request_id, me_id, as_field).status = status
    db.commit()
    return Response(status_code=204)


@router.post("/requests/{request_id}/decline", status_code=204)
def decline(request_id: str, caller: Phone, db: Db):
    return _end(db, request_id, caller.user.id, "to_id", "declined")


@router.delete("/requests/{request_id}", status_code=204)
def cancel(request_id: str, caller: Phone, db: Db):
    return _end(db, request_id, caller.user.id, "from_id", "cancelled")


# --- invite links ---


@router.post("/groups/{group_id}/invites", status_code=201)
def create_invite(request: Request, access: Member, db: Db):
    me_id = access.caller.user.id
    ratelimit.hit(db, request, "invite_create", str(me_id))
    if lock_user(db, me_id) is None:
        raise unauthorized()
    group = access.lock()
    code = new_invite_code()
    at = now()
    invite = Invite(
        code_hash=token_hash(code),
        group_id=group.id,
        creator_id=me_id,
        created_at=at,
        expires_at=at + INVITE_LIFE,
    )
    db.add(invite)
    db.commit()
    return {
        "id": str(invite.id),
        "code": code,
        "url": f"{request.app.state.settings.public_url}/i/{code}",
        "expires_at": serialize.time(invite.expires_at),
    }


@router.get("/groups/{group_id}/invites")
def list_invites(request: Request, access: Member, db: Db):
    query = select(Invite).where(Invite.group_id == access.group.id, Invite.expires_at > now())
    if not access.is_owner:
        query = query.where(Invite.creator_id == access.caller.user.id)
    rows = db.scalars(query.order_by(Invite.created_at)).all()
    creators = serialize.users_by_id(db, [i.creator_id for i in rows])
    settings = request.app.state.settings
    return {
        "invites": [
            {
                "id": str(i.id),
                "created_by": serialize.person(settings, creators[i.creator_id]),
                "expires_at": serialize.time(i.expires_at),
            }
            for i in rows
        ]
    }


@router.delete("/groups/{group_id}/invites/{invite_id}", status_code=204)
def delete_invite(invite_id: str, access: Member, db: Db):
    wanted = validate.path_id(invite_id)
    group = access.lock()
    invite = db.get(Invite, wanted, populate_existing=True)
    # Another group's invite, or one you can't see, doesn't exist.
    if (
        invite is None
        or invite.group_id != group.id
        or not (access.is_owner or invite.creator_id == access.caller.user.id)
    ):
        raise not_found()
    db.delete(invite)
    db.commit()
    return Response(status_code=204)


def _invite_invalid() -> ApiError:
    return ApiError(404, "invite_invalid", "This invite is no longer valid")


def find_invite(db: Session, code: str) -> Invite | None:
    return db.scalar(
        select(Invite)
        .where(Invite.code_hash == token_hash(code), Invite.expires_at > now())
        .execution_options(populate_existing=True)
    )


@router.get("/invites/{code}")
def look_at_invite(code: str, request: Request, db: Db):
    ratelimit.hit(db, request, "invite_view", ratelimit.client_address(request))
    invite = find_invite(db, code)
    if invite is None:
        raise _invite_invalid()
    row = db.execute(
        select(Group, User.name).join(User, User.id == invite.creator_id).where(Group.id == invite.group_id)
    ).first()
    if row is None:
        raise _invite_invalid()
    group, inviter = row
    count = serialize.member_counts(db, [group.id]).get(group.id, 0)
    settings = request.app.state.settings
    return {
        "group": {
            "name": group.name,
            "photo_url": serialize.image_url(settings, group.photo),
            "member_count": count,
        },
        "invited_by": {"name": inviter},
        "expires_at": serialize.time(invite.expires_at),
    }


@router.post("/invites/{code}/join")
def join(code: str, request: Request, caller: Phone, db: Db):
    me_id = caller.user.id
    invite = find_invite(db, code)
    if invite is None:
        raise _invite_invalid()
    if lock_user(db, me_id) is None:
        raise unauthorized()
    group = lock_group(db, invite.group_id)
    # Read again: it may have been cancelled while we waited for the lock.
    if group is None or find_invite(db, code) is None:
        raise _invite_invalid()
    if db.get(Membership, (group.id, me_id), populate_existing=True) is None:
        if membership.was_removed(db, group.id, me_id):
            raise ApiError(
                403, "removed_from_group", "The owner removed you, so only they can ask you back"
            )
        membership.add_member(db, group, me_id)
    db.commit()
    return serialize.group(db, request.app.state.settings, group, me_id)
