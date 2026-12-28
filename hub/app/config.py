"""Settings from environment variables. See ../.env.example."""

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit


class SettingsError(Exception):
    pass


@dataclass(frozen=True)
class Smtp:
    host: str
    port: int
    security: str  # "starttls", "tls" or "none"
    user: str | None
    password: str | None = field(repr=False)
    sender: str


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    public_url: str
    secret_key: bytes = field(repr=False)
    image_dir: Path
    smtp: Smtp | None
    hub_name: str = "SuperBrain Hub"
    signup: str = "closed"
    allowed_emails: frozenset[str] = frozenset()
    trusted_proxies: int = 0
    dev_log_login_codes: bool = False
    host: str = "127.0.0.1"
    port: int = 8000

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Settings":
        env = os.environ if env is None else env

        def get(name: str, default: str = "") -> str:
            return env.get(name, "").strip() or default

        def need(name: str) -> str:
            value = get(name)
            if not value:
                raise SettingsError(f"{name} is required")
            return value

        def number(name: str, default: int) -> int:
            try:
                value = int(get(name, str(default)))
            except ValueError:
                raise SettingsError(f"{name} must be a whole number") from None
            if value < 0:
                raise SettingsError(f"{name} can't be negative")
            return value

        secret = need("SECRET_KEY")
        if len(secret) < 32:
            raise SettingsError("SECRET_KEY must be at least 32 characters")

        public_url = need("PUBLIC_URL").rstrip("/")
        parts = urlsplit(public_url)
        if (
            parts.scheme not in ("http", "https")
            or not parts.netloc
            or "@" in parts.netloc
            or parts.path
            or parts.query
            or parts.fragment
        ):
            raise SettingsError("PUBLIC_URL must be an origin, such as https://hub.example.com")

        signup = get("SIGNUP", "closed")
        if signup not in ("closed", "open"):
            raise SettingsError("SIGNUP must be closed or open")

        hub_name = get("HUB_NAME", "SuperBrain Hub")
        if not hub_name.isprintable():
            raise SettingsError("HUB_NAME must be a single line of text")

        dev = get("DEV_LOG_LOGIN_CODES", "false").lower()
        if dev not in ("true", "false"):
            raise SettingsError("DEV_LOG_LOGIN_CODES must be true or false")

        smtp = None
        if get("SMTP_HOST"):
            security = get("SMTP_SECURITY", "starttls")
            if security not in ("starttls", "tls", "none"):
                raise SettingsError("SMTP_SECURITY must be starttls, tls or none")
            smtp = Smtp(
                host=get("SMTP_HOST"),
                port=number("SMTP_PORT", 465 if security == "tls" else 587),
                security=security,
                user=get("SMTP_USER") or None,
                password=env.get("SMTP_PASSWORD") or None,
                sender=need("SMTP_FROM"),
            )
        if smtp is None and dev != "true":
            raise SettingsError(
                "SMTP_HOST and SMTP_FROM are required. "
                "For development only, DEV_LOG_LOGIN_CODES=true prints codes to the log"
            )
        if smtp is not None and dev == "true":
            raise SettingsError("Set either the SMTP settings or DEV_LOG_LOGIN_CODES, not both")

        database_url = need("DATABASE_URL")
        return cls(
            database_url=database_url,
            public_url=public_url,
            secret_key=secret.encode(),
            image_dir=Path(need("IMAGE_DIR")).expanduser().resolve(),
            smtp=smtp,
            hub_name=hub_name,
            signup=signup,
            allowed_emails=frozenset(
                e.strip().lower() for e in get("ALLOWED_EMAILS").split(",") if e.strip()
            ),
            trusted_proxies=number("TRUSTED_PROXIES", 0),
            dev_log_login_codes=dev == "true",
            host=get("HOST", "127.0.0.1"),
            port=number("PORT", 8000),
        )
