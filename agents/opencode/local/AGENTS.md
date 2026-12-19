version 1.0.0

## Updating the code
After each update, check whether the app is currently running — if an active instance exists, terminate it gracefully (handle both cases: when a process needs to be killed and when no process is found), then relaunch it fresh using **run.bat** with the updated code.

## Git Commits
Only perform a git commit when the user explicitly asks for one. After a successful commit, display both the commit ID and the commit message.