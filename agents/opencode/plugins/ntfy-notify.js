// Version: 1.4
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const NTFY_URL = "https://ntfy.sh/your-exact-topic-name";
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

function fallbackSummarize(text, fallback) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (!clean) return fallback;
  const firstSentence = clean.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim();
  const snippet = firstSentence && firstSentence.length <= 180 ? firstSentence : clean;
  return snippet.length > 180 ? snippet.slice(0, 177) + "..." : snippet;
}

function extractCommitOrSummarize(text, fallback) {
  const raw = (text || "").trim();
  if (!raw) return fallback;

  // Strip fenced code block markers so commit subjects inside ```...``` are matched cleanly
  const clean = raw.replace(/^[ \t]*(?:```+|~~~+)[^\n]*$/gm, "").trim();

  const match = clean.match(
    /(?:^|\n)[#*\s]*suggested commit messages?(?:\s*\([^)]*\))?\s*:?\**\s*\n*\s*([^\n]+)/i
  );

  if (match && match[1]) {
    const commit = match[1]
      .replace(/^(?:[-*]|\d+\.)\s+/, "")
      .replace(/^[`"']+|[`"']+$/g, "")
      .trim();

    if (commit) {
      return commit.length > 180 ? commit.slice(0, 177) + "..." : commit;
    }
  }

  return fallbackSummarize(clean, fallback);
}

export default {
  id: "ntfy-notify",
  async setup(ctx) {
    const ac = new AbortController();
    const textBySession = new Map();

    void (async () => {
      for await (const e of ctx.event.subscribe({ signal: ac.signal })) {
        const sid = e.data?.sessionID ?? "default";

        if (e.type === "session.text.started") {
          textBySession.set(sid, "");
          continue;
        }

        if (e.type === "session.text.delta") {
          const chunk = e.data?.delta ?? e.data?.text ?? "";
          const prev = textBySession.get(sid) || "";
          if (prev.length < 50000) {
            textBySession.set(sid, prev + chunk);
          }
          continue;
        }

        let title = "OpenCode";
        let body = null;

        if (e.type === "session.execution.succeeded") {
          if (!acquireLock()) {
            textBySession.delete(sid);
            continue;
          }
          title = "OpenCode Done";
          body = extractCommitOrSummarize(textBySession.get(sid), "Finished the current job.");
          textBySession.delete(sid);
        } else if (e.type === "session.execution.failed") {
          if (!acquireLock()) {
            textBySession.delete(sid);
            continue;
          }
          title = "OpenCode Error";
          const err = e.data?.error ? String(e.data.error) : "Stopped with an error.";
          body = fallbackSummarize(err, "Stopped with an error.");
          textBySession.delete(sid);
        } else if (e.type === "session.execution.interrupted") {
          if (!acquireLock()) {
            textBySession.delete(sid);
            continue;
          }
          title = "OpenCode Interrupted";
          body = "Execution was interrupted.";
          textBySession.delete(sid);
        } else if (e.type === "permission.asked") {
          if (!acquireLock()) continue;
          title = "OpenCode Needs Input";
          const detail = e.data?.tool || e.data?.permission || e.data?.title || "Approval needed.";
          body = fallbackSummarize(String(detail), "Needs your input or approval.");
        }

        if (!body) continue;

        await fetch(NTFY_URL, {
          method: "POST",
          headers: { Title: title },
          body
        }).catch(() => {});
      }
    })();

    return () => ac.abort();
  }
};