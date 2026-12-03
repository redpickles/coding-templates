// Drop-in proxy for <llm-connection-manager> (Node + Express).
//
// Same idea as the Next.js route: the browser can't reach a LAN LLM server
// cross-origin, so this tiny server (on the app's origin) forwards the model
// list. Contract: POST { baseUrl, apiKey? } -> { models: string[] }.
//
//   npm install express
//   node examples/proxy.express.mjs        # listens on :3000
//
// Then serve llm-connection-manager.js from the same server and point the
// element at it: <llm-connection-manager proxy-url="http://localhost:3000/api/llm/models">

import express from "express";
import { fileURLToPath } from "node:url";

function modelsUrl(baseUrl) {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith("/v1")) return `${base}/models`;
  return `${base}/v1/models`;
}

const app = express();
app.use(express.json());

app.post("/api/llm/models", async (req, res) => {
  const { baseUrl, apiKey } = req.body ?? {};
  if (!baseUrl) return res.status(400).json({ error: "Missing base URL" });

  try {
    const upstream = await fetch(modelsUrl(baseUrl), {
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
    });
    if (!upstream.ok) return res.status(upstream.status).json({ models: [] });
    const data = await upstream.json();
    const models = (data.data ?? []).map((m) => m.id).filter(Boolean).sort();
    res.json({ models });
  } catch {
    res.json({ models: [] });
  }
});

// Also let the browser fetch the plugin file itself, for a one-file demo.
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url)); // .../examples
const pluginRoot = join(here, ".."); // .../llm-connection-manager
app.use(express.static(pluginRoot));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`llm-connection-manager proxy on :${port}`));
