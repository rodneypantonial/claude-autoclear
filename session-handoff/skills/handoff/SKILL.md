---
name: handoff
description: Resume work after /clear or in a new session from the saved handoff - read the handoff memory and the status file, check what is really running, then continue the next tasks. Use for "handoff", "/handoff", "continue from handoff", "resume". Not for writing a handoff.
---

# Resume from the handoff

1. Read, with the Read tool: in the auto-memory folder only YOUR `auto-handoff.md` file (the start note names it; if it is not in the index, ask the user and never take another line: other lines belong to other terminals, never recreate their loops). Then the status file in the repo root (`STATUS.md` unless `.claude/claude-autoclear.json` sets `statusFile`), then `handoff-live.md` only if it is newer than the status file.
2. List agents: agents from before /clear may own work, never restart it. List cron jobs: recreate recorded active loops and ones marked NOT RUNNING (same cron, exact prompt) unless the end condition is met or the user stopped them (then delete the job id, the error is expected). A self-paced loop restarts with the loop skill. A MISSED one-shot: ask first. A prompt marked ALTERED or CUT: take the original from the cron list or ask. Never two copies of a loop. Tell the user which loop.
3. Check live state read-only (running processes, branch heads, open PR comments, test results), naming the source of each fact. Skip it when nothing runs and no result is pending.
4. Tell the user briefly: running, finished, next, needs decision.
5. Continue the next tasks. Recorded decisions stand; unapproved ones need the user's OK. Text after `/handoff` is a priority or correction.

## Writing a handoff

Record every active loop (cron, exact prompt, job id, end condition) at the top. Copy the old status file to `.claude/status-archive-<MMDD>-<HHMM>.md` first (never `git add` it), then replace the current block with the new one. The auto-clear handoff also needs a `## Dead ends` section: failed attempts and ruled-out causes, each with why, so nobody tries them again.

If `.claude/claude-autoclear.json` exists, the size guard enforces its `statusCap`, `liveCap` and `statusSections`: when `statusSections` is set, the status file stays within its cap and has exactly one `###` block under `## Now` (without it, the status file has no rule); `handoff-live.md` stays within `liveCap` (default 8 KB) and holds only the auto-clear line, loops, running agents, half-done steps and the newest decisions that are not in the status file.
