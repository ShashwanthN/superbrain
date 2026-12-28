"""
One hosting server for tests/test_group_hosts.py: the real app under uvicorn on
127.0.0.1, with main.py swapped for the stub and the waits shortened.
"""

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tests.process_helper import StubbedPopen  # noqa: E402

if __name__ == "__main__":
    subprocess.Popen = StubbedPopen
    from groups import analysis, sync

    sync.TICK, sync.WAIT, sync.CATCH_UP = 0.1, 3, 5
    sync.BACKOFF, sync.BACKOFF_MAX = 0.2, 1
    analysis.AFTER, analysis.STEP = 1, 3

    import uvicorn

    import api

    uvicorn.run(api.app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning",
                timeout_graceful_shutdown=1)
