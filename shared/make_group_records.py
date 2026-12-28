"""Writes group_records.json, the examples for docs/GROUPS_PROTOCOL.md.

    backend/.venv/bin/python shared/make_group_records.py

Everything is derived from fixed secrets, so the output only changes with the protocol.
"""

import base64
import hashlib
import json
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

T = 1_800_000_000_000


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def sha(data) -> bytes:
    return hashlib.sha256(data.encode() if isinstance(data, str) else data).digest()


class Key:
    def __init__(self, seed: bytes):
        self.seed, self._key = seed, Ed25519PrivateKey.from_private_bytes(seed)
        self.id = b64(self._key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))

    def sign(self, text: str) -> str:
        return b64(self._key.sign(text.encode()))


def person(byte: int):
    secret = bytes([byte]) * 16
    code = base64.b32encode(secret + sha(secret)[:4]).decode()
    return secret, "-".join(code[i : i + 4] for i in range(0, 32, 4)), Key(sha(b"superbrain-identity-1\n" + secret))


def record(key: Key, group: str, kind: str, t: int, d: dict) -> dict:
    p = json.dumps({"v": 1, "g": group, "k": kind, "a": key.id, "t": t, "d": d}, ensure_ascii=False, separators=(",", ":"))
    return {"kind": kind, "id": b64(sha(p)), "p": p, "s": key.sign("superbrain-record-1\n" + p)}


def main() -> None:
    (asha_secret, asha_code, asha), (ravi_secret, ravi_code, ravi) = person(1), person(2)
    server = Key(bytes([3]) * 32)
    invite_secret = bytes([4]) * 16
    invite = Key(sha(b"superbrain-invite-1\n" + invite_secret))

    charter = record(asha, "", "charter", T, {
        "version": 1, "prev": None, "nonce": b64(bytes([5]) * 16), "owner": asha.id, "name": "Família 🍲",
        "photo": None, "epoch": 1, "members": [asha.id], "past": {}, "deleted": False})
    group = charter["id"]
    host_proof = server.sign(f"superbrain-host-1\n{group}\n{asha.id}")
    join_proof = invite.sign(f"superbrain-join-1\n{group}\n{ravi.id}")
    share = record(ravi, group, "share", T + 6000, {"url": "https://youtu.be/dQw4w9WgXcQ", "title": "A \"title\""})
    records = [
        charter,
        record(asha, group, "profile", T + 1000, {"name": "Asha", "photo": None}),
        record(asha, group, "host", T + 2000, {"server": server.id, "name": "Asha's server", "address": "https://asha.example", "on": True, "proof": host_proof}),
        record(asha, group, "invite", T + 3000, {"key": invite.id, "to": None, "epoch": 1, "expires": T + 7 * 86_400_000}),
        record(ravi, group, "join", T + 4000, {"key": invite.id, "proof": join_proof}),
        record(ravi, group, "profile", T + 5000, {"name": "Ravi", "photo": None}),
        share,
        record(server, group, "summary", T + 7000, {"link_id": "YT_dQw4w9WgXcQ", "title": "Title", "summary": "Line 1\nLine 2", "tags": ["one"], "category": "music", "thumbnail": None}),
        record(asha, group, "undo", T + 8000, {"shares": [share["id"]]}),
    ]

    body = json.dumps({"groups": {group: None}})
    text = f"superbrain-request-1\nPOST\n/g/v1/changes\n{server.id}\n{T}\n{b64(sha(body))}"
    request_sign = ravi.sign(text)
    reply = '{"in":[]}'
    payload = b64(json.dumps({"v": 1, "g": group, "s": b64(invite_secret), "h": [[server.id, "https://asha.example"]]}, separators=(",", ":")).encode())
    out = {
        "about": "Made by make_group_records.py. See docs/GROUPS_PROTOCOL.md",
        "people": [
            {"name": n, "secret": b64(s), "recovery_code": c, "seed": b64(k.seed), "id": k.id}
            for n, s, c, k in (("Asha", asha_secret, asha_code, asha), ("Ravi", ravi_secret, ravi_code, ravi))
        ],
        "server": {"seed": b64(server.seed), "id": server.id},
        "invite": {"secret": b64(invite_secret), "seed": b64(invite.seed), "key": invite.id, "payload": payload,
                   "link": f"https://asha.example/i#{payload}", "group": group, "person": ravi.id, "proof": join_proof},
        "host_proof": {"group": group, "person": asha.id, "proof": host_proof},
        "records": records,
        "request": {"by": ravi.id, "to": server.id, "method": "POST", "path": "/g/v1/changes", "time": T, "body": body, "sign": request_sign},
        "response": {"request_sign": request_sign, "status": 200, "body": reply,
                     "sign": server.sign(f"superbrain-response-1\n{request_sign}\n200\n{b64(sha(reply))}")},
    }
    path = Path(__file__).with_name("group_records.json")
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
