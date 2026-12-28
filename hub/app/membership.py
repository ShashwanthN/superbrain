"""Joining and leaving. Callers hold the locks: the person first, then the group."""

import uuid

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from .errors import ApiError
from .feed import release_leases
from .models import (
    Block,
    Group,
    Invite,
    JoinRequest,
    Membership,
    Post,
    PostSharer,
    Removal,
    User,
)
from .security import now

MAX_MEMBERS = 100
MAX_GROUPS = 50


def is_member(db: Session, group_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    return db.get(Membership, (group_id, user_id), populate_existing=True) is not None


def was_removed(db: Session, group_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    return db.get(Removal, (group_id, user_id), populate_existing=True) is not None


def can_see(db: Session, user_id: uuid.UUID, other: User) -> bool:
    """Whether the hub already shows `other` to this person somewhere."""
    if other.is_public:  # also if they blocked this person, who isn't told
        return True
    my_groups = select(Membership.group_id).where(Membership.user_id == user_id)
    places = (
        select(Membership.user_id).where(
            Membership.user_id == other.id, Membership.group_id.in_(my_groups)
        ),
        select(PostSharer.user_id)
        .join(Post, Post.id == PostSharer.post_id)
        .where(PostSharer.user_id == other.id, Post.group_id.in_(my_groups)),
        select(JoinRequest.from_id).where(
            JoinRequest.from_id == other.id, JoinRequest.to_id == user_id
        ),
        # An owner may well remove someone first and block them after.
        select(Removal.user_id)
        .join(Group, Group.id == Removal.group_id)
        .where(Removal.user_id == other.id, Group.owner_id == user_id),
        # Already blocked: the name is on the list.
        select(Block.blocked_id).where(Block.blocker_id == user_id, Block.blocked_id == other.id),
    )
    return any(db.scalar(place.limit(1)) is not None for place in places)


def blocked_either_way(db: Session, one: uuid.UUID, other: uuid.UUID) -> bool:
    return (
        db.scalar(
            select(Block.blocker_id)
            .where(
                ((Block.blocker_id == one) & (Block.blocked_id == other))
                | ((Block.blocker_id == other) & (Block.blocked_id == one))
            )
            .limit(1)
        )
        is not None
    )


def check_group_limit(db: Session, user_id: uuid.UUID) -> None:
    count = db.scalar(select(func.count()).where(Membership.user_id == user_id))
    if count >= MAX_GROUPS:
        raise ApiError(409, "too_many_groups", f"You can be in {MAX_GROUPS} groups at most")


def add_member(db: Session, group: Group, user_id: uuid.UUID) -> None:
    check_group_limit(db, user_id)
    count = db.scalar(select(func.count()).where(Membership.group_id == group.id))
    if count >= MAX_MEMBERS:
        raise ApiError(409, "group_full", f"A group can have {MAX_MEMBERS} members at most")
    db.add(Membership(group_id=group.id, user_id=user_id, joined_at=now()))
    db.execute(delete(Removal).where(Removal.group_id == group.id, Removal.user_id == user_id))
    close_requests(db, "accepted", JoinRequest.group_id == group.id, JoinRequest.to_id == user_id)
    db.flush()


def remove_member(db: Session, group: Group, user_id: uuid.UUID, by_owner: bool) -> None:
    """Their invites, unanswered requests and jobs for this group end with them.

    What they shared stays, under their name. After a removal by the owner, nobody's
    invite works any more: the person may hold one, and could use it with a new account.
    """
    release_leases(
        db,
        user_id,
        select(PostSharer.post_id)
        .join(Post, Post.id == PostSharer.post_id)
        .where(Post.group_id == group.id, PostSharer.user_id == user_id),
    )
    invites = delete(Invite).where(Invite.group_id == group.id)
    db.execute(invites if by_owner else invites.where(Invite.creator_id == user_id))
    close_requests(
        db,
        "cancelled",
        JoinRequest.group_id == group.id,
        (JoinRequest.from_id == user_id) | (JoinRequest.to_id == user_id),
    )
    db.execute(
        delete(Membership).where(Membership.group_id == group.id, Membership.user_id == user_id)
    )
    if by_owner:
        db.merge(Removal(group_id=group.id, user_id=user_id, removed_at=now()))


def close_requests(db: Session, status: str, *where) -> None:
    db.execute(
        update(JoinRequest).where(JoinRequest.status == "open", *where).values(status=status)
    )
