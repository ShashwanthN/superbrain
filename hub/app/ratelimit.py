"""Fixed-window rate limits, kept in Postgres so that several processes share them."""

import ipaddress
import math
from datetime import UTC, datetime, timedelta

from fastapi import Request
from sqlalchemy import delete
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from .errors import ApiError
from .models import RateLimit
from .security import keyed_hash, now

HOUR = 3600
DAY = 86400

# name: (hits allowed, window in seconds)
LIMITS: dict[str, tuple[int, int]] = {
    "code_address": (20, HOUR),
    # Per email and address, so that nobody can use up another person's.
    "code_email_hour": (5, HOUR),
    "code_email_day": (10, DAY),
    # Per email, from anywhere: bounds mail to one person, and guesses at their codes.
    "code_everyone_hour": (20, HOUR),
    "code_everyone_day": (30, DAY),
    "verify_address": (60, HOUR),
    "invite_view": (120, HOUR),
    "people": (60, 60),
    "request_create": (100, DAY),
    "invite_create": (100, DAY),
    "upload": (30, HOUR),
    "share": (600, HOUR),  # shares and undos; a phone may send a week's queue at once
    "post_retry": (100, DAY),
    "server_create": (50, DAY),
    "job_claim": (1200, HOUR),  # per server, as is the next
    "job_call": (1200, HOUR),
    "changes": (1200, HOUR),  # per phone
    "export": (20, HOUR),
}


def hit(db: Session, request: Request, name: str, who: str) -> None:
    """Count one use of `name` by `who`; raise 429 once over the limit.

    Commits, so call it before taking any lock. The hit then counts even if the
    request fails later.
    """
    limit, window = LIMITS[name]
    at = now()
    end = datetime.fromtimestamp((int(at.timestamp()) // window + 1) * window, UTC)
    secret = request.app.state.settings.secret_key
    bucket = f"{name}:{keyed_hash(secret, 'limit', who).hex()}"
    statement = insert(RateLimit).values(bucket=bucket, window_end=end, count=1)
    statement = statement.on_conflict_do_update(
        index_elements=[RateLimit.bucket, RateLimit.window_end],
        set_={"count": RateLimit.count + 1},
    ).returning(RateLimit.count)
    count = db.execute(statement).scalar_one()
    db.commit()
    if count > limit:
        wait = max(1, math.ceil((end - at).total_seconds()))
        raise ApiError(
            429, "slow_down", "Too many tries, wait a little", headers={"Retry-After": str(wait)}
        )


def forget_old(engine) -> None:
    with engine.begin() as connection:
        connection.execute(delete(RateLimit).where(RateLimit.window_end < now() - timedelta(hours=1)))


def client_address(request: Request) -> str:
    """The caller's address. Each trusted proxy appends one X-Forwarded-For entry,
    so only the last TRUSTED_PROXIES entries can be believed."""
    address = request.client.host if request.client else "unknown"
    hops = request.app.state.settings.trusted_proxies
    if hops:
        entries = [
            entry.strip()
            for header in request.headers.getlist("x-forwarded-for")
            for entry in header.split(",")
        ]
        if len(entries) >= hops and _parse(entries[-hops]) is not None:
            address = entries[-hops]
    parsed = _parse(address)
    if parsed is None:
        return address
    if parsed.version == 6:
        if parsed.ipv4_mapped:
            return str(parsed.ipv4_mapped)
        # One network usually holds a whole /64.
        return str(ipaddress.ip_network((parsed, 64), strict=False))
    return str(parsed)


def _parse(address: str):
    try:
        return ipaddress.ip_address(address)
    except ValueError:
        return None
