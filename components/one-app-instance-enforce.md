# One-Instance Guarantee: One Clean App at a Time
version 2.0.0

Exactly one app instance: one window, one console, one process tree.
Force-kills and crashes leave nothing behind. Every launch starts clean.
The mechanism is general; language examples are illustrations.

## Invariants
1. At most one app window exists at any time (visible or hidden).
2. Killing any part of the tree kills all of it — kernel-enforced, not discipline.
3. Every launch reaps the previous run's strays before showing its window.
4. The launcher console closes with the app.

## The whole recipe (startup order)
1. Acquire the singleton lock (B1). If held → tell the running instance to focus, exit.
2. Create/join the kill-on-close tree (A).  Best-effort; never block startup.
3. Sweep stray tagged windows (B2).       Best-effort; never block startup.
4. Signal ready, create your tagged window, spawn children (they join the tree).
5. On exit: the tree dies together; the lock releases itself.

Steps 2–3 are hardening: wrap them so any platform/permission failure degrades
silently. A hardening step that can prevent launch is worse than none.

## Layer A — tree cleanup (the kernel does it)

### Windows: Job Object (strongest — use this)
- `CreateJobObjectW(NULL, NULL)`. The handle must be **non-inheritable**
  (default security attributes, `bInheritHandle = FALSE`).
- `SetInformationJobObject` → `JobObjectExtendedLimitInformation`,
  flag `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (0x2000).
- `AssignProcessToJobObject(job, GetCurrentProcess())` **before spawning anything**.
- Children inherit the job automatically. Never use `CREATE_BREAKAWAY_FROM_JOB`.
- Keep the handle in a module-level reference for the process lifetime.
  When the last handle closes — exit, crash, or force-kill — the kernel
  kills every process in the job.

Two rules that make or break it:
- **Nobody else may hold the job handle.** If a child inherits or duplicates
  it, killing the parent no longer closes the last handle → orphans survive.
- The job dies with the *handle holder*, not with any member. Killing a middle
  process alone can leave its children until the holder dies or the next
  launch sweeps them (B2).

Windows 8+ supports nested jobs, so assignment works even when launched from
another job (IDE, terminal, launcher). Older Windows may refuse — degrade silently.

### Linux: `PR_SET_PDEATHSIG` + the race check
In each child, immediately after spawn:
- `prctl(PR_SET_PDEATHSIG, SIGKILL)`
- then check `getppid()`: if the parent already died between spawn and prctl,
  exit now. This closes the race.

Fine print: it fires when the parent *thread* that spawned you exits (threaded
parents can trigger it early); it is **cleared on fork** — every process in the
tree must set it itself. Process groups (`setpgid`) do **not** kill children on
parent death; they only group signal delivery.

### macOS / any POSIX: the lifetime pipe
macOS has no pdeathsig. One mechanism works on every POSIX:
- Parent creates a pipe, keeps the write end open for its lifetime.
- Pass the read end to every child at spawn.
- Child watches the read end; when the parent dies (even SIGKILL) the write
  end closes → child sees EOF → child exits.

No race (fd passed at spawn), no stale state. It is cooperative — a wedged
child can ignore it — which is why Windows jobs (kernel kills, no cooperation
needed) are preferred where available. macOS alternative: `kqueue`
`EVFILT_PROC` / `NOTE_EXIT` on the parent pid.

## Layer B — one instance, clean windows

### B1. The lock (main process)
Use a lock the OS releases on death — it can never wedge:
- Windows: named mutex `Local\<app-guid>` (per-session; `Global\` only if you
  want one instance across all user sessions).
- Linux: `flock()` on a lock file, or an abstract-namespace unix socket
  (no filesystem residue).
- macOS/BSD: `flock()` on a lock file.
- Avoid PID-file "is it alive" checks: stale files + PID reuse wedge or misidentify.
- If you use the TCP-bind trick on Windows, set `SO_EXCLUSIVEADDRUSE`
  (`SO_REUSEADDR` lets a second process hijack the port).

On startup:
- **Acquired** → you are the instance. Continue.
- **Held** → a live instance exists. Send it "focus" over a small IPC channel
  (named pipe / unix socket) and exit. Let the running app focus its *own*
  window — Windows often blocks cross-process `SetForegroundWindow`
  (you get a taskbar flash instead).
- **Held but never ready** within a generous grace period (e.g. 30 s — cold
  starts are slow) → treat as broken: terminate the holder, take over.
  Never kill immediately just because no window is visible yet; that kills
  healthy slow starters.

### B2. The stray sweep (windows)
Runs after you acquire the lock, before creating your window. At that point
there is no live main instance — so **every window carrying your app tag is
a stray**. Kill its owning process (best-effort); its windows die with it.

Tag, don't guess:
- Mark every window app-uniquely: `SetProp(hwnd, "<app-guid>", 1)` or a
  private window class name. Sweep with `EnumWindows` + `GetProp`.
  `EnumWindows` includes hidden windows — do not filter by visibility;
  ghosts are often hidden.
- **Never match by title**: titles change (documents, loading states, FPS
  counters) and collide (a terminal or editor can show your exact title —
  you would kill an innocent process).
- **Never match by runtime image name** (`pythonw.exe`): it identifies the
  runtime, not your app — and after lock acquisition, a same-runtime window
  is precisely the orphan case.
- Windowless strays are Layer A's job; the sweep only handles windows.
- Wayland forbids cross-client window enumeration — rely on Layer A there.

This makes ghosts self-healing: every launch reaps the previous run's strays
before showing its own window. Accumulation is impossible.

## Layer C — console hygiene
- The launcher waits for the app and exits when it exits. **No `pause` after
  launch** — a force-killed app resumes the script; a pause there is a stray
  console. Pause only for setup failures before launch (missing runtime).
- Prefer console-less launch (`pythonw`, detached) when output isn't needed;
  log to a file.
- If the launcher creates the job so the console is part of the tree: it
  assigns itself before spawning the app, and must **stay alive for the app's
  whole lifetime** — if it exits early, the last job handle closes and the
  kernel kills your app. Alternative: a *named* job (`CreateJobObjectW` with a
  name) that the app opens itself (`OpenJobObjectW`) to hold its own handle.

## Language notes
- **Python (Windows)**: `ctypes` → `CreateJobObjectW`, `SetInformationJobObject`,
  `AssignProcessToJobObject`, `CreateMutexW`, `EnumWindows`, `GetProp`,
  `GetWindowThreadProcessId`, `OpenProcess`, `TerminateProcess`.
  Set `restype`/`argtypes` on every handle-returning/accepting function
  (untyped handles truncate on 64-bit; the `GetCurrentProcess()` pseudo-handle
  overflows untyped args). Keep the job handle module-level. Catch broad
  `Exception` in hardening helpers, not just `OSError`.
- **Electron**: `app.requestSingleInstanceLock()` + `second-instance` covers B1
  and focus. Children: `utilityProcess` where possible; a job object via a
  small native module (`koffi`/`ffi-napi`) covers A.
- **Any FFI** works (C# P/Invoke, Rust `windows` crate, Go `syscall`). These
  are documented, stable public Win32 APIs.

## Verification checklist
Test the guarantees; check the process list, not the screen.
- Launch once → one tree, one window, one console.
- Force-kill the main process → whole tree dies, zero survivors.
- Crash (not just kill) the main process → same.
- Kill the launcher (if it's in the job) → whole tree dies.
- Launch twice in the same instant → exactly one wins the lock.
- Launch again during a slow cold start → the starting instance is NOT killed.
- Launch while running → existing window focused, second launch exits.
- Kill only the window client's parent → next launch reaps the ghost before
  showing its own window.
- Inspect handles (Process Explorer) → no child holds the job handle.
- Elevated stray + non-elevated launch → `TerminateProcess` may fail (access
  denied); the sweep degrades silently. Known limitation.

## What this does not cover
- Files/temp state: the job kills processes, not files. Reconcile temp state
  at startup with the same self-healing pattern.
- Memory leaks: process hygiene doesn't fix them; a fresh relaunch resets memory.
- Force-kill runs no cleanup handlers (`atexit`, etc.) — anything that must
  survive belongs in startup reconciliation, not exit handlers.

## Changelog 2.0.0 (fixes over 1.0)
- POSIX Layer A rewritten: pdeathsig is Linux-only + race check; process groups
  don't kill on parent death; lifetime pipe for macOS/portable.
- Job handle must be non-inheritable (an inherited handle defeats kill-on-close).
- B2 identifies strays by app-unique window tag, not title/runtime image;
  fixed the inverted same-runtime branch; hidden windows included.
- Stale takeover now has a readiness grace period (no killing slow starters).
- Launcher-created job: launcher must wait, or the app opens a named job.
- Locks: `flock`/abstract socket instead of PID checks; `SO_EXCLUSIVEADDRUSE` note.
- Focus via IPC to the running instance (Windows foreground-lock rules).
- Wording: documented APIs; nested-job note; checklist extended.