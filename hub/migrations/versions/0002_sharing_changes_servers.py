"""sharing, changes and servers"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def _time(name: str, nullable: bool = False) -> sa.Column:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable)


def _fk(table: str, column: str, target: str, ondelete: str = "CASCADE") -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        [column], [f"{target}.id"], name=op.f(f"fk_{table}_{column}"), ondelete=ondelete
    )


def upgrade() -> None:
    op.add_column(
        "groups",
        sa.Column("change_seq", sa.BigInteger(), server_default=sa.text("0"), nullable=False),
    )
    op.create_table(
        "posts",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("link_id", sa.String(length=80), nullable=False),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("content_type", sa.String(length=10), nullable=False),
        sa.Column("title", sa.String(length=300), nullable=True),
        sa.Column("summary", sa.Text(), nullable=True),
        sa.Column("tags", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column("category", sa.String(length=60), nullable=True),
        sa.Column("thumbnail", sa.Text(), nullable=True),
        sa.Column("status", sa.String(length=7), nullable=False),
        sa.Column("analysed_by", sa.String(length=50), nullable=True),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        _time("created_at"),
        _time("updated_at"),
        sa.CheckConstraint("status IN ('waiting', 'ready', 'failed')", name=op.f("ck_posts_status")),
        sa.CheckConstraint(
            "content_type IN ('instagram', 'youtube', 'webpage')", name=op.f("ck_posts_content_type")
        ),
        _fk("posts", "group_id", "groups"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_posts")),
        sa.UniqueConstraint("group_id", "link_id", name=op.f("uq_posts_group_id_link_id")),
    )
    op.create_index("ix_posts_group_id_seq", "posts", ["group_id", "seq"])
    op.create_table(
        "post_sharers",
        sa.Column("post_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        _time("shared_at"),
        _fk("post_sharers", "post_id", "posts"),
        _fk("post_sharers", "user_id", "users"),
        sa.PrimaryKeyConstraint("post_id", "user_id", name=op.f("pk_post_sharers")),
    )
    op.create_index(op.f("ix_post_sharers_user_id"), "post_sharers", ["user_id"])
    op.create_table(
        "deleted_posts",
        sa.Column("post_id", sa.Uuid(), nullable=False),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        _fk("deleted_posts", "group_id", "groups"),
        sa.PrimaryKeyConstraint("post_id", name=op.f("pk_deleted_posts")),
    )
    op.create_index("ix_deleted_posts_group_id_seq", "deleted_posts", ["group_id", "seq"])
    op.create_table(
        "shares",
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("share_id", sa.Uuid(), nullable=False),
        sa.Column("url", sa.Text(), nullable=True),
        sa.Column("title", sa.String(length=300), nullable=True),
        _time("created_at"),
        _time("undone_at", nullable=True),
        _fk("shares", "user_id", "users"),
        sa.PrimaryKeyConstraint("user_id", "share_id", name=op.f("pk_shares")),
    )
    op.create_table(
        "share_targets",
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("share_id", sa.Uuid(), nullable=False),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("post_id", sa.Uuid(), nullable=True),
        sa.ForeignKeyConstraint(
            ["user_id", "share_id"],
            ["shares.user_id", "shares.share_id"],
            name=op.f("fk_share_targets_user_id_share_id"),
            ondelete="CASCADE",
        ),
        _fk("share_targets", "group_id", "groups"),
        _fk("share_targets", "post_id", "posts", ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("user_id", "share_id", "group_id", name=op.f("pk_share_targets")),
    )
    op.create_index(op.f("ix_share_targets_group_id"), "share_targets", ["group_id"])
    op.create_index(op.f("ix_share_targets_post_id"), "share_targets", ["post_id"])
    op.create_table(
        "servers",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=50), nullable=False),
        sa.Column("key_hash", sa.LargeBinary(), nullable=False),
        _time("created_at"),
        _time("last_seen", nullable=True),
        _fk("servers", "user_id", "users"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_servers")),
        sa.UniqueConstraint("key_hash", name=op.f("uq_servers_key_hash")),
    )
    op.create_index(op.f("ix_servers_user_id"), "servers", ["user_id"])
    op.create_table(
        "jobs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("post_id", sa.Uuid(), nullable=False),
        sa.Column("server_id", sa.Uuid(), nullable=True),
        _time("lease_until", nullable=True),
        sa.Column("attempts", sa.Integer(), nullable=False),
        _time("available_at"),
        _fk("jobs", "post_id", "posts"),
        _fk("jobs", "server_id", "servers", ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_jobs")),
        sa.UniqueConstraint("post_id", name=op.f("uq_jobs_post_id")),
    )
    op.create_index(op.f("ix_jobs_server_id"), "jobs", ["server_id"])
    op.create_index(op.f("ix_jobs_available_at"), "jobs", ["available_at"])


def downgrade() -> None:
    # Dropping a table drops its indexes.
    for table in ("jobs", "servers", "share_targets", "shares", "deleted_posts", "post_sharers", "posts"):
        op.drop_table(table)
    op.drop_column("groups", "change_seq")
