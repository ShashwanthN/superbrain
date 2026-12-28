"""A private throwaway Postgres, and a real hub server talking to it."""

import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

import httpx
import pytest
import uvicorn
from alembic import command
from alembic.config import Config
from PIL import Image
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app import links
from app.config import Settings
from app.main import create_app
from app.models import Base, Device, Group, Membership, User
from app.security import new_phone_key, now, token_hash

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_URL = "https://hub.test"


def pg_bin(name: str) -> str:
    folder = os.environ.get("PG_BIN", "/opt/homebrew/bin")
    found = shutil.which(name, path=folder) or shutil.which(name)
    if not found:
        pytest.exit(f"{name} not found; set PG_BIN to Postgres's bin folder", returncode=2)
    return found


@pytest.fixture(scope="session")
def postgres():
    """A new cluster on a unix socket in a temporary folder. Nothing else is touched."""
    for name in [n for n in os.environ if n.startswith("PG") and n != "PG_BIN"]:
        del os.environ[name]
    # /tmp keeps the socket path within the system's length limit.
    folder = Path(tempfile.mkdtemp(prefix="hubpg-", dir="/tmp"))
    data = str(folder / "data")
    env = os.environ | {"LC_ALL": "C"}

    def run(*args):
        subprocess.run(args, check=True, stdout=subprocess.DEVNULL, env=env)

    try:
        run(pg_bin("initdb"), "-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C")
        options = f"-k {folder} -h '' -c fsync=off -c max_connections=200"
        run(pg_bin("pg_ctl"), "-D", data, "-o", options, "-l", str(folder / "log"), "-w", "start")
        try:
            yield folder
        finally:
            run(pg_bin("pg_ctl"), "-D", data, "-m", "immediate", "-w", "stop")
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def new_database(folder: Path) -> str:
    name = "hub_" + uuid.uuid4().hex[:8]
    admin = create_engine(
        f"postgresql+psycopg://postgres@/postgres?host={folder}", isolation_level="AUTOCOMMIT"
    )
    with admin.connect() as connection:
        connection.execute(text(f"CREATE DATABASE {name}"))
    admin.dispose()
    return f"postgresql://postgres@/{name}?host={folder}"


def alembic_config(url: str) -> Config:
    config = Config(str(ROOT / "alembic.ini"))
    config.attributes["database_url"] = url
    config.attributes["quiet"] = True
    return config


@pytest.fixture(scope="session")
def database_url(postgres):
    url = new_database(postgres)
    command.upgrade(alembic_config(url), "head")
    return url


class Outbox:
    def __init__(self):
        self.sent: list[tuple[str, str]] = []

    def send_code(self, email, code):
        self.sent.append((email, code))


class Server:
    def __init__(self, settings: Settings, access_log: bool = False):
        self.app = create_app(settings)
        self.app.state.mailer = self.outbox = Outbox()
        config = uvicorn.Config(
            self.app,
            host="127.0.0.1",
            port=0,
            log_config=None,
            access_log=access_log,
            proxy_headers=False,
        )
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)
        self.thread.start()
        deadline = time.monotonic() + 10
        while not self.server.started:
            assert self.thread.is_alive() and time.monotonic() < deadline, "server did not start"
            time.sleep(0.005)
        port = self.server.servers[0].sockets[0].getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        self.client = httpx.Client(base_url=self.url, timeout=30)

    def stop(self):
        self.client.close()
        self.server.should_exit = True
        self.thread.join(10)


def make_settings(database_url: str, image_dir: Path, **changes) -> Settings:
    values = {
        "database_url": database_url,
        "public_url": PUBLIC_URL,
        "secret_key": b"test-secret-" * 4,
        "image_dir": image_dir,
        "smtp": None,
        "dev_log_login_codes": True,
    } | changes
    return Settings(**values)


class Actor:
    """Someone signed in."""

    def __init__(self, client: httpx.Client, user: User, key: str):
        self.client = client
        self.id = str(user.id)
        self.email = user.email
        self.name = user.name
        self.key = key
        self.headers = {"Authorization": f"Bearer {key}"}

    def request(self, method, path, **kwargs):
        return self.client.request(method, "/v1" + path, headers=self.headers, **kwargs)

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)

    def post(self, path, json=None, **kwargs):
        return self.request("POST", path, json=json, **kwargs)

    def put(self, path, **kwargs):
        return self.request("PUT", path, **kwargs)

    def patch(self, path, json=None):
        return self.request("PATCH", path, json=json)

    def delete(self, path, **kwargs):
        return self.request("DELETE", path, **kwargs)


class Worker:
    """A linked server."""

    def __init__(self, client: httpx.Client, reply: dict):
        self.client = client
        self.id = reply["id"]
        self.key = reply["key"]
        self.headers = {"Authorization": f"Bearer {reply['key']}"}

    def post(self, path, **kwargs):
        return self.client.post("/v1" + path, headers=self.headers, **kwargs)

    def claim(self, wait: float = 0):
        return self.post("/jobs/claim", json={"wait": wait})

    def job(self) -> dict:
        return expect(self.claim(), 200)

    def renew(self, job: dict):
        return self.post(f"/jobs/{job['id']}/renew")

    def fail(self, job: dict, retry: bool = True, **extra):
        return self.post(f"/jobs/{job['id']}/fail", json={"reason": "no luck", "retry": retry} | extra)

    def result(self, job: dict, thumbnail: bytes | None = None, **fields):
        result = {
            "link_id": job["link_id"],
            "title": "A title",
            "summary": "A summary",
            "tags": ["one"],
            "category": "cooking",
            "content_type": links.kind(job["link_id"]),
        } | fields
        files = {"result": (None, json.dumps(result))}
        if thumbnail is not None:
            files["thumbnail"] = ("t.png", thumbnail, "image/png")
        return self.post(f"/jobs/{job['id']}/result", files=files)


class Hub:
    def __init__(self, server: Server):
        self.server = server
        self.client = server.client
        self.app = server.app
        self.settings = server.app.state.settings
        self.outbox = server.outbox
        self.count = 0
        self.request_ids: dict[str, str] = {}  # the last one per email

    def db(self) -> Session:
        return Session(self.app.state.engine, expire_on_commit=False)

    def sql(self, statement: str, **params):
        with self.app.state.engine.begin() as connection:
            result = connection.execute(text(statement), params)
            return result.fetchall() if result.returns_rows else None

    def user(self, handle: str | None = None, public: bool = False, name: str | None = None) -> Actor:
        """Put an account and a signed-in phone straight into the database."""
        self.count += 1
        email = f"person{self.count}@example.com"
        key = new_phone_key()
        with self.db() as db:
            user = User(
                email=email,
                name=name or f"Person {self.count}",
                handle=handle,
                is_public=public,
                created_at=now(),
            )
            db.add(user)
            db.flush()
            db.add(
                Device(
                    user_id=user.id,
                    key_hash=token_hash(key),
                    name="Test phone",
                    created_at=now(),
                    last_seen=now(),
                )
            )
            db.commit()
        return Actor(self.client, user, key)

    def group(self, owner: Actor, *members: Actor, name: str = "Family") -> str:
        response = owner.post("/groups", {"name": name})
        assert response.status_code == 201, response.text
        group_id = response.json()["id"]
        for member in members:
            self.add(group_id, member)
        return group_id

    def worker(self, owner: Actor, name: str = "Home server") -> Worker:
        return Worker(self.client, expect(owner.post("/servers", {"name": name}), 201))

    def share(self, actor: Actor, *group_ids: str, url: str = "https://example.com/a", share_id=None, **extra):
        body = {"url": url, "group_ids": list(group_ids)} | extra
        return expect(actor.put(f"/shares/{share_id or uuid.uuid4()}", json=body), 200)

    def changes(self, actor: Actor, cursors: dict | None = None) -> dict:
        return expect(actor.post("/changes", {"cursors": cursors or {}}), 200)

    def posts(self, actor: Actor) -> list[dict]:
        return self.changes(actor)["posts"]

    def add(self, group_id: str, member: Actor):
        with self.db() as db:
            db.add(Membership(group_id=uuid.UUID(group_id), user_id=uuid.UUID(member.id), joined_at=now()))
            db.commit()

    def fill(self, group_id: str, total: int):
        """Add stand-in members until the group has `total`."""
        with self.db() as db:
            have = db.query(Membership).filter_by(group_id=uuid.UUID(group_id)).count()
            for _ in range(total - have):
                self.count += 1
                user = User(email=f"filler{self.count}@example.com", name="Filler", created_at=now())
                db.add(user)
                db.flush()
                db.add(Membership(group_id=uuid.UUID(group_id), user_id=user.id, joined_at=now()))
            db.commit()

    def fill_groups(self, member: Actor, total: int):
        """Put someone in `total` groups of their own."""
        with self.db() as db:
            have = db.query(Membership).filter_by(user_id=uuid.UUID(member.id)).count()
            for _ in range(total - have):
                group = Group(id=uuid.uuid4(), name="Extra", owner_id=uuid.UUID(member.id), created_at=now())
                db.add(group)
                db.flush()
                db.add(Membership(group_id=group.id, user_id=uuid.UUID(member.id), joined_at=now()))
            db.commit()

    def invite(self, creator: Actor, group_id: str) -> dict:
        response = creator.post(f"/groups/{group_id}/invites")
        assert response.status_code == 201, response.text
        return response.json()

    def ask_for_code(self, email: str, **extra) -> httpx.Response:
        response = self.client.post("/v1/auth/code", json={"email": email, **extra})
        self.app.state.background.drain()
        if response.status_code == 202:
            self.request_ids[email.strip().lower()] = response.json()["request_id"]
        return response

    def verify(self, email: str, code: str, **extra) -> httpx.Response:
        request_id = self.request_ids.get(email, str(uuid.uuid4()))
        body = {"email": email, "request_id": request_id, "code": code, "device_name": "Pixel"} | extra
        return self.client.post("/v1/auth/verify", json=body)

    def code_for(self, email: str) -> str:
        return [code for to, code in self.outbox.sent if to == email][-1]


@pytest.fixture(scope="session")
def shared_server(database_url, tmp_path_factory):
    server = Server(make_settings(database_url, tmp_path_factory.mktemp("images")))
    yield server
    server.stop()


def empty_database(server: Server):
    names = ", ".join(table.name for table in Base.metadata.sorted_tables)
    with server.app.state.engine.begin() as connection:
        connection.execute(text(f"TRUNCATE {names} CASCADE"))


@pytest.fixture
def hub(shared_server):
    shared_server.app.state.background.drain()
    empty_database(shared_server)
    for old in shared_server.app.state.settings.image_dir.iterdir():
        old.unlink()
    shared_server.outbox.sent.clear()
    return Hub(shared_server)


@pytest.fixture
def make_hub(database_url, tmp_path):
    """A hub with other settings, on the same database."""
    servers = []

    def make(access_log: bool = False, **changes) -> Hub:
        server = Server(make_settings(database_url, tmp_path / "images", **changes), access_log)
        servers.append(server)
        empty_database(server)
        return Hub(server)

    yield make
    for server in servers:
        server.stop()


def parallel(*calls):
    """Run the calls at the same moment and return their results in order."""
    barrier = threading.Barrier(len(calls))
    results = [None] * len(calls)

    def run(index, call):
        barrier.wait()
        try:
            results[index] = call()
        except BaseException as error:  # surfaced below
            results[index] = error

    threads = [threading.Thread(target=run, args=(i, c)) for i, c in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    for result in results:
        if isinstance(result, BaseException):
            raise result
    return results


def picture(fmt: str = "PNG", size=(40, 30), mode: str = "RGB", **save) -> bytes:
    out = io.BytesIO()
    Image.new(mode, size, "red").save(out, fmt, **save)
    return out.getvalue()


def upload(data: bytes, name: str = "photo.png", content_type: str = "image/png") -> dict:
    return {"file": (name, data, content_type)}


def code_of(response: httpx.Response) -> str:
    return response.json()["error"]["code"]


def expect(response: httpx.Response, status: int, code: str | None = None):
    assert response.status_code == status, f"{response.status_code} {response.text}"
    if code:
        assert code_of(response) == code, response.text
    return response.json() if status not in (204,) else None


