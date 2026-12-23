# claude-autoclear

Claude Code plugins that make long sessions recoverable and log cold-cache turns.

| Plugin | What it does |
|---|---|
| `session-handoff` | Keeps a handoff of each session on disk (loops, agents, last messages, git state). At a context limit, or after idle time, it saves a handoff, waits 60 s for a cancel, runs `/clear`, then `/handoff`. Logs turns whose prompt cache was cold. Optional size guard for the status file. |
| `context-trim` | A skill that trims CLAUDE.md, memory and the status file. Same advice as "Keeping context small" below. |
| `lean-agent` | A small subagent (`lean`) for one known-file job. It starts without CLAUDE.md, skills or MCP. |

## Requirements
- Claude Code 2.1.287 or later (the auto-clear mod needs mod support), Node.js 22.18 or later (hooks run as `node file.ts`, no build step, no npm packages), git.
- Windows, Ubuntu or macOS.

## Install
```
/plugin marketplace add rodneypantonial/claude-autoclear
/plugin install session-handoff@claude-autoclear
/plugin install context-trim@claude-autoclear
/plugin install lean-agent@claude-autoclear
```
Restart Claude Code. In a session: `/auto-clear on|off|cancel|status`, `/handoff` to resume.

## Config
Optional file `.claude/claude-autoclear.json` in the project. Every key is optional:

| Key | Default | Meaning |
|---|---|---|
| `tz` | system zone | IANA zone for times in handoffs (`"Europe/Berlin"`) |
| `tzLabel` | zone short name | suffix after the time |
| `statusFile` | `STATUS.md` | file in the repo root the handoff updates and the guard checks |
| `statusCap` | 12288 | bytes allowed in the status file |
| `liveCap` | 8192 | bytes allowed in `memory/handoff-live.md` |
| `statusSections` | `[]` | `##` headings the status file must have, in order (`[]` = not checked, and the mod only edits the file in place, with no size limit); also needs exactly one `###` block under `## Now` |
| `mainWarn` / `autoClearAt` / `hardLimit` | 120000 / 140000 / 180000 | context tokens: warning, auto-clear, deny |

The size guard (a PreToolUse hook on Write, Edit, Bash and PowerShell) enforces only when this file exists, so it never blocks writes in a repo that did not opt in. Environment overrides for the mod: `AUTO_CLEAR=0` (off), `AUTO_CLEAR_TOKENS`, `AUTO_CLEAR_HARD_TOKENS`, `AUTO_CLEAR_WINDOW_MS`, `AUTO_CLEAR_IDLE_MIN`, `AUTO_CLEAR_IDLE_CTX`.

Before each handoff the mod copies the status file to `.claude/status-archive-*.md` and never deletes these copies: add `.claude/status-archive-*` to your `.gitignore`.

## Design
- **Limits.** Soft limit 140k context tokens: the mod asks for a handoff, checks that the handoff has its required sections (it asks again after a failed check and gives up after 3 failed attempts), then waits a 60 s window in which you can cancel (`/auto-clear cancel`), runs `/clear` and `/handoff`. Hard limit 180k: the clear has no cancel window, and messages sent meanwhile are kept for the new conversation. Warning at 120k. One clear per crossing: the mod re-arms only after the context has dropped below the soft limit.
- **Idle handoff at 52 min.** After 52 minutes without a turn, prompt or tool call and at least 70k context tokens, the same handoff and `/clear` flow runs, before a 1 h cache expires. `AUTO_CLEAR_IDLE_MIN=0` turns it off. If your account uses the 5 min cache, 52 min is too long; lower it.
- **Cache-cold log.** The `Stop` hook logs a turn as cold when the first API call after your prompt has `cache_read / (cache_read + cache_creation) < 0.75` and more than 10000 tokens.
- **Subagent advice.** On subagent tool calls, a cost rule compares keeping the agent's context against a handoff and a restart. It is computed from the transcript's own statistics, with no model call, and past 120k asks the agent to write a handoff file.

## Measured: prompt cache
Numbers from one user's transcripts: 127 sessions, 8,776 turns, one month. Only the 1 h cache was seen. They describe that one setup and are not a promise for yours.
- With idle gaps under 60 min, 1 of about 8,700 turns was cold.
- All 41 turns after a gap of 60 min or more were cache misses (read ratio 0.08 to 0.45, against a 0.995 median on warm turns).
- A read ratio of 0.75 separates cold from warm (warm minimum 0.867). A 10% threshold caught only 6 of those 41.
- 8 cold turns caused 9.3% of cache-creation tokens.

Measure your own transcripts: `node tools/cache-cold-backtest.ts [transcript-folder] [report-file]` (read-only; the default folder is the current project's under `~/.claude/projects`).

## Keeping context small
- **CLAUDE.md** holds standing rules only, about 8 KB at most (it is paid on every turn). Details go to `docs/<topic>.md` behind one index line each.
- **Memory** holds handoffs only. Rules go to hooks, docs or agent definitions, where they are enforced or read on demand.
- **MEMORY.md** is a one-line-per-entry index, 4 KB at most (it is in every prompt).
- **handoff-live.md**: 8 KB at most.
- **STATUS.md**: 12 KB at most (it is read in full on every resume), exactly one current block. Archive the old file before a rewrite.
- Archive moves use `git mv` and never break links.

## Source
These plugins are generated from a private working repository by an export script; changes here are overwritten by the next export. Issues are welcome.

## License
MIT, see LICENSE.
