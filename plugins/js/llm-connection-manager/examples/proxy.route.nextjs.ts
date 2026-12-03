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
function modelsUrl(baseUrl) {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith("/v1")) return `${base}/models`;
  return `${base}/v1/models`;
}

export async function POST(request) {
  let body;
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

    const data = await res.json();
    const models = (data.data ?? [])
      .map((m) => m.id)
      .filter(Boolean)
      .sort();

    return Response.json({ models });
  } catch {
    return Response.json({ models: [] });
  }
}
