"""
Minimal GUI app using the plugin's tkinter panel.
Run:  python examples/gui_app.py
"""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import tkinter as tk
from llm_connection_manager import LlmConnectionManager, ConnectionPanel


def main():
    root = tk.Tk()
    root.title("My App — LLM Connections")

    # A chat app would read mgr.get_active_connection() / get_model() and stream
    # its own requests; the panel just manages the config.
    mgr = LlmConnectionManager()

    ConnectionPanel(
        root,
        mgr,
        show_model=True,           # show "Connected: <model>"
        allow_custom_model=True,   # let the model field be typed (autocomplete)
    )

    # The panel loads the active server's model list itself (on a worker thread),
    # so there is nothing else to wire up. Call mgr.refresh_models() yourself only
    # if you drive the manager without the panel.

    root.mainloop()


if __name__ == "__main__":
    main()
