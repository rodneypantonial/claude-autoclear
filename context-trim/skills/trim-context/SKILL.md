---
name: trim-context
description: Trim CLAUDE.md, auto-memory, MEMORY.md and the STATUS file so each turn and each resume costs less context. Use for "trim context", "CLAUDE.md is too big", "clean up memory", "STATUS.md too long", "reduce tokens per turn".
---

# Keep context small

Measure first (`wc -c`), then move text, never delete facts that have no other home. Links must keep working.

## What goes where
- **CLAUDE.md**: standing rules only, about 8 KB at most. It is read on every turn, so each byte is paid every turn. Details go to `docs/<topic>.md` behind one index line each (a `docs/index.md` that you grep, not read).
- **Memory**: handoffs only (state of running work, open loops, half-done steps, decisions). Rules do not belong there: put them in hooks, docs or agent definitions, where they are enforced or read on demand.
- **MEMORY.md**: a one-line-per-entry index, 4 KB at most. It is injected into every prompt.
- **handoff-live.md**: 4 KB at most. Only the auto-clear line, loops, running agents, half-done steps, newest decisions not in the status file. Never repeat the status file.
- **STATUS.md**: 12 KB at most. It is read in full on every resume. Keep exactly one current block; copy the old file to an archive first, then rewrite.

## Moving text
1. Archive before a rewrite (`.claude/status-archive-<MMDD>-<HHMM>.md`, not committed).
2. Moves into an archive folder use `git mv` and never break links: fix every inbound link or leave a one-line pointer.
3. Replace a long passage by one line and a link to the doc that now holds it.
4. Re-measure and report before and after sizes.

## Context thresholds
Warning at 120k tokens, auto-clear at 140k, deny at 180k (configurable in `.claude/claude-autoclear.json`: `mainWarn`, `autoClearAt`, `hardLimit`). Past about 70k context, an idle gap longer than the prompt-cache time-to-live (1 hour) makes the next turn rewrite the whole context (see the README for the measured cache numbers), so a handoff plus a fresh start is the usual choice.
