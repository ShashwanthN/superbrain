"""
Reading and writing the Access Token file, which several processes share.

Standard library only: start.py uses it before the dependencies are installed.
"""

import errno
import os
import tempfile
import time
from pathlib import Path


def is_valid_token(token: str) -> bool:
    """Exactly 8 alphanumeric characters."""
    return len(token) == 8 and token.isalnum()


def _retrying(action):
    # Windows refuses to open or replace a file for the instant another
    # process is doing the other
    for attempt in range(20):
        try:
            return action()
        except PermissionError:
            if attempt == 19:
                raise
            time.sleep(0.01)


def read_token(path) -> str:
    """The token in the file, or '' if it is missing or not a valid token."""
    try:
        content = _retrying(lambda: Path(path).read_text(encoding="utf-8", errors="ignore")).strip()
    except OSError:
        return ""
    return content if is_valid_token(content) else ""


def write_token(path, token: str):
    """Replace the file in one step, so no reader sees half a token."""
    path = Path(os.path.realpath(path))
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".token-", suffix=".tmp")  # mode 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token)
            f.flush()
            os.fsync(f.fileno())
        try:
            _retrying(lambda: os.replace(temp, path))
        except OSError as e:
            if e.errno != errno.EBUSY:
                raise
            path.write_text(token, encoding="utf-8")  # a single file mounted into a container
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
