"""Tables. Change them only together with a migration."""

import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    MetaData,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    metadata = MetaData(
        naming_convention={
            "pk": "pk_%(table_name)s",
            "uq": "uq_%(table_name)s_%(column_0_N_name)s",
            "ix": "ix_%(table_name)s_%(column_0_N_name)s",
            "fk": "fk_%(table_name)s_%(column_0_N_name)s",
            "ck": "ck_%(table_name)s_%(constraint_name)s",
        }
    )
    type_annotation_map = {datetime: DateTime(timezone=True), bytes: LargeBinary}


def _id() -> Mapped[uuid.UUID]:
    return mapped_column(primary_key=True, default=uuid.uuid4)


def _ref(target: str, **kwargs) -> Mapped[uuid.UUID]:
    return mapped_column(ForeignKey(target, ondelete="CASCADE"), **kwargs)


class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint("handle ~ '^[a-z0-9_]{3,20}$'", name="handle_format"),
        CheckConstraint("NOT is_public OR handle IS NOT NULL", name="public_has_handle"),
    )

    id: Mapped[uuid.UUID] = _id()
    email: Mapped[str] = mapped_column(String(254), unique=True)
    # "C" collation lets the unique index serve prefix searches.
    handle: Mapped[str | None] = mapped_column(String(20, collation="C"), unique=True)
    name: Mapped[str] = mapped_column(String(50))
    photo: Mapped[str | None] = mapped_column(Text)
    is_public: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime]


class LoginCode(Base):
    """One request for a code. Its ID goes only to the phone that asked."""

    __tablename__ = "login_codes"

    id: Mapped[uuid.UUID] = _id()
    email: Mapped[str] = mapped_column(String(254), index=True)
    code_hash: Mapped[bytes]
    expires_at: Mapped[datetime]
    attempts: Mapped[int] = mapped_column(default=0)


class Device(Base):
    __tablename__ = "devices"

    id: Mapped[uuid.UUID] = _id()
    user_id: Mapped[uuid.UUID] = _ref("users.id", index=True)
    key_hash: Mapped[bytes] = mapped_column(unique=True)
    name: Mapped[str] = mapped_column(String(100))
    created_at: Mapped[datetime]
    last_seen: Mapped[datetime]


class Group(Base):
    __tablename__ = "groups"
    __table_args__ = (
        # The owner is always a member; checked when the transaction commits.
        ForeignKeyConstraint(
            ["id", "owner_id"],
            ["memberships.group_id", "memberships.user_id"],
            name="fk_groups_owner_is_member",
            use_alter=True,
            deferrable=True,
            initially="DEFERRED",
        ),
    )

    id: Mapped[uuid.UUID] = _id()
    name: Mapped[str] = mapped_column(String(50))
    photo: Mapped[str | None] = mapped_column(Text)
    owner_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime]
    # Rises with every change to the group's posts; see feed.bump.
    change_seq: Mapped[int] = mapped_column(BigInteger, default=0, server_default=text("0"))


class Membership(Base):
    __tablename__ = "memberships"

    group_id: Mapped[uuid.UUID] = _ref("groups.id", primary_key=True)
    user_id: Mapped[uuid.UUID] = _ref("users.id", primary_key=True, index=True)
    joined_at: Mapped[datetime]


class Removal(Base):
    """Someone the owner removed; only the owner can ask them back."""

    __tablename__ = "removals"

    group_id: Mapped[uuid.UUID] = _ref("groups.id", primary_key=True)
    user_id: Mapped[uuid.UUID] = _ref("users.id", primary_key=True, index=True)
    removed_at: Mapped[datetime]


class JoinRequest(Base):
    __tablename__ = "requests"
    __table_args__ = (
        CheckConstraint(
            "status IN ('open', 'accepted', 'declined', 'cancelled', 'expired')", name="status"
        ),
        Index(
            "uq_requests_open",
            "group_id",
            "to_id",
            unique=True,
            postgresql_where=text("status = 'open'"),
        ),
    )

    id: Mapped[uuid.UUID] = _id()
    group_id: Mapped[uuid.UUID] = _ref("groups.id", index=True)
    from_id: Mapped[uuid.UUID] = _ref("users.id", index=True)
    to_id: Mapped[uuid.UUID] = _ref("users.id", index=True)
    status: Mapped[str] = mapped_column(String(10), default="open")
    created_at: Mapped[datetime]
    expires_at: Mapped[datetime]


class Invite(Base):
    __tablename__ = "invites"

    id: Mapped[uuid.UUID] = _id()
    code_hash: Mapped[bytes] = mapped_column(unique=True)
    group_id: Mapped[uuid.UUID] = _ref("groups.id", index=True)
    creator_id: Mapped[uuid.UUID] = _ref("users.id", index=True)
    created_at: Mapped[datetime]
    expires_at: Mapped[datetime]


class Block(Base):
    __tablename__ = "blocks"
    __table_args__ = (CheckConstraint("blocker_id <> blocked_id", name="not_self"),)

    blocker_id: Mapped[uuid.UUID] = _ref("users.id", primary_key=True)
    blocked_id: Mapped[uuid.UUID] = _ref("users.id", primary_key=True, index=True)
    created_at: Mapped[datetime]
    # As they were when blocked, so that a block doesn't follow a private profile.
    name: Mapped[str] = mapped_column(String(50))
    handle: Mapped[str | None] = mapped_column(String(20))


class Post(Base):
    """One link in one group."""

    __tablename__ = "posts"
    __table_args__ = (
        UniqueConstraint("group_id", "link_id"),
        Index("ix_posts_group_id_seq", "group_id", "seq"),
        CheckConstraint("status IN ('waiting', 'ready', 'failed')", name="status"),
        CheckConstraint("content_type IN ('instagram', 'youtube', 'webpage')", name="content_type"),
    )

    id: Mapped[uuid.UUID] = _id()
    group_id: Mapped[uuid.UUID] = _ref("groups.id")
    link_id: Mapped[str] = mapped_column(String(80))
    url: Mapped[str] = mapped_column(Text)
    content_type: Mapped[str] = mapped_column(String(10))
    title: Mapped[str | None] = mapped_column(String(300))
    summary: Mapped[str | None] = mapped_column(Text)
    tags: Mapped[list[str]] = mapped_column(ARRAY(Text), default=list)
    category: Mapped[str | None] = mapped_column(String(60))
    thumbnail: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(7), default="waiting")
    analysed_by: Mapped[str | None] = mapped_column(String(50))
    seq: Mapped[int] = mapped_column(BigInteger)  # the group's counter at the last change
    created_at: Mapped[datetime]
    updated_at: Mapped[datetime]


class PostSharer(Base):
    """Stays when the person leaves the group; goes with their account."""

    __tablename__ = "post_sharers"

    post_id: Mapped[uuid.UUID] = _ref("posts.id", primary_key=True)
    user_id: Mapped[uuid.UUID] = _ref("users.id", primary_key=True, index=True)
    shared_at: Mapped[datetime]


class DeletedPost(Base):
    """Tells phones that a post has gone."""

    __tablename__ = "deleted_posts"
    __table_args__ = (Index("ix_deleted_posts_group_id_seq", "group_id", "seq"),)

    post_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    group_id: Mapped[uuid.UUID] = _ref("groups.id")
    seq: Mapped[int] = mapped_column(BigInteger)


class Share(Base):
    """One share_id of one person. An undone one keeps only the ID."""

    __tablename__ = "shares"

    user_id: Mapped[uuid.UUID] = _ref("users.id", primary_key=True)
    share_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    url: Mapped[str | None] = mapped_column(Text)
    title: Mapped[str | None] = mapped_column(String(300))
    created_at: Mapped[datetime]
    undone_at: Mapped[datetime | None]


class ShareTarget(Base):
    """A group a share reached, and its post there while the post exists."""

    __tablename__ = "share_targets"
    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "share_id"], ["shares.user_id", "shares.share_id"], ondelete="CASCADE"
        ),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    share_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    group_id: Mapped[uuid.UUID] = _ref("groups.id", primary_key=True, index=True)
    post_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("posts.id", ondelete="SET NULL"), index=True
    )


class Server(Base):
    __tablename__ = "servers"

    id: Mapped[uuid.UUID] = _id()
    user_id: Mapped[uuid.UUID] = _ref("users.id", index=True)
    # The phone that linked it: revoking that phone unlinks it too.
    device_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("devices.id", ondelete="SET NULL"), index=True
    )
    name: Mapped[str] = mapped_column(String(50))
    key_hash: Mapped[bytes] = mapped_column(unique=True)
    created_at: Mapped[datetime]
    last_seen: Mapped[datetime | None]


class Job(Base):
    """Exists while a post is waiting. Free when no server holds an unexpired lease."""

    __tablename__ = "jobs"

    id: Mapped[uuid.UUID] = _id()
    post_id: Mapped[uuid.UUID] = _ref("posts.id", unique=True)
    server_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("servers.id", ondelete="SET NULL"), index=True
    )
    lease_until: Mapped[datetime | None]
    attempts: Mapped[int] = mapped_column(default=0)
    available_at: Mapped[datetime] = mapped_column(index=True)


class RateLimit(Base):
    __tablename__ = "rate_limits"

    bucket: Mapped[str] = mapped_column(String(100), primary_key=True)
    window_end: Mapped[datetime] = mapped_column(primary_key=True)
    count: Mapped[int]
