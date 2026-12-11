// Version: 1.0
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const lockFile = path.join(os.tmpdir(), "opencode-ntfy.lock");

function acquireLock() {
  try {
    const stat = fs.statSync(lockFile);
    if (Date.now() - stat.mtimeMs > 3000) {
      fs.unlinkSync(lockFile);
    }
  } catch {}
  try {
    const fd = fs.openSync(lockFile, "wx");
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export default {
  id: "ntfy-notify",
  async setup(ctx) {
    const ac = new AbortController();

    const messages = {
      "session.execution.succeeded": "OpenCode finished the current job.",
      "session.execution.failed": "OpenCode stopped with an error.",
      "session.execution.interrupted": "OpenCode was interrupted.",
      "permission.asked": "OpenCode needs your input or approval."
    };

    void (async () => {
      for await (const e of ctx.event.subscribe({ signal: ac.signal })) {
        const body = messages[e.type];
        if (!body || !acquireLock()) continue;

        await fetch("https://ntfy.sh/your-exact-topic-name", {
          method: "POST",
          headers: { Title: "OpenCode" },
          body
        }).catch(() => {});
      }
    })();

    return () => ac.abort();
  }
};