"""Who is calling, and whether they are in the group they're asking about."""

import uuid
from dataclasses import dataclass
from datetime import timedelta
from typing import Annotated

from fastapi import Depends, Request
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from . import images, ratelimit, validate
from .db import get_db
from .errors import ApiError, forbidden, invalid, not_found, unauthorized
from .models import Device, Group, Membership, Post, Server, User
from .security import PHONE_PREFIX, SERVER_PREFIX, now, token_hash

Db = Annotated[Session, Depends(get_db)]


@dataclass
class Caller:
    user: User
    device: Device


def _bearer(request: Request, prefix: str) -> str:
    """The key, if it is of the kind this route takes."""
    scheme, _, key = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not key.startswith(prefix) or len(key) > 200:
        raise unauthorized()
    return key


def phone_caller(request: Request, db: Db) -> Caller:
    """A phone key. Server keys (sbs_) are refused here."""
    key = _bearer(request, PHONE_PREFIX)
    row = db.execute(
        select(User, Device)
        .join(Device, Device.user_id == User.id)
        .where(Device.key_hash == token_hash(key))
    ).first()
    if row is None:
        raise unauthorized()
    user, device = row
    at = now()
    if at - device.last_seen > timedelta(minutes=1):
        db.execute(update(Device).where(Device.id == device.id).values(last_seen=at))
        device.last_seen = at
    db.commit()
    return Caller(user, device)


Phone = Annotated[Caller, Depends(phone_caller)]


def server_caller(request: Request, db: Db) -> Server:
    """A server key. Phone keys (sbu_) are refused here."""
    key = _bearer(request, SERVER_PREFIX)
    server = db.scalar(select(Server).where(Server.key_hash == token_hash(key)))
    if server is None:
        raise unauthorized()
    at = now()
    if server.last_seen is None or at - server.last_seen > timedelta(minutes=1):
        db.execute(update(Server).where(Server.id == server.id).values(last_seen=at))
    db.commit()
    return server


ServerKey = Annotated[Server, Depends(server_caller)]


def lock_user(db: Session, user_id) -> User | None:
    """Hold a person's row until commit. Lock people before groups, never after."""
    return db.scalar(
        select(User)
        .where(User.id == user_id)
        .with_for_update(key_share=True)  # FOR NO KEY UPDATE
        .execution_options(populate_existing=True)
    )


def lock_group(db: Session, group_id) -> Group | None:
    return db.scalar(
        select(Group)
        .where(Group.id == group_id)
        .with_for_update(key_share=True)
        .execution_options(populate_existing=True)
    )


@dataclass
class GroupAccess:
    db: Session
    caller: Caller
    group: Group
    owner_only: bool

    @property
    def is_owner(self) -> bool:
        return self.group.owner_id == self.caller.user.id

    def lock(self) -> Group:
        """Before changing anything: lock the group and check again."""
        self.group = _check(self.db, self.caller, self.group.id, self.owner_only, lock=True)
        return self.group


def _check(db: Session, caller: Caller, group_id, owner_only: bool, lock: bool) -> Group:
    """The one membership check. To anyone outside a group it doesn't exist."""
    group = lock_group(db, group_id) if lock else db.get(Group, group_id)
    if group is None:
        raise not_found()
    # A separate query after the lock, so it sees what was committed meanwhile.
    member = db.scalar(
        select(Membership.user_id).where(
            Membership.group_id == group.id, Membership.user_id == caller.user.id
        )
    )
    if member is None:
        raise not_found()
    if owner_only and group.owner_id != caller.user.id:
        raise forbidden("Only the owner can do this")
    return group


def member_group(db: Session, caller: Caller, group_id, lock: bool = False) -> Group | None:
    """The same check, for routes that pass over groups you can't see."""
    try:
        return _check(db, caller, group_id, False, lock)
    except ApiError:
        return None


def group_member(group_id: str, caller: Phone, db: Db) -> GroupAccess:
    group = _check(db, caller, validate.path_id(group_id), False, lock=False)
    return GroupAccess(db, caller, group, False)


def group_owner(group_id: str, caller: Phone, db: Db) -> GroupAccess:
    group = _check(db, caller, validate.path_id(group_id), True, lock=False)
    return GroupAccess(db, caller, group, True)


@dataclass
class PostAccess(GroupAccess):
    post_id: uuid.UUID | None = None

    def lock_post(self) -> Post:
        """Lock the group, check again, and read the post as it is now."""
        self.lock()
        post = self.db.get(Post, self.post_id, populate_existing=True)
        if post is None:
            raise not_found()
        return post


def post_member(post_id: str, caller: Phone, db: Db) -> PostAccess:
    wanted = validate.path_id(post_id)
    group_id = db.scalar(select(Post.group_id).where(Post.id == wanted))
    if group_id is None:
        raise not_found()
    group = _check(db, caller, group_id, False, lock=False)
    return PostAccess(db, caller, group, False, wanted)


PostMember = Annotated[PostAccess, Depends(post_member)]
Member = Annotated[GroupAccess, Depends(group_member)]
Owner = Annotated[GroupAccess, Depends(group_owner)]


async def _read_file(request: Request) -> bytes:
    async with request.form(max_files=1, max_fields=5) as form:
        upload = form.get("file")
        if upload is None or isinstance(upload, str):
            raise invalid("Send the image as a multipart field called file")
        return await upload.read(images.MAX_BYTES + 1)


# The body is read only after the caller has been checked.
async def my_upload(request: Request, caller: Phone) -> bytes:
    return await _read_file(request)


async def owner_upload(request: Request, access: Owner) -> bytes:
    return await _read_file(request)


def limit_uploads(db: Session, request: Request, caller: Caller) -> None:
    ratelimit.hit(db, request, "upload", str(caller.user.id))
