# Web Search for Chat Apps on OpenAI-Compatible LLM Servers

Version 1.1.0

A self-contained spec of the "let the model search the live web" feature, extracted from a
working app so it can be reimplemented in any chat app that talks to a local/localhost
OpenAI-compatible server (Ollama, llama-server, Unsloth Studio, vLLM, …). Read this top to
bottom; every section ends with the rule you must keep.

## The one-paragraph model

The app never fetches web pages itself. Some OpenAI-compatible servers run **server-side
tools** (the server scrapes the web and injects the results into the model's context). The app
only puts the right fields on the upstream `POST /v1/chat/completions` request — in the
**dialect that server's family understands** (two incompatible dialects exist; see Layer 2),
prepends a system note telling the model the tools exist, streams the response through its own
proxy, and detects — after the fact — whether a search actually ran, because these servers give
the answer no flag of their own.

## Architecture (three layers, always in this order)

1. **Client** (browser UI): a user-facing toggle (e.g. a globe button) holding a global boolean
   `webSearch`, plus an optional per-request `forceSearch` flag. Sends the boolean to…
2. **Server proxy route** (`/api/chat`): must be server-side (avoids CORS, parses the upstream
   SSE). Picks the search dialect, adds the search fields to the upstream request, retries with
   fewer fields when the server 400s, and re-encodes the reply into a plain text stream with
   marker bytes.
3. **Client stream reader**: strips marker bytes, stamps the assistant message, shows a chip.

The browser never sees the upstream SSE; the proxy converts it to a plain-text delta stream.
That shared stream is the channel between proxy and client, and control-character bytes in it
are the protocol for out-of-band signals.

## Layer 1 — the toggle

- Default **OFF**. Searching fetches the live web per message; it is an opt-in, not something
  every turn pays.
- Persist it across launches (e.g. `localStorage`, stored as `"1"`/`"0"`, absent key = default).
- Keep it **global** (all composers/windows in the app share one value).
- Send it upstream as `webSearch: boolean` in the client→proxy JSON. Only `true` means anything;
  `false`/absent keep the request shape plain. (Different convention than the thinking knob,
  where explicit `false` matters — don't confuse them.)
- **`forceSearch`** is the second entry point: some requests must search for exactly one turn
  without touching the global toggle (e.g. a right-click "Check the web for current info"
  dive). The proxy receives `webSearch: forceSearch || webSearch`. The global state and the
  user's next turn stay as they were.
- If your servers can require an API key, forward it upstream as a Bearer `Authorization`
  header when present (absent key = no header at all), and send it to the dialect probe too.

Rule: global persisted boolean + per-request override flag. Nothing else.

## Layer 2 — the upstream request

When the effective value is true (and this `(baseUrl, model)` pair has not been seen to reject
search — see below), the proxy changes the upstream call: the search fields (one dialect), the
system note, and `stream_options`.

### A. Two dialects — pick exactly one

OpenAI-compatible servers disagree on how to ask for a server-side web search, and **neither
dialect's fields do anything on the other's server**:

- **Dialect A — llama-server family** (Unsloth Studio, llama.cpp hosts): the wire shape proven
  to actually run a search, the same switch Studio's own Chat tab enables:

  ```jsonc
  // alongside the usual { model, messages, stream: true }
  "enable_tools": true,
  "enabled_tools": ["web_search"],
  "permission_mode": "off",              // REQUIRED — see pitfall 1
  "stream_options": { "include_usage": true }  // REQUIRED — see pitfall 2 / evidence B
  ```

  Do **not** use the older spelling `tools: [{type: "web_search"}]` — these servers silently
  ignore it (HTTP 200, no search; the answer misleadingly comes from model memory).

- **Dialect B — MCP-loop hosts** (a llama.cpp host with its own tool loop, e.g. PolyStrata):
  one top-level flag runs whatever MCP servers its config names — on the user's box, the
  search MCP server — resuming generation with the results already in context:

  ```jsonc
  "strata_mcp": true,
  "stream_options": { "include_usage": true }  // kept as the SECOND proof (evidence B)
  ```

- **Never send both.** The MCP-loop host takes the Dialect-A fields with a 200 and IGNORES
  them, so the reply reads as a plain-memory answer while the user waits for a search that
  never ran. The fields go to exactly one dialect, never both.

### B. Choosing the dialect: a fingerprint probe

The MCP-loop host answers `GET {base}/mcp` (at the **server root** — strip a trailing `/v1`);
no other OpenAI-compatible server answers that route, and a reply carrying a `servers` array
is the fingerprint. The probe also hands you the **real tool names** the note quotes below.

- Probe **once per (baseUrl, apiKey)** and only while the search is effectively on; a turn with
  the toggle off never probes.
- Cache: a **negative** probe is re-asked after ~60 s (attaching an MCP server is a config edit
  plus a restart of the *server*, never of your app), a **positive** one lives for the lifetime
  of the proxy module.
- A probe that times out (~3 s), 404s, or refuses never fails the turn — it just means "not the
  MCP-loop host", and Dialect A continues untouched.

Rule: fingerprint the server family, then send exactly one dialect's fields.

### C. A prepended system note (only on searched requests)

Without it, models keep insisting they cannot browse the live internet even when the tools are
offered. This is required, not decorative:

```
LIVE WEB SEARCH IS ENABLED for this conversation. Real search tools run on the server;
when you call one, you get fresh web results in your next turn. Rules:
- Never say you cannot search or browse - you can, via these tools. Today is <YYYY-MM-DD>;
  anything at or before that date is NOT the future, so "latest"/"as of"/recent months need
  a search, never a refusal.
- For recent/current things (events, prices, dates, rankings, "latest", "as of", "still true"),
  call the search tool and answer from its results, naming the source and its date.
- For timeless background, answer from your own knowledge without searching.
```

The date matters: "latest news" otherwise reads to a dated-cutoff model as future data. The
note rides only on requests that actually carry the search fields.

If the probe listed real tool names, the note gains one more rule **quoting them**:

```
- Use ONLY these tool names, exactly as written: `duckduckgo__search`, `tavily__tavily_search`, …
  Any other name ("search", "google_search:search") is NOT a tool here; calling one ends your
  turn with nothing sent.
```

That host merges each MCP tool into the prompt as `<serverName>__<toolName>`, and the served
chat template can advertise dead tools beside them — naming the served tools is what stops the
model calling a tool nothing can run. Build the note **once per turn**: the wire note and the
token estimate below both read it, and the two must never disagree about what went on the wire.

Rule: one dialect's fields + one dated system note (with quoted tool names when known).
Nothing else on the wire.

## Layer 3 — graceful degradation

Strict OpenAI-compatible servers 400-reject any field they don't know. So:

- A memo `searchRejected: Set<string>` keyed `` `${baseUrl} ${model ?? ""}` ``
  (keyed per model too: a server may refuse the knobs for one model but not another).
- Effective ask = `webSearch === true && !searchRejected.has(key)`.
- If the upstream call is not ok, **replay the identical request dropping one optional
  knob-group at a time** — search fields + note first, then any other optional knobs your app
  sends (thinking knobs, for instance), plain request last. The **first replay that succeeds**
  names what this pair cannot be given: if it succeeded without search →
  `searchRejected.add(key)`. Later messages pay one POST. A pair that fails
  everything is memoized as rejecting both kinds at once.
- Only an all-knobs-dropped bounce is a real error, and the **first** rejection's body text is
  what you show the user (it usually names the offending parameter; replayed failures only
  repeat that the model itself is unhappy).
- Track which combination actually reached the server (`attemptedSearch`), because the evidence
  detector below must know whether the **winning** request carried the search fields.

Rule: never assume a server supports search. Feature-detect via the replay cascade and
memoize per (baseUrl, model).

## Evidence: did the search actually run?

These servers' tool loops are largely **invisible**: the tool result is injected into context
(scraped pages become prompt material), and the usage chunk `stream_options.include_usage`
unlocks reports it. Three proofs exist, one per server family — detect hard evidence, never
trust the flag:

1. **Tool line** (Dialect A hosts): an SSE line that is not `data:` and matches `/tool/i` —
   both `event:` lines and `:` comment heartbeats count (Unsloth Studio streams
   `: tool-heartbeat` comments during tool execution, not `event:` lines; plain
   `: keep-alive` liveness comments don't match and are skipped).
2. **Prompt-token jump** (both dialects): a usage chunk whose `usage.prompt_tokens` jumps far
   above what you sent:

   ```
   promptTokens > expectedTokens * 1.35 + 400
   expectedTokens = (searchNote.length + sentTextChars) / 3.5   // chars ≈ 3.5 tokens
   ```

   - `expectedTokens` counts the sent message characters **plus the system note**, and only
     when this turn's winning request actually carried the search fields (a plain turn must
     never be mistaken for a searched one).
   - Observed live: ~180-token prompt → 5,776 prompt tokens when the search ran (llama-server
     host); 1.9k → 5.2k for a one-line question (MCP-loop host). The 1.35× + 400 threshold
     mirrors the reference implementation; keep it.
   - **Secondary signal only on big contexts**: the baseline scales with what you sent, so a
     16 000-char note context (~4 500 tokens) raises `expectedTokens` enough that a couple of
     scraped pages barely clear the threshold. On Dialect-A hosts the tool-line detector
     (proof 1) is primary; the token jump is the backstop for hosts that emit no tool lines.
3. **Tool-activity chunks** (Dialect B hosts): the MCP-loop host writes its tool loop's progress
   as extra SSE chunks with a **top-level** field (`start` / `call` / `result` / `limit`, never
   model text); an `event:"result"` that came back `ok` is that server's own proof a tool ran.
   It lands **before the first text byte**, so the chip can light during the wait. Waits
   between rounds arrive as `: keep-alive` comment lines: a `data:`-only parser skips them for
   *content*, but the line loop should still *scan* non-`data:` lines for `/tool/i` (proof 1) —
   that is where Dialect-A heartbeats live.

Gate each detector on its own family (the token-jump and tool-line detectors only when this
turn carried the search fields; the activity-chunk detector only on the dialect that writes
those chunks), so no server is ever tested with another server's proof. Evidence is not
required to arrive before the first text byte: Dialect-A heartbeats landed mid-stream in
observation, so the marker protocol stamps the message whenever the first proof shows up —
the chip may light during the reply.

Rule: search ran iff a `…tool…` line (event or comment), a prompt-token jump, or an
activity-chunk result appeared. A searched-but-no-evidence turn gets no credit — better a
missed chip than a fake one.

## The marker protocol (proxy → client, one shared text stream)

The proxy yields into its text stream exactly one control-character byte, at most once per
reply, when the first piece of evidence arrives:

- `\u0001` = searchMarker: "a web search verifiably ran this turn".
- (`\u0000` = thinkingMarker, same protocol, reasoning deltas; include it if your app has
  thinking too, and note that searchMarker must be a byte model text can never contain.)

Client side of the protocol:

- Accumulate the buffer; `buffer.includes(searchMarker)` → stamp the in-flight assistant
  message `searched: true`; render `buffer` with both marker bytes removed
  (`replaceAll(thinkingMarker, "").replaceAll(searchMarker, "")`).
- Give the message type an **optional** `searched?: boolean` field, persisted with the chat.
  Optional keeps old chats loadable untouched, and the chip only rides turns the proxy proved
  searched. Render a small "🌐 Searched the web" chip on `searched === true`.

Rule: out-of-band signals ride the same stream as NUL-class bytes; client strips them and turns
them into per-message metadata. Never let them reach the UI as text.

## Recovering an empty turn (tool call dead end)

A turn can end without a single visible character: the model emits a tool call (the served
template advertised a tool the server doesn't actually run), the server stops at
`finish_reason: "tool_calls"` expecting a client that doesn't exist, and the user sees an empty
bubble. Measured fix — replay the same turn **once**, toolless:

- Swap the search note for its opposite: a "plain text only, you may NOT call a tool" note,
  plus the OpenAI-standard `tool_choice: "none"` (strict servers drop unknown fields, and one
  of the two lands on every shape measured).
- Keep the thinking knobs this server already accepted; drop the search fields and their note.
- Never carry the Dialect-B flag into this replay: that host treats `tool_choice:"none"` as
  "no tools" and then adds its MCP tools back anyway, so the ask would come off the wire
  exactly as it died.
- Do **not** memoize this: a host whose search loop really does run needs the replay only when
  the model goes off-script, and never asking again is the price of never disabling a working
  search.
- Last resort, so a reply can never come back as an empty bubble: if the replay had no answer
  either, show the model's own captured thinking (bounded, e.g. 4,000 chars) — or, failing
  that, an honest one-liner ("the reply ended in a tool call, and this server does not run
  tools").

Rule: a zero-character turn is not "nothing to say" — replay it once toolless, then fall back
to the captured thinking, never to an empty bubble.

## Portability checklist for a new app

0. **Dump the raw SSE on your target server before writing any detector.** Send one minimal
   Dialect-A request (`enable_tools` + note + `stream_options.include_usage`) and print every
   raw line, searching for `/tool/i`. The evidence formats below are empirical and differ
   between server *builds*, not just families — this 15-line script tells you which proof your
   server actually emits (it caught a real bug: current Unsloth emits `: tool-heartbeat`
   comments, not `event:` lines).
1. Add a global persisted `webSearch` boolean (default **false**) to your settings, with a UI
   toggle; plus a per-request force flag if you have any one-shot "search this" flow.
2. Send it in the client→proxy body; on the proxy, fingerprint the server family with a
   `GET {base}/mcp` probe (cached per baseUrl+key, negative TTL ~60 s, only while search is
   on), then add **one dialect's** fields and the dated system note only when effectively on.
3. Put the LLM call behind a server-side proxy that parses the upstream SSE and streams plain
   text deltas to the client (no CORS, clean parsing). Disable buffering/caching on the
   response (`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, and your
   framework's "don't cache this route" equivalent). Forward a configured API key as a Bearer
   header when present.
4. Implement the 400-replay cascade + `(baseUrl, model)` rejection memo, and remember which
   combination actually succeeded.
5. Implement the evidence detectors (tool line + prompt-token jump + tool-activity chunks),
   each gated on its own server family and on "this turn carried the search fields",
   with `stream_options.include_usage` on — and verify their shape against the raw dump from
   step 0.
6. Emit one `\u0001` byte on evidence; client strips it, stamps `searched: true` on the
   assistant message, persists it, shows a chip.
7. Replay zero-character turns once with a toolless ask (`tool_choice: "none"` + plain-text
   note), then fall back to captured thinking — never an empty bubble.

## Pitfalls (all proven against these servers)

- `permission_mode: "off"` is required: Studio defaults to tool **confirmation**, which 400s a
  streaming tool call and leaves the model *writing* tool markup as answer text instead of one
  running.
- The old `tools: [{type:"web_search"}]` spelling is silently ignored → 200 with no search.
  You get a confident memory-only answer with no error — a leading source of "why didn't it
  search?" bugs.
- Sending both dialects' fields is NOT a safe superset: the MCP-loop host 200s the Dialect-A
  fields and ignores them — a memory answer that looks exactly like an unsearched turn.
- The served chat template can advertise dead tools beside the real ones; a bare tool call to
  a dead name ends the turn at `finish_reason: "tool_calls"` with an empty bubble. Quote the
  probed tool names in the note, and keep the toolless replay for when the model goes
  off-script anyway.
- No system note → the model refuses to browse even with tools offered.
- Forgetting `stream_options.include_usage` makes a ran-or-not search literally invisible on
  llama-server hosts (they give no other evidence).
- Trusting the toggle instead of evidence → chip lies on servers that ignore the fields.
- **Non-determinism is not a bug**: with tools offered, a small model may search on one turn
  (observed: 27 s, real results) and answer from memory on the next (1.7 s, "I searched the
  web" with no tool call). The memory turn correctly gets no chip — don't "fix" it by
  trusting claims or silently retrying.
- `expectedTokens` must include the note's characters, and only for turns where the note rode.
- Rejections are per (baseUrl, model): memoize both. The dialect probe is per (baseUrl, apiKey)
  — a server can gain MCP tools without the app knowing.