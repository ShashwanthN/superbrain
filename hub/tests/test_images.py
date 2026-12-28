import io
import socket
import uuid
from urllib.parse import urlsplit

import httpx
import pytest
from conftest import expect, picture, upload
from PIL import Image

from app import images, middleware


def stored(hub, person, data, name="x.png", content_type="image/png") -> tuple[str, Image.Image]:
    url = expect(person.put("/me/photo", files=upload(data, name, content_type)), 200)["photo_url"]
    path = url.removeprefix("https://hub.test")
    reply = hub.client.get(path)
    assert reply.status_code == 200
    assert reply.headers["content-type"] == "image/webp"
    assert reply.headers["x-content-type-options"] == "nosniff"
    assert reply.headers["cache-control"] == "public, max-age=31536000, immutable"
    return path, Image.open(io.BytesIO(reply.content))


@pytest.mark.parametrize("fmt,mode", [("JPEG", "RGB"), ("PNG", "RGBA"), ("WEBP", "RGB"), ("JPEG", "CMYK"), ("PNG", "P")])
def test_every_accepted_format_becomes_webp(hub, fmt, mode):
    # The name and type lie; the content decides.
    _, result = stored(hub, hub.user(), picture(fmt, (900, 600), mode), "a.gif", "text/html")
    assert result.format == "WEBP" and result.size == (512, 341)


def test_location_and_other_metadata_are_stripped(hub):
    exif = Image.Exif()
    exif[0x010F] = "SecretCamera"
    exif[0x0112] = 6  # turned on its side
    exif.get_ifd(0x8825)[2] = (51.0, 30.0, 0.0)
    data = picture("JPEG", (40, 20), exif=exif.tobytes(), comment=b"SecretComment")
    path, result = stored(hub, hub.user(), data)
    assert result.size == (20, 40)
    assert not result.getexif() and "exif" not in result.info and "xmp" not in result.info
    raw = hub.client.get(path).content
    assert b"Secret" not in raw and b"EXIF" not in raw


def test_what_is_refused(hub):
    person = hub.user()
    before = list(hub.settings.image_dir.iterdir())
    bad = {
        "gif": picture("GIF"),
        "bmp": picture("BMP"),
        "svg": b"<svg xmlns='http://www.w3.org/2000/svg'/>",
        "text": b"hello",
        "empty": b"",
        "cut short": picture("PNG", (300, 300))[:60],
        "too many pixels": picture("PNG", (6000, 5000), "1"),
        "too big": picture() + b"0" * images.MAX_BYTES,
        "far too big": b"0" * (images.MAX_BYTES * 2),
    }
    for label, data in bad.items():
        reply = person.put("/me/photo", files=upload(data))
        assert reply.status_code == 422, (label, reply.text)
    expect(person.put("/me/photo", files={"other": ("a.png", picture())}), 422, "invalid")
    expect(person.put("/me/photo", data={"file": "text"}), 422, "invalid")
    expect(person.put("/me/photo", json={}), 422, "invalid")
    reply = person.client.put(
        "/v1/me/photo",
        content=b"garbage",
        headers=person.headers | {"Content-Type": "multipart/form-data; boundary=x"},
    )
    assert reply.status_code == 422
    assert list(hub.settings.image_dir.iterdir()) == before


def test_a_large_body_is_refused_without_reading_it_all(hub):
    person = hub.user()

    def endless():
        for _ in range(3):
            yield b"x" * 40_000

    reply = person.client.post("/v1/groups", content=endless(), headers=person.headers)
    expect(reply, 422, "invalid")
    expect(person.post("/groups", {"name": "a" * 70_000}), 422, "invalid")
    expect(hub.client.post("/v1/auth/code", content=b"x" * 70_000), 422, "invalid")


def head_only(hub, method, path, headers, length=5_000_000):
    """The reply to a request whose body never comes."""
    lines = [f"{method} {path} HTTP/1.1", "Host: hub", f"Content-Length: {length}"]
    lines += [f"{name}: {value}" for name, value in headers.items()]
    address = urlsplit(hub.server.url)
    with socket.create_connection((address.hostname, address.port), timeout=5) as connection:
        connection.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        return int(connection.recv(4096).split()[1])


def test_large_bodies_are_read_only_after_the_checks(hub, monkeypatch):
    person, form = hub.user(), {"Content-Type": "multipart/form-data; boundary=x"}
    worker = hub.worker(person)
    photo, result = "/v1/me/photo", f"/v1/jobs/{uuid.uuid4()}/result"
    for bad in ({}, {"Authorization": "Bearer sbu_no"}):
        assert head_only(hub, "PUT", photo, form | bad) == 401
        assert head_only(hub, "POST", result, form | bad) == 401
    assert head_only(hub, "POST", result, form | worker.headers) == 409  # not its job
    assert head_only(hub, "PUT", photo, form | person.headers, length=9_000_000) == 422
    # Nor may a body take forever.
    monkeypatch.setattr(middleware, "LARGE_TIME", 0.2)
    monkeypatch.setattr(middleware, "SMALL_TIME", 0.2)
    assert head_only(hub, "PUT", photo, form | person.headers) == 422
    assert head_only(hub, "POST", "/v1/auth/code", {}, length=100) == 422


def test_an_upload_without_a_length_is_cut_off(hub):
    person = hub.user()

    def endless():
        yield b'--x\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\n'
        for _ in range(100):
            yield b"x" * 100_000

    headers = person.headers | {"Content-Type": "multipart/form-data; boundary=x"}
    try:
        reply = person.client.put("/v1/me/photo", content=endless(), headers=headers)
    except httpx.TransportError:  # cut off while still sending
        return
    expect(reply, 422, "invalid")


def test_a_busy_hub_says_so(hub, monkeypatch):
    person = hub.user()
    monkeypatch.setattr(images, "MAX_WAIT", 0.05)
    with images._decoding, images._decoding:
        reply = person.put("/me/photo", files=upload(picture()))
    expect(reply, 429, "slow_down")
    assert reply.headers["Retry-After"]
    expect(person.put("/me/photo", files=upload(picture())), 200)


def test_uploads_are_limited(hub):
    person = hub.user()
    replies = [person.put("/me/photo", files=upload(b"no")).status_code for _ in range(31)]
    assert replies == [422] * 30 + [429]


def test_only_stored_names_are_served(hub, tmp_path):
    outside = hub.settings.image_dir.parent / "secret.webp"
    outside.write_bytes(b"secret")
    (hub.settings.image_dir / "notes.txt").write_text("secret")
    for name in ("../secret.webp", "..%2Fsecret.webp", "%2e%2e%2fsecret.webp", "notes.txt", "a" * 43 + ".webp", "."):
        reply = hub.client.get(f"/v1/images/{name}")
        assert reply.status_code == 404 and b"secret" not in reply.content, name
    (hub.settings.image_dir / "notes.txt").unlink()
