"""Uploaded pictures: checked, re-encoded to WebP and stored under random names."""

import io
import os
import re
import secrets
import threading
from pathlib import Path

from PIL import Image, ImageOps

from .errors import ApiError, invalid

MAX_BYTES = 5 * 1024 * 1024
MAX_PIXELS = 25_000_000
PHOTO_SIDE = 512
FORMATS = ("JPEG", "PNG", "WEBP")
NAME = re.compile(r"[A-Za-z0-9_-]{43}\.webp")

# A decoded picture can take 100 MB, so only a few at a time.
_decoding = threading.BoundedSemaphore(2)


def save(directory: Path, data: bytes, max_side: int = PHOTO_SIDE) -> str:
    """Re-encode `data` and return the new file's name. Metadata is dropped."""
    if len(data) > MAX_BYTES:
        raise invalid("Images can be 5 MB at most")
    with _decoding:
        try:
            # `formats` goes by content; open() reads only the header.
            with Image.open(io.BytesIO(data), formats=FORMATS) as source:
                if source.width * source.height > MAX_PIXELS:
                    raise invalid("The image has too many pixels")
                picture = ImageOps.exif_transpose(source)
                alpha = picture.mode in ("RGBA", "LA", "PA") or "transparency" in picture.info
                picture = picture.convert("RGBA" if alpha else "RGB")
            picture.thumbnail((max_side, max_side))
            picture.info.clear()
            encoded = io.BytesIO()
            picture.save(encoded, "WEBP", quality=82)
        except ApiError:
            raise
        except Exception:  # damaged files make Pillow raise many things
            raise invalid("Not a JPEG, PNG or WebP image") from None
    name = secrets.token_urlsafe(32) + ".webp"
    directory.mkdir(parents=True, exist_ok=True)
    partial = directory / (name + ".partial")
    partial.write_bytes(encoded.getvalue())
    os.replace(partial, directory / name)
    return name


def remove(directory: Path, *names: str | None) -> None:
    for name in names:
        if name and NAME.fullmatch(name):
            (directory / name).unlink(missing_ok=True)


def path_of(directory: Path, name: str) -> Path | None:
    if not NAME.fullmatch(name):
        return None
    path = directory / name
    return path if path.is_file() else None
