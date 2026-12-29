#!/usr/bin/env python3
"""
OpenCode provider for SuperBrain
================================
Model catalogue, saved model choice, and chat requests for OpenCode's two plans:

  zen — pay-as-you-go credits   (https://opencode.ai/docs/zen)
  go  — monthly subscription    (https://opencode.ai/docs/go)

Both use the same kind of key (OPENCODE_API_KEY) and the same OpenAI-compatible
API; only the base URL differs.

OpenCode is billed, so nothing is sent to it until a model has been chosen.
Each analysis step runs in its own process, so the choice and the catalogue live
on disk rather than in the router's memory:

  config/opencode_settings.json  plan + chosen text/vision model per plan
  config/opencode_models.json    model catalogue per plan (refreshed every 6 h)
"""

import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

CONFIG_DIR    = Path(__file__).resolve().parent.parent / "config"
SETTINGS_FILE = CONFIG_DIR / "opencode_settings.json"
CATALOG_FILE  = CONFIG_DIR / "opencode_models.json"

CATALOG_CACHE_HOURS = 6
MAX_OUTPUT_TOKENS   = 4000  # these models reason first, and that counts towards the limit
# (tokens, seconds) for a level the owner chose that thinks for longer
THINKING_LIMITS     = {"medium": (8000, 150), "high": (16000, 240), "xhigh": (32000, 300), "max": (32000, 300)}
USER_AGENT          = "SuperBrain/2.1 (+https://github.com/ShashwanthN/superbrain)"

PLANS: Dict[str, Dict[str, str]] = {
    "zen": {"name": "Zen", "base_url": "https://opencode.ai/inference"},
    "go":  {"name": "Go",  "base_url": "https://opencode.ai/inference/go"},
}
DEFAULT_PLAN = "zen"
SLOTS = ("text", "vision")

# Summaries don't need deep reasoning: unless a level was chosen, use the first
# of these a model supports.
_EFFORT_PREFERENCE = ("low", "minimal", "none", "medium", "high", "xhigh", "max")

# One ID per process; each process handles one analysis step. Go requires it.
_SESSION_ID = f"ses_{uuid.uuid4().hex}"

_file_lock = threading.Lock()


class OpenCodeError(Exception):
    """An OpenCode request failed. `status` is the HTTP status, or 0 for network errors."""

    def __init__(self, message: str, status: int = 0):
        super().__init__(message)
        self.status = status


# ── Files ─────────────────────────────────────────────────────────────────────

def _read_json(path: Path) -> Dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_json(path: Path, data: Dict[str, Any]):
    """Write atomically: analysis processes read these files at any time."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, path)


# ── Saved choice ──────────────────────────────────────────────────────────────

def load_settings() -> Dict[str, Any]:
    """
    Return {"plan": str, "models": {plan: {"text": id|None, "vision": id|None}},
    "effort": the same with the chosen thinking levels, None for automatic}.
    """
    raw = _read_json(SETTINGS_FILE)

    def per_plan(name: str) -> Dict[str, Dict[str, Optional[str]]]:
        saved = raw.get(name) if isinstance(raw.get(name), dict) else {}
        chosen = {plan: saved.get(plan) if isinstance(saved.get(plan), dict) else {} for plan in PLANS}
        return {plan: {slot: chosen[plan].get(slot) or None for slot in SLOTS} for plan in PLANS}

    plan = raw.get("plan")
    return {"plan": plan if plan in PLANS else DEFAULT_PLAN,
            "models": per_plan("models"), "effort": per_plan("effort")}


def save_settings(plan: str, text_model: Optional[str], vision_model: Optional[str],
                  text_effort: Optional[str] = None, vision_effort: Optional[str] = None):
    """Make `plan` active and store its models and thinking levels. The other plan's choice is kept."""
    with _file_lock:
        settings = load_settings()
        settings["plan"] = plan
        settings["models"][plan] = {"text": text_model or None, "vision": vision_model or None}
        settings["effort"][plan] = {"text": text_effort or None, "vision": vision_effort or None}
        _write_json(SETTINGS_FILE, settings)


# ── HTTP ──────────────────────────────────────────────────────────────────────

def _headers(api_key: str) -> Dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "User-Agent": USER_AGENT,
        "x-opencode-session": _SESSION_ID,
    }


def _raise_for_error(resp: requests.Response):
    if resp.ok:
        return
    try:
        message = resp.json()["error"]["message"]
    except (ValueError, KeyError, TypeError):
        message = resp.text[:200] or resp.reason
    raise OpenCodeError(f"{resp.status_code} {message}", resp.status_code)


def _get(url: str, api_key: str) -> requests.Response:
    try:
        resp = requests.get(url, headers=_headers(api_key), timeout=20)
    except requests.RequestException as e:
        raise OpenCodeError(f"Could not reach OpenCode: {type(e).__name__}") from e
    _raise_for_error(resp)
    return resp


def check_key(api_key: str, plan: str = DEFAULT_PLAN):
    """Raise OpenCodeError if the key is invalid, or not covered by a Go subscription."""
    path = "/v1/usage" if plan == "go" else "/v1/models"
    _get(f"{PLANS[plan]['base_url']}{path}", api_key)


# ── Model catalogue ───────────────────────────────────────────────────────────

def _parse_model(raw: Dict[str, Any], plan: str) -> Optional[Dict[str, Any]]:
    """Reduce an API model to what we need, or None if SuperBrain can't use it."""
    if raw.get("type") != "chat" or not raw.get("id"):
        return None
    cost = (raw.get("cost") or {}).get("text") or {}
    input_price  = (cost.get("input") or {}).get("price")
    output_price = (cost.get("output") or {}).get("price")
    # Zen's free chat models return 403 to every client except OpenCode itself.
    if plan == "zen" and input_price == 0 and output_price == 0:
        return None
    capabilities = raw.get("capabilities") or {}
    inputs = (raw.get("modalities") or {}).get("input") or []
    return {
        "id": raw["id"],
        "name": raw.get("name") or raw["id"],
        "description": raw.get("description") or "",
        "vision": any(str(i).startswith("image") for i in inputs),
        "input_price": input_price,    # US dollars per 1M tokens
        "output_price": output_price,
        "trains_on_data": bool((raw.get("go") or {}).get("training")),
        "temperature": bool(capabilities.get("temperature")),
        "effort": (capabilities.get("reasoning") or {}).get("effort") or [],
    }


def get_catalog(plan: str, api_key: str, refresh: bool = False) -> Dict[str, Any]:
    """
    Return {"fetched_at": epoch seconds, "models": [...]}, cheapest model first,
    with models that train on your data last.
    Uses the cache for CATALOG_CACHE_HOURS unless `refresh` is set. If an automatic
    refresh fails, the old list is returned; a requested refresh raises OpenCodeError.
    """
    cached = _read_json(CATALOG_FILE).get(plan)
    if cached and not refresh and time.time() - cached["fetched_at"] < CATALOG_CACHE_HOURS * 3600:
        return cached

    try:
        resp = _get(f"{PLANS[plan]['base_url']}/v1/models", api_key)
        try:
            raw_models = resp.json()["data"]
        except (ValueError, KeyError, TypeError) as e:
            raise OpenCodeError("OpenCode returned an unreadable model list") from e
        models = [m for m in (_parse_model(r, plan) for r in raw_models) if m]
        if not models:
            raise OpenCodeError("OpenCode returned no usable models. Try again in a few minutes.")
    except OpenCodeError:
        if cached and not refresh:
            return cached
        raise

    unknown = float("inf")
    models.sort(key=lambda m: (
        m["trains_on_data"],
        m["output_price"] if m["output_price"] is not None else unknown,
        m["name"].lower(),
    ))
    entry = {"fetched_at": time.time(), "models": models}
    with _file_lock:
        catalog = _read_json(CATALOG_FILE)
        catalog[plan] = entry
        _write_json(CATALOG_FILE, catalog)
    return entry


def clear_catalog():
    """Forget cached lists. They depend on which workspace the key belongs to."""
    CATALOG_FILE.unlink(missing_ok=True)


def _cached_model(plan: str, model_id: str) -> Dict[str, Any]:
    entry = _read_json(CATALOG_FILE).get(plan) or {}
    return next((m for m in entry.get("models", []) if m["id"] == model_id), {})


# ── Chat ──────────────────────────────────────────────────────────────────────

def chat(api_key: str, plan: str, model_id: str, prompt: str,
         images_b64: Optional[List[str]] = None, effort: Optional[str] = None) -> str:
    """
    Send one prompt, optionally with JPEG images, and return the reply text.
    `effort` is a thinking level; None, or one the model lacks, picks a light one.
    """
    content: Any = prompt
    if images_b64:
        content = [
            {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}}
            for b64 in images_b64
        ]
        content.append({"type": "text", "text": prompt})

    required = {"model": model_id, "messages": [{"role": "user", "content": content}]}
    model = _cached_model(plan, model_id)
    supported = model.get("effort", [])
    if effort not in supported:
        effort = None
    max_tokens, seconds = THINKING_LIMITS.get(effort, (MAX_OUTPUT_TOKENS, 120 if images_b64 else 90))
    options: Dict[str, Any] = {"max_tokens": max_tokens}
    if model.get("temperature"):
        options["temperature"] = 0.7
    effort = effort or next((e for e in _EFFORT_PREFERENCE if e in supported), None)
    if effort:
        options["reasoning_effort"] = effort

    url = f"{PLANS[plan]['base_url']}/openai/v1/chat/completions"

    def post(body: Dict[str, Any]) -> requests.Response:
        try:
            return requests.post(url, headers=_headers(api_key), json=body, timeout=seconds)
        except requests.RequestException as e:
            raise OpenCodeError(f"Could not reach OpenCode: {type(e).__name__}") from e

    resp = post({**required, **options})
    if resp.status_code == 400:
        # Models differ in which options they accept, so retry without any.
        resp = post(required)
    _raise_for_error(resp)

    try:
        text = resp.json()["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError) as e:
        raise OpenCodeError(f"{model_id} returned an unreadable reply") from e
    if not text or not text.strip():
        raise OpenCodeError(f"{model_id} returned an empty reply")
    return text.strip()
