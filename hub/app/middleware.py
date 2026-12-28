"""Outermost wrapper: request size limit, safe default headers and a quiet 500."""

import logging
import re
import traceback

from starlette.datastructures import MutableHeaders

from .errors import error_response
from .images import MAX_BYTES

log = logging.getLogger("hub")

SMALL_BODY = 64 * 1024
# Routes that take a file, with room for the multipart wrapping.
UPLOADS = re.compile(r"/v1/(me|groups/[^/]+)/photo")
# A job's result also carries a summary of up to 20,000 characters.
RESULTS = re.compile(r"/v1/jobs/[^/]+/result")


class Guard:
    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        started = False

        async def send_with_headers(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                headers = MutableHeaders(scope=message)
                headers.setdefault("X-Content-Type-Options", "nosniff")
                headers.setdefault("Cache-Control", "no-store")
                headers.setdefault("Referrer-Policy", "no-referrer")
            await send(message)

        limit = SMALL_BODY
        if UPLOADS.fullmatch(scope["path"]):
            limit = MAX_BYTES + SMALL_BODY
        elif RESULTS.fullmatch(scope["path"]):
            limit = MAX_BYTES + 8 * SMALL_BODY
        body = await _read(scope, receive, limit)
        if body is None:
            response = error_response(422, "invalid", "The request is too large")
            return await response(scope, receive, send_with_headers)

        replayed = False

        async def replay():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        try:
            await self.app(scope, replay, send_with_headers)
        except Exception as error:
            # Messages can quote values, so log only the type and where it happened.
            where = "".join(traceback.format_tb(error.__traceback__))
            log.error("Request failed: %s\n%s", type(error).__name__, where)
            if not started:
                response = error_response(500, "server_error", "Something went wrong")
                await response(scope, receive, send_with_headers)


async def _read(scope, receive, limit: int) -> bytes | None:
    """The whole body, or None as soon as it passes `limit`."""
    for name, value in scope["headers"]:
        if name == b"content-length" and value.isdigit() and int(value) > limit:
            return None
    body = bytearray()
    while True:
        message = await receive()
        if message["type"] != "http.request":
            break
        body += message.get("body", b"")
        if len(body) > limit:
            return None
        if not message.get("more_body"):
            break
    return bytes(body)
