"""Your own account: profile, photo, phones, export and deletion."""

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field, StrictBool
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError

from .. import feed, images, ratelimit, serialize, validate
from ..deps import Db, Phone, limit_uploads, lock_group, lock_user, my_upload
from ..errors import ApiError, invalid, not_found, unauthorized
from ..models import (
    Block,
    Device,
    Group,
    Invite,
    JoinRequest,
    LoginCode,
    Membership,
    Post,
    PostSharer,
    Removal,
    Server,
    Share,
    ShareTarget,
    User,
)

router = APIRouter()


class ProfileBody(BaseModel):
    handle: str | None = Field(None, max_length=100)
    name: str | None = Field(None, max_length=300)
    is_public: StrictBool | None = None


class DeleteBody(BaseModel):
    confirm: str = Field(max_length=20)


@router.get("/me")
def show(request: Request, caller: Phone):
    return serialize.me(request.app.state.settings, caller.user)


@router.patch("/me")
def change(body: ProfileBody, request: Request, caller: Phone, db: Db):
    sent = body.model_fields_set
    if any(getattr(body, field) is None for field in sent):
        raise invalid("Fields can't be null")
    user = lock_user(db, caller.user.id)
    if user is None:
        raise unauthorized()
    if "handle" in sent:
        if not validate.HANDLE.fullmatch(body.handle):
            raise invalid("A handle is 3 to 20 of a-z, 0-9 and _")
        user.handle = body.handle
    if "name" in sent:
        user.name = validate.line(body.name, 50, "Name")
    if "is_public" in sent:
        if body.is_public and user.handle is None:
            raise invalid("Choose a handle before going public", code="handle_required")
        user.is_public = body.is_public
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        if error.orig.diag.constraint_name != "uq_users_handle":
            raise
        raise ApiError(409, "handle_taken", "That handle is taken") from None
    return serialize.me(request.app.state.settings, user)


def _set_photo(request: Request, db: Db, user_id, name: str | None):
    settings = request.app.state.settings
    user = lock_user(db, user_id)
    if user is None:
        images.remove(settings.image_dir, name)
        raise unauthorized()
    old, user.photo = user.photo, name
    try:
        db.commit()
    except Exception:
        images.remove(settings.image_dir, name)
        raise
    images.remove(settings.image_dir, old)
    return serialize.me(settings, user)


@router.put("/me/photo")
def put_photo(request: Request, caller: Phone, db: Db, data: Annotated[bytes, Depends(my_upload)]):
    limit_uploads(db, request, caller)
    name = images.save(request.app.state.settings.image_dir, data)
    return _set_photo(request, db, caller.user.id, name)


@router.delete("/me/photo")
def delete_photo(request: Request, caller: Phone, db: Db):
    return _set_photo(request, db, caller.user.id, None)


def _devices(db: Db, caller: Phone) -> list[dict]:
    rows = db.scalars(
        select(Device).where(Device.user_id == caller.user.id).order_by(Device.created_at)
    )
    return [
        {
            "id": str(d.id),
            "name": d.name,
            "current": d.id == caller.device.id,
            "last_seen": serialize.time(d.last_seen),
        }
        for d in rows
    ]


@router.get("/me/devices")
def devices(caller: Phone, db: Db):
    return {"devices": _devices(db, caller)}


@router.delete("/me/devices/{device_id}", status_code=204)
def remove_device(device_id: str, caller: Phone, db: Db):
    """Revoke a phone, and with it the servers it linked."""
    wanted, me_id = validate.path_id(device_id), caller.user.id
    lock_user(db, me_id)  # so that the phone can't link another meanwhile
    db.execute(delete(Server).where(Server.device_id == wanted, Server.user_id == me_id))
    gone = db.scalar(
        delete(Device)
        .where(Device.id == wanted, Device.user_id == me_id)
        .returning(Device.id)
    )
    if gone is None:
        raise not_found()
    db.commit()
    return Response(status_code=204)


@router.get("/me/export")
def export(request: Request, caller: Phone, db: Db):
    settings = request.app.state.settings
    me_id = caller.user.id
    ratelimit.hit(db, request, "export", str(me_id))
    time = serialize.time

    memberships = db.execute(
        select(Group, Membership.joined_at)
        .join(Membership, Membership.group_id == Group.id)
        .where(Membership.user_id == me_id)
        .order_by(Membership.joined_at)
    ).all()
    groups = serialize.groups(db, settings, [g for g, _ in memberships], me_id)
    for item, (_, joined_at) in zip(groups, memberships, strict=True):
        item["joined_at"] = time(joined_at)

    requests = db.scalars(
        select(JoinRequest)
        .where((JoinRequest.from_id == me_id) | (JoinRequest.to_id == me_id))
        .order_by(JoinRequest.created_at)
    ).all()
    people = serialize.users_by_id(db, [r.from_id for r in requests] + [r.to_id for r in requests])
    history = []
    for r in requests:
        sent = r.from_id == me_id
        # Only your own answer is named. How else it ended could reveal a block.
        yours = () if sent else ("accepted", "declined")
        status = r.status if r.status in ("open", *yours) else "closed"
        history.append(
            {
                "id": str(r.id),
                "group_id": str(r.group_id),
                "direction": "sent" if sent else "received",
                "person": serialize.person(settings, people[r.to_id if sent else r.from_id]),
                "status": status,
                "created_at": time(r.created_at),
                "expires_at": time(r.expires_at),
            }
        )

    invites = db.scalars(select(Invite).where(Invite.creator_id == me_id))
    removals = db.scalars(select(Removal).where(Removal.user_id == me_id))
    blocks = db.scalars(select(Block).where(Block.blocker_id == me_id))
    reached: dict = {}
    for target in db.scalars(select(ShareTarget).where(ShareTarget.user_id == me_id)):
        reached.setdefault(target.share_id, []).append(str(target.group_id))
    shares = db.scalars(select(Share).where(Share.user_id == me_id).order_by(Share.created_at))
    servers = db.scalars(select(Server).where(Server.user_id == me_id).order_by(Server.created_at))
    return {
        "shares": [
            {
                "share_id": str(s.share_id),
                "url": s.url,
                "title": s.title,
                "group_ids": reached.get(s.share_id, []),
                "created_at": time(s.created_at),
                "undone_at": time(s.undone_at) if s.undone_at else None,
            }
            for s in shares
        ],
        "servers": [
            {
                "id": str(s.id),
                "name": s.name,
                "created_at": time(s.created_at),
                "last_seen": time(s.last_seen) if s.last_seen else None,
            }
            for s in servers
        ],
        "user": serialize.me(settings, caller.user),
        "devices": _devices(db, caller),
        "groups": groups,
        "requests": history,
        "invites": [
            {
                "id": str(i.id),
                "group_id": str(i.group_id),
                "created_at": time(i.created_at),
                "expires_at": time(i.expires_at),
            }
            for i in invites
        ],
        "removed_from": [
            {"group_id": str(r.group_id), "removed_at": time(r.removed_at)} for r in removals
        ],
        "blocked": [
            {"person": serialize.blocked(block), "blocked_at": time(block.created_at)}
            for block in blocks
        ],
    }


@router.delete("/me", status_code=204)
def delete_account(body: DeleteBody, request: Request, caller: Phone, db: Db):
    if body.confirm != "DELETE":
        raise invalid('Send {"confirm": "DELETE"}')
    me_id = caller.user.id
    # FOR UPDATE: nobody can join, hand over to or invite this person meanwhile.
    user = db.scalar(
        select(User).where(User.id == me_id).with_for_update().execution_options(populate_existing=True)
    )
    if user is None:
        raise unauthorized()
    # Their groups, and any they left that still show something they shared.
    ids = db.scalars(
        select(Membership.group_id)
        .where(Membership.user_id == me_id)
        .union(
            select(Post.group_id)
            .join(PostSharer, PostSharer.post_id == Post.id)
            .where(PostSharer.user_id == me_id)
        )
    ).all()
    ids = sorted(ids)
    locked = [group for group in (lock_group(db, i) for i in ids) if group is not None]
    owned = [group for group in locked if group.owner_id == me_id]
    counts = serialize.member_counts(db, [g.id for g in owned])
    shared = [g for g in owned if counts.get(g.id, 0) > 1]
    if shared:
        raise ApiError(
            409,
            "owns_groups",
            "Hand over or delete your groups first",
            extra={"groups": [{"id": str(g.id), "name": g.name} for g in shared]},
        )
    files = [user.photo]
    for group in owned:
        files += feed.clear_group(db, group)
        db.delete(group)
    db.flush()
    # Their shares go, and with them the posts nobody else shared.
    for group in locked:
        if group.owner_id == me_id:
            continue
        theirs = db.scalars(
            select(Post)
            .join(PostSharer, PostSharer.post_id == Post.id)
            .where(Post.group_id == group.id, PostSharer.user_id == me_id)
            .order_by(Post.created_at)
            .execution_options(populate_existing=True)
        ).all()
        files += [feed.remove_sharer(db, group, post, me_id) for post in theirs]
    db.execute(delete(LoginCode).where(LoginCode.email == func.lower(user.email)))
    db.execute(delete(User).where(User.id == me_id))
    db.commit()
    images.remove(request.app.state.settings.image_dir, *files)
    return Response(status_code=204)
