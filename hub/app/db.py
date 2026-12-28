"""Database engine and the per-request session."""

from collections.abc import Iterator

from fastapi import Request
from sqlalchemy import Engine, create_engine
from sqlalchemy.orm import Session


def sqlalchemy_url(url: str) -> str:
    """Use psycopg 3 for plain postgres:// and postgresql:// addresses."""
    for prefix in ("postgres://", "postgresql://"):
        if url.startswith(prefix):
            return "postgresql+psycopg://" + url[len(prefix) :]
    return url


def make_engine(url: str) -> Engine:
    # hide_parameters keeps emails and hashes out of error messages.
    return create_engine(
        sqlalchemy_url(url),
        pool_size=20,
        max_overflow=30,
        pool_pre_ping=True,
        hide_parameters=True,
    )


def get_db(request: Request) -> Iterator[Session]:
    """One session per request. Routes commit; anything left over is rolled back."""
    with Session(request.app.state.engine, expire_on_commit=False) as session:
        yield session
