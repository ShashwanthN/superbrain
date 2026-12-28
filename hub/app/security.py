"""Random secrets, their hashes, and the clock."""

import hashlib
import hmac
import secrets
from datetime import UTC, datetime

PHONE_PREFIX = "sbu_"
SERVER_PREFIX = "sbs_"


def now() -> datetime:
    return datetime.now(UTC)


def new_phone_key() -> str:
    return PHONE_PREFIX + secrets.token_urlsafe(32)


def new_server_key() -> str:
    return SERVER_PREFIX + secrets.token_urlsafe(32)


def new_invite_code() -> str:
    return secrets.token_urlsafe(16)  # 128 bits


def new_login_code() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def token_hash(token: str) -> bytes:
    """For long random secrets (keys, invite codes), which can't be guessed."""
    return hashlib.sha256(token.encode("utf-8", "surrogatepass")).digest()


def keyed_hash(secret: bytes, purpose: str, *values: str) -> bytes:
    """For guessable values (6-digit codes, emails, addresses)."""
    message = "\0".join((purpose, *values)).encode("utf-8", "surrogatepass")
    return hmac.new(secret, message, hashlib.sha256).digest()
