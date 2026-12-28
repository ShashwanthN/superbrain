"""
One server process for tests/test_processes.py: imports the real api module
with main.py swapped for the stub, then answers commands on stdin.
"""

import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
STUB = str(Path(__file__).with_name("stub_analysis.py"))


class StubbedPopen(subprocess.Popen):
    def __init__(self, args, *rest, **kwargs):
        if args[1:2] == ["main.py"]:
            args = [args[0], STUB, *args[2:]]
        super().__init__(args, *rest, **kwargs)


def reply(value):
    print("@@" + json.dumps(value), flush=True)


if __name__ == "__main__":
    subprocess.Popen = StubbedPopen
    if "--wait-for-go" in sys.argv:
        reply("ready")
        sys.stdin.readline()

    import api
    from fastapi.testclient import TestClient

    client = TestClient(api.app)
    reply({"token": api.API_TOKEN, "connected": api.db.is_connected()})

    for line in sys.stdin:
        command, *args = line.split()
        if command == "leader":
            reply(api.is_leader())
        elif command == "claim":  # hold a slot the way a direct request does
            reply(api.db.mark_processing(args[0], args[1]))
        elif command == "auth":
            reply(client.get("/queue-status", headers={"X-API-Key": args[0]}).status_code)
