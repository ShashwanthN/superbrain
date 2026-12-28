"""GET /i/{code}: the page people share. No scripts, nothing loaded from anywhere."""

import base64
import hashlib
from html import escape
from urllib.parse import urlencode

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse

from .. import ratelimit
from ..deps import Db
from ..errors import ApiError
from ..models import Group
from .joining import find_invite

router = APIRouter()

STYLE = (
    "body{font-family:system-ui,sans-serif;max-width:24rem;margin:15vh auto;padding:0 1rem;"
    "text-align:center;overflow-wrap:anywhere}"
    "a{display:inline-block;margin-top:1rem;padding:.8rem 1.4rem;border-radius:.6rem;"
    "background:#222;color:#fff;text-decoration:none}"
)
_STYLE_HASH = base64.b64encode(hashlib.sha256(STYLE.encode()).digest()).decode()
HEADERS = {
    "Content-Security-Policy": (
        f"default-src 'none'; style-src 'sha256-{_STYLE_HASH}'; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
}


def _page(title: str, body: str, status: int = 200, extra: dict | None = None) -> HTMLResponse:
    html = (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<meta name="robots" content="noindex,nofollow">'
        '<meta name="referrer" content="no-referrer">'
        f"<title>{title}</title><style>{STYLE}</style></head><body>{body}</body></html>"
    )
    return HTMLResponse(html, status_code=status, headers=HEADERS | (extra or {}))


@router.get("/i/{code}")
def invite_page(code: str, request: Request, db: Db):
    try:
        ratelimit.hit(db, request, "invite_view", ratelimit.client_address(request))
    except ApiError as error:
        return _page("Slow down", "<p>Too many tries. Wait a little.</p>", 429, error.headers)
    invite = find_invite(db, code)
    group = db.get(Group, invite.group_id) if invite else None
    if group is None:
        return _page("Invite", "<p>This invite is no longer valid.</p>", 404)
    link = "superbrain://invite?" + urlencode(
        {"hub": request.app.state.settings.public_url, "code": code}
    )
    return _page(
        "Group invite",
        f"<p>You're invited to join</p><h1>{escape(group.name)}</h1>"
        f'<a href="{escape(link)}">Open in SuperBrain</a>',
    )
