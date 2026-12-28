"""Group pictures: checked, re-encoded to WebP and named by their hash."""

import io
import threading

from PIL import Image, ImageOps

from groups import records

MAX_UPLOAD = 5 * 1024 * 1024
MAX_PIXELS = 25_000_000
SIDE = 512
MAX_STORED = 1024 * 1024  # a blob taken from another host
MAX_STORED_SIDE = 1024
FORMATS = ("JPEG", "PNG", "WEBP")  # not every rare parser Pillow has

# A decoded picture can take 100 MB, so only a few at a time
_decoding = threading.BoundedSemaphore(2)


class Busy(Exception):
    pass


def blob_hash(data: bytes) -> str:
    return records.sha(data)


def encode(data: bytes) -> bytes:
    """A 512 px WebP without metadata. Raises records.Invalid."""
    if len(data) > MAX_UPLOAD:
        raise records.Invalid("Images can be 5 MB at most")
    if not _decoding.acquire(timeout=5):
        raise Busy
    try:
        # `formats` goes by content; open() reads only the header
        with Image.open(io.BytesIO(data), formats=FORMATS) as source:
            if source.width * source.height > MAX_PIXELS:
                raise records.Invalid("The image has too many pixels")
            picture = ImageOps.exif_transpose(source)
            alpha = picture.mode in ("RGBA", "LA", "PA") or "transparency" in picture.info
            picture = picture.convert("RGBA" if alpha else "RGB")
        picture.thumbnail((SIDE, SIDE))
        picture.info.clear()
        out = io.BytesIO()
        picture.save(out, "WEBP", quality=82)
        return out.getvalue()
    except records.Invalid:
        raise
    except Exception:  # damaged files make Pillow raise many things
        raise records.Invalid("Not a JPEG, PNG or WebP image") from None
    finally:
        _decoding.release()


def is_stored_blob(data: bytes) -> bool:
    """Whether bytes made by another host are a WebP within the limits."""
    if len(data) > MAX_STORED:
        return False
    with _decoding:
        try:
            with Image.open(io.BytesIO(data), formats=("WEBP",)) as picture:
                if max(picture.size) > MAX_STORED_SIDE:
                    return False
                picture.load()
            return True
        except Exception:
            return False
