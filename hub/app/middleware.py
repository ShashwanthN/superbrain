"""Outermost wrapper: request size and time limits, safe headers and a quiet 500."""

import asyncio
import logging
import re
import traceback

from starlette.datastructures import MutableHeaders

from .errors import ApiError, error_response, invalid
from .images import MAX_BYTES

log = logging.getLogger("hub")

SMALL_BODY = 64 * 1024
# Seconds a whole body may take to arrive.
SMALL_TIME = 30
LARGE_TIME = 180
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

        try:
            if UPLOADS.fullmatch(scope["path"]):
                incoming = _limited(scope, receive, MAX_BYTES + SMALL_BODY, LARGE_TIME)
            elif RESULTS.fullmatch(scope["path"]):
                incoming = _limited(scope, receive, MAX_BYTES + 8 * SMALL_BODY, LARGE_TIME)
            else:
                small = _limited(scope, receive, SMALL_BODY, SMALL_TIME)
                incoming = _replayed(await _read(small), receive)
        except ApiError as error:
            response = error_response(error.status, error.code, error.message)
            return await response(scope, receive, send_with_headers)

        try:
            await self.app(scope, incoming, send_with_headers)
        except Exception as error:
            # Messages can quote values, so log only the type and where it happened.
            where = "".join(traceback.format_tb(error.__traceback__))
            log.error("Request failed: %s\n%s", type(error).__name__, where)
            if not started:
                response = error_response(500, "server_error", "Something went wrong")
                await response(scope, receive, send_with_headers)


def _limited(scope, receive, limit: int, seconds: float):
    """`receive`, raising ApiError once the body is too large or too slow.

    A large body is handed on as it arrives, not collected here: its route checks who
    is asking before it reads any of it.
    """
    for name, value in scope["headers"]:
        if name == b"content-length" and value.isdigit() and int(value) > limit:
            raise invalid("The request is too large")
    size, done, deadline = 0, False, None

    async def limited():
        nonlocal size, done, deadline
        if done:
            return await receive()
        clock = asyncio.get_running_loop().time
        deadline = deadline or clock() + seconds
        try:
            async with asyncio.timeout_at(deadline):
                message = await receive()
        except TimeoutError:
            raise invalid("The request took too long to arrive") from None
        size += len(message.get("body", b""))
        done = message["type"] != "http.request" or not message.get("more_body")
        if size > limit:
            raise invalid("The request is too large")
        return message

    return limited


async def _read(receive) -> bytes:
    body = bytearray()
    while True:
        message = await receive()
        if message["type"] != "http.request":
            break
        body += message.get("body", b"")
        if not message.get("more_body"):
            break
    return bytes(body)


def _replayed(body: bytes, receive):
    replayed = False

    async def replay():
        nonlocal replayed
        if not replayed:
            replayed = True
            return {"type": "http.request", "body": body, "more_body": False}
        return await receive()

    return replay
