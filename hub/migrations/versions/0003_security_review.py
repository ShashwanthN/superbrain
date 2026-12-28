"""sign-in requests, blocked people's names, and which phone linked a server"""

import sqlalchemy as sa
from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def _login_codes(*key: sa.Column, primary: str) -> None:
    # Codes live for 10 minutes, so none are carried over.
    op.drop_table("login_codes")
    op.create_table(
        "login_codes",
        *key,
        sa.Column("email", sa.String(length=254), nullable=False),
        sa.Column("code_hash", sa.LargeBinary(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint(primary, name=op.f("pk_login_codes")),
    )


def upgrade() -> None:
    _login_codes(sa.Column("id", sa.Uuid(), nullable=False), primary="id")
    op.create_index(op.f("ix_login_codes_email"), "login_codes", ["email"])

    op.add_column("blocks", sa.Column("name", sa.String(length=50), nullable=True))
    op.add_column("blocks", sa.Column("handle", sa.String(length=20), nullable=True))
    op.execute(
        "UPDATE blocks SET name = users.name, handle = users.handle "
        "FROM users WHERE users.id = blocks.blocked_id"
    )
    op.alter_column("blocks", "name", nullable=False)

    op.add_column("servers", sa.Column("device_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_servers_device_id"), "servers", "devices", ["device_id"], ["id"], ondelete="SET NULL"
    )
    op.create_index(op.f("ix_servers_device_id"), "servers", ["device_id"])


def downgrade() -> None:
    op.drop_column("servers", "device_id")
    op.drop_column("blocks", "handle")
    op.drop_column("blocks", "name")
    _login_codes(primary="email")
