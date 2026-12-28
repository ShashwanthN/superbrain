"""Groups and their members."""

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select

from .. import feed, images, membership, serialize, validate
from ..deps import (
    Db,
    Member,
    Owner,
    Phone,
    limit_uploads,
    lock_user,
    owner_upload,
)
from ..errors import ApiError, forbidden, not_found, unauthorized
from ..models import Group, Membership, User
from ..security import now

router = APIRouter()


class NameBody(BaseModel):
    name: str = Field(max_length=300)


class OwnerBody(BaseModel):
    user_id: uuid.UUID


def _show(request: Request, db: Db, group: Group, viewer: uuid.UUID) -> dict:
    return serialize.group(db, request.app.state.settings, group, viewer)


@router.post("/groups", status_code=201)
def create(body: NameBody, request: Request, caller: Phone, db: Db):
    name = validate.line(body.name, 50, "Name")
    me_id = caller.user.id
    if lock_user(db, me_id) is None:
        raise unauthorized()
    membership.check_group_limit(db, me_id)
    group = Group(id=uuid.uuid4(), name=name, owner_id=me_id, created_at=now())
    db.add(group)
    db.flush()
    db.add(Membership(group_id=group.id, user_id=me_id, joined_at=group.created_at))
    db.commit()
    return _show(request, db, group, me_id)


@router.get("/groups")
def mine(request: Request, caller: Phone, db: Db):
    rows = db.scalars(
        select(Group)
        .join(Membership, Membership.group_id == Group.id)
        .where(Membership.user_id == caller.user.id)
        .order_by(Membership.joined_at, Group.id)
    ).all()
    return {"groups": serialize.groups(db, request.app.state.settings, rows, caller.user.id)}


@router.get("/groups/{group_id}")
def show(request: Request, access: Member, db: Db):
    return _show(request, db, access.group, access.caller.user.id)


@router.patch("/groups/{group_id}")
def rename(body: NameBody, request: Request, access: Owner, db: Db):
    name = validate.line(body.name, 50, "Name")
    group = access.lock()
    group.name = name
    db.commit()
    return _show(request, db, group, access.caller.user.id)


def _set_photo(request: Request, access: Owner, name: str | None) -> dict:
    directory = request.app.state.settings.image_dir
    try:
        group = access.lock()
        old, group.photo = group.photo, name
        access.db.commit()
    except Exception:
        images.remove(directory, name)
        raise
    images.remove(directory, old)
    return _show(request, access.db, group, access.caller.user.id)


@router.put("/groups/{group_id}/photo")
def put_photo(request: Request, access: Owner, db: Db, data: Annotated[bytes, Depends(owner_upload)]):
    limit_uploads(db, request, access.caller)
    return _set_photo(request, access, images.save(request.app.state.settings.image_dir, data))


@router.delete("/groups/{group_id}/photo")
def delete_photo(request: Request, access: Owner):
    return _set_photo(request, access, None)


@router.delete("/groups/{group_id}", status_code=204)
def delete(request: Request, access: Owner, db: Db):
    group = access.lock()
    files = feed.clear_group(db, group)
    db.delete(group)
    db.commit()
    images.remove(request.app.state.settings.image_dir, *files)
    return Response(status_code=204)


@router.get("/groups/{group_id}/members")
def members(request: Request, access: Member, db: Db):
    rows = db.execute(
        select(User, Membership.joined_at)
        .join(Membership, Membership.user_id == User.id)
        .where(Membership.group_id == access.group.id)
        .order_by(Membership.joined_at, User.id)
    ).all()
    settings = request.app.state.settings
    return {
        "members": [
            {
                "person": serialize.person(settings, user),
                "role": "owner" if user.id == access.group.owner_id else "member",
                "joined_at": serialize.time(joined_at),
            }
            for user, joined_at in rows
        ]
    }


@router.delete("/groups/{group_id}/members/{user_id}", status_code=204)
def remove(user_id: str, access: Member, db: Db):
    """The owner removes someone, or anyone leaves."""
    target = validate.path_id(user_id)
    lock_user(db, target)  # people before groups
    group = access.lock()
    leaving = target == access.caller.user.id
    if leaving and access.is_owner:
        raise ApiError(409, "owner_must_hand_over", "Hand the group over before leaving")
    if not leaving:
        if not access.is_owner:
            raise forbidden("Only the owner can remove people")
        if not membership.is_member(db, group.id, target):
            raise not_found()
    membership.remove_member(db, group, target, by_owner=not leaving)
    db.commit()
    return Response(status_code=204)


@router.post("/groups/{group_id}/owner")
def hand_over(body: OwnerBody, request: Request, access: Owner, db: Db):
    # The person before the group, so their account can't be deleted meanwhile.
    if lock_user(db, body.user_id) is None:
        raise not_found()
    group = access.lock()
    if not membership.is_member(db, group.id, body.user_id):
        raise not_found()
    group.owner_id = body.user_id
    db.commit()
    return _show(request, db, group, access.caller.user.id)
