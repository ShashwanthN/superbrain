"""
Locks between the server's processes (uvicorn runs several).

The operating system drops a file lock the moment its process dies, so a held
lock means "that process is still there". Unlike a PID or a heartbeat it is not
fooled by reused PIDs, container restarts, clock changes or a sleeping laptop.
It only works between processes of one machine, which SQLite in WAL mode
requires anyway.
"""

import os
import threading
import time
import uuid
from pathlib import Path

if os.name == "nt":
    import msvcrt

    def _try_lock(fd: int) -> bool:
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False
else:
    import fcntl

    def _try_lock(fd: int) -> bool:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False


def lock_dir(db_path) -> Path:
    """Where the lock files for one database live."""
    db_path = Path(db_path)
    # Not "<name>.db..." : reset.py deletes everything matching that
    path = db_path.parent / f"{db_path.stem}-locks"
    path.mkdir(parents=True, exist_ok=True)
    ignore = path / ".gitignore"
    if not ignore.exists():
        ignore.write_text("*\n")
    return path


class ProcessLock:
    """An exclusive lock on a file, held until release() or process exit."""

    def __init__(self, path):
        self.path = Path(path)
        self._fd = None
        self._guard = threading.Lock()

    def acquire(self, blocking: bool = False) -> bool:
        """True if this object holds the lock. Cheap to call again."""
        with self._guard:
            if self._fd is not None:
                return True
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
            while not _try_lock(fd):
                if not blocking:
                    os.close(fd)
                    return False
                time.sleep(0.05)
            self._fd = fd
            return True

    def release(self):
        with self._guard:
            if self._fd is not None:
                os.close(self._fd)
                self._fd = None

    def __enter__(self):
        self.acquire(blocking=True)
        return self

    def __exit__(self, *exc):
        self.release()


# ── Who owns a claimed queue row ───────────────────────────────────────────

_PROCESS_ID = uuid.uuid4().hex
_held: dict = {}  # lock dir -> this process's ProcessLock
_held_guard = threading.Lock()


def new_claim(directory: Path) -> str:
    """A unique claim string that stays 'alive' as long as this process does."""
    with _held_guard:
        if directory not in _held:
            lock = ProcessLock(directory / f"{_PROCESS_ID}.lock")
            if not lock.acquire():
                raise OSError(f"Cannot lock {lock.path}")
            _held[directory] = lock
    return f"{_PROCESS_ID}:{uuid.uuid4().hex}"


def claim_is_alive(directory: Path, claim) -> bool:
    """False once the process that made `claim` is gone."""
    owner = (claim or "").partition(":")[0]
    if not owner:
        return False  # claimed by a version that recorded no owner
    if owner == _PROCESS_ID:
        return True
    path = directory / f"{owner}.lock"
    try:
        fd = os.open(path, os.O_RDWR)
    except FileNotFoundError:
        return False
    except OSError:
        return True  # can't tell, so don't take the work away
    try:
        if not _try_lock(fd):
            return True
    except OSError:
        return True
    finally:
        os.close(fd)
    try:
        path.unlink()
    except OSError:
        pass
    return False
