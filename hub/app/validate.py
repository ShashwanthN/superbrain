"""Checks on text that people type."""

import re
import unicodedata
import uuid

from .errors import invalid, not_found

HANDLE = re.compile(r"[a-z0-9_]{3,20}")
_EMAIL = re.compile(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+")


def path_id(value: str) -> uuid.UUID:
    """An ID in a path. One that can't exist is simply not found."""
    try:
        return uuid.UUID(value)
    except ValueError:
        raise not_found() from None


def line(value: str, limit: int, what: str) -> str:
    """One line of 1 to `limit` characters."""
    value = value.strip()
    if not 1 <= len(value) <= limit:
        raise invalid(f"{what} must be 1 to {limit} characters")
    # Control characters, lone surrogates and line separators.
    if any(unicodedata.category(c) in ("Cc", "Cs", "Zl", "Zp") for c in value):
        raise invalid(f"{what} has characters that aren't allowed")
    return value


def email(value: str) -> str:
    value = value.strip().lower()
    if len(value) > 254 or not _EMAIL.fullmatch(value):
        raise invalid("That isn't an email address")
    return value


def cleaned(value: str | None, limit: int, *, lines: bool = False) -> str | None:
    """Text the hub passes on: control characters dropped, cut to `limit`, or None."""
    if value is None:
        return None
    if not lines:
        value = " ".join(value.split())
    kept = "".join(
        c for c in value if c in "\n\t" or unicodedata.category(c) not in ("Cc", "Cs")
    )
    return kept.strip()[:limit].strip() or None
