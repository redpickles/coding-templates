# llm_connection_manager (Python)

A dependency-free (**stdlib only**) Python **plugin** that manages connection
profiles for any OpenAI-compatible LLM server (Ollama, LM Studio, vLLM, llama.cpp,
PolyStrata, OpenAI, …). It is a direct port of the `llm-connection-manager` Web
Component (the *"Settings — LLM Connection"* panel of Chatbot Next): the same
profile model, the same add / save / switch / delete flow, the same **Model-id
dropdown**, the same **Test connection** status, and the same
**currently-connected-model** readout.

Unlike the browser plugin it is **framework-neutral**: `LlmConnectionManager` is
pure logic you can drop into any Python app, and `ConnectionPanel` is an *optional*
**tkinter** widget that binds to it. A headless/CLI path works with no display.

Version **0.1.0.2**. Files:

| File | What it is |
| --- | --- |
| `llm_connection_manager.py` | The plugin (core + optional tkinter panel + CLI demo). |
| `README.md` | This documentation. |
| `examples/basic_usage.py` | Headless integration: manage connections, read the active one. |
| `examples/gui_app.py` | Minimal tkinter app using `ConnectionPanel`. |
| `examples/proxy_stdlib.py` | Optional models-proxy (stdlib `http.server`) for a browser front-end. |

---

## Key difference from the JS plugin: no CORS

A browser can't fetch a LAN server cross-origin, so the JS plugin needs a proxy.
**Python has no such restriction** — the Python core talks to the server
**directly** by default, so `proxy_url` is *optional* (kept for parity, and for
when this logic serves a browser). Point a browser at `examples/proxy_stdlib.py`
if you need one.

---

## Quick start (headless)

```python
from llm_connection_manager import LlmConnectionManager

mgr = LlmConnectionManager()                       # persists to the user config dir
mgr.add_connection(name="Ollama", url="http://localhost:11434", key="")
mgr.add_connection(name="Studio", url="http://10.0.0.5:1234/v1", key="tok")

models = mgr.refresh_models()                       # ["...", ...]
print(mgr.get_model())                              # reconciled to the first served id
print(mgr.test_connection(), mgr.is_connected())    # True, "ok"

conn = mgr.get_active_connection()                  # Connection(.base_url, .api_key, ...)
print(conn.name, conn.base_url)
```

Drive it yourself; do your own chat requests from the active connection:

```python
from llm_connection_manager import chat_url
import json, urllib.request

conn = mgr.get_active_connection()
headers = {"Content-Type": "application/json"}
if conn.api_key:
    headers["Authorization"] = f"Bearer {conn.api_key}"
body = json.dumps({"model": mgr.get_model(),
                   "messages": [{"role": "user", "content": "hi"}]}).encode()
req = urllib.request.Request(chat_url(conn.base_url), data=body, headers=headers)
# ... stream the response ...
```

## Quick start (GUI)

```python
import tkinter as tk
from llm_connection_manager import LlmConnectionManager, ConnectionPanel

root = tk.Tk()
mgr = LlmConnectionManager()
ConnectionPanel(root, mgr, show_model=True, allow_custom_model=True)
root.mainloop()
```

That's all: the panel loads the active server's model list on a worker thread by
itself, and reloads it whenever a connection is added, saved, switched or deleted.

Or run the built-in demo directly: `python llm_connection_manager.py`
(opens the tkinter panel when a display is available, else runs the headless demo).
Force headless anywhere with `LLM_CM_HEADLESS=1`.

---

## Constructor (the "attributes" of the browser version)

```python
LlmConnectionManager(
    store=None,                    # DictStore / JsonStore; default JsonStore()
    prefix="chatbox",              # key namespace inside the store's bucket
    proxy_url="",                  # POST here to list/test models; "" = direct fetch
    default_base_url="http://localhost:11434",
    seed_legacy=True,              # seed a first profile from "<prefix>.base_url" + ".api_key"
    send=None,                     # low-level HTTP (default urllib_send); injectable
    timeout=15.0,
    auto_refresh_models=True,      # reload the model list on add/save/switch/delete
    auto_refresh_threaded=False,   # do those reloads on a worker thread (never block)
)
```

| JS attribute | Python equivalent |
| --- | --- |
| `proxy-url` | `proxy_url=` |
| `storage-prefix` | `prefix=` (+ the `store` you pass) |
| `default-base-url` | `default_base_url=` |
| `show-model` | `ConnectionPanel(..., show_model=True)` |
| `allow-custom-model` | `ConnectionPanel(..., allow_custom_model=True)` |
| `seed-legacy` | `seed_legacy=` |
| *(async by nature)* | `auto_refresh_models=` / `auto_refresh_threaded=` |

---

## Core API

State / reads:

```python
mgr.get_state()                    # {connections, activeConnectionId, activeConnection, model, models}
mgr.get_model()                    # the currently connected model id (or None)
mgr.get_active_connection()        # Connection (or None)
mgr.is_connected()                 # "ok" | "err" | None
```

Actions (the buttons just call these):

```python
mgr.add_connection(name="Ollama", url="http://localhost:11434", key="")
mgr.switch_connection(some_id)
mgr.save_connection(name="Ollama", url="http://localhost:11434", key="abc")
mgr.delete_connection(some_id)
models = mgr.refresh_models()             # or refresh_models(threaded=True)
mgr.set_model("gemma")
ok = mgr.test_connection()
```

Events: every state change calls each listener with a dict mirroring the browser
CustomEvent — `{type, connections, activeConnectionId, activeConnection, model,
models, ...extra}` where `type` ∈ `connections`, `active`, `model`, `models`,
`test`.

```python
def on_change(detail):
    if detail["type"] in ("active", "connections"):
        repoint_my_chat_client_at(detail["activeConnection"])
mgr.add_listener(on_change)
mgr.remove_listener(on_change)
```

Read saved config without building a live manager:

```python
state = LlmConnectionManager.read_state()                       # default store/prefix
state = LlmConnectionManager.read_state(store=my_store, prefix="app2")
conns = LlmConnectionManager.read_connections()                 # Connection[] (no active/model)
conns = LlmConnectionManager.read_connections(prefix="app2")    # custom prefix
```

---

## Data model & storage

```python
@dataclass
class Connection:
    id: str
    name: str
    base_url: str
    api_key: str = ""
```

In the store / `get_state()` output, fields are **camelCase** (`baseUrl`,
`apiKey`) to match the browser plugin's JSON schema exactly, so the same bucket
file is readable by either port. Python code uses the dataclass attributes
(`conn.base_url`, `conn.api_key`).

The store is a prefixed key/value bucket, mirroring `localStorage`:

| Key | Holds |
| --- | --- |
| `<prefix>.connections` | list of connection dicts |
| `<prefix>.active_connection` | active id (`""` = none) |
| `<prefix>.model` | selected model id |
| `<prefix>.base_url` / `<prefix>.api_key` | legacy single-server seed (read only, when `seed_legacy`) |

Stores:

- **`JsonStore(path=None)`** — the default. Persists one JSON file atomically.
  Default path: `%APPDATA%\llm-connection-manager\connections.json` (Windows) or
  `$XDG_CONFIG_HOME`/`~/.config/llm-connection-manager/connections.json`.
- **`DictStore()`** — in-memory base; also the test seam and a good choice for
  throwaway/CI use.

Isolate several apps by giving them different `prefix` values (shared file) or
different `JsonStore(path=...)` files.

---

## Endpoint URL rules

Same as the browser port (trailing slashes stripped first):

```
http://host:11434        -> http://host:11434/v1/models
http://host:11434/v1     -> http://host:11434/v1/models
```

`chat_url()` follows the same rule with `/chat/completions`.

---

## Transport

`_fetch_models_result(base_url, api_key) -> (ok, models, loaded)` serves **both** the
model list and Test connection, so they can never disagree:

- **Proxy mode** (`proxy_url` set): `POST { baseUrl, apiKey? }` → reads
  `{ models: string[], loaded?: string }`.
- **Direct mode** (default): `GET models_url(base)` with a `Bearer` header only
  when a key exists.

`loaded` names the server's currently loaded model when it reports one (Unsloth
marks entries `loaded: true` / `status.value: "loaded"`; a proxy may answer a
top-level `loaded` id). Unlike the JS port — which reads it only from proxy
answers — Python extracts it from both, so the auto-pick (see *Model
reconciliation*) works on the default direct path too.

The model list is extracted leniently (`_extract_models`): OpenAI's
`{data: [{id}]}` is the contract, but local servers drift — Ollama's native API
answers `{models: [{name}]}`, some custom builds answer `{models: ["id"]}` or a
bare array. `id` (then `name`) is taken from objects, plain strings are accepted,
and the result is deduped and sorted, so a reachable server never silently yields
an empty list.

The lowest-level HTTP is `urllib_send(method, url, headers, body, timeout)` —
inject your own via `send=` (for `requests`, `httpx`, `aiohttp`, or a test stub).
A non-2xx or network error returns `(False, [])`; **any 2xx counts as
connected** — even a body that isn't JSON (`(True, [])`) — because an
unreachable server and a reachable one that lists nothing are different states.

---

## Behavior copied from the source (preserve these when altering)

- **URL-resolution trap (Save).** Save resolves the effective URL once and writes
  it to the entry; a blank URL keeps the entry's current URL (then the default),
  so a field blanked mid-rename never bakes `localhost` in.
- **Model reconciliation.** When a **non-empty** list arrives and the current
  model isn't in it, fall back to the first offered id. An **empty** list leaves
  the choice alone, so a hand-typed id survives. Add, Save, switch, delete and
  `test_connection()` pass `prefer_loaded`: when the server reports a loaded
  model (Unsloth marks `loaded: true`), that model is auto-selected over the
  saved one — a manual pick still stands until the next switch or test.
  `refresh_models()` keeps the saved choice by default (`prefer_loaded=False`).
- **A model list is not a list of chatable models.** Some servers (Unsloth
  Studio) list every model they have *downloaded* and return 404 for any that is
  not currently loaded, unless a "Switch model by request" option is on.
  `test_connection()` and `refresh_models()` therefore prove reachability, not
  that a pick will answer. Don't filter on `loaded`: the field exists there
  (`loaded: true` / `status.value: "loaded"`) but hiding unloaded ids would
  remove models that become chatable the moment the option is on, and the source
  app lists everything it is given.
- **Auto model reload.** Add / Save / Switch / Delete each reload the active
  connection's model list (with `prefer_loaded`, matching the JS port's
  `_loadModels(true)`), mirroring the source app's fetch effect and the JS
  element. A switch therefore never leaves the dropdown showing the previous
  server's list. Controlled by `auto_refresh_models` (on) and
  `auto_refresh_threaded` (off by default so scripts stay synchronous; the
  tkinter panel turns it on so the window never blocks).
- **Stale-load guard.** `refresh_models` bumps a monotonic token; a late threaded
  response is discarded so a fast switch never paints stale options.
- **Test refills the dropdown.** A successful `test_connection()` adopts the models
  the server returned — bumping the same load token so a late threaded refresh
  can't overwrite them — while a failed Test leaves the current list alone. In
  the panel, a reachable server that lists nothing says so explicitly:
  `● Connected — the server listed no models`.
- **Key masking.** Listed profiles show `first3…last2` (e.g. `sec…cd`) or `no key`.
- **Blank-name rejection.** Add and Save ignore a blank/whitespace name.
- **`connected` is not reset on switch.** It changes only when you call
  `test_connection()` — matching the source.

---

## tkinter `ConnectionPanel` notes

- Renders: connection pills (`name  url  masked-key`, active highlighted),
  name/URL/API-key entries, **Save / Add / Forget** buttons, the Model
  dropdown (`ttk.Combobox` — `readonly`, or `normal` when `allow_custom_model=True`),
  the current-model readout (when `show_model`), and the **Test connection** button
  with a `● Connected / ○ Could not connect / Set a URL and test.` status — an
  answered server whose list came back empty reads `● Connected — the server
  listed no models`.
- **Threading.** `ConnectionPanel(..., threaded_refresh=True)` (the default) puts
  every automatic model reload on a worker thread and marshals the resulting
  updates back through a `queue.Queue` drained by an `after()` pump — the safe way
  to touch Tk from another thread. Without it, a Save pointing at a dead server
  would freeze the window for the whole timeout. Don't call Tk from your own
  callbacks; just update the manager and the panel repaints.
- **Self-loading.** The panel kicks the first model load when it is built, like
  the browser element does when it mounts. An app driving the manager *without*
  the panel calls `refresh_models()` itself.
- **Fields sync only on switch/add/save/delete**, not on async model loads, so a
  load finishing mid-typing won't clobber what you typed (matches the source's
  mirror effect).
- **Styling.** The panel uses default `ttk` look. Theme it with `ttk.Style()`.

---

## Extending / improving it

- **New knob** (temperature, context budget, …): add state, persist under a new
  `<prefix>.<key>` in `_persist`, load it in `init_state`, include it in
  `get_state()`, and emit on change. Add an entry to `ConnectionPanel` if GUI.
- **Different storage** (DB, server sync): subclass `DictStore` (override
  `get`/`set`/`flush`) and pass it in — the rest of the manager only talks through
  the store.
- **More endpoints**: `models_url`/`chat_url` are the only URL builders.
- **Async apps**: call the manager from your loop and set `send=` to an async
  transport wrapper; the core logic stays the same (reconcile, persist, events).
- **Non-tkinter UIs** (PyQt, curses, web): they bind the same way — call the public
  methods, register a listener, render `get_state()`.

---

## Verifying it works

1. **Compile:** `python -m py_compile llm_connection_manager.py`.
2. **Headless demo:** `LLM_CM_HEADLESS=1 python llm_connection_manager.py`.
3. **GUI demo:** `python llm_connection_manager.py` (or `examples/gui_app.py`).
4. **Logic tests:** drive the manager with a `DictStore` and an injected `send=`
   stub to assert add/save/switch/delete, blank-name, URL-keep, reconcile, prefix
   isolation, `read_state`, JSON round-trip, threaded load, and events — without a
   network or display. (The `ConnectionPanel` can be built and pumped in a hidden
   `Tk()` root to confirm it renders and wires the buttons.)
5. **Live server:** point a profile at a real OpenAI-compatible server and assert
   the model list, `test_connection()`, a JSON-file reopen, and proxy mode. Build
   the panel on a hidden root and let it self-load to confirm the dropdown fills
   and the readout names the connected model.
6. **Cross-port parity:** drive both ports through the same scenario with two
   fake servers that serve *different* model lists, and require identical
   `{models, model}` after each step. A port that fails to reload on switch shows
   up immediately.
