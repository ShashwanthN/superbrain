"""The basics, settings, migrations and the entry point."""

import logging
import os
import subprocess
import sys
import uuid

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from conftest import ROOT, alembic_config, expect, new_database
from sqlalchemy import create_engine, inspect, text

from app import serialize
from app.config import Settings, SettingsError
from app.db import sqlalchemy_url
from app.models import Base


def test_hub(hub, make_hub):
    reply = hub.client.get("/v1/hub")
    assert reply.json() == {"name": "SuperBrain Hub", "api_version": 1, "signup": "closed"}
    assert reply.headers["x-content-type-options"] == "nosniff"
    other = make_hub(signup="open", hub_name="Ours")
    assert other.client.get("/v1/hub").json() == {"name": "Ours", "api_version": 1, "signup": "open"}


def test_errors_have_one_shape(hub):
    person = hub.user()
    for reply in (
        hub.client.get("/v1/nothing"),
        hub.client.put("/v1/hub"),
        hub.client.get("/docs"),
        hub.client.get("/openapi.json"),
        hub.client.get("/v1/hub/"),
    ):
        assert set(expect(reply, 404, "not_found")["error"]) == {"code", "message"}
    reply = person.client.post(
        "/v1/groups", content=b"{not json", headers=person.headers | {"Content-Type": "application/json"}
    )
    expect(reply, 422, "invalid")


def test_a_crash_shows_and_logs_nothing_private(hub, monkeypatch, caplog):
    person = hub.user()

    def crash(*args):
        raise RuntimeError(f"SELECT * FROM users WHERE email = '{person.email}'")

    monkeypatch.setattr(serialize, "me", crash)
    with caplog.at_level(logging.ERROR):
        reply = person.get("/me")
    assert reply.status_code == 500
    assert reply.json() == {"error": {"code": "server_error", "message": "Something went wrong"}}
    assert "RuntimeError" in caplog.text and person.email not in caplog.text


ENV = {
    "DATABASE_URL": "postgresql://x@localhost/x",
    "PUBLIC_URL": "https://hub.example.com/",
    "SECRET_KEY": "s" * 32,
    "IMAGE_DIR": "/tmp/images",
    "SMTP_HOST": "mail.example.com",
    "SMTP_FROM": "hub@example.com",
}


def test_settings(tmp_path):
    settings = Settings.from_env(
        ENV | {"ALLOWED_EMAILS": " A@x.com, b@y.com,", "TRUSTED_PROXIES": "2"}
    )
    assert settings.public_url == "https://hub.example.com"
    assert settings.allowed_emails == {"a@x.com", "b@y.com"}
    assert (settings.signup, settings.trusted_proxies, settings.smtp.port) == ("closed", 2, 587)

    no_mail = {k: v for k, v in ENV.items() if not k.startswith("SMTP")}
    with pytest.raises(SettingsError, match="SMTP_HOST"):
        Settings.from_env(no_mail)
    assert Settings.from_env(no_mail | {"DEV_LOG_LOGIN_CODES": "true"}).smtp is None
    for changes in (
        {"DEV_LOG_LOGIN_CODES": "true"},
        {"DEV_LOG_LOGIN_CODES": "yes"},
        {"SECRET_KEY": "short"},
        {"SECRET_KEY": ""},
        {"DATABASE_URL": ""},
        {"IMAGE_DIR": ""},
        {"SIGNUP": "maybe"},
        {"SMTP_SECURITY": "ssl3"},
        {"SMTP_FROM": ""},
        {"TRUSTED_PROXIES": "-1"},
        {"HUB_NAME": "a\nb"},
        {"PUBLIC_URL": "hub.example.com"},
        {"PUBLIC_URL": "https://hub.example.com/path"},
        {"PUBLIC_URL": "https://user:pw@hub.example.com"},
    ):
        with pytest.raises(SettingsError):
            Settings.from_env(ENV | changes)


def test_the_program_refuses_to_start_without_mail(tmp_path):
    env = {k: v for k, v in ENV.items() if not k.startswith("SMTP")} | {"PATH": os.environ["PATH"]}
    result = subprocess.run(
        [sys.executable, "-m", "app"], cwd=ROOT, env=env, capture_output=True, text=True, timeout=30
    )
    assert result.returncode != 0 and "SMTP_HOST" in result.stderr


@pytest.mark.parametrize("security", ["starttls", "tls", "none"])
def test_sending_mail(monkeypatch, security):
    import smtplib

    from app.mail import Mailer

    done = []

    class Fake:
        def __init__(self, host, port, **kwargs):
            done.append(("connect", host, port))

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def starttls(self, context):
            done.append(("starttls", context.check_hostname))

        def login(self, user, password):
            done.append(("login", user, password))

        def send_message(self, message):
            done.append(("send", message["To"], "123456" in message.get_content()))

    monkeypatch.setattr(smtplib, "SMTP", Fake)
    monkeypatch.setattr(smtplib, "SMTP_SSL", Fake)
    env = ENV | {"SMTP_SECURITY": security, "SMTP_USER": "u", "SMTP_PASSWORD": "p"}
    Mailer(Settings.from_env(env)).send_code("a@example.com", "123456")
    assert ("send", "a@example.com", True) in done and ("login", "u", "p") in done
    assert (("starttls", True) in done) == (security == "starttls")


def test_migrations_run_from_empty_and_match_the_models(postgres):
    url = new_database(postgres)
    config = alembic_config(url)
    engine = create_engine(sqlalchemy_url(url))
    command.upgrade(config, "head")
    with engine.connect() as connection:
        context = MigrationContext.configure(connection, opts={"compare_type": True})
        assert compare_metadata(context, Base.metadata) == []
        inspector = inspect(connection)
        # compare_metadata skips check constraints and deferral.
        checks = {c["name"] for t in inspector.get_table_names() for c in inspector.get_check_constraints(t)}
        assert checks == {
            "ck_users_handle_format", "ck_users_public_has_handle",
            "ck_blocks_not_self", "ck_requests_status",
            "ck_posts_status", "ck_posts_content_type",
        }
        owner = [f for f in inspector.get_foreign_keys("groups") if f["name"] == "fk_groups_owner_is_member"]
        assert owner[0]["options"] == {"deferrable": True, "initially": "DEFERRED"}
    command.downgrade(config, "base")
    with engine.connect() as connection:
        assert inspect(connection).get_table_names() == ["alembic_version"]
    command.upgrade(config, "head")
    engine.dispose()


def test_0002_upgrades_a_hub_that_has_data(postgres):
    url = new_database(postgres)
    config = alembic_config(url)
    engine = create_engine(sqlalchemy_url(url))
    command.upgrade(config, "0001")
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO users (id, email, name, is_public, created_at) "
                "VALUES (:u, 'a@example.com', 'A', false, now())"
            ),
            {"u": uuid.UUID(int=1)},
        )
        connection.execute(
            text("INSERT INTO groups (id, name, owner_id, created_at) VALUES (:g, 'Old', :u, now())"),
            {"g": uuid.UUID(int=2), "u": uuid.UUID(int=1)},
        )
        connection.execute(
            text("INSERT INTO memberships (group_id, user_id, joined_at) VALUES (:g, :u, now())"),
            {"g": uuid.UUID(int=2), "u": uuid.UUID(int=1)},
        )
    command.upgrade(config, "head")
    with engine.connect() as connection:
        assert connection.execute(text("SELECT name, change_seq FROM groups")).all() == [("Old", 0)]
        context = MigrationContext.configure(connection, opts={"compare_type": True})
        assert compare_metadata(context, Base.metadata) == []
    command.downgrade(config, "0001")
    with engine.connect() as connection:
        assert "posts" not in inspect(connection).get_table_names()
        assert connection.execute(text("SELECT name FROM groups")).all() == [("Old",)]
    command.upgrade(config, "head")
    engine.dispose()
