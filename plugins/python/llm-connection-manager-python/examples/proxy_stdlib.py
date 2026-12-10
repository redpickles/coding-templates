"""
Optional models-proxy (stdlib http.server, no Flask), for when this Python logic
backs a BROWSER front-end. A browser can't hit a LAN LLM server cross-origin, so
it proxies through here — the exact contract <llm-connection-manager> (the JS
plugin) and LlmConnectionManager(proxy_url=...) both speak:

    POST /api/llm/models   { baseUrl, apiKey? }   ->   { models: string[] }

Run:  python examples/proxy_stdlib.py            (listens on :3000)

Point the JS plugin or the Python manager at it:
    proxy_url = "http://localhost:3000/api/llm/models"
(For a pure-Python app you don't need this — Python has no CORS restriction, so
call the server directly.)
"""
import json
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer

DEFAULT_PORT = 3000


def models_url(base_url: str) -> str:
    base = base_url.strip().rstrip("/")
    return f"{base}/models" if base.endswith("/v1") else f"{base}/v1/models"


def extract_models(data) -> list:
    """
    Pull model ids out of whatever shape the server answered with — the same
    lenient parsing the source app's /api/models route uses: `data`/`models`
    arrays, `id` then `name` from objects, plain strings, dedupe and sort. A
    proxy that silently yields NOTHING for a reachable server is the "connected
    but no model id" trap, so be generous about the shape here.
    """
    entries = []
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        if isinstance(data.get("data"), list):
            entries = data["data"]
        elif isinstance(data.get("models"), list):
            entries = data["models"]

    ids = []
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


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, status, obj):
        payload = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        if self.path.rstrip("/") != "/api/llm/models":
            return self._send_json(404, {"error": "not found"})
        length = int(self.headers.get("Content-Length", 0) or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            return self._send_json(400, {"error": "invalid body"})
        base_url = body.get("baseUrl")
        if not base_url:
            return self._send_json(400, {"error": "missing baseUrl"})
        api_key = body.get("apiKey")
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        try:
            req = urllib.request.Request(models_url(base_url), headers=headers)
            with urllib.request.urlopen(req, timeout=15) as resp:
                code = resp.getcode()
                raw = resp.read().decode("utf-8", "replace")
            if not (200 <= code < 300):
                return self._send_json(code, {"models": []})
            data = json.loads(raw)
            self._send_json(200, {"models": extract_models(data)})
        except urllib.error.HTTPError as e:
            self._send_json(e.code, {"models": []})
        except Exception:
            self._send_json(200, {"models": []})  # matches the JS proxy's soft-fail

    def log_message(self, *args):  # keep the console quiet
        pass


if __name__ == "__main__":
    print(f"llm-connection proxy on http://localhost:{DEFAULT_PORT}/api/llm/models")
    HTTPServer(("0.0.0.0", DEFAULT_PORT), Handler).serve_forever()
