#!/usr/bin/env python3
"""Downloads outside the page analyzer must not reach private addresses either."""

import io
import sys
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import core.database as database_module  # noqa: E402
import core.url_guard as url_guard  # noqa: E402
import api  # noqa: E402
from analyzers.caption import get_caption  # noqa: E402


@pytest.fixture
def local_server():
    """A server on loopback that records what it was asked for."""
    hits = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"image-bytes")

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", hits
    server.shutdown()
    server.server_close()


@pytest.fixture
def db(monkeypatch, tmp_path):
    monkeypatch.setattr(database_module, "DB_PATH", tmp_path / "superbrain.db")
    database = database_module.Database()
    monkeypatch.setattr(database_module, "_db_instance", database)
    yield database
    database.close()


def export_zip(db, thumbnail):
    db.save_analysis("WP_1", "https://example.com/", "", "T", "S", [], "", "other",
                     thumbnail=thumbnail)
    response = TestClient(api.app).get(
        "/export", params={"format": "zip"}, headers={"X-API-Key": api.API_TOKEN})
    assert response.status_code == 200
    return zipfile.ZipFile(io.BytesIO(response.content)).namelist()


def test_export_skips_private_thumbnail(db, local_server):
    base, hits = local_server
    assert export_zip(db, f"{base}/router.jpg") == ["superbrain_export.json"]
    assert hits == []


def test_export_still_bundles_public_thumbnail(db, local_server, monkeypatch):
    base, hits = local_server
    monkeypatch.setattr(url_guard, "is_public_ip", lambda addr: True)
    assert "thumbnails/WP_1.jpg" in export_zip(db, f"{base}/a.jpg")
    assert hits == ["/a.jpg"]


def test_caption_does_not_fetch_private_address(local_server):
    base, hits = local_server
    assert get_caption(f"{base}/instagram.com/p/abc/").startswith("❌")
    assert hits == []
