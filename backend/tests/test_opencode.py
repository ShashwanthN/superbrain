#!/usr/bin/env python3
"""
Tests for the OpenCode provider: model catalogue, saved choice, routing,
fallback and the settings endpoints. No network access or real key is used.
"""

import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import api as api_module  # noqa: E402
from core import model_router, opencode  # noqa: E402

KEY = "oc_sk_test"


def _model(model_id, price=(0.1, 0.5), image=True, **extra):
    return {
        "id": model_id,
        "name": model_id.upper(),
        "type": "chat",
        "modalities": {"input": ["text"] + (["image/jpeg"] if image else []), "output": ["text"]},
        "capabilities": {"temperature": True, "reasoning": {"supported": True, "effort": ["low", "high"]}},
        "cost": {"text": {"input": {"price": price[0]}, "output": {"price": price[1]}}},
        **extra,
    }


CATALOG = {
    "zen": [
        _model("big", price=(4, 20)),
        _model("small"),
        _model("text-only", price=(0.2, 0.8), image=False),
        _model("gratis", price=(0, 0)),
        {"id": "painter", "type": "image"},
    ],
    "go": [_model("small"), _model("trainer", price=(0, 0), go={"training": True})],
}


class FakeResponse:
    def __init__(self, status=200, body=None):
        self.status_code = status
        self.ok = status < 400
        self.reason = "reason"
        self._body = body
        self.text = json.dumps(body)

    def json(self):
        return self._body


def reply(text):
    return FakeResponse(200, {"choices": [{"message": {"content": text}}]})


def failure(status, message):
    return FakeResponse(status, {"error": {"message": message}})


class FakeOpenCode:
    """Stands in for `requests` inside core.opencode."""

    def __init__(self):
        self.gets, self.posts = [], []
        self.get_error = None
        self.usage = FakeResponse(200, {"usage": {}})
        self.replies = []

    def get(self, url, headers, timeout):
        self.gets.append((url, headers))
        if self.get_error:
            return self.get_error
        if url.endswith("/usage"):
            return self.usage
        return FakeResponse(200, {"data": CATALOG["go" if "/go/" in url else "zen"]})

    def post(self, url, headers, json, timeout):
        self.posts.append((url, headers, json))
        return self.replies.pop(0) if self.replies else reply("  hello  ")


@pytest.fixture
def server(monkeypatch, tmp_path):
    """Point every config file at a temp folder and block real HTTP and other providers."""
    fake = FakeOpenCode()
    monkeypatch.setattr(opencode, "SETTINGS_FILE", tmp_path / "opencode_settings.json")
    monkeypatch.setattr(opencode, "CATALOG_FILE", tmp_path / "opencode_models.json")
    monkeypatch.setattr(model_router, "API_KEYS_FILE", tmp_path / ".api_keys")
    monkeypatch.setattr(model_router, "RANKINGS_FILE", tmp_path / "model_rankings.json")
    monkeypatch.setattr(opencode.requests, "get", fake.get)
    monkeypatch.setattr(opencode.requests, "post", fake.post)
    monkeypatch.setattr(model_router.ModelRouter, "_auto_refresh_loop", lambda self: None)
    for name in ("GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    return fake


@pytest.fixture
def router(server, monkeypatch):
    router = model_router.ModelRouter()
    router.set_api_key("opencode", KEY)
    monkeypatch.setattr(model_router, "_router_instance", router)
    monkeypatch.setattr(router, "_ollama_text", lambda *a: "from ollama")
    monkeypatch.setattr(router, "_ollama_vision", lambda *a: "from ollama")
    return router


@pytest.fixture
def client(router):
    return TestClient(api_module.app, headers={"X-API-Key": api_module.API_TOKEN})


# ── Catalogue ─────────────────────────────────────────────────────────────────

def test_catalog_keeps_usable_models_cheapest_first(router):
    models = router.get_opencode_catalog("zen")["models"]
    # Free Zen models are refused outside OpenCode, and "painter" isn't a chat model
    assert [m["id"] for m in models] == ["small", "text-only", "big"]
    assert [m["vision"] for m in models] == [True, False, True]


def test_go_catalog_keeps_free_models_and_flags_training(router):
    models = router.get_opencode_catalog("go")["models"]
    assert [(m["id"], m["trains_on_data"]) for m in models] == [("small", False), ("trainer", True)]


def test_catalog_is_cached_until_refreshed(router, server):
    router.get_opencode_catalog("zen")
    router.get_opencode_catalog("zen")
    assert len(server.gets) == 1
    router.get_opencode_catalog("zen", refresh=True)
    assert len(server.gets) == 2


def test_failed_refresh_raises_but_keeps_the_old_list(router, server, monkeypatch):
    router.get_opencode_catalog("zen")
    server.get_error = failure(500, "down")
    with pytest.raises(opencode.OpenCodeError):
        router.get_opencode_catalog("zen", refresh=True)
    monkeypatch.setattr(opencode, "CATALOG_CACHE_HOURS", 0)
    assert router.get_opencode_catalog("zen")["models"]


# ── Routing ───────────────────────────────────────────────────────────────────

def test_nothing_is_sent_until_a_model_is_chosen(router, server):
    assert router.generate_text("hi") == "from ollama"
    assert router.analyze_images("hi", ["aGk="]) == "from ollama"
    assert server.posts == []


def test_chosen_models_are_used_first(router, server):
    router.get_opencode_catalog("zen")
    router.set_opencode_models("zen", "text-only", "small")

    assert router.generate_text("summarise") == "hello"
    url, headers, body = server.posts[0]
    assert url == "https://opencode.ai/inference/openai/v1/chat/completions"
    assert headers["Authorization"] == f"Bearer {KEY}"
    assert headers["User-Agent"].startswith("SuperBrain/")
    assert body["model"] == "text-only"
    assert body["reasoning_effort"] == "low"
    assert body["max_tokens"] == opencode.MAX_OUTPUT_TOKENS

    assert router.analyze_images("describe", ["aGk="]) == "hello"
    content = server.posts[1][2]["messages"][0]["content"]
    assert server.posts[1][2]["model"] == "small"
    assert content[0]["image_url"]["url"] == "data:image/jpeg;base64,aGk="


def test_choice_reaches_routers_in_other_processes(router, server):
    router.set_opencode_models("go", "small", None)
    other = model_router.ModelRouter()
    assert other.generate_text("hi") == "hello"
    url, headers, _ = server.posts[0]
    assert url == "https://opencode.ai/inference/go/openai/v1/chat/completions"
    assert headers["x-opencode-session"].startswith("ses_")


def test_failure_falls_back_and_is_reported(router, server):
    router.set_opencode_models("zen", "small", None)
    server.replies = [failure(402, "Insufficient balance")]
    assert router.generate_text("hi") == "from ollama"
    assert "Insufficient balance" in router.get_opencode_errors()["text"]

    # A fresh process respects the cooldown instead of retrying straight away
    assert model_router.ModelRouter()._is_available("opencode_text") is False

    router.set_opencode_models("zen", "big", None)
    assert router.get_opencode_errors()["text"] is None
    assert router.generate_text("hi") == "hello"


def test_image_model_writes_when_the_text_model_is_refused(router, server):
    router.set_opencode_models("go", "trainer", "small")
    refused = failure(400, "Every provider serving this model trains on request data.")
    server.replies = [refused, refused]  # with and without options
    assert router.generate_text("hi") == "hello"
    assert [body["model"] for _, _, body in server.posts] == ["trainer", "trainer", "small"]
    assert "trains on request data" in router.get_opencode_errors()["text"]

    # While the text model cools down, the image model is asked straight away
    assert router.generate_text("hi") == "hello"
    assert server.posts[-1][2]["model"] == "small"
    assert len(server.posts) == 4


def test_image_model_does_not_write_without_a_chosen_text_model(router, server):
    router.set_opencode_models("zen", None, "small")
    assert router.generate_text("hi") == "from ollama"
    assert server.posts == []


def test_empty_reply_counts_as_failure(router, server):
    router.set_opencode_models("zen", "small", None)
    server.replies = [reply(None)]
    assert router.generate_text("hi") == "from ollama"


def test_unsupported_options_are_dropped_on_retry(router, server):
    router.get_opencode_catalog("zen")
    router.set_opencode_models("zen", "small", None)
    server.replies = [failure(400, "unknown parameter"), reply("ok")]
    assert router.generate_text("hi") == "ok"
    assert set(server.posts[1][2]) == {"model", "messages"}


def test_each_plan_remembers_its_models(router):
    router.set_opencode_models("zen", "big", "big")
    router.set_opencode_models("go", "small", None)
    settings = opencode.load_settings()
    assert settings["plan"] == "go"
    assert settings["models"]["zen"] == {"text": "big", "vision": "big"}


# ── Endpoints ─────────────────────────────────────────────────────────────────

def test_settings_require_the_access_token(router):
    anonymous = TestClient(api_module.app)
    assert anonymous.get("/settings/opencode").status_code == 401
    assert anonymous.put("/settings/opencode", json={"plan": "zen"}).status_code == 401


def test_thinking_level_is_offered_saved_and_sent(client, router, server):
    choice = {"plan": "zen", "text_model": "small", "vision_model": "big"}
    assert client.put("/settings/opencode", json={**choice, "text_effort": "high"}).status_code == 200
    data = client.get("/settings/opencode").json()
    assert (data["text_effort"], data["vision_effort"]) == ("high", None)
    assert data["models"][0]["effort"] == ["low", "high"]

    router.generate_text("hi")
    router.analyze_images("hi", ["aGk="])
    thinking, light = (body for _, _, body in server.posts)
    assert (thinking["reasoning_effort"], light["reasoning_effort"]) == ("high", "low")
    assert thinking["max_tokens"] > light["max_tokens"] == opencode.MAX_OUTPUT_TOKENS

    # An app that doesn't know levels keeps them, until it picks another model
    client.put("/settings/opencode", json=choice)
    assert client.get("/settings/opencode").json()["text_effort"] == "high"
    client.put("/settings/opencode", json={**choice, "text_model": "text-only"})
    assert client.get("/settings/opencode").json()["text_effort"] is None


@pytest.mark.parametrize("model", ["small", None])
def test_a_level_the_model_lacks_is_rejected(client, model):
    body = {"plan": "zen", "text_model": model, "text_effort": "xhigh"}
    assert client.put("/settings/opencode", json=body).status_code == 400


def test_processes_keep_each_others_results(router, server):
    router.set_opencode_models("zen", "text-only", "small")
    images = model_router.ModelRouter()  # started before the text model failed
    server.replies = [failure(402, "Insufficient balance"), failure(402, "Insufficient balance")]
    router.generate_text("hi")
    images.analyze_images("hi", ["aGk="])
    assert "Insufficient balance" in router.get_opencode_errors()["text"]


def test_choose_and_read_back(client):
    body = {"plan": "zen", "text_model": "small", "vision_model": "big"}
    assert client.put("/settings/opencode", json=body).status_code == 200
    data = client.get("/settings/opencode").json()
    assert (data["plan"], data["text_model"], data["vision_model"]) == ("zen", "small", "big")
    assert data["models"][0]["id"] == "small"
    assert client.get("/settings/ai-providers").json()["providers"]["opencode"]["has_key"] is True


@pytest.mark.parametrize("body", [
    {"plan": "zen", "text_model": "nope"},
    {"plan": "zen", "vision_model": "text-only"},
    {"plan": "pro"},
])
def test_invalid_choices_are_rejected(client, body):
    assert client.put("/settings/opencode", json=body).status_code == 400
    assert opencode.load_settings()["models"]["zen"] == {"text": None, "vision": None}


def test_go_needs_a_subscription(client, server):
    server.usage = failure(403, "OpenCode Go subscription required.")
    resp = client.put("/settings/opencode", json={"plan": "go", "text_model": "small"})
    assert resp.status_code == 400
    assert "subscription required" in resp.json()["detail"]
    assert opencode.load_settings()["plan"] == "zen"


def test_bad_key_is_not_saved(client, router, server):
    router.delete_api_key("opencode")
    server.get_error = failure(401, "Invalid credential")
    resp = client.post("/settings/ai-providers", json={"provider": "opencode", "api_key": "oc_sk_wrong"})
    assert resp.status_code == 400
    assert router.get_available_providers()["opencode"] is False


def test_good_key_is_saved(client, router):
    router.delete_api_key("opencode")
    resp = client.post("/settings/ai-providers", json={"provider": "opencode", "api_key": KEY})
    assert resp.status_code == 200
    assert f"OPENCODE_API_KEY={KEY}" in model_router.API_KEYS_FILE.read_text()
