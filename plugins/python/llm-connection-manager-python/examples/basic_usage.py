"""
Headless usage — drive the plugin from any Python app (no GUI, no network here:
the demo injects a fake transport). This is the "chat app" integration path:
you manage connections with the plugin, then read the active one to make your
own requests.

Run:  python examples/basic_usage.py
"""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from llm_connection_manager import LlmConnectionManager, chat_url


def fake_send(method, url, headers=None, body=None, timeout=15.0):
    # Replace with urllib_send (the default) to hit a real server.
    if url.endswith("/models"):
        return (True, {"data": [{"id": "gemma"}, {"id": "llama3"}]})
    return (True, {"choices": [{"text": "hello"}]})


def main():
    from llm_connection_manager import DictStore
    mgr = LlmConnectionManager(store=DictStore(), send=fake_send)  # hermetic demo
    mgr.add_listener(on_change)

    # --- manage connection profiles ---
    if not mgr.get_state()["connections"]:
        mgr.add_connection(name="Ollama", url="http://localhost:11434", key="")
        mgr.add_connection(name="Studio", url="http://10.0.0.5:1234/v1", key="tok")
    mgr.switch_connection(mgr.get_state()["connections"][0]["id"])

    # --- list models + pick one (reconciles to the first served id) ---
    models = mgr.refresh_models()
    print("models:", models, "->", mgr.get_model())

    # --- reachability ---
    print("test:", mgr.test_connection(), "connected:", mgr.is_connected())

    # --- use it: build a chat request against the ACTIVE connection ---
    conn = mgr.get_active_connection()
    headers = {"Content-Type": "application/json"}
    if conn.api_key:
        headers["Authorization"] = f"Bearer {conn.api_key}"
    print("would POST:", chat_url(conn.base_url), "model=", mgr.get_model())


def on_change(detail):
    # detail mirrors the browser plugin's CustomEvent payload.
    t = detail["type"]
    if t in ("active", "connections"):
        ac = detail["activeConnection"]
        print(f"[event:{t}] now talking to: {ac['name'] if ac else 'nothing'}")


if __name__ == "__main__":
    main()
