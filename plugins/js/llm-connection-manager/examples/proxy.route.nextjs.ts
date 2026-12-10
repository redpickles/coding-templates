// Drop-in proxy for <llm-connection-manager> (Next.js App Router).
//
// The browser can't fetch a LAN LLM server (http://10.0.0.5:11434) directly from
// a page on another origin — CORS blocks it unless the server opts in. This
// route runs on the app's OWN origin, forwards the request server-side (where CORS
// doesn't apply), and hands the model list back. It matches the contract the
// element expects: POST { baseUrl, apiKey? } -> { models: string[] }.
//
// Save as:  app/api/llm/models/route.ts   (then point the element at it:
//           <llm-connection-manager proxy-url="/api/llm/models">)

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// OpenAI-compatible model endpoint for a base URL that may or may not carry /v1.
function modelsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith("/v1")) return `${base}/models`;
  return `${base}/v1/models`;
}

export async function POST(request: Request) {
  let body: { baseUrl?: string; apiKey?: string };
  try {
    body = await request.json();
  } catch {
    return new Response("Invalid request body", { status: 400 });
  }

  if (!body.baseUrl) {
    return new Response("Missing base URL", { status: 400 });
  }

  try {
    const res = await fetch(modelsUrl(body.baseUrl), {
      headers: {
        "Content-Type": "application/json",
        // The connection's key is forwarded only when saved. A keyed server 401s
        // the listing without it, which is why the element re-fetches on key edits.
        ...(body.apiKey ? { Authorization: `Bearer ${body.apiKey}` } : {}),
      },
    });

    if (!res.ok) {
      return Response.json({ models: [] }, { status: res.status });
    }

    const data: unknown = await res.json();

    return Response.json({ models: extractModels(data) });
  } catch {
    return Response.json({ models: [] });
  }
}

// Pull model ids out of whatever shape the server answered with — the same
// lenient parsing the source app's /api/models route uses. OpenAI's
// `{data: [{id}]}` is the contract, but local servers drift: Ollama's native
// API answers `{models: [{name}]}`, some custom builds answer
// `{models: ["id"]}` or a bare array of strings/objects. Take `id` (then
// `name`) from objects, accept plain strings, dedupe and sort — a proxy that
// silently yields NOTHING for a reachable server is the "connected but no
// model id" trap, so be generous about the shape here.
function extractModels(data: unknown): string[] {
  let entries: unknown[] = [];
  if (Array.isArray(data)) {
    entries = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.data)) entries = obj.data;
    else if (Array.isArray(obj.models)) entries = obj.models;
  }

  const ids: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (entry) ids.push(entry);
    } else if (entry && typeof entry === "object") {
      const { id, name } = entry as { id?: unknown; name?: unknown };
      if (typeof id === "string" && id) ids.push(id);
      else if (typeof name === "string" && name) ids.push(name);
    }
  }

  return [...new Set(ids)].sort();
}
