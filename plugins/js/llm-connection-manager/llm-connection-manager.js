/**
 * llm-connection-manager.js
 * =========================
 * A dependency-free Web Component (custom element) that manages connection
 * profiles for any OpenAI-compatible LLM server: Ollama, LM Studio, vLLM,
 * llama.cpp, PolyStrata, OpenAI itself, etc.
 *
 * It is a self-contained extract of Chatbot Next's "Settings — LLM Connection"
 * panel: the same profile model, the same add / save / switch / delete flow,
 * the same Model-id dropdown, the same Test-connection button and status line,
 * and the same "currently connected model" readout. State lives in
 * localStorage, so a user's connections survive across page loads exactly as
 * they do in the source app.
 *
 * Drop-in use (any framework, plain HTML too):
 *
 *     <script type="module" src="./llm-connection-manager.js"></script>
 *     <llm-connection-manager proxy-url="/api/llm/models" show-model></llm-connection-manager>
 *
 * The element owns all of its own UI, state and persistence. A host app that
 * actually streams chat reads the active connection from it (see the
 * `getState()` / `getActiveConnection()` / `getModel()` methods and the
 * `llm-connection-manager` CustomEvent below) and does its own requests.
 * This file never streams a chat; it is a configuration manager.
 *
 * No build step, no bundler, no React. Loadable as an ES module OR as a classic
 * script (it also publishes `globalThis.LlmConnectionManager` so a harness can
 * read saved config without ever mounting the element).
 *
 * @version 0.1.0.1   See llm-connection-manager.md for full documentation.
 *
 * Changelog 0.1.0.1 (over 0.1.0.0 in plugins/):
 *   - Failures are no longer flattened to "Could not connect". _fetchModelsResult
 *     reports why, `lastError` exposes it, and the status area shows the reason
 *     verbatim when a proxy answers {"error": "..."} - the single hardest thing
 *     to debug in practice.
 *   - The model dropdown reads "Loading models..." and is disabled while its list
 *     is in flight, instead of briefly looking like a one-item list.
 */

(function () {
  "use strict";

  // The OpenAI-compatible endpoint helpers, copied verbatim from the source app
  // (lib/llm.ts) so URL building matches exactly: a base URL may be
  // "http://host:11434" or "http://host:11434/v1".
  const DEFAULT_BASE_URL = "http://localhost:11434";

  function modelsUrl(baseUrl) {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (base.endsWith("/v1")) return `${base}/models`;
    return `${base}/v1/models`;
  }

  /**
   * Pull a human-readable reason out of a failed response body. A well-behaved
   * proxy answers a non-2xx status with {"error": "why it failed"}, which beats
   * the browser's opaque "Failed to fetch" every time, so keep whatever the
   * server actually said. Best-effort: never throws, returns null if there is
   * nothing usable.
   */
  async function bodyError(res) {
    let text = "";
    try {
      text = (await res.text()).trim();
    } catch {
      return null;
    }
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      const err = parsed && typeof parsed.error === "string" ? parsed.error.trim() : "";
      if (err) return err;
    } catch {
      /* Plain text body: the text itself is the clue. */
    }
    return text.slice(0, 240);
  }

  /** One-line reason for a failed server round trip, for `lastError` and the UI. */
  function makeError(kind, status, message) {
    return { kind, status: status ?? null, message };
  }

  // Short human label for a connection seeded from a bare URL: its host, so
  // "http://10.0.0.5:11434" becomes "10.0.0.5" and localhost stays "localhost".
  function nameForUrl(url) {
    try {
      const host = new URL(url).hostname;
      return host || url;
    } catch {
      return url;
    }
  }

  // Show a saved key without revealing it whole, so several servers' keys can
  // be listed at once without pasting any of them back out.
  function maskKey(key) {
    if (!key) return "no key";
    if (key.length <= 5) return "\u2022\u2022\u2022\u2022\u2022\u2022";
    return `${key.slice(0, 3)}\u2026${key.slice(-2)}`;
  }

  // crypto.randomUUID needs a secure context; fall back to a hand-rolled uuid
  // so the plugin still works over plain http:// on a LAN host.
  function makeId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  const DEFAULT_TAG = "llm-connection-manager";
  const DEFAULT_STORAGE_PREFIX = "chatbox";

  // ---- Styles ----------------------------------------------------------------
  // Every colour reads a custom property WITH a fallback: `var(--accent, #5b8cff)`.
  // Custom properties inherit into shadow DOM by default, so a host app that
  // defines --accent / --bg / --text on :root themes this element for free;
  // when it does not, the fallbacks (Chatbot Next's "Next Default" palette)
  // render it standalone. No colour is declared on :host, so a declaration here
  // could never clobber an inherited host value.
  const STYLES = `
    :host {
      display: block;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto,
        Helvetica, Arial, sans-serif;
      color: var(--text, #e6e8ec);
      box-sizing: border-box;
    }
    :host *, :host *::before, :host *::after { box-sizing: border-box; }

    .root {
      display: flex;
      flex-direction: column;
      gap: 16px;
      max-width: 520px;
    }

    .field { display: flex; flex-direction: column; gap: 6px; }

    .field label {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted, #8a919c);
    }

    .field input, .field select {
      background: var(--panel-2, #1e222b);
      border: 1px solid var(--border, #262b36);
      border-radius: 8px;
      padding: 9px 10px;
      font-size: 13px;
      color: var(--text, #e6e8ec);
      outline: none;
      width: 100%;
      font-family: inherit;
    }
    .field input:focus, .field select:focus {
      border-color: var(--accent, #5b8cff);
    }

    .btn {
      background: var(--accent, #5b8cff);
      color: var(--on-accent, #ffffff);
      padding: 9px 12px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      width: 100%;
      border: none;
      cursor: pointer;
      font-family: inherit;
      transition: background 0.15s ease;
    }
    .btn:hover:not(:disabled) { background: var(--accent-hover, #6f9bff); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }

    .btn.secondary {
      background: var(--panel-2, #1e222b);
      border: 1px solid var(--border, #262b36);
      color: var(--text, #e6e8ec);
    }
    .btn.secondary:hover:not(:disabled) {
      background: var(--border, #262b36);
    }

    .btn.danger-secondary {
      background: color-mix(in srgb, var(--danger, #ff6b6b) 12%, transparent);
      border: 1px solid color-mix(in srgb, var(--danger, #ff6b6b) 40%, transparent);
      color: color-mix(in srgb, var(--danger, #ff6b6b) 45%, var(--text, #e6e8ec));
    }
    .btn.danger-secondary:hover:not(:disabled) {
      background: color-mix(in srgb, var(--danger, #ff6b6b) 22%, transparent);
    }

    .connection-list { display: flex; flex-wrap: wrap; gap: 8px; }

    .connection-row {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: var(--panel, #171a21);
      border: 1px solid var(--border, #262b36);
      border-radius: 9px;
      padding: 6px 9px;
      color: var(--text, #e6e8ec);
      cursor: pointer;
      font-size: 12px;
      font-family: inherit;
    }
    .connection-row.current { border: 2px solid var(--accent, #5b8cff); }

    .connection-name { font-weight: 600; font-size: 12px; }
    .connection-url, .connection-key {
      color: var(--muted, #8a919c);
      font-size: 11px;
    }

    .empty-hint {
      font-size: 11px;
      color: var(--muted, #8a919c);
      margin: 0;
    }

    .status { font-size: 12px; color: var(--muted, #8a919c); min-height: 16px; }
    .status.ok { color: var(--ok, #37c57d); }
    .status.err { color: var(--danger, #ff6b6b); }
    .error-note {
      font-size: 12px; line-height: 1.45; color: var(--danger, #ff6b6b);
      margin: 2px 0 4px; overflow-wrap: anywhere;
    }

    .model-readout {
      font-size: 12px;
      color: var(--muted, #8a919c);
      min-height: 16px;
    }
    .model-readout.connected { color: var(--ok, #37c57d); }

    .footnote {
      font-size: 11px;
      color: var(--muted, #8a919c);
      line-height: 1.5;
      margin: 0;
    }
  `;

  // ---- Element ---------------------------------------------------------------

  class LlmConnectionManager extends HTMLElement {
    // Config / structural attributes we react to after the element is live.
    static get observedAttributes() {
      return [
        "proxy-url",
        "storage-prefix",
        "default-base-url",
        "show-model",
        "allow-custom-model",
        "seed-legacy",
      ];
    }

    /**
     * @typedef {Object} Connection
     * @property {string} id        Stable uuid, never shown to the user.
     * @property {string} name      Label the user typed (required, non-blank).
     * @property {string} baseUrl   OpenAI-compatible base URL, may end in /v1.
     * @property {string} apiKey    This connection's own key; "" means none.
     */

    /**
     * @typedef {Object} ManagerState
     * @property {Connection[]} connections
     * @property {string} activeConnectionId    "" when there is none.
     * @property {Connection|null} activeConnection
     * @property {string|null} model            Currently selected model id.
     * @property {string[]} models              Ids the active server reported.
     */

    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = STYLES;
      this._body = document.createElement("div");
      this._body.className = "root";
      root.appendChild(style);
      root.appendChild(this._body);

      // ---- State (mirrors Chat.tsx's connection state) ---------------------
      /** @type {Connection[]} */ this._connections = [];
      /** @type {string} */ this._activeConnectionId = "";
      /** @type {string|null} */ this._model = null;
      /** @type {string[]} */ this._models = [];
      /** @type {"ok"|"err"|null} */ this._connected = null;
      /** @type {boolean} */ this._testing = false;
      /** @type {{kind: string, status: number|null, message: string}|null} */
      this._lastError = null;
      /** @type {boolean} */ this._modelsLoading = false;

      // Guards so attribute-during-upgrade and the first mount don't re-do work.
      this._refs = null;
      this._ready = false;
      // Monotonic token so a stale model fetch cannot overwrite a newer one
      // (same role as the `cancelled` flag in the source app's fetch effect).
      this._modelLoadToken = 0;
    }

    // ---- Config from attributes --------------------------------------------

    /** The proxy endpoint used to list/test models, or "" for a direct fetch. */
    get proxyUrl() {
      return this.getAttribute("proxy-url") ?? "";
    }

    /** localStorage key namespace. */
    get storagePrefix() {
      return this.getAttribute("storage-prefix") || DEFAULT_STORAGE_PREFIX;
    }

    /** Base URL used when there is nothing saved and as the empty-URL default. */
    get defaultBaseUrl() {
      return this.getAttribute("default-base-url") || DEFAULT_BASE_URL;
    }

    get showModel() {
      return this.hasAttribute("show-model");
    }

    get allowCustomModel() {
      return this.hasAttribute("allow-custom-model");
    }

    /** Seed a first connection from legacy single-value keys (matches source). */
    get seedLegacy() {
      return this.getAttribute("seed-legacy") !== "false";
    }

    /** localStorage keys derived from the current prefix. */
    storageKeys() {
      const p = this.storagePrefix;
      return {
        connections: `${p}.connections`,
        activeConnection: `${p}.active_connection`,
        model: `${p}.model`,
        legacyBaseUrl: `${p}.base_url`,
        legacyApiKey: `${p}.api_key`,
      };
    }

    // ---- Lifecycle -----------------------------------------------------------

    connectedCallback() {
      if (!this._refs) this._buildShell();
      if (!this._ready) {
        this._initState();
        this._ready = true;
        // Paint the name/URL/key fields from the active connection now that state
        // is loaded (they start blank, like the source's sync effect on open).
        this._syncFieldsFromActive();
      }
      this._update();
      // Kick the first model load for whatever connection is now active.
      this._loadModels();
    }

    disconnectedCallback() {
      // Nothing to tear down: no global listeners, no timers.
    }

    attributeChangedCallback(name, oldValue, newValue) {
      if (!this._ready || oldValue === newValue) return;
      if (name === "show-model" || name === "allow-custom-model") {
        // Only the panel's shape changes; state is untouched.
        this._update();
        return;
      }
      // storage-prefix / proxy-url / default-base-url / seed-legacy affect where
      // config comes from, so reload it, resync the fields, and re-read models.
      this._initState();
      this._syncFieldsFromActive();
      this._update();
      this._loadModels();
    }

    // ---- Persistence (localStorage) ----------------------------------------

    /** Read saved connections/active/model (or seed a first connection). */
    _initState() {
      const keys = this.storageKeys();
      if (typeof window === "undefined") return;

      this._connections = this._loadConnections();
      const savedActive = window.localStorage.getItem(keys.activeConnection) ?? "";
      const active =
        this._connections.find((c) => c.id === savedActive) ?? this._connections[0];
      if (active) {
        this._activeConnectionId = active.id;
      } else {
        this._activeConnectionId = "";
      }
      this._model = window.localStorage.getItem(keys.model);
    }

    /** @returns {Connection[]} Saved connections, newest last. */
    _loadConnections() {
      if (typeof window === "undefined") return [];
      const keys = this.storageKeys();
      const raw = window.localStorage.getItem(keys.connections);
      if (raw) {
        try {
          const list = JSON.parse(raw);
          if (Array.isArray(list)) {
            return list
              .filter(
                (c) => c && typeof c.id === "string" && typeof c.baseUrl === "string",
              )
              .map((c) => ({
                id: c.id,
                name: typeof c.name === "string" ? c.name : nameForUrl(c.baseUrl),
                baseUrl: c.baseUrl,
                apiKey: typeof c.apiKey === "string" ? c.apiKey : "",
              }));
          }
        } catch {
          // Corrupt JSON falls through to the legacy seed below.
        }
      }
      if (!this.seedLegacy) return [];
      const legacyUrl = window.localStorage.getItem(keys.legacyBaseUrl);
      if (!legacyUrl) return [];
      return [
        {
          id: makeId(),
          name: nameForUrl(legacyUrl),
          baseUrl: legacyUrl,
          apiKey: window.localStorage.getItem(keys.legacyApiKey) ?? "",
        },
      ];
    }

    _persist() {
      if (typeof window === "undefined") return;
      const keys = this.storageKeys();
      try {
        window.localStorage.setItem(keys.connections, JSON.stringify(this._connections));
        window.localStorage.setItem(keys.activeConnection, this._activeConnectionId);
        if (this._model) window.localStorage.setItem(keys.model, this._model);
      } catch {
        // Quota / private-mode failure: keep in-memory state, don't crash.
      }
    }

    // ---- Active connection helpers -----------------------------------------

    /** @returns {Connection|null} The currently active connection. */
    _activeConnection() {
      return this._connections.find((c) => c.id === this._activeConnectionId) ?? null;
    }

    /** Active connection's base URL + key, or the defaults when there is none. */
    _activePair() {
      const c = this._activeConnection();
      if (c) return { baseUrl: c.baseUrl, apiKey: c.apiKey };
      return { baseUrl: this.defaultBaseUrl, apiKey: "" };
    }

    // ---- Model fetch (list / test share one transport) ----------------------

    /**
     * Fetch the model list for a base URL, through the proxy when configured,
     * or directly at the server otherwise. Returns both success and the list so
     * Test connection and the dropdown share exactly one code path.
     * @param {string} baseUrl
     * @param {string} apiKey
     * @returns {Promise<{ok: boolean, models: string[],
     *   error: {kind: string, status: number|null, message: string}|null}>}
     *   Failure kinds: proxy-error (app proxy replied non-2xx; an {"error": "..."}
     *   body is shown verbatim), proxy-shape (did not answer {"models": [...]}),
     *   proxy-unreachable (the proxy itself is not answering), file-origin (page
     *   opened from disk, so direct mode can never work), http-error (model server
     *   replied non-2xx, with 401/403 called out as a rejected key), bad-response,
     *   network (host unreachable, or the browser blocked the request as CORS).
     */
    async _fetchModelsResult(baseUrl, apiKey) {
      const proxy = this.proxyUrl;
      if (proxy) {
        // Proxy contract (matches Chatbot Next's /api/models): it accepts
        // { baseUrl, apiKey } and answers { models: string[] }. The proxy runs
        // on the app's own origin so it dodges the browser's CORS rule that
        // would otherwise block talking to a LAN server from the page.
        try {
          const res = await fetch(proxy, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ baseUrl, apiKey: apiKey || undefined }),
          });
          if (!res.ok) {
            const why = await bodyError(res);
            return {
              ok: false,
              models: [],
              error: makeError(
                "proxy-error",
                res.status,
                `the app's proxy (${proxy}) failed: ${why || `HTTP ${res.status}`}`,
              ),
            };
          }
          let data;
          try {
            data = await res.json();
          } catch {
            return {
              ok: false,
              models: [],
              error: makeError(
                "proxy-shape",
                res.status,
                `the app's proxy (${proxy}) did not answer with JSON`,
              ),
            };
          }
          if (!Array.isArray(data?.models)) {
            return {
              ok: false,
              models: [],
              error: makeError(
                "proxy-shape",
                res.status,
                `the app's proxy (${proxy}) did not answer with {"models": [...]}`,
              ),
            };
          }
          const models = data.models.filter((m) => typeof m === "string" && m).sort();
          return { ok: true, models, error: null };
        } catch {
          return {
            ok: false,
            models: [],
            error: makeError(
              "proxy-unreachable",
              null,
              `the app's proxy (${proxy}) is not answering - is the app's own server running?`,
            ),
          };
        }
      }

      // Direct mode: no proxy configured, so hit the server itself. Works when
      // the server sends CORS headers (Ollama with OLLAMA_ORIGINS=*, LM Studio,
      // etc.) or when the page runs in a context that doesn't enforce them.
      if (typeof location !== "undefined" && location.protocol === "file:") {
        return {
          ok: false,
          models: [],
          error: makeError(
            "file-origin",
            null,
            "this page was opened straight from the filesystem, so the browser will not let it reach " +
              "a model server directly. Serve the app from its own server and set proxy-url.",
          ),
        };
      }
      const url = modelsUrl(baseUrl);
      try {
        const res = await fetch(url, {
          headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        });
        if (!res.ok) {
          const why = await bodyError(res);
          const lead =
            res.status === 401 || res.status === 403
              ? `the server rejected this connection's API key (HTTP ${res.status})`
              : `the model server replied HTTP ${res.status}`;
          return {
            ok: false,
            models: [],
            error: makeError("http-error", res.status, `${lead}${why ? `: ${why}` : ""}`),
          };
        }
        let data;
        try {
          data = await res.json();
        } catch {
          return {
            ok: false,
            models: [],
            error: makeError("bad-response", res.status, `${url} did not answer with JSON`),
          };
        }
        const models = (data.data ?? []).map((m) => m.id).filter(Boolean).sort();
        return { ok: true, models, error: null };
      } catch {
        return {
          ok: false,
          models: [],
          error: makeError(
            "network",
            null,
            `could not reach ${url}. In a browser that usually means the server refused this page's ` +
              "origin (CORS) or the host is down; set proxy-url to route around it.",
          ),
        };
      }
    }

    /**
     * Reload the model list for the active connection. Mirrors the source app's
     * model-fetch effect: it clears the list first (so a server that fails
     * mid-switch shows no stale options), then reconciles the selected model.
     */
    _loadModels() {
      const token = ++this._modelLoadToken;
      this._models = [];
      this._modelsLoading = true;
      this._updateModelSelect();

      const { baseUrl, apiKey } = this._activePair();
      this._fetchModelsResult(baseUrl, apiKey).then(({ models, error }) => {
        if (token !== this._modelLoadToken) return; // a newer load won
        this._modelsLoading = false;
        this._models = models;
        this._lastError = error || null;
        this._updateModelSelect();
        this._updateStatus();
        this._reconcileModel();
        this._emit("models", {
          models: this._models,
          model: this._model,
          error: this._lastError,
        });
      });
    }

    /**
     * Keep the selected model valid for the active server. `model` is one global
     * choice, so pointing the app at another machine — or that machine swapping
     * which model it has loaded — leaves it naming an id this server never
     * serves. Once a non-empty list arrives, if the current choice is NOT in it,
     * jump to the first model the server offers. An empty list leaves the choice
     * alone, so a hand-typed id survives.
     */
    _reconcileModel() {
      if (this._models.length === 0) return;
      if (this._model !== null && this._models.includes(this._model)) return;
      this._setModel(this._models[0]);
    }

    // ---- Public imperative API (also used by the buttons) ------------------

    /**
     * @returns {ManagerState} A snapshot of everything a host app needs.
     */
    getState() {
      return {
        connections: this._connections.map((c) => ({ ...c })),
        activeConnectionId: this._activeConnectionId,
        activeConnection: this._activeConnection()
          ? { ...this._activeConnection() }
          : null,
        model: this._model,
        models: this._models.slice(),
      };
    }

    /** The id of the currently connected model, or null. */
    getModel() {
      return this._model;
    }

    /**
     * Why the last model-list fetch / Test connection failed, or null when the last
     * attempt reached the server. Hosts that render their own diagnostics should use
     * this rather than guessing from "Could not connect".
     * @returns {{kind: string, status: number|null, message: string}|null}
     */
    get lastError() {
      return this._lastError;
    }

    /** @returns {Connection|null} */
    getActiveConnection() {
      const c = this._activeConnection();
      return c ? { ...c } : null;
    }

    /**
     * Switch the whole app at another saved connection (one click). Its baseUrl
     * and key become the active pair; every other connection keeps its own key.
     * @param {string} id
     */
    switchConnection(id) {
      const target = this._connections.find((c) => c.id === id);
      if (!target) return;
      this._activeConnectionId = id;
      this._persist();
      this._syncFieldsFromActive();
      this._update();
      this._loadModels();
      this._emit("active", { activeConnection: this.getActiveConnection() });
    }

    /**
     * Add a NEW connection from name/url/key and make it active. A blank name is
     * ignored (no nameless connections); a blank url falls back to the default.
     * The previously active connection keeps its own saved values untouched.
     * @param {{ name: string, url: string, key: string }} fields
     */
    addConnection({ name, url, key }) {
      const trimmedName = (name ?? "").trim();
      if (!trimmedName) return;
      const baseUrl = (url ?? "").trim() || this.defaultBaseUrl;
      const created = {
        id: makeId(),
        name: trimmedName,
        baseUrl,
        apiKey: key ?? "",
      };
      this._connections = [...this._connections, created];
      this._activeConnectionId = created.id;
      this._persist();
      this._syncFieldsFromActive();
      this._update();
      this._loadModels();
      this._emit("connections", { activeConnection: this.getActiveConnection() });
    }

    /**
     * Save the ACTIVE connection in one action: write name/url/key into that list
     * entry. A blank name is ignored; a blank url keeps the entry's existing URL
     * (then the default), so a field blanked mid-rename never bakes a bad URL in.
     * If no active entry exists, create one so the values still land.
     * @param {{ name: string, url: string, key: string }} fields
     */
    saveConnection({ name, url, key }) {
      const trimmedName = (name ?? "").trim();
      if (!trimmedName) return;
      const target = this._activeConnection();
      const next = (url ?? "").trim() || target?.baseUrl || this.defaultBaseUrl;
      if (target) {
        this._connections = this._connections.map((c) =>
          c.id === this._activeConnectionId
            ? { ...c, name: trimmedName, baseUrl: next, apiKey: key ?? "" }
            : c,
        );
      } else {
        const created = {
          id: makeId(),
          name: trimmedName,
          baseUrl: next,
          apiKey: key ?? "",
        };
        this._connections = [...this._connections, created];
        this._activeConnectionId = created.id;
      }
      this._persist();
      this._syncFieldsFromActive();
      this._update();
      this._loadModels();
      this._emit("connections", { activeConnection: this.getActiveConnection() });
    }

    /**
     * Forget a connection (drop its saved url+key). If it was active, fall back
     * to whatever remains so the app always has one pointed at.
     * @param {string} id
     */
    deleteConnection(id) {
      const rest = this._connections.filter((c) => c.id !== id);
      if (rest.length === this._connections.length) return;
      this._connections = rest;
      if (id === this._activeConnectionId) {
        const nextActive = rest[0];
        this._activeConnectionId = nextActive ? nextActive.id : "";
      }
      this._persist();
      this._syncFieldsFromActive();
      this._update();
      this._loadModels();
      this._emit("connections", { activeConnection: this.getActiveConnection() });
    }

    /**
     * Test-connection button. Repoints nothing; just pings the active server and
     * shows the ok/err status, exactly like the source app.
     * @returns {Promise<boolean>} true when the server answered.
     */
    async testConnection() {
      this._testing = true;
      this._updateTestButton();
      try {
        const { baseUrl, apiKey } = this._activePair();
        const result = await this._fetchModelsResult(baseUrl, apiKey);
        this._connected = result.ok ? "ok" : "err";
        this._lastError = result.error || null;
      } catch (err) {
        this._connected = "err";
        this._lastError = makeError(
          "exception",
          null,
          `the connection test itself failed: ${err && err.message ? err.message : String(err)}`,
        );
      } finally {
        this._testing = false;
        this._updateTestButton();
        this._updateStatus();
      }
      this._emit("test", { ok: this._connected === "ok", error: this._lastError });
      return this._connected === "ok";
    }

    /** Set the selected model id (dropdown, typed value, or reconcile). */
    _setModel(next) {
      this._model = next || null;
      this._persist();
      this._updateModelSelect();
      this._updateModelReadout();
      this._emit("model", { model: this._model });
    }

    // ---- Shell + rendering --------------------------------------------------

    _buildShell() {
      const b = this._body;
      b.innerHTML = "";
      const refs = {};
      const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      };

      // Connections list -------------------------------------------------------
      const listField = el("div", "field");
      listField.appendChild(
        el(
          "label",
          "",
          "Connections \u2014 click a row to switch \u00b7 edit the ringed one below",
        ),
      );
      const list = el("div", "connection-list");
      listField.appendChild(list);
      refs.list = list;

      // Name / URL / Key fields ------------------------------------------------
      const mkField = (id, label, placeholder) => {
        const f = el("div", "field");
        const lab = el("label", "", label);
        lab.setAttribute("for", id);
        const inp = el("input");
        inp.id = id;
        inp.type = "text";
        inp.placeholder = placeholder;
        f.appendChild(lab);
        f.appendChild(inp);
        return { f, inp };
      };
      const nameF = mkField(
        "lcm-name",
        "Connection name (required)",
        "Name this server (cannot be empty)",
      );
      const urlF = mkField(
        "lcm-url",
        "Base URL (this connection)",
        DEFAULT_BASE_URL,
      );
      const keyF = mkField(
        "lcm-key",
        "API key (this connection \u2014 optional)",
        "No key \u2014 leave empty",
      );
      refs.nameInput = nameF.inp;
      refs.urlInput = urlF.inp;
      refs.keyInput = keyF.inp;

      // Buttons ----------------------------------------------------------------
      const saveBtn = el("button", "btn", "Save changes to this connection");
      const addBtn = el("button", "btn secondary", "+ Add a new connection");
      const delBtn = el("button", "btn danger-secondary", "Forget this connection");

      // Model dropdown ---------------------------------------------------------
      const modelField = el("div", "field");
      const modelLabel = el("label", "","Model");
      modelLabel.setAttribute("for", "lcm-model");
      modelField.appendChild(modelLabel);
      const select = document.createElement("select");
      select.id = "lcm-model";
      const customInput = el("input");
      customInput.id = "lcm-model-custom";
      customInput.type = "text";
      customInput.placeholder = "Type a model id";
      const datalist = document.createElement("datalist");
      datalist.id = "lcm-model-list";
      customInput.setAttribute("list", "lcm-model-list");
      modelField.appendChild(select);
      modelField.appendChild(customInput);
      // The datalist must actually be in the (shadow) tree or `list=` resolves to
      // nothing and the typed-field suggestions never appear. Its id is scoped to
      // this element's shadow root, so several instances on one page stay isolated.
      modelField.appendChild(datalist);

      // Model readout ("Connected: <id>") -------------------------------------
      const readout = el("div", "model-readout");

      // Test button + status ---------------------------------------------------
      const testBtn = el("button", "btn secondary", "Test connection");
      const status = el("div", "status", "Set a URL and test.");
      // One line of "why", shown only when something actually failed. Without it a
      // missing proxy, a refused host and a rejected key all read identically.
      const errorNote = el("div", "error-note");
      errorNote.hidden = true;

      // Footnote ---------------------------------------------------------------
      const note = el(
        "p",
        "footnote",
        "Works with any OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp). " +
          "Each connection keeps its own API key and sends it only to its own server.",
      );

      b.append(
        listField,
        nameF.f,
        urlF.f,
        keyF.f,
        saveBtn,
        addBtn,
        delBtn,
        modelField,
        readout,
        testBtn,
        status,
        errorNote,
        note,
      );

      // Wiring -----------------------------------------------------------------
      list.addEventListener("click", (e) => {
        const row = e.target.closest?.("[data-conn-id]");
        if (row) this.switchConnection(row.dataset.connId);
      });
      saveBtn.addEventListener("click", () => this._saveFromFields());
      addBtn.addEventListener("click", () => this._addFromFields());
      delBtn.addEventListener("click", () => this.deleteConnection(this._activeConnectionId));
      testBtn.addEventListener("click", () => this.testConnection());

      // The dropdown / typed field only COMMIT on change (like the source's
      // select), and a hand-typed id never triggers a model refetch.
      select.addEventListener("change", () => this._setModel(select.value));
      customInput.addEventListener("change", () => this._setModel(customInput.value));

      refs.select = select;
      refs.customInput = customInput;
      refs.datalist = datalist;
      refs.readout = readout;
      refs.status = status;
      refs.errorNote = errorNote;
      refs.testBtn = testBtn;
      this._refs = refs;
    }

    /** Read the three text fields and feed them to saveConnection. */
    _saveFromFields() {
      const r = this._refs;
      this.saveConnection({
        name: r.nameInput.value,
        url: r.urlInput.value,
        key: r.keyInput.value,
      });
    }

    /** Read the three text fields and feed them to addConnection. */
    _addFromFields() {
      const r = this._refs;
      this.addConnection({
        name: r.nameInput.value,
        url: r.urlInput.value,
        key: r.keyInput.value,
      });
    }

    /**
     * Repaint the three text fields from the ACTIVE connection's saved values.
     * Called only after load / switch / add / save / delete (never while the user
     * types), mirroring SettingsModal's "show the current prop" sync effect so a
     * switch or a Save shows the normalized, just-written values.
     */
    _syncFieldsFromActive() {
      if (!this._refs) return;
      const c = this._activeConnection();
      this._refs.nameInput.value = c ? c.name : "";
      this._refs.urlInput.value = c ? c.baseUrl : this.defaultBaseUrl;
      this._refs.keyInput.value = c ? c.apiKey : "";
    }

    /** Repaint the connection list (rows + active ring + empty hint). */
    _renderConnections() {
      const list = this._refs.list;
      list.innerHTML = "";
      for (const c of this._connections) {
        const active = c.id === this._activeConnectionId;
        const row = document.createElement("button");
        row.type = "button";
        row.className = active ? "connection-row current" : "connection-row";
        row.dataset.connId = c.id;
        row.dataset.active = String(active);
        row.setAttribute("aria-label", `Use ${c.name}`);
        const name = document.createElement("span");
        name.className = "connection-name";
        name.textContent = c.name;
        const url = document.createElement("span");
        url.className = "connection-url";
        url.textContent = c.baseUrl;
        const key = document.createElement("span");
        key.className = "connection-key";
        key.textContent = maskKey(c.apiKey);
        row.append(name, url, key);
        list.appendChild(row);
      }
      if (this._connections.length === 0) {
        const p = document.createElement("p");
        p.className = "empty-hint";
        p.textContent =
          "No connections yet \u2014 give it a name, a URL and a key, then press Add.";
        list.appendChild(p);
      }
    }

    /** Repaint the model control for the current models list and allowCustom. */
    _updateModelSelect() {
      const r = this._refs;
      if (!r) return;
      const custom = this.allowCustomModel;
      r.select.style.display = custom ? "none" : "";
      r.customInput.style.display = custom ? "" : "none";

      if (custom) {
        // Editable combo: a free-typed id with the server's list as suggestions.
        r.datalist.innerHTML = "";
        for (const m of this._models) {
          const opt = document.createElement("option");
          opt.value = m;
          r.datalist.appendChild(opt);
        }
        if (this._model) r.customInput.value = this._model;
        return;
      }

      // Dropdown only (matches the source app exactly).
      r.select.innerHTML = "";
      r.select.disabled = this._modelsLoading;
      if (this._modelsLoading) {
        // Clearing the list mid-fetch left a dropdown that looked like a server
        // offering exactly one oddly-named model, which users report as
        // "only one model". Say what is happening instead and block choosing.
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "Loading models\u2026";
        r.select.appendChild(opt);
      } else if (this._models.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "Type a model id";
        r.select.appendChild(opt);
      } else {
        for (const m of this._models) {
          const opt = document.createElement("option");
          opt.value = m;
          opt.textContent = m;
          r.select.appendChild(opt);
        }
      }
      // Set value only when it exists as an option, otherwise leave the browser
      // on the first option (the same net effect the source's select has).
      if (this._model && this._models.includes(this._model)) {
        r.select.value = this._model;
      } else if (this._models.length === 0) {
        r.select.value = "";
      } else {
        r.select.value = this._models[0];
      }
    }

    /** Repaint the "Connected: <model>" readout (shown when show-model set). */
    _updateModelReadout() {
      const r = this._refs;
      if (!r) return;
      if (!this.showModel) {
        r.readout.hidden = true;
        return;
      }
      r.readout.hidden = false;
      r.readout.textContent = this._model
        ? `Connected: ${this._model}`
        : "Not connected";
      r.readout.className =
        "model-readout" + (this._model ? " connected" : "");
      r.readout.setAttribute("title", this._model ?? undefined);
    }

    _updateStatus() {
      const r = this._refs;
      if (!r) return;
      r.status.className =
        this._connected === "ok"
          ? "status ok"
          : this._connected === "err"
            ? "status err"
            : "status";
      r.status.dataset.connected = this._connected ?? "";
      r.status.textContent =
        this._connected === "ok"
          ? "\u25cf Connected"
          : this._connected === "err"
            ? "\u25cb Could not connect"
            : "Set a URL and test.";
      this._updateErrorNote();
    }

    /**
     * Paint the "why" line under the status. Hidden whenever the last attempt
     * actually reached something, so a healthy panel never shows a reason, and
     * while a retry is running so a stale explanation is not mistaken for the new
     * result.
     */
    _updateErrorNote() {
      const r = this._refs;
      if (!r || !r.errorNote) return;
      const message = this._lastError ? this._lastError.message : "";
      r.errorNote.hidden = !message || this._testing;
      r.errorNote.textContent = message;
      r.errorNote.title = message;
    }

    _updateTestButton() {
      const r = this._refs;
      if (!r) return;
      r.testBtn.disabled = this._testing;
      r.testBtn.textContent = this._testing ? "Testing\u2026" : "Test connection";
    }

    /** One-shot repaint of every non-field part (fields only via sync). */
    _update() {
      if (!this._refs) return;
      this._renderConnections();
      this._updateModelSelect();
      this._updateModelReadout();
      this._updateStatus();
      this._updateTestButton();
    }

    /** Broadcast a state change to the host app across the shadow boundary. */
    _emit(type, extra = {}) {
      this.dispatchEvent(
        new CustomEvent("llm-connection-manager", {
          bubbles: true,
          composed: true,
          detail: { type, ...this.getState(), ...extra },
        }),
      );
    }
  }

  // ---- Static, no-DOM reads --------------------------------------------------
  // A host that only needs to know which connection / model is active (a chat
  // backend reading the browser's saved config in the same tab, or a tool that
  // inspects the store) can do so without creating an element. It reads the
  // same localStorage keys the element uses; the optional prefix lets several
  // apps share a browser without stepping on each other.
  LlmConnectionManager.readState = function (prefix = DEFAULT_STORAGE_PREFIX) {
    if (typeof window === "undefined") {
      return {
        connections: [],
        activeConnectionId: "",
        activeConnection: null,
        model: null,
      };
    }
    const p = prefix || DEFAULT_STORAGE_PREFIX;
    const list = LlmConnectionManager.readConnections(p);
    const savedActive = window.localStorage.getItem(`${p}.active_connection`) ?? "";
    const active = list.find((c) => c.id === savedActive) ?? list[0] ?? null;
    return {
      connections: list,
      activeConnectionId: active ? active.id : "",
      activeConnection: active ? { ...active } : null,
      model: window.localStorage.getItem(`${p}.model`),
    };
  };

  /** @returns {Connection[]} Saved connections under the given prefix (or []). */
  LlmConnectionManager.readConnections = function (prefix = DEFAULT_STORAGE_PREFIX) {
    if (typeof window === "undefined") return [];
    const p = prefix || DEFAULT_STORAGE_PREFIX;
    try {
      const raw = window.localStorage.getItem(`${p}.connections`);
      if (!raw) return [];
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return [];
      return list
        .filter((c) => c && typeof c.id === "string" && typeof c.baseUrl === "string")
        .map((c) => ({
          id: c.id,
          name: typeof c.name === "string" ? c.name : nameForUrl(c.baseUrl),
          baseUrl: c.baseUrl,
          apiKey: typeof c.apiKey === "string" ? c.apiKey : "",
        }));
    } catch {
      return [];
    }
  };

  // Publish the class for classic-script consumers and harness introspection.
  globalThis.LlmConnectionManager = LlmConnectionManager;

  // Define the element (tag can be renamed via customElements.define here).
  if (
    typeof customElements !== "undefined" &&
    !customElements.get(DEFAULT_TAG)
  ) {
    customElements.define(DEFAULT_TAG, LlmConnectionManager);
  }
})();
