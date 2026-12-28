"""This server as a host: its key, name, public address and daily limit."""

import os
import secrets
from pathlib import Path

from core.process_lock import ProcessLock
from groups import records

_BACKEND = Path(__file__).resolve().parent.parent
DEFAULT_NAME = "SuperBrain server"
DEFAULT_DAILY_LIMIT = 30


class Config:
    def __init__(self, store, key_file=None, address_file=None):
        self.store = store
        self.key_file = Path(key_file or os.getenv("GROUPS_KEY_FILE") or _BACKEND / "config" / "server.key")
        # start.py writes the tunnel's address here
        self.address_file = Path(address_file or os.getenv("PUBLIC_ADDRESS_FILE")
                                 or _BACKEND / "config" / "public_address")
        self._key = None

    @property
    def key(self) -> records.Key:
        """Made the first time it is needed, and never changed."""
        if self._key is None:
            with ProcessLock(self.store.locks / "key.lock"):
                if not self.key_file.exists():
                    self.key_file.parent.mkdir(parents=True, exist_ok=True)
                    fd = os.open(self.key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    with os.fdopen(fd, "w") as f:
                        f.write(records.b64(secrets.token_bytes(32)))
                        f.flush()
                        os.fsync(f.fileno())
                # A damaged file raises: a new key would silently be a new server
                self._key = records.Key(records.unb64(self.key_file.read_text().strip(), 32))
        return self._key

    @property
    def id(self) -> str:
        return self.key.id

    @property
    def name(self) -> str:
        return self.store.meta("name") or DEFAULT_NAME

    @property
    def daily_limit(self) -> int:
        return int(self.store.meta("daily_limit", DEFAULT_DAILY_LIMIT))

    @property
    def address(self) -> str | None:
        """One set by hand wins over the tunnel's."""
        found = self.store.meta("address")
        if not found:
            try:
                found = self.address_file.read_text(encoding="utf-8").strip()
            except OSError:
                return None
        try:
            return records.normalize_origin(found) if found else None
        except ValueError:
            return None
