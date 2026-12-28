"""Tables. Change them only together with a migration."""

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    MetaData,
    String,
    Text,
    text,
)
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
    __tablename__ = "login_codes"

    email: Mapped[str] = mapped_column(String(254), primary_key=True)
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


class RateLimit(Base):
    __tablename__ = "rate_limits"

    bucket: Mapped[str] = mapped_column(String(100), primary_key=True)
    window_end: Mapped[datetime] = mapped_column(primary_key=True)
    count: Mapped[int]
