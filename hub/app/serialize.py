"""The objects in API.md, built from rows."""

import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .config import Settings
from .models import Block, Group, JoinRequest, Membership, Post, PostSharer, User


def time(value: datetime) -> str:
    return value.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def image_url(settings: Settings, name: str | None) -> str | None:
    return f"{settings.public_url}/v1/images/{name}" if name else None


def person(settings: Settings, user: User) -> dict:
    return {
        "id": str(user.id),
        "handle": user.handle,
        "name": user.name,
        "photo_url": image_url(settings, user.photo),
    }


def blocked(block: Block) -> dict:
    return {
        "id": str(block.blocked_id),
        "handle": block.handle,
        "name": block.name,
        "photo_url": None,
    }


def me(settings: Settings, user: User) -> dict:
    return person(settings, user) | {
        "email": user.email,
        "is_public": user.is_public,
        "created_at": time(user.created_at),
    }


def users_by_id(db: Session, ids) -> dict[uuid.UUID, User]:
    rows = db.scalars(select(User).where(User.id.in_(set(ids))))
    return {user.id: user for user in rows}


def member_counts(db: Session, group_ids) -> dict[uuid.UUID, int]:
    rows = db.execute(
        select(Membership.group_id, func.count())
        .where(Membership.group_id.in_(set(group_ids)))
        .group_by(Membership.group_id)
    )
    return {group_id: count for group_id, count in rows}


def groups(db: Session, settings: Settings, rows: list[Group], viewer: uuid.UUID) -> list[dict]:
    counts = member_counts(db, [g.id for g in rows])
    owners = users_by_id(db, [g.owner_id for g in rows])
    return [
        {
            "id": str(g.id),
            "name": g.name,
            "photo_url": image_url(settings, g.photo),
            "role": "owner" if g.owner_id == viewer else "member",
            "member_count": counts.get(g.id, 0),
            "owner": person(settings, owners[g.owner_id]),
            "created_at": time(g.created_at),
        }
        for g in rows
    ]


def group(db: Session, settings: Settings, row: Group, viewer: uuid.UUID) -> dict:
    return groups(db, settings, [row], viewer)[0]


def requests(db: Session, settings: Settings, rows: list[JoinRequest]) -> list[dict]:
    group_ids = [r.group_id for r in rows]
    found = {g.id: g for g in db.scalars(select(Group).where(Group.id.in_(set(group_ids))))}
    counts = member_counts(db, group_ids)
    users = users_by_id(db, [r.from_id for r in rows] + [r.to_id for r in rows])
    return [
        {
            "id": str(r.id),
            "group": {
                "id": str(r.group_id),
                "name": found[r.group_id].name,
                "photo_url": image_url(settings, found[r.group_id].photo),
                "member_count": counts.get(r.group_id, 0),
            },
            "from": person(settings, users[r.from_id]),
            "to": person(settings, users[r.to_id]),
            "created_at": time(r.created_at),
            "expires_at": time(r.expires_at),
        }
        for r in rows
    ]


def posts(db: Session, settings: Settings, rows: list[Post]) -> list[dict]:
    shared = db.scalars(
        select(PostSharer)
        .where(PostSharer.post_id.in_([p.id for p in rows]))
        .order_by(PostSharer.shared_at, PostSharer.user_id)
        .execution_options(populate_existing=True)
    ).all()
    users = users_by_id(db, [s.user_id for s in shared])
    sharers: dict[uuid.UUID, list[dict]] = {}
    for s in shared:
        sharers.setdefault(s.post_id, []).append(
            {"person": person(settings, users[s.user_id]), "shared_at": time(s.shared_at)}
        )
    return [
        {
            "id": str(p.id),
            "group_id": str(p.group_id),
            "link_id": p.link_id,
            "url": p.url,
            "title": p.title,
            "summary": p.summary,
            "tags": list(p.tags),
            "category": p.category,
            "content_type": p.content_type,
            "thumbnail_url": image_url(settings, p.thumbnail),
            "status": p.status,
            "analysed_by": p.analysed_by,
            "sharers": sharers.get(p.id, []),
            "created_at": time(p.created_at),
            "updated_at": time(p.updated_at),
        }
        for p in rows
    ]
