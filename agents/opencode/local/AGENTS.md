version 1.0.3

## Updating the code
After each update, terminate the old instance completely before relaunching: account for the app's full process tree (launcher → interpreter → window client) and any console windows it spawned, not just the top-level process — partial termination orphans windows and accumulates duplicates. If nothing is running, relaunch directly. Always relaunch fresh via the launcher script so the updated code takes effect.

## Git Commits
Only perform a git commit when the user explicitly asks for one. After a successful commit, display both the commit ID and the commit message.