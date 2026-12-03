# llm-connection-manager

A dependency-free **Web Component** that manages connection profiles for any
OpenAI-compatible LLM server (Ollama, LM Studio, vLLM, llama.cpp, PolyStrata,
OpenAI, …). It is a self-contained extract of **Chatbot Next**'s
*"Settings — LLM Connection"* panel: the same profile model, the same add / save /
switch / delete flow, the same **Model-id dropdown**, the same **Test connection**
button and status line, and the same **currently-connected-model** readout — all in
one file that drops into any app with no build step and minimal configuration.

Version: the **`@version` tag at the top of `llm-connection-manager.js`** is the single
source of truth; this file deliberately does not repeat the number. Files:

| File | What it is |
| --- | --- |
| `llm-connection-manager.js` | The plugin (one custom element, no dependencies). |
| `llm-connection-manager.md` | This documentation. |
| `demo.html` | Standalone page — open it in a browser to try the element. |
| `examples/proxy.route.nextjs.ts` | Drop-in proxy for a Next.js App Router app. |
| `examples/proxy.express.mjs` | Drop-in proxy for a plain Node/Express app. |

---

## Quick start

1. Copy `llm-connection-manager.js` into your app.
2. Load it once, anywhere, and use the tag:

```html
<script type="module" src="./llm-connection-manager.js"></script>

<llm-connection-manager proxy-url="/api/llm/models" show-model></llm-connection-manager>
```

That's it. The element renders its own panel, persists everything to
`localStorage`, lists the active server's models, lets you test the connection,
and survives reloads. Nothing to configure beyond an optional proxy (below).

If your LLM server already answers cross-origin requests (CORS open — e.g.
`OLLAMA_ORIGINS=* ollama serve`, or LM Studio with CORS enabled), you can omit
`proxy-url` entirely and the element will call the server directly:

```html
<llm-connection-manager></llm-connection-manager>
```

---

## What it does

- **Connection profiles** — named entries, each holding a base URL and **its own
  API key**. Stored as a list in `localStorage`; one entry is "active". Clicking a
  row switches the whole app to that server in one click, and every other entry
  keeps its key untouched, so nothing is copy-pasted between machines.
- **Add / Save / Delete** —
  - **Add**: creates a new profile from the name/URL/key in the fields and makes
    it active. A **blank name is rejected** (no nameless connections). A blank URL
    falls back to the default base URL. The previously-active profile is left
    alone.
  - **Save**: writes the name/URL/key back into the **active** profile in one
    action. A blank name is ignored; a blank URL keeps the profile's existing URL
    (see *URL-resolution trap* below). If no active profile exists, it creates one.
  - **Delete ("Forget")**: removes the profile; if it was active, falls back to
    the first remaining one, so there is always a profile pointed at (or none).
- **Model-id dropdown** — loads the model list for the active server. When the
  server returns models it becomes a `<select>`; while the list is still arriving
  it reads *"Loading models…"* and is disabled; when the server answers but offers
  none it shows a single *"Type a model id"* placeholder. Setting
  `allow-custom-model` turns it into an editable combo box (free-typed id with the
  server's list as autocomplete suggestions).
- **Test connection** — pings the active server and shows
  `● Connected` / `○ Could not connect` / `Set a URL and test.`, plus one line
  underneath saying **why** it failed, when it failed (see *Diagnostics*). It does
  **not** switch or rewrite anything.
- **Currently connected model** — `show-model` renders the readout
  (`Connected: <id>` / `Not connected`). Programmatically, `getModel()` always
  returns the id.

> This plugin is a **configuration manager**. It never streams a chat. Your app
> reads the active connection + model from it and does its own requests.

---

## Attributes (configuration)

| Attribute | Default | Meaning |
| --- | --- | --- |
| `proxy-url` | *(empty)* | Endpoint used to list/test models. When set, the element POSTs `{ baseUrl, apiKey? }` there and reads `{ models: string[] }` (see proxy contract below). When empty, it fetches the server directly (needs CORS). |
| `storage-prefix` | `chatbox` | Namespace for the `localStorage` keys, so several apps can share one browser without colliding. |
| `default-base-url` | `http://localhost:11434` | Used when nothing is saved and when a blank URL is submitted. |
| `show-model` | *(off)* | Boolean. Show the current-model readout. |
| `allow-custom-model` | *(off)* | Boolean. Replace the dropdown with a free-typed field + suggestions list. |
| `seed-legacy` | on | When a profile list is still empty, seed a first profile from legacy single-value keys `"<prefix>.base_url"` + `"<prefix>.api_key"` (for apps migrating an old single-server setup). Set `seed-legacy="false"` to disable. |

All attributes are live: change one at runtime and the element reacts
(structural ones re-render; storage/proxy ones reload state and re-fetch models).

---

## JavaScript API

Read state at any time:

```js
const el = document.querySelector("llm-connection-manager");

el.getState();
// { connections: [...], activeConnectionId, activeConnection, model, models }

el.getModel();            // the id of the currently connected model (or null)
el.getActiveConnection(); // { id, name, baseUrl, apiKey } (or null)
```

Drive it imperatively (the buttons just call these):

```js
el.addConnection({ name: "Ollama", url: "http://localhost:11434", key: "" });
el.switchConnection(someId);
el.saveConnection({ name: "Ollama", url: "http://localhost:11434", key: "abc" });
el.deleteConnection(someId);
await el.testConnection(); // -> true | false
```

### Events

Every state change fires a single `CustomEvent` named **`llm-connection-manager`**
that bubbles and crosses the shadow boundary. `detail.type` says what changed:
`connections`, `active`, `model`, `models`, `test`. The detail also carries the
full `getState()` snapshot.

```js
document.querySelector("llm-connection-manager")
  .addEventListener("llm-connection-manager", (e) => {
    const { type, activeConnection, model } = e.detail;
    // Repoint your chat client at activeConnection.baseUrl / .apiKey / model.
  });
```

### Diagnostics (`lastError`)

A failed **Test connection** or model-list load no longer collapses into
`○ Could not connect`. The element keeps the reason, shows it as one line under
the status, and exposes it to the host:

```js
const el = document.querySelector("llm-connection-manager");
el.lastError; // null when the last attempt reached something, else for example:
// { kind: "proxy-error", status: 502,
//   message: "the app's proxy (/api/llm/models) failed: could not reach http://10.0.0.5:1234/v1/models" }
```

| `kind` | Meaning |
| --- | --- |
| `proxy-error` | The proxy answered, but with a non-2xx status. |
| `proxy-shape` | The proxy answered 200 without `{"models": [...]}`. |
| `proxy-unreachable` | The proxy endpoint did not answer at all (app server not running). |
| `file-origin` | Page opened from disk: direct mode can never work, `proxy-url` is required. |
| `http-error` | The model server answered non-2xx; `401`/`403` read as a rejected key. |
| `bad-response` | The model server replied with something that is not JSON. |
| `network` | Host unreachable — in a browser this also covers a CORS-blocked request. |
| `exception` | The attempt threw before any reply could be classified. |

The `llm-connection-manager` event carries the same object as `detail.error` on the
`models` and `test` events, so a host can render its own wording.

**Make your proxy say why.** A non-2xx reply whose body is `{"error": "human
reason"}` is shown verbatim, so a proxy that separates "upstream refused this
connection" from "upstream rejected the key" turns the status line into an actual
message. Keep replying `{"models": []}` for a server that is up but has no models:
that is a success, not an error.

### Reading saved config without any element

```js
// globalThis.LlmConnectionManager is published by the module.
const { activeConnection, model } =
  LlmConnectionManager.readState();               // default "chatbox" prefix
const list = LlmConnectionManager.readConnections("app2"); // custom prefix
```

Useful for a chat component that needs the current server but doesn't own the UI.

---

## Proxy contract (and why)

A browser page on one origin cannot fetch a LAN LLM server (e.g.
`http://10.0.0.5:11434`) on a *different* origin unless that server sends CORS
headers. The proxy runs on your **app's own origin**, forwards the request
server-side (where CORS doesn't apply), and returns the model list.

- Request the element sends: `POST` → `{ baseUrl, apiKey?: string }`
- Response the element expects: `{ models: string[] }`
- Any non-2xx is treated as "not connected" (empty list).

Ready-made proxies:

- **Next.js** — save `examples/proxy.route.nextjs.ts` as
  `app/api/llm/models/route.ts`, then `<llm-connection-manager proxy-url="/api/llm/models">`.
- **Node/Express** — `node examples/proxy.express.mjs` (listens on :3000 and also
  serves the plugin folder), then `proxy-url="http://localhost:3000/api/llm/models"`.

If you set no `proxy-url`, the element fetches the server directly — only use that
when the server has CORS open.

---

## Theming

The element renders in a **Shadow DOM** and colours every part with
`var(--name, fallback)` — a CSS custom property with a built-in fallback (Chatbot
Next's default palette). Custom properties inherit into shadow trees, so a host
app that already defines `--bg`, `--panel`, `--panel-2`, `--border`, `--text`,
`--muted`, `--accent`, `--accent-hover`, `--danger`, `--ok`, `--on-accent` on
`:root` themes the plugin for free. If you define none, the fallbacks make it
stand alone. No colour is declared on `:host`, so the plugin never overrides your
theme. See `demo.html` for the palette variable set.

---

## Data model & storage

```ts
interface Connection {
  id: string;      // uuid, never shown to the user
  name: string;    // label the user typed (required, non-blank)
  baseUrl: string; // OpenAI-compatible base URL; may end in /v1
  apiKey: string;  // this connection's own key; "" = none
}
```

`localStorage` keys (prefix defaults to `chatbox`):

| Key | Holds |
| --- | --- |
| `<prefix>.connections` | JSON array of `Connection` |
| `<prefix>.active_connection` | id of the active one (`""` = none) |
| `<prefix>.model` | selected model id |
| `<prefix>.base_url` / `<prefix>.api_key` | legacy single-server seed (read only, when `seed-legacy` is on) |

Keys are validated on load: entries without a string `id`/`baseUrl` are dropped; a
missing `name`/`apiKey` is repaired. Corrupt JSON falls back to the legacy seed.

---

## Endpoint URL rules

Given a base URL, the model endpoint is built exactly like the source app:

```
http://host:11434        -> http://host:11434/v1/models
http://host:11434/v1     -> http://host:11434/v1/models
```

Trailing slashes are stripped first. A base URL that already ends in `/v1`
gets `/models` appended (so it becomes `…/v1/models`, never doubled). (The chat
endpoint, if you build one yourself, follows the same rule with
`/chat/completions`.)

---

## Technical notes — copied behaviours and why they matter

These are the non-obvious parts of the source system. A harness altering the
plugin should preserve them:

- **URL-resolution trap (Save/switch).** Save resolves the effective URL **once**
  and feeds it to *both* the saved entry and the live view. A blank URL keeps the
  entry's current URL (then the default). Splitting the two — defaulting only the
  live copy — let a field blanked mid-rename reset the app to `localhost` while the
  entry kept its real URL, then the next Save baked `localhost` in. See
  `saveConnection`.
- **Model reconciliation.** `model` is one global choice. Pointing at another
  machine (or a server that swaps which model it has loaded) can leave it naming an
  id that machine never serves. When a **non-empty** list arrives and the current
  model is not in it, the element jumps to the first model offered. An **empty**
  list leaves the choice alone, so a hand-typed id survives. See `_reconcileModel`.
- **A model list is not a list of chatable models.** Some servers (Unsloth
  Studio) list every model they have *downloaded* and reject chat requests for
  any that is not currently loaded, unless a "Switch model by request" option is
  turned on. `Test connection` and the dropdown therefore prove reachability, not
  that a pick will answer. Don't "fix" this by filtering: that server does report
  `loaded: true` (and `status.value: "loaded"`) on its one loaded model, so
  filtering would hide models that become chatable the moment the option is on,
  and the source app deliberately lists everything it is given. The Python port
  carries the same caveat.
- **Stale-fetch guard.** The model loader bumps a monotonic token; a response from
  an older fetch is discarded, so a rapid server switch never paints stale options.
- **Key masking.** Listed profiles show a masked key (first 3 … last 2, e.g.
  `sec…cd`, or `no key`) so several servers can be listed without pasting real
  keys back out. The active profile's real key stays editable in the API-key field.
  See `maskKey`.
- **Blank-name rejection.** Add and Save ignore a blank/whitespace name. No
  nameless profiles.
- **Auto model reload on every change.** Add, Save, switch and delete each call
  `_loadModels()` immediately — the element's version of the source app's
  model-fetch effect keyed on the active connection. A switch therefore never
  leaves the dropdown showing the previous server's models. Keep this if you
  restructure: hosts rely on it, and the Python port mirrors it
  (`auto_refresh_models`).
- **Every control must actually be appended.** `_updateModelSelect()` populates
  `refs.datalist`, so the `<datalist>` has to be in the shadow tree or
  `list="lcm-model-list"` resolves to nothing and `allow-custom-model` shows a
  plain field with no suggestions — silently, with no console error. Test DOM
  attachment, not just that the node was created.
- **`connected` is not reset on switch.** Test status only changes when you press
  Test connection (matching the source), so switching servers doesn't silently
  clear a green/red dot you didn't ask about.
- **Direct vs. proxy transport.** One method, `_fetchModelsResult`, serves both the
  dropdown and Test connection, so they can never disagree about "can I reach this
  server". Proxy mode POSTs `{ baseUrl, apiKey }`; direct mode hits
  `…/v1/models` with a `Bearer` header only when a key exists.
- **Shadow DOM isolation.** Styles can't leak in or out; the element is safe next
  to arbitrary host CSS. Only the documented custom properties and the single
  CustomEvent are the boundary.

---

## Extending / improving it

- **Add a knob** (temperature, context budget, thinking toggle): add state + a
  field in `_buildShell`, persist it in `_persist` under a new
  `<prefix>.<key>` entry, load it in `_initState`, include it in `getState()`, and
  emit on change. The existing font/context sliders in the source
  `SettingsModal.tsx` are the template.
- **Different storage** (IndexedDB, server sync, a framework store): replace
  `_persist`, `_loadConnections`, `_initState`, and `storageKeys()` — the rest of
  the element only reads/writes through them.
- **More endpoints**: `modelsUrl` is the only place URL building lives; extend it
  for `/embeddings`, a health endpoint, etc.
- **Streaming chat**: out of scope here by design. Read `getActiveConnection()` +
  `getModel()` (or the event) in your chat component and do the SSE request there;
  a proxy that streams `…/chat/completions` back to the browser follows the same
  origin rule as the model proxy.
- **Rename the tag**: change `DEFAULT_TAG` and call
  `customElements.define("your-tag", LlmConnectionManager)`.
- **TypeScript**: the file is plain JS with JSDoc type blocks
  (`Connection`, `ManagerState`) for editors; it compiles under TS with no types file.

---

## Verifying it works

1. **Static run:** `node --check llm-connection-manager.js`.
2. **Open `demo.html`** in a browser against a CORS-open server; add a profile,
   Test connection, pick a model, switch, forget. The side panel prints the
   `getState()` the host would use.
3. **Logic without a browser** (state, persistence, prefix isolation, events,
   reconcile): run the plugin's methods in Node with a tiny `HTMLElement` shim
   (constructor + add/save/switch/delete/readState don't touch real rendering).
   Make the shim's `appendChild` record the parent, and assert every control the
   code updates is reachable from the shadow root — a node that is built but
   never appended renders nothing and errors nowhere.
4. **Real browser (the only real CORS + rendering check):** serve a page that
   mounts the element next to a `/api/llm/models` proxy, then confirm the model
   list appears, `Test connection` turns green, adding a dead profile and
   switching back reloads the list, and — with `allow-custom-model` — the
   `<datalist>` exists and carries the suggestions.
