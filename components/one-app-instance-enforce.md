# One-Instance Guarantee: One Clean App at a Time
version 2.1.0

Exactly one app instance: one window, one console, one process tree.
Force-kills and crashes leave nothing behind. Every launch starts clean.
The mechanism is general; language examples are illustrations.

## Invariants
1. At most one app window exists at any time (visible or hidden).
2. Killing any part of the tree kills all of it — kernel-enforced, not discipline.
3. Every launch reaps the previous run's strays before showing its window.
4. The launcher console closes with the app.
5. The readiness signal persists: once the instance is ready, it stays ready
   for every later launch. No waiter (and no diagnostic probe) may be able
   to consume the signal.

## The whole recipe (startup order)
1. Acquire the singleton lock (B1). If held → wait for readiness (B1a);
   if ready, tell the running instance to focus and exit; if never ready
   within the grace period, treat as broken and take over.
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

Gotchas observed in the field:
- **Nested jobs can be refused.** Inside a restrictive parent job (sandboxes,
  some CI/agent harnesses) assignment fails outright — degrade silently
  (the design already requires it). On a normal desktop launch it works.
- **Runtime shims add processes.** A `venv\Scripts\python.exe` can be a
  re-exec launcher shim: the launch spawns the *base* interpreter as a child;
  the child holds the lock and the shim waits and dies with it. The job
  covers both (they inherit). Verification must count process *chains*, not
  processes — two python processes per launch is normal here.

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
- **Acquired** → you are the instance. Create the readiness event (B1a) and
  continue.
- **Held** → a live instance exists. Wait for readiness (B1a). If it becomes
  ready, send it "focus" over a small IPC channel (named pipe / unix socket)
  and exit. Let the running app focus its *own* window — Windows often blocks
  cross-process `SetForegroundWindow` (you get a taskbar flash instead).
- **Held but never ready** within a generous grace period (e.g. 30 s — cold
  starts are slow) → treat as broken: terminate the holder, take over.
  Never kill immediately just because no window is visible yet; that kills
  healthy slow starters.

### B1a. The readiness event (how waiters tell healthy from broken)
The holder creates a named event (Windows: `CreateEventW`; POSIX: an abstract
unix-socket handshake or lock file) and signals it once the window exists.
Waiters probe it instead of guessing from window visibility.

Three rules — each one was violated in a real implementation and each failure
mode is nasty:

1. **Manual-reset, always.** `CreateEventW(NULL, /*bManualReset=*/1, 0, name)`.
   An auto-reset event hands out exactly one signal: the first waiter's
   `WaitForSingleObject` consumes it and resets it. Every later launch then
   sees "event exists but not signaled" → waits out the full grace → wrongly
   declares the holder broken → kills a healthy instance via the B2 sweep.
   One accidental waiter — even a diagnostic probe calling
   `WaitForSingleObject(ev, 0)` — corrupts the state for everyone after it.
   With manual-reset the signal persists and any number of probes is safe.
2. **Every lock claimant must create the event — including the takeover path.**
   If the takeover claims the mutex without recreating the event, the new
   instance's signal-ready goes nowhere, and the next launch repeats the whole
   30 s wait + takeover cycle — killing each previous healthy instance and
   leaving its console behind. That is how windows and consoles "multiply".
   (A dead holder's event handle died with it; the taker must recreate it.)
3. **Treat NULL/0 as invalid.** A failed `CreateEventW`/`CreateMutexW` returns
   NULL (0). `if not handle` catches None *and* 0; checking only for None (or
   only for `-1`/`INVALID_HANDLE_VALUE`) lets a NULL handle pass as valid and
   silently disables the mechanism.

The B2 sweep identifies the holder's pid via its tagged windows — that is
exactly the mechanism a wrongful "broken" verdict uses to kill a healthy
instance. So the verdict must be genuine: event never signaled within the
grace, nothing else.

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

### C2. Launcher fast path (skip the runtime entirely)
Without this, every duplicate launch pays a full interpreter startup (~3–6 s
of console flash) before the mutex rejects it. A cheap hint in the launcher
script, *before* starting the runtime, avoids that:
- Windows: check for a process whose `MainWindowTitle` matches the app
  (e.g. PowerShell `Get-Process python,pythonw | Where-Object MainWindowTitle
  -like '<app>*'`, ~0.25 s). If found, print "already running" and exit.
- The hint is **non-authoritative**: a wrong hint merely costs a redundant
  launch that exits by itself via the lock. Never make it the only check —
  title matching alone is the collision trap B2 warns about.
- Named pipes are a poor launcher hint on Windows: the pipe's default security
  rejects external clients (PowerShell `NamedPipeClientStream` got access
  denied while the instance was healthy). Use a process/window check.

## Language notes
- **Python (Windows)**: `ctypes` → `CreateJobObjectW`, `SetInformationJobObject`,
  `AssignProcessToJobObject`, `CreateMutexW`, `CreateEventW`, `EnumWindows`,
  `GetProp`, `GetWindowThreadProcessId`, `OpenProcess`, `TerminateProcess`.
  Set `restype`/`argtypes` on every handle-returning/accepting function
  (untyped handles truncate on 64-bit; the `GetCurrentProcess()` pseudo-handle
  overflows untyped args). Keep the job handle module-level. Catch broad
  `Exception` in hardening helpers, not just `OSError`.
  Invalid-handle test: `if not handle: return True` — catches None *and* 0
  (NULL), in both signed and unsigned form.
  `CreateEventW` signature: `(lpEventAttributes, bManualReset, bInitialState,
  lpName)` → pass `1` for manual-reset, `0` for initially-not-signaled.
- **Electron**: `app.requestSingleInstanceLock()` + `second-instance` covers B1
  and focus. Children: `utilityProcess` where possible; a job object via a
  small native module (`koffi`/`ffi-napi`) covers A.
- **Any FFI** works (C# P/Invoke, Rust `windows` crate, Go `syscall`). These
  are documented, stable public Win32 APIs.

## Verification checklist
Test the guarantees; check the process list, not the screen. Count process
*chains* (launcher → runtime → app), not processes — shims double-count.
- Launch once → one chain, one window, one console.
- Launch again while running → fast path exits in ~1 s, zero new runtime
  processes, original instance untouched.
- Launch N times in a row → exactly one chain remains; the original survives.
  (Regression test for wrongful takeover — the auto-reset bug.)
- Probe the readiness event after any number of launches/probes → still
  signaled. (Regression test for signal consumption.)
- Force-kill the main process → whole tree dies, zero survivors.
- Crash (not just kill) the main process → same.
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

## Changelog 2.1.0 (fixes over 2.0.0)
- Readiness event must be **manual-reset**: an auto-reset event lets the first
  waiter (or any probe) consume the only signal → later launches see it
  unsignaled → wrongful 30 s grace → kill of a healthy instance. New invariant 5.
- **Takeover recreates the readiness event**: without it the taken-over instance
  can't signal ready → endless takeover cycle, consoles accumulate.
- Invalid-handle checks must treat NULL/0 as invalid, not just None/-1.
- New Layer C2: launcher fast path (window-title hint, non-authoritative) exits
  before starting the runtime, removing the 3–6 s duplicate-launch console flash.
- Windows named pipes reject PowerShell clients (access denied) — pipe is not a
  usable launcher hint; use a process/window check.
- Layer A gotchas: nested jobs can be refused (degrade silently); runtime
  shims add processes per launch — verification counts chains, not processes.
- B1a split out as an explicit section; waiters probe readiness instead of
  guessing from window visibility.