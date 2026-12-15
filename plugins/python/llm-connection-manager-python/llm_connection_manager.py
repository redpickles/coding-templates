"""
llm_connection_manager.py
=========================
A dependency-free (stdlib-only) Python "plugin" that manages connection profiles
for any OpenAI-compatible LLM server: Ollama, LM Studio, vLLM, llama.cpp,
PolyStrata, OpenAI, etc.

It is a direct Python port of the `llm-connection-manager` Web Component (the
"Settings — LLM Connection" panel of Chatbot Next). Same profile model, same
add / save / switch / delete flow, same Model-id dropdown, same Test-connection
status, same "currently connected model" readout — plus a stdlib tkinter panel
for GUI apps and a headless/CLI path for everything else.

A Python app plugs in by importing this module and using the manager:

    from llm_connection_manager import LlmConnectionManager
    mgr = LlmConnectionManager()
    mgr.add_connection(name="Ollama", url="http://localhost:11434", key="")
    models = mgr.refresh_models()          # -> ["...", ...]
    active = mgr.get_active_connection()   # Connection(.base_url, .api_key, ...)

No CORS worry: unlike the browser plugin, Python talks to the server directly,
so `proxy_url` is OPTIONAL (kept for parity, e.g. when this logic is reused to
serve a browser front-end).

The UI is optional and framework-neutral: `LlmConnectionManager` is pure logic;
`ConnectionPanel` is an optional tkinter widget that binds to it. Everything
persists to a small JSON file (or any `DictStore` you pass in).

@version 0.1.0.2   See README.md for full documentation.
"""

from __future__ import annotations

import json
import os
import queue
import sys
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

# ---- OpenAI-compatible endpoint helpers (verbatim port of the JS) ----------
DEFAULT_BASE_URL = "http://localhost:11434"
DEFAULT_PREFIX = "chatbox"


def models_url(base_url: str) -> str:
    """Build the /models endpoint. A base URL may carry /v1 or not."""
    base = base_url.strip().rstrip("/")
    if base.endswith("/v1"):
        return f"{base}/models"
    return f"{base}/v1/models"


def _extract_models(data) -> List[str]:
    """
    Pull model ids out of whatever shape the server answered with (mirror of
    the source app's /api/models extractModels and the JS plugin's version).
    OpenAI's `{data: [{id}]}` is the contract, but local servers drift: Ollama's
    native API answers `{models: [{name}]}`, some custom builds answer
    `{models: ["id"]}` or a bare array. Take `id` (then `name`) from objects,
    accept plain strings, dedupe and sort — a listing that silently yields
    NOTHING for a reachable server is the "connected but no model id" trap,
    so be generous here. `data` may be None (2xx with a non-JSON body).
    """
    entries: List = []
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        if isinstance(data.get("data"), list):
            entries = data["data"]
        elif isinstance(data.get("models"), list):
            entries = data["models"]

    ids: List[str] = []
    for entry in entries:
        if isinstance(entry, str):
            if entry:
                ids.append(entry)
        elif isinstance(entry, dict):
            if isinstance(entry.get("id"), str) and entry.get("id"):
                ids.append(entry["id"])
            elif isinstance(entry.get("name"), str) and entry.get("name"):
                ids.append(entry["name"])

    return sorted(set(ids))


def loaded_from(data) -> Optional[str]:
    """
    The id of the model the server currently has loaded, when it reports one
    (mirror of the JS plugin's loadedFrom). Unsloth marks entries with
    `loaded: true` / `status.value === "loaded"`; a proxy may also answer a
    top-level `loaded` id directly. Used to auto-pick the server's loaded
    model on connection switches and test; None when no model is loaded (or
    the server does not say), so the saved choice stands.
    """
    if isinstance(data, dict) and isinstance(data.get("loaded"), str):
        return data["loaded"]
    entries: List = []
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        if isinstance(data.get("data"), list):
            entries = data["data"]
        elif isinstance(data.get("models"), list):
            entries = data["models"]
    for entry in entries:
        if isinstance(entry, dict):
            if entry.get("loaded") is True:
                return entry.get("id") or None
            status = entry.get("status")
            if isinstance(status, dict) and status.get("value") == "loaded":
                return entry.get("id") or None
    return None


def chat_url(base_url: str) -> str:
    """Build the /chat/completions endpoint (same URL rule)."""
    base = base_url.strip().rstrip("/")
    if base.endswith("/v1"):
        return f"{base}/chat/completions"
    return f"{base}/v1/chat/completions"


def name_for_url(url: str) -> str:
    """Human label for a connection seeded from a bare URL: its host."""
    from urllib.parse import urlparse

    host = urlparse(url).hostname
    return host or url


def mask_key(key: str) -> str:
    """Show a saved key without revealing it whole (first 3 … last 2)."""
    if not key:
        return "no key"
    if len(key) <= 5:
        return "\u2022\u2022\u2022\u2022\u2022\u2022"
    return f"{key[:3]}\u2026{key[-2:]}"


def make_id() -> str:
    return str(uuid.uuid4())


# ---- Transport -------------------------------------------------------------
def urllib_send(
    method: str,
    url: str,
    headers: Optional[Dict[str, str]] = None,
    body: Optional[str] = None,
    timeout: float = 15.0,
) -> Tuple[bool, Optional[dict]]:
    """
    Lowest-level HTTP call, using only the standard library.
    Returns (ok, parsed_json_or_none). Any non-2xx or network error -> (False, None).
    Injectable (the manager's `send` parameter) so tests and alternate stacks
    can replace it without touching this module.
    """
    import urllib.error
    import urllib.request

    data = body.encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            code = resp.getcode()
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError:
        return (False, None)  # non-2xx is a normal "not connected" result
    except Exception:
        return (False, None)

    ok = 200 <= code < 300
    try:
        parsed = json.loads(raw)
    except Exception:
        parsed = None
    return (ok, parsed)


# ---- Storage ---------------------------------------------------------------
# The browser plugin uses localStorage with prefixed keys. The Python analogue is
# one JSON "bucket" file holding the same prefixed keys, so a harness can share
# the exact schema. `DictStore` is the in-memory base (and the test seam).
class DictStore:
    """Minimal key/value store. Subclass and override `flush()` to persist."""

    def __init__(self, data: Optional[Dict[str, object]] = None):
        self.data: Dict[str, object] = dict(data or {})

    def get(self, key: str):
        return self.data.get(key)

    def set(self, key: str, value) -> None:
        self.data[key] = value

    def flush(self) -> None:
        """Called after every batch of writes. No-op for the in-memory store."""


def default_config_path(prefix: str = DEFAULT_PREFIX) -> Path:
    """Where the default JsonStore lives: user config dir, else current dir."""
    if os.name == "nt":
        root = os.environ.get("APPDATA")
        base = Path(root) if root else Path.home() / "AppData" / "Roaming"
        return base / "llm-connection-manager" / "connections.json"
    base = os.environ.get("XDG_CONFIG_HOME")
    cfg = Path(base) if base else Path.home() / ".config"
    return cfg / "llm-connection-manager" / "connections.json"


class JsonStore(DictStore):
    """DictStore that persists to one JSON file atomically on `flush()`."""

    def __init__(self, path: Optional[str | Path] = None):
        self.path = Path(path) if path else default_config_path()
        data: Dict[str, object] = {}
        try:
            if self.path.exists():
                data = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            data = {}
        super().__init__(data)

    def flush(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data, indent=2), encoding="utf-8")
            os.replace(tmp, self.path)
        except Exception:
            # Quota / permission failure: keep in-memory state, don't crash —
            # same policy as the browser plugin's localStorage try/except.
            pass


# ---- Connection -----------------------------------------------------------
@dataclass
class Connection:
    """One named connection: a base URL and the API key that belongs to it."""

    id: str
    name: str
    base_url: str
    api_key: str = ""

    def to_dict(self) -> dict:
        # camelCase keys to match the browser plugin's JSON schema exactly.
        return {
            "id": self.id,
            "name": self.name,
            "baseUrl": self.base_url,
            "apiKey": self.api_key,
        }

    @classmethod
    def from_dict(cls, raw: dict) -> "Connection":
        base_url = raw.get("baseUrl", "")
        name = raw.get("name")
        if not isinstance(name, str) or not name:
            name = name_for_url(base_url)
        return cls(
            id=raw.get("id", ""),
            name=name,
            base_url=base_url,
            api_key=raw.get("apiKey", "") or "",
        )


# ---- Manager (the plugin core) --------------------------------------------
class LlmConnectionManager:
    """
    Framework-neutral connection manager. Bind the optional `ConnectionPanel`
    (tkinter) to it, or drive it directly from any Python app.

    Every state change calls each registered listener with a detail dict that
    mirrors the browser plugin's CustomEvent: {type, connections,
    activeConnectionId, activeConnection, model, models, ...extra}.
    """

    def __init__(
        self,
        *,
        store: Optional[DictStore] = None,
        prefix: str = DEFAULT_PREFIX,
        proxy_url: str = "",
        default_base_url: str = DEFAULT_BASE_URL,
        seed_legacy: bool = True,
        send: Optional[Callable[..., Tuple[bool, Optional[dict]]]] = None,
        timeout: float = 15.0,
        auto_refresh_models: bool = True,
        auto_refresh_threaded: bool = False,
    ):
        self._store = store if store is not None else JsonStore()
        self._prefix = prefix or DEFAULT_PREFIX
        self.proxy_url = proxy_url
        self.default_base_url = default_base_url or DEFAULT_BASE_URL
        self.seed_legacy = seed_legacy
        self._send = send or urllib_send
        self._timeout = timeout
        # Mirrors the source app's model-fetch effect (keyed on the active
        # connection): changing which server is active immediately reloads its
        # model list, so a switch never leaves the dropdown showing another
        # server's models. Threaded mode never blocks the caller, like the
        # browser port's fetch; blocking mode keeps a script fully deterministic.
        self.auto_refresh_models = auto_refresh_models
        self.auto_refresh_threaded = auto_refresh_threaded

        # State (mirrors Chat.tsx's connection state).
        self._connections: List[Connection] = []
        self._active_connection_id: str = ""
        self._model: Optional[str] = None
        self._models: List[str] = []
        self._loaded: Optional[str] = None
        self._connected: Optional[str] = None  # "ok" | "err" | None
        self._testing: bool = False
        # Monotonic token so a stale (threaded) model load can't overwrite a
        # newer one — same role as the JS `cancelled` flag.
        self._load_token = 0

        self._listeners: List[Callable[[dict], None]] = []

        self.init_state()

    # ---- storage keys ------------------------------------------------------
    def storage_keys(self) -> Dict[str, str]:
        p = self._prefix
        return {
            "connections": f"{p}.connections",
            "activeConnection": f"{p}.active_connection",
            "model": f"{p}.model",
            "legacyBaseUrl": f"{p}.base_url",
            "legacyApiKey": f"{p}.api_key",
        }

    # ---- init / persist ----------------------------------------------------
    def init_state(self) -> None:
        """Read saved connections / active id / model, or seed a first one."""
        keys = self.storage_keys()
        self._connections = self._load_connections()
        saved_active = self._store.get(keys["activeConnection"]) or ""
        active = next(
            (c for c in self._connections if c.id == saved_active),
            self._connections[0] if self._connections else None,
        )
        self._active_connection_id = active.id if active else ""
        model = self._store.get(keys["model"])
        self._model = model if isinstance(model, str) else None

    def _load_connections(self) -> List[Connection]:
        keys = self.storage_keys()
        raw = self._store.get(keys["connections"])
        if isinstance(raw, str):
            try:
                raw = json.loads(raw)
            except Exception:
                raw = None
        if isinstance(raw, list):
            out: List[Connection] = []
            for c in raw:
                if isinstance(c, dict) and isinstance(c.get("id"), str) and isinstance(
                    c.get("baseUrl"), str
                ):
                    out.append(Connection.from_dict(c))
            return out
        if not self.seed_legacy:
            return []
        legacy_url = self._store.get(keys["legacyBaseUrl"])
        if not legacy_url:
            return []
        legacy_key = self._store.get(keys["legacyApiKey"]) or ""
        return [
            Connection(
                id=make_id(),
                name=name_for_url(legacy_url),
                base_url=legacy_url,
                api_key=legacy_key,
            )
        ]

    def _persist(self) -> None:
        keys = self.storage_keys()
        self._store.set(
            keys["connections"],
            [c.to_dict() for c in self._connections],
        )
        self._store.set(keys["activeConnection"], self._active_connection_id)
        if self._model:
            self._store.set(keys["model"], self._model)
        self._store.flush()

    # ---- accessors ---------------------------------------------------------
    def _active_connection(self) -> Optional[Connection]:
        return next(
            (c for c in self._connections if c.id == self._active_connection_id),
            None,
        )

    def _active_pair(self) -> Tuple[str, str]:
        c = self._active_connection()
        if c:
            return c.base_url, c.api_key
        return self.default_base_url, ""

    def get_state(self) -> dict:
        """Snapshot a host app needs (same shape as the browser plugin)."""
        active = self._active_connection()
        return {
            "connections": [c.to_dict() for c in self._connections],
            "activeConnectionId": self._active_connection_id,
            "activeConnection": active.to_dict() if active else None,
            "model": self._model,
            "models": list(self._models),
        }

    def get_model(self) -> Optional[str]:
        """The id of the currently connected model, or None."""
        return self._model

    def get_active_connection(self) -> Optional[Connection]:
        c = self._active_connection()
        return c

    def is_connected(self) -> Optional[str]:
        """Last test result: "ok" | "err" | None."""
        return self._connected

    # ---- transport (list + test share one code path) -----------------------
    def _fetch_models_result(
        self, base_url: str, api_key: str
    ) -> Tuple[bool, List[str], Optional[str]]:
        """
        Fetch the model list for a base URL — through the proxy when configured,
        or directly at the server otherwise. Returns (ok, models, loaded) so Test
        connection and the dropdown can never disagree about reachability. Unlike
        the JS port — which reads `loaded` only from proxy answers — Python also
        extracts it from direct answers, so the auto-pick works on the default
        direct path too.
        """
        if self.proxy_url:
            body = json.dumps(
                {
                    "baseUrl": base_url,
                    "apiKey": (api_key or None),
                }
            )
            ok, data = self._send(
                "POST",
                self.proxy_url,
                {"Content-Type": "application/json"},
                body,
                self._timeout,
            )
            # Any 2xx counts as "connected" — even a body we can't parse —
            # because an unreachable server and a reachable one that lists
            # nothing are different states (mirrors the source app: the HTTP
            # status decides ok, _extract_models decides the list).
            if not ok:
                return (False, [], None)
            return (True, _extract_models(data), loaded_from(data))

        # Direct mode (the Python default — no CORS restriction in Python).
        headers = {}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        ok, data = self._send("GET", models_url(base_url), headers, None, self._timeout)
        if not ok:
            return (False, [], None)
        return (True, _extract_models(data), loaded_from(data))

    def refresh_models(self, threaded: bool = False, prefer_loaded: bool = False) -> List[str]:
        """
        Reload the model list for the active connection. Mirrors the source's
        model-fetch effect: clears first, then reconciles the selected model.
        `prefer_loaded` selects the server's loaded model when it reports one
        (connection switches and tests use it); the default keeps the saved
        choice. Set threaded=True to keep a GUI responsive (worker thread +
        token guard).
        """
        token = self._load_token = self._load_token + 1
        self._models = []

        if threaded:
            base, key = self._active_pair()

            def work():
                _, models, loaded = self._fetch_models_result(base, key)
                if token != self._load_token:
                    return
                self._models = models
                self._loaded = loaded
                self._reconcile_model(prefer_loaded)
                self._emit("models", models=self._models, model=self._model)

            threading.Thread(target=work, daemon=True).start()
            return []

        _, models, loaded = self._fetch_models_result(*self._active_pair())
        self._models = models
        self._loaded = loaded
        self._reconcile_model(prefer_loaded)
        self._emit("models", models=self._models, model=self._model)
        return list(self._models)

    def _auto_refresh(self) -> None:
        """
        Reload the active connection's model list after any change that could
        alter it (add / switch / save / delete), preferring the server's loaded
        model when it reports one — the same `prefer_loaded` the JS port passes
        to `_loadModels(true)` in each of those methods.
        """
        if self.auto_refresh_models:
            self.refresh_models(threaded=self.auto_refresh_threaded, prefer_loaded=True)

    def _reconcile_model(self, prefer_loaded: bool = False) -> None:
        """
        Keep the selected model valid for the active server. With
        `prefer_loaded`, the server's loaded model wins when it is in the list
        (the loaded model is the one the user set up on that machine). Otherwise
        the saved choice stands if the list has it; a non-empty list that lacks
        it falls back to the first offered id; an empty list leaves the choice
        alone, so a hand-typed id survives.
        """
        if not self._models:
            return
        if prefer_loaded and self._loaded and self._loaded in self._models:
            if self._model == self._loaded:
                return
            self.set_model(self._loaded)
            return
        if self._model is not None and self._model in self._models:
            return
        self.set_model(self._models[0])

    # ---- public API (also bound by the UI) ---------------------------------
    def set_model(self, model: Optional[str]) -> None:
        """Select the model id (dropdown, typed value, or reconcile)."""
        self._model = model or None
        self._persist()
        self._emit("model", model=self._model)

    def switch_connection(self, connection_id: str) -> None:
        """Repoint the app at another saved connection (one click)."""
        target = next((c for c in self._connections if c.id == connection_id), None)
        if not target:
            return
        self._active_connection_id = connection_id
        self._persist()
        self._auto_refresh()
        self._emit("active", activeConnection=self.get_active_connection().to_dict()
                   if self.get_active_connection() else None)

    def add_connection(self, *, name: str, url: str, key: str = "") -> Optional[Connection]:
        """Add a NEW connection from name/url/key and make it active.
        A blank name is rejected; a blank url falls back to the default."""
        trimmed = (name or "").strip()
        if not trimmed:
            return None
        base = (url or "").strip() or self.default_base_url
        created = Connection(id=make_id(), name=trimmed, base_url=base, api_key=key or "")
        self._connections.append(created)
        self._active_connection_id = created.id
        self._persist()
        self._auto_refresh()
        self._emit("connections", activeConnection=created.to_dict())
        return created

    def save_connection(self, *, name: str, url: str, key: str = "") -> None:
        """
        Save the ACTIVE connection in one action. A blank name is ignored; a blank
        url keeps the entry's existing URL (then the default), so a field blanked
        mid-rename never bakes a bad URL in. If no active entry exists, create one.
        """
        trimmed = (name or "").strip()
        if not trimmed:
            return
        target = self._active_connection()
        next_url = (url or "").strip() or (target.base_url if target else "") or self.default_base_url
        if target:
            target.name = trimmed
            target.base_url = next_url
            target.api_key = key or ""
        else:
            created = Connection(
                id=make_id(),
                name=trimmed,
                base_url=next_url,
                api_key=key or "",
            )
            self._connections.append(created)
            self._active_connection_id = created.id
        self._persist()
        self._auto_refresh()
        active = self._active_connection()
        self._emit("connections", activeConnection=active.to_dict() if active else None)

    def delete_connection(self, connection_id: str) -> None:
        """Forget a connection. If it was active, fall back to the first remaining."""
        before = len(self._connections)
        self._connections = [c for c in self._connections if c.id != connection_id]
        if len(self._connections) == before:
            return
        if connection_id == self._active_connection_id:
            nxt = self._connections[0] if self._connections else None
            self._active_connection_id = nxt.id if nxt else ""
        self._persist()
        self._auto_refresh()
        active = self._active_connection()
        self._emit("connections", activeConnection=active.to_dict() if active else None)

    def test_connection(self) -> bool:
        """
        Ping the active server through the same _fetch_models_result the model
        list uses, so the two can never disagree. On success the returned models
        refill the dropdown (mirrors the source app's handleTest); on failure
        the current list is left alone.
        """
        self._testing = True
        ok = False
        try:
            ok, models, loaded = self._fetch_models_result(*self._active_pair())
            self._connected = "ok" if ok else "err"
            if ok:
                # Bump the load token so an in-flight threaded refresh can't
                # overwrite this fresher result, then adopt the models exactly
                # like refresh_models does once its fetch lands.
                self._load_token = self._load_token + 1
                self._models = models
                self._loaded = loaded
                self._reconcile_model(True)
                self._emit("models", models=self._models, model=self._model)
        except Exception:
            self._connected = "err"
        finally:
            self._testing = False
        self._emit("test", ok=self._connected == "ok")
        return self._connected == "ok"

    # ---- event bridge ------------------------------------------------------
    def add_listener(self, callback: Callable[[dict], None]) -> None:
        self._listeners.append(callback)

    def remove_listener(self, callback: Callable[[dict], None]) -> None:
        if callback in self._listeners:
            self._listeners.remove(callback)

    def _emit(self, type_: str, **extra) -> None:
        detail = {"type": type_, **self.get_state(), **extra}
        for cb in list(self._listeners):
            try:
                cb(detail)
            except Exception:
                pass  # one bad listener must not break the others

    @staticmethod
    def read_state(store: Optional[DictStore] = None, prefix: str = DEFAULT_PREFIX) -> dict:
        """
        Read the currently active connection + model WITHOUT building a live
        manager (e.g. a chat component that only needs the config). Pass a custom
        `store`/`prefix` to isolate several apps in one file, exactly like the
        browser plugin's readState(prefix).
        """
        if store is None:
            store = JsonStore()
        tmp = LlmConnectionManager(store=store, prefix=prefix, seed_legacy=False)
        conns = tmp._load_connections()
        saved = store.get(f"{prefix}.active_connection") or ""
        active = next((c for c in conns if c.id == saved), conns[0] if conns else None)
        return {
            "connections": [c.to_dict() for c in conns],
            "activeConnectionId": active.id if active else "",
            "activeConnection": active.to_dict() if active else None,
            "model": store.get(f"{prefix}.model"),
        }

    @staticmethod
    def read_connections(
        store: Optional[DictStore] = None, prefix: str = DEFAULT_PREFIX
    ) -> List[Connection]:
        """
        Read the saved connection profiles WITHOUT building a live manager (e.g.
        a chat component that only needs the profile list). Mirrors the browser
        plugin's LlmConnectionManager.readConnections(prefix): reads only the
        `<prefix>.connections` key (no legacy seeding), drops entries without a
        string `id`/`baseUrl`, and repairs a missing name/key. Absent or corrupt
        data returns []. Pass a custom `store`/`prefix` to isolate several apps.
        """
        if store is None:
            store = JsonStore()
        p = prefix or DEFAULT_PREFIX
        raw = store.get(f"{p}.connections")
        if isinstance(raw, str):
            try:
                raw = json.loads(raw)
            except Exception:
                return []
        if not isinstance(raw, list):
            return []
        conns: List[Connection] = []
        for c in raw:
            if isinstance(c, dict) and isinstance(c.get("id"), str) and isinstance(
                c.get("baseUrl"), str
            ):
                conns.append(Connection.from_dict(c))
        return conns


# ---- Optional tkinter panel ------------------------------------------------
try:  # keep the core importable even when tkinter is absent
    import tkinter as _tk
    from tkinter import ttk as _ttk

    _HAVE_TK = True
except Exception:  # pragma: no cover - environment without tkinter
    _tk = None
    _ttk = None
    _HAVE_TK = False


class ConnectionPanel:
    """
    Optional tkinter widget that binds to an LlmConnectionManager: connection
    list pills (name / url / masked key, active one highlighted), name/URL/API-key
    fields, Save / Add / Forget buttons, the Model dropdown (a ttk.Combobox), the
    Test-connection button + status line, and the current-model readout.

    Usage:
        mgr = LlmConnectionManager()
        root = tk.Tk()
        ConnectionPanel(root, mgr, show_model=True)
        root.mainloop()

    Updates arrive through the manager's listener. Because a threaded model load
    fires the listener off the main thread, this panel marshals updates back onto
    the Tk main loop via a queue + `after()` pump (the safe tkinter pattern).

    The manager reloads a connection's model list whenever it changes. A panel
    lives on the Tk main loop, so by default it puts those reloads on a worker
    thread (threaded_refresh=True) — otherwise a save against a dead server
    would freeze the window for the whole timeout. Pass threaded_refresh=False
    only for tests that want every update synchronous.
    """

    def __init__(
        self,
        master,
        manager: "LlmConnectionManager",
        *,
        show_model: bool = True,
        allow_custom_model: bool = False,
        threaded_refresh: bool = True,
    ):
        if not _HAVE_TK:  # pragma: no cover
            raise RuntimeError("ConnectionPanel needs tkinter; install python-tk / tkinter.")
        self.master = master
        self.mgr = manager
        self.show_model = show_model
        self.allow_custom_model = allow_custom_model
        # Never let an automatic model reload block the Tk main loop.
        manager.auto_refresh_threaded = threaded_refresh

        self._frame = _tk.Frame(master, padx=12, pady=12)
        self._frame.grid(row=0, column=0, sticky="nsew")

        # Connections list ----------------------------------------------------
        _tk.Label(
            self._frame,
            text="Connections \u2014 click a row to switch \u00b7 edit the highlighted one below",
            anchor="w",
        ).grid(row=0, column=0, columnspan=2, sticky="w")
        self._list = _tk.Frame(self._frame)
        self._list.grid(row=1, column=0, columnspan=2, sticky="ew")

        # Name / URL / Key fields ---------------------------------------------
        self.name_var = _tk.StringVar()
        self.url_var = _tk.StringVar()
        self.key_var = _tk.StringVar()
        self._entry(self._frame, 2, "Connection name (required)", self.name_var)
        self._entry(self._frame, 3, "Base URL (this connection)", self.url_var)
        self._entry(self._frame, 4, "API key (optional)", self.key_var)

        # Buttons -------------------------------------------------------------
        _tk.Button(
            self._frame,
            text="Save changes to this connection",
            command=self._on_save,
        ).grid(row=5, column=0, columnspan=2, sticky="ew")
        _tk.Button(
            self._frame,
            text="+ Add a new connection",
            command=self._on_add,
        ).grid(row=6, column=0, columnspan=2, sticky="ew")
        _tk.Button(
            self._frame,
            text="Forget this connection",
            command=self._on_delete,
        ).grid(row=7, column=0, columnspan=2, sticky="ew")

        # Model dropdown ------------------------------------------------------
        _tk.Label(self._frame, text="Model", anchor="w").grid(
            row=8, column=0, sticky="w"
        )
        self._model_combo = _ttk.Combobox(
            self._frame,
            state="readonly" if not allow_custom_model else "normal",
            width=32,
        )
        self._model_combo.grid(row=8, column=1, sticky="ew")
        self._model_combo.bind("<<ComboboxSelected>>", lambda *_: self._on_model())
        self._model_combo.bind(
            "<FocusOut>", lambda *_: self._on_model()
        )  # commit a typed id when leaving the box

        # Current-model readout -----------------------------------------------
        self._readout = _tk.Label(self._frame, anchor="w", text="Not connected")
        if show_model:
            self._readout.grid(row=9, column=0, columnspan=2, sticky="w")

        # Test button + status ------------------------------------------------
        self._test_btn = _tk.Button(
            self._frame, text="Test connection", command=self._on_test
        )
        self._test_btn.grid(row=10, column=0, columnspan=2, sticky="ew")
        self._status = _tk.Label(self._frame, anchor="w", text="Set a URL and test.")
        self._status.grid(row=11, column=0, columnspan=2, sticky="w")

        # Safe UI updates from any thread.
        self._queue: queue.Queue = queue.Queue()
        self.mgr.add_listener(self._on_update)
        self._sync_entries()  # seed fields from the active connection
        self._render(manager.get_state())
        self._pump()
        # Like the browser element loading models when it mounts, show the active
        # server's models as soon as the panel appears (never on the UI thread).
        if manager.auto_refresh_models:
            manager.refresh_models(threaded=threaded_refresh)

    # ---- build helpers -----------------------------------------------------
    def _entry(self, parent, row, label, var):
        _tk.Label(parent, text=label, anchor="w").grid(row=row, column=0, sticky="w")
        _tk.Entry(parent, textvariable=var).grid(
            row=row, column=1, sticky="ew", padx=6
        )

    # ---- event handling ----------------------------------------------------
    def _on_update(self, detail: dict) -> None:
        # Called from any thread; queue it and let the main-loop pump handle it.
        self._queue.put(detail)

    def _pump(self) -> None:
        try:
            while True:
                self._handle(self._queue.get_nowait())
        except queue.Empty:
            pass
        self.master.after(50, self._pump)

    def _handle(self, detail: dict) -> None:
        state = self.mgr.get_state()
        t = detail.get("type")
        if t in ("connections", "active"):
            self._sync_entries()  # resync fields on switch/add/save/delete
        if t in ("models", "model"):
            self._update_model_control(state)
        if t in ("models", "model", "test", "connections", "active"):
            self._render(state)

    def _render(self, state: dict) -> None:
        self._render_list(state)
        self._update_model_control(state)
        self._update_status()
        if self.show_model:
            self._render_readout(state)

    def _render_list(self, state: dict) -> None:
        for child in self._list.winfo_children():
            child.destroy()
        conns = state.get("connections") or []
        active_id = state.get("activeConnectionId") or ""
        if not conns:
            _tk.Label(
                self._list,
                text="No connections yet \u2014 give it a name, a URL and a key, then press Add.",
                fg="gray",
            ).grid(row=0, column=0, columnspan=3, sticky="w")
            return
        for i, c in enumerate(conns):
            active = c["id"] == active_id
            text = f"{c['name']}   {c['baseUrl']}   {mask_key(c['apiKey'])}"
            btn = _tk.Button(
                self._list,
                text=text,
                command=(lambda cid=c["id"]: self.mgr.switch_connection(cid)),
                bg=("#4a6bd4" if active else None),
                fg=("white" if active else None),
                relief=("solid" if active else "raised"),
            )
            btn.grid(row=i, column=0, sticky="ew", pady=1)

    def _sync_entries(self) -> None:
        c = self.mgr.get_active_connection()
        if c:
            self.name_var.set(c.name)
            self.url_var.set(c.base_url)
            self.key_var.set(c.api_key)
        else:
            self.name_var.set("")
            self.url_var.set(self.mgr.default_base_url)
            self.key_var.set("")

    def _update_model_control(self, state: dict) -> None:
        models = state.get("models") or []
        self._model_combo["values"] = models
        current = state.get("model")
        if current:
            self._model_combo.set(current)
        elif models and self.allow_custom_model:
            pass  # leave a typed value; the manager will reconcile it
        elif models:
            self._model_combo.set(models[0])
        else:
            self._model_combo.set("")

    def _update_status(self) -> None:
        conn = self.mgr.is_connected()
        if self.mgr._testing:
            self._test_btn.config(text="Testing\u2026", state="disabled")
        else:
            self._test_btn.config(text="Test connection", state="normal")
        if conn == "ok":
            # A reachable server that listed no models must SAY so: a plain
            # "● Connected" over an empty dropdown is the silent trap — the
            # user cannot tell "server gave nothing" from "listing broke".
            listed = bool(self.mgr.get_state().get("models"))
            self._status.config(
                text=(
                    "\u25cf Connected \u2014 the server listed no models"
                    if not listed
                    else "\u25cf Connected"
                ),
                fg="#37c57d",
            )
        elif conn == "err":
            self._status.config(text="\u25cb Could not connect", fg="#ff6b6b")
        else:
            self._status.config(text="Set a URL and test.", fg="gray")

    def _render_readout(self, state: dict) -> None:
        model = state.get("model")
        self._readout.config(
            text=f"Connected: {model}" if model else "Not connected",
            fg="#37c57d" if model else "gray",
        )

    # ---- button handlers ---------------------------------------------------
    def _on_save(self) -> None:
        self.mgr.save_connection(
            name=self.name_var.get(),
            url=self.url_var.get(),
            key=self.key_var.get(),
        )

    def _on_add(self) -> None:
        self.mgr.add_connection(
            name=self.name_var.get(),
            url=self.url_var.get(),
            key=self.key_var.get(),
        )

    def _on_delete(self) -> None:
        self.mgr.delete_connection(self.mgr._active_connection_id)

    def _on_model(self) -> None:
        self.mgr.set_model(self._model_combo.get())

    def _on_test(self) -> None:
        self._update_status()  # show Testing… immediately
        self.master.after(10, self.mgr.test_connection)


# ---- Demo (runs the headless path if no display) --------------------------
def _sample_send(base_model_id: str = "gemma"):
    """A transport stub for the headless demo (no real network)."""
    def send(method, url, headers=None, body=None, timeout=15.0):
        if url.endswith("/models"):
            return (True, {"data": [{"id": "llama3"}, {"id": base_model_id}]})
        return (False, None)
    return send


def main(argv: Optional[List[str]] = None) -> int:
    """
    Demo entry point: `python llm_connection_manager.py`.
    Opens the tkinter panel when a display + tkinter are available, otherwise
    runs a headless scripted demonstration of the exact same functionality.
    """
    # Headless override: set LLM_CM_HEADLESS=1 to run logic-only even on desktop.
    if os.environ.get("LLM_CM_HEADLESS") == "1":
        use_tk = False
    else:
        use_tk = _HAVE_TK and (
            (os.name == "nt")
            or os.environ.get("DISPLAY")
            or os.environ.get("WAYLAND_DISPLAY")
        )
    if use_tk:
        root = _tk.Tk()
        root.title("LLM Connection Manager")
        mgr = LlmConnectionManager()
        # The panel loads the active server's models itself, on a worker thread.
        ConnectionPanel(root, mgr, show_model=True, allow_custom_model=True)
        root.mainloop()
        return 0

    print("[headless demo — no display/tkinter found; running logic-only]\n")
    store = DictStore()
    mgr = LlmConnectionManager(store=store, send=_sample_send())
    mgr.add_connection(name="Ollama", url="http://localhost:11434", key="")
    mgr.add_connection(name="Studio", url="http://host:1234/v1", key="secret-key-abcd")
    mgr.switch_connection(mgr.get_state()["connections"][0]["id"])
    models = mgr.refresh_models()
    print("models:", models, "| selected:", mgr.get_model())
    print("active:", mask_key(mgr.get_active_connection().api_key), mgr.get_active_connection().base_url)
    print("test:", mgr.test_connection(), "| connected:", mgr.is_connected())
    mgr.delete_connection(mgr.get_state()["activeConnectionId"])
    print("after delete, active:", mgr.get_active_connection().name)
    print("\nstate:", json.dumps(mgr.get_state(), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
