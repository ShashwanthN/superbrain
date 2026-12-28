"""
A small JPEG copy of a post's thumbnail, for a hub or for "Save to my brain".

A thumbnail is stored as a data: URI, a web address or a /static/ path. The
result carries no metadata. Any failure gives None: a post without a picture is
better than no post.
"""

import base64
import io
import logging
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

import requests
from PIL import Image, ImageOps

from core.url_guard import safe_get

logger = logging.getLogger(__name__)

MAX_BYTES = 8 * 1024 * 1024
FORMATS = ("JPEG", "PNG", "WEBP", "GIF")  # not every rare parser Pillow has
MAX_PIXELS = 40_000_000
MAX_SIDE = 640
TIMEOUT = 10
TOTAL_TIMEOUT = 30  # against a server that sends a byte at a time


def make_thumbnail(value: str, static_dir, hub_origins=()) -> bytes | None:
    """`hub_origins` are hubs the owner linked: their images may be on a private address."""
    if not value:
        return None
    try:
        data = _load(value, Path(static_dir), hub_origins)
        return _resize(data) if data else None
    except Exception as e:
        logger.warning("Thumbnail skipped: %s", type(e).__name__)
        return None


def _load(value: str, static_dir: Path, hub_origins) -> bytes | None:
    if value.startswith("data:image/"):
        encoded = value.partition(",")[2]
        return base64.b64decode(encoded) if len(encoded) <= MAX_BYTES * 2 else None

    if value.startswith("/static/"):
        path = (static_dir / value[len("/static/"):]).resolve()
        if not path.is_relative_to(static_dir.resolve()) or path.stat().st_size > MAX_BYTES:
            return None
        return path.read_bytes()

    if _is_hub_image(value, hub_origins):
        with requests.Session() as session:
            session.trust_env = False
            return _read(session.get(value, timeout=TIMEOUT, stream=True, allow_redirects=False))

    return _read(safe_get(value, timeout=TIMEOUT, stream=True))


def _is_hub_image(url: str, hub_origins) -> bool:
    parts = urlsplit(url)
    origin = f"{parts.scheme}://{parts.netloc}".lower()
    return (origin in hub_origins and parts.path.startswith("/v1/images/")
            and ".." not in unquote(parts.path) and "\\" not in url)


def _read(response) -> bytes | None:
    deadline = time.monotonic() + TOTAL_TIMEOUT
    try:
        if response.status_code != 200:
            return None
        data = bytearray()
        for chunk in response.iter_content(64 * 1024):
            data += chunk
            if len(data) > MAX_BYTES or time.monotonic() > deadline:
                return None
        return bytes(data)
    finally:
        response.close()


def _resize(data: bytes) -> bytes | None:
    with Image.open(io.BytesIO(data), formats=FORMATS) as source:
        if source.width * source.height > MAX_PIXELS:
            return None
        image = ImageOps.exif_transpose(source).convert("RGB")
    image.thumbnail((MAX_SIDE, MAX_SIDE))
    image.info.clear()  # comments and the like would be copied into the JPEG
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=80)
    return out.getvalue()
