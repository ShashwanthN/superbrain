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
