"""
Stands in for main.py in tests that run real processes: no network, no AI.

Takes STUB_SECONDS, then saves like main.py does. Every start and end is
appended to STUB_LOG.
"""

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from core.database import Database  # noqa: E402
from core.link_checker import validate_link  # noqa: E402
from core.parent_watch import exit_when_parent_dies  # noqa: E402


def log(event, shortcode):
    with open(os.environ["STUB_LOG"], "a") as f:
        f.write(f"{event} {shortcode} {os.getpid()} {os.getppid()} {time.time()}\n")


if __name__ == "__main__":
    exit_when_parent_dies()
    url = sys.argv[1]
    shortcode = validate_link(url)["shortcode"]
    db = Database()
    db.claim = os.environ["SUPERBRAIN_CLAIM"]
    log("start", shortcode)
    time.sleep(float(os.environ.get("STUB_SECONDS", "0.5")))
    if os.environ["SUPERBRAIN_FORCE"] or not db.check_cache(shortcode):
        db.save_analysis(shortcode, url, "user", "Stubbed", "Summary", ["tag"], "", "other")
    log("end", shortcode)
