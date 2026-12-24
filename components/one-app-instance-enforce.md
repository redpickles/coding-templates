version 1.0.0

# One-Instance Guarantee: No Orphans, No Duplicate Windows

How to make a desktop app (any language) run **exactly one window and one
console at a time**, survive force-kills and crashes without leaving orphans,
and always relaunch fresh. Written to be reusable: the mechanism is general,
the language examples are illustrations.

The goal state, stated as invariants:

1. At most one app window ever exists on screen.
2. Killing any part of the app (server, window client, helper) never leaves a
   surviving piece behind — the kernel does the cleanup, not human discipline.
3. Every launch is fresh: stray state from a previous instance is reconciled
   at startup, before the new window appears.
4. The launcher console closes with the app; no lingering prompt windows.

---

## Why single-instance checks alone are not enough

A naive guard ("check a lock, exit if already running") protects only the
*main* process. Two failure modes slip through:

- **Orphaned children.** The main process spawns a window client (or helper).
  Force-kill the main process and the child survives — a ghost window with no
  owner. The lock died with the parent; the window outlived it.
- **Stray consoles.** A launcher script that pauses on error leaves a console
  behind when the app is killed.

So the guarantee needs three layers, each covering a different failure:

| Layer | Covers | Mechanism |
|---|---|---|
| A. Tree cleanup | orphans on kill/crash | OS job / process group |
| B. Singleton token | duplicate instances | lock + window reconciliation |
| C. Console hygiene | lingering consoles | launcher exits with the app |

---

## Layer A — tree cleanup (the kernel does it)

Put the whole process tree into an OS-level grouping that is torn down
automatically when the group's owner dies.

**Windows: Job Object with `KILL_ON_JOB_CLOSE`.**

1. The main process creates a job object and assigns itself to it.
2. Set the limit flag `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (0x2000).
3. Children spawned afterwards (window clients, helpers) **inherit the job**.
4. When the job's last handle closes — main process killed, crashed, or exited
   — the kernel kills every process in the job.

Key properties:

- The handle must be kept open for the process's lifetime (store a reference;
  garbage collection or scope exit that closes it will kill your own children).
- A child cannot escape the job once assigned (short of deliberately breaking
  away, which you must not do).
- **Handle holder caveat:** the job dies when the *handle holder* dies, not
  when any member dies. If a middle process (not the holder) is killed alone,
  its children may survive until the holder dies. Kill-the-whole-tree at
  launch time, or let Layer B reconcile strays at the next launch.

**macOS / Linux: process groups + `PR_SET_PDEATHSIG`.**

- Spawn children in the same process group (`setpgid`), and set
  `prctl(PR_SET_PDEATHSIG, SIGKILL)` in each child so it dies when its parent
  dies. No kernel job object exists; this is the equivalent guarantee.

---

## Layer B — singleton token (one window, reconciled at startup)

Two sub-mechanisms, because a lock and a window are different things:

**B1. Lock for the main process.** A named mutex (Windows), a bound localhost
socket (any OS), or a lock file with a live-PID check. The holder is the live
instance; the OS releases it on death, so it can never wedge.

- On startup: try to acquire. If held → the instance is live → bring its
  window to the front and exit.
- If the holder is alive but never produces a window (broken start), treat it
  as stale: terminate it and take over, so the lock can never lock you out.

**B2. Window reconciliation for the UI.** The lock proves *server* liveness;
it says nothing about *window* uniqueness. Enumerate all top-level windows
whose title equals the app's title:

- Window owned by a live instance of your own runtime → normal case, handled
  by B1 (focus and exit).
- Window owned by anything else (dead server's orphaned client, stale
  instance) → **kill that process**. The title is app-specific, so any other
  owner is by definition a stray.

Run B2 *after* acquiring the lock and *before* creating your own window. This
makes stray windows self-healing: every launch reaps the previous launch's
ghosts, so accumulation is impossible over time.

---

## Layer C — console hygiene

- The launcher should exit with the app and **not pause on error**. A
  force-killed app makes the launcher resume; a `pause` there is a stray
  console. (Keep pauses for genuine setup failures *before* launch, e.g.
  missing runtime.)
- Prefer a console-less launch (e.g. `pythonw`, detached window) when console
  output is not needed; log to a file instead.
- If the launcher must create the job (Layer A) so the console itself is part
  of the tree, note that a process cannot pull its *parent* into a job it
  creates — the launcher has to assign itself before spawning the app.

---

## Startup order (language-agnostic)

```
1. acquire lock (B1)            -> if held: focus window, exit
2. join kill-on-close tree      (A)  best-effort, never block startup
3. reconcile stray windows      (B2) best-effort, never block startup
4. create own window, spawn children (they inherit the job)
5. on exit: release everything; children die with the job
```

Steps 2 and 3 must be **best-effort**: wrap them so any platform/permission
failure degrades silently instead of crashing startup. A hardening feature
that can prevent the app from launching is worse than no hardening.

---

## Language notes

**Python (Windows):** call the Win32 APIs via `ctypes` (`CreateJobObjectW`,
`SetInformationJobObject`, `AssignProcessToJobObject`, `CreateMutexW`,
`EnumWindows`, `GetWindowThreadProcessId`, `OpenProcess`,
`TerminateProcess`, `QueryFullProcessImageNameW`). Gotchas: set `restype`/
`argtypes` for handle-returning and handle-accepting functions (pseudo-handles
like `GetCurrentProcess()` overflow untyped arguments); keep the job handle in
a module-level reference; catch broad `Exception` in the helpers, not just
`OSError`.

**JavaScript / Electron:** Electron has this built in —
`app.requestSingleInstanceLock()` (B1) plus the `second-instance` event to
focus the existing window. For orphaned child windows, Electron's own child
process management plus a job object (via a small native module or
`ffi-napi`) covers Layer A. For plain Node CLI apps, the same ctypes-style
Win32 calls work through `koffi`/`ffi-napi`.

**Other languages:** any FFI to the Win32 API works (C#, Rust `windows`
crate, Go `syscall`). The job-object and window-enumeration calls are stable,
undocumented-as-public but universally available. On POSIX, use process
groups + `PR_SET_PDEATHSIG` and a lock file / unix socket for B1.

---

## Verification checklist

Test the guarantees, don't assume them:

1. **Launch once** → exactly one tree (launcher, server, window client) and
   one console.
2. **Force-kill the server** → the entire tree dies, zero survivors
   (this is the job-object proof; check the process list, not the screen).
3. **Launch while running** → the existing window is focused, the second
   launch exits, still one window.
4. **Create a stray window** (kill only the window client's parent) → the
   next launch reaps it before showing its own window.
5. **Crash the server** (not just kill) → tree still dies via the job.

---

## What this does *not* cover

- **Memory leaks** are a separate mechanism: process hygiene doesn't fix them.
  Bounded retention (caches, widget trees) plateaus; true leaks need profiling
  per change. A fresh relaunch always resets memory to zero.
- **Non-window strays** (background threads, temp files): the job covers
  processes, not files. Clean temp state explicitly if it matters.