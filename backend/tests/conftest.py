"""Point the tests at a throwaway database and token.

Importing `api` opens the database and starts the queue worker, so without
this a test run would touch the real ones and could launch real analyses.
"""

import os
import tempfile
from pathlib import Path

_dir = Path(tempfile.mkdtemp(prefix="superbrain-tests-"))
os.environ["DATABASE_PATH"] = str(_dir / "superbrain.db")
os.environ["TOKEN_FILE"] = str(_dir / "token.txt")
# Nor the server key and the tunnel's address
os.environ["GROUPS_KEY_FILE"] = str(_dir / "server.key")
os.environ["PUBLIC_ADDRESS_FILE"] = str(_dir / "public_address")
os.environ.pop("GROUPS_DB_PATH", None)  # it goes next to DATABASE_PATH
os.environ.pop("GROUPS_ALLOW_LOCAL", None)
