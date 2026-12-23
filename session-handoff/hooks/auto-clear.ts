import type { Register } from 'claude-code'
import { checkAgents, checkLoops, checkStatus, conclude, hash, load, save, summary, toLoops, update } from './record'
import type { Attempt, Raw, Task } from './record'
import { decide, isStale, message, type Config, type Stats } from './handoff-cost'

// Safe automatic "/clear, then /handoff". Design and test results: docs/handoff/auto-clear-mod-1220.md
// Off: "/auto-clear off" (kept across sessions), or AUTO_CLEAR=0 before starting claude. Cancel one clear: Esc at the prompt or "/auto-clear cancel". Alias: /ac.
const HEADINGS = ['Loops', 'Agents', 'Open questions', 'Half-done', 'Dead ends', 'Next']
const TICK_MS = 1000
const QUIET_MS = 5000 // after a main turn, so a queued prompt or notification goes first
const MAX_FAILS = 3
const HARD_RETRY_MS = 60_000 // at the hard limit the context grows on, so the long pause does not hold there
const OF_USER = ['composer', 'bridge', 'slack-ping'] // sent again as the user's own words; everything else as a message of this mod

type Job = { id: string; what: string; prompt?: string }
type Phase = 'idle' | 'asked' | 'verify' | 'countdown' | 'clearing' | 'resuming'
type Paths = { memory: string; record: string; live: string; prev: string; hook: string; index: string }

// Module variables outlive a /clear; a reload drops them, and with them any pending clear.
let phase: Phase = 'idle'
let statusName = 'STATUS.md' // from .claude/claude-autoclear.json (statusFile)
let statusCap = 12_288 // bytes; statusCap, liveCap and statusSections of the same file, defaults as in hooks/config.ts
let liveCap = 8192
let sections: string[] = [] // empty: the layout of the status file is not known, so it is only edited in place and has no size limit
let isShortening = false // the one extra request for smaller files is out or done
let firstSaved = '' // the handoff before that request
let shortTurn = '' // the turn of that request, also after a cancel
let shortWrote: string | undefined // the handoff as that turn last wrote it
let mainTurn = '' // the latest main turn
let archive = '' // path of the full copy of firstSaved
let limits = { tokens: 140_000, hard: 180_000, windowMs: 60_000, retryMs: 600_000, idleMin: 52, idleCtx: 70_000 }
let isIdleRun = false // this attempt was started by the idle timer, not by the context limit
let idleDoneAt = 0 // lastActivity of the idle period that was already acted on or skipped
let isOn = false
let isTicking = false
let isMainTurn = false
let isArmed = true // one clear per crossing: set again once the context is seen below the limit
let tokens = 0
let lastActivity = 0
let retryAt = 0
let hardRetryAt = 0
let isHard = false // this attempt runs at or above the hard limit: no countdown, and messages are kept for the new conversation
let gaveUpAt = 0 // tokens at the last MAX_FAILS
type Held = { kind: string; text: string; isSending?: boolean; isBoxed?: boolean }
let held: Held[] = [] // kept out of the old conversation, not delivered yet
let resendAt = 0
let writes: Promise<unknown> = Promise.resolve()
let fails = 0
let deadline = 0
let seq = 0 // goes up on everything that makes a saved handoff stale
let seqAtSave = -1
let seqAtAsk = -1
let seqAtHold = -1 // after HOLD, ask again only once something happened
let isOwnPrompt = false
let ownTurn = ''
let askedAt = 0
let stopAt = 0 // start of the last main Stop: the hook's save must not be older
let marker = ''
let sessionId = ''
let jobs: Job[] | null = null // null: not reported, so not known
let asked: Set<string> | null = null // ids the handoff request named
let typed = '' // the user's own /clear, /compact or /resume that is running right now
let isPending = false // our clear is called and not settled
let hasPassed = false // our clear went through its last check: no way back
let trimmed = '' // what the STATUS.md trim said; empty when there was nothing to do
let hasToldOwner = false
let hasShownStatus = false
let oldSession = ''
let stopped = '' // why it switched itself off in this project
let cur: Attempt | null = null // the attempt under way, until its result is saved
let refused = '' // why our own check refused the clear
let last: { loops: Raw[]; tasks: Task[] } | null = null // from the last main Stop
let hookLoops: { id: string; prompt: string }[] = [] // whole prompts, from the auto-handoff hook
let resumedAt = 0
let deleted = new Set<string>() // CronDelete calls since the attempt began
let fired = new Set<string>() // hashes of the prompts of loops that fired since then
let ended = new Set<string>() // agents and shells that finished or were stopped on purpose
let cost: { cfg: Config; stats: Stats | null } | null = null // subagent handoff advice: null = off
const calls = new Map<string, number>() // tool calls per subagent; shortcut: in memory, a reload of the mod starts them at 0 (advises later)
const told = new Map<string, { level: string; at: number }>() // last advice per subagent, at its call count

export const IDLE_LATE_MS = 5 * 60_000
/** Idle handoff before the 1 h prompt cache goes cold. 'late': the timer fired long after its time (laptop asleep), the cache is cold already. */
export function idleCheck(idleMs: number, ctx: number, idleMin: number, minCtx: number): 'off' | 'wait' | 'small' | 'late' | 'go' {
  if (!(idleMin > 0)) return 'off'
  const over = idleMs - idleMin * 60_000
  if (over < 0) return 'wait'
  if (over > IDLE_LATE_MS) return 'late'
  return ctx >= minCtx ? 'go' : 'small'
}

const headingsAt = (text: string, h: string) => [...text.matchAll(new RegExp(`^## +${h}`, 'gim'))].map(m => m.index!)
/** The text without the kept messages, which may hold any heading. */
const ownPart = (text: string) => text.split('\n## Arrived late\nThe auto-clear mod')[0]!
/** Where the real heading starts, or -1. A loop prompt may hold any of ours: the first "Loops" and the last of each other one count. */
const realAt = (text: string, h: string) => headingsAt(ownPart(text), h).at(h === 'Loops' ? 0 : -1) ?? -1
/** The body of the real section, up to the next real heading. */
function section(text: string, h: string): string {
  const from = realAt(text, h)
  if (from < 0) return ''
  const to = Math.min(...HEADINGS.map(n => realAt(text, n)).filter(i => i > from), ownPart(text).length)
  return text.slice(from, to).replace(/^.*\n?/, '').trim()
}

const isNone = (body: string) => !body || /^\W*none\W*$/i.test(body)

/** What a saved handoff lacks; empty when it is complete. */
export function lacks(text: string, mark: string, live: readonly Job[], known: readonly { id: string; prompt: string }[] = hookLoops): string[] {
  const out = text.includes(mark) ? [] : ['the marker line of this session']
  // A heading in a loop prompt does not count: the known prompts are left out, and a real one follows the sections before it.
  // Only a prompt of several lines with a heading of its own: a short one such as "Next" is also part of our headings.
  // shortcut: a prompt cut at 1000 characters that the hook has not saved yet, or a one-line prompt that is itself a heading, still counts; upgrade when a handoff passes without a real section.
  const bare = live.reduce((t, j) => {
    const p = (known.find(k => k.id === j.id)?.prompt ?? j.prompt ?? '').replace(/\r\n/g, '\n').trim()
    return p.includes('\n') && /^## /m.test(p) ? t.split(p).join('(prompt)') : t
  }, text.replace(/\r\n/g, '\n'))
  let after = -1
  for (const h of HEADINGS) {
    const at = realAt(bare, h)
    if (at <= after || !section(bare, h)) out.push(`section "${h}"`)
    else after = at
  }
  for (const j of live) if (!text.includes(j.id)) out.push(`${j.what} ${j.id}`)
  return out
}

/**
 * The rewrite no longer has the whole text of the loops or the open questions, apart from white space.
 * A loop prompt may hold any of our headings, so each section runs from its outermost heading to the last heading of the next one.
 * A section that cannot be found that way in the rewrite counts as lost, and so does any section that had content and now has none.
 */
export function hasLost(first: string, now: string): boolean {
  const body = (text: string, from: number, to: number) => text.slice(from, to).replace(/^.*\n?/, '').replace(/\s+/g, ' ').trim()
  if (HEADINGS.some(h => !isNone(section(first, h)) && isNone(section(now, h)))) return true
  return ([['Loops', 0, 'Agents'], ['Open questions', -1, 'Half-done']] as const).some(([h, nth, next]) => {
    const [a, b] = [headingsAt(first, h), headingsAt(now, h)]
    const from = a.at(nth)
    if (from === undefined) return false
    if (b.length < a.length) return true // the one that is left may be the copy in a prompt
    const [end, to] = [headingsAt(first, next).at(-1) ?? -1, headingsAt(now, next).at(-1) ?? -1]
    return to < b.at(nth)! || !body(now, b.at(nth)!, to).includes(body(first, from, end > from ? end : first.length))
  })
}

/** The handoff with the tasks that started after the request named the live ones, such as a shell of a running agent: the model cannot know their ids. */
export function withLate(text: string, late: readonly Job[]): string {
  const lines = late.filter(j => !text.includes(j.id)).map(j => `- ${j.what.split(' ')[0]} ${j.id}: started while this file was written, most likely by an agent named here. Nothing to do unless that agent is gone.\n`)
  const at = realAt(text, 'Agents')
  return at < 0 ? text : text.slice(0, at) + text.slice(at).replace(/^[^\n]*\n/, head => head + lines.join(''))
}

/** The handoff with the kept messages in it, each word for word. */
export function withHeld(text: string, kept: readonly { kind: string; text: string }[]): string {
  const base = text.split('\n## Arrived late\n')[0]!
  if (!kept.length) return base
  return `${base}\n## Arrived late\nThe auto-clear mod sends each of these as its own prompt right after /handoff. Act on one from here only if that did not happen.\n${kept.map(m => `\n### From ${m.kind}\n${m.text}\n`).join('')}`
}
/** The section "Open questions"; empty when it says none. */
export function openQuestions(text: string): string {
  const body = section(text, 'Open questions')
  return isNone(body) ? '' : body
}
/** On disk before a message is dropped: a reload or a crash then finds it. */
function persist($: any, id = ''): Promise<void> {
  const run = writes.then(async () => {
    const file = `${(await paths($)).record.replace(/[^/]*$/, '')}held-${id || (await $.session.id())}.json`
    if (held.length || (await $.fs.exists(file))) await $.fs.write(file, JSON.stringify(id ? [] : held.map(m => ({ kind: m.kind, text: m.text })), null, 1))
  })
  writes = run.catch(() => {})
  return run
}
/** The prompt box holds this sent text: as typed, or as the chip of one long paste with the same number of lines. */
export function isSameDraft(box: string, sent: string): boolean {
  const paste = /^<pasted_content[^>]*>\n([\s\S]*)\n<\/pasted_content[^>]*>$/.exec(sent.trim())?.[1]
  const text = (paste ?? sent).trim()
  return box.trim() === text || (paste !== undefined && box.trim().replace(/#\d+/, '#') === `[Pasted text # +${paste.split('\n').length - 1} lines]`)
}
/** The engine puts a dropped prompt back into the prompt box. There it would count as half-typed, and Enter would send it twice. */
async function unbox($: any) {
  for (const m of held) {
    if (!m.isBoxed || !isSameDraft((await $.prompt.read()).text, m.text)) continue
    m.isBoxed = false
    await $.prompt.fill({ text: '' })
  }
}
async function addHeld($: any) {
  const file = (await paths($)).live
  const text = await read($, file)
  const full = withHeld(text, held)
  if (held.length && full !== text && text.includes(marker)) await $.fs.write(file, full)
}
/** Sends the kept messages, word for word, to the conversation that is there now. One that is refused stays and is sent again later. */
function release($: any) {
  for (const m of held) {
    if (m.isSending) continue
    m.isSending = true
    void deliver($, m)
  }
}
async function deliver($: any, m: Held) {
  try {
    const r = await $.prompt.submit({ text: m.text, ...(OF_USER.includes(m.kind) ? { asUser: true } : {}) })
    if (r?.drop !== undefined) throw new Error(r.drop)
    held = held.filter(x => x !== m)
    await persist($)
  } catch (err) {
    m.isSending = false
    if (!resendAt) tell($, `a kept message could not be sent yet (${String(err).slice(0, 120)}). It is sent again; a copy is in auto-clear/held-<session>.json.`)
    resendAt = Date.now() + 10_000
  }
}
async function paths($: any): Promise<Paths> {
  const project = String((await $.session.info()).transcriptPath).replace(/\\/g, '/').replace(/\/[^/]*$/, '')
  const dir = `${project}/memory`
  return { memory: dir, record: `${project}/auto-clear/attempts.json`, live: `${dir}/handoff-live.md`, prev: `${dir}/handoff-live-prev.md`, hook: `${dir}/auto-handoff.md`, index: `${dir}/MEMORY.md` }
}
// Loads the cost config and the stats; re-runs handoff-stats.ts in the background when they are older than staleDays.
async function loadCost($: any) {
  const cfg: Config = JSON.parse(await read($, `${$.plugin.root}/handoff-cost.json`))
  const project = (await paths($)).record.replace(/\/auto-clear\/[^/]*$/, '')
  const file = `${project}/auto-clear/handoff-stats.json`
  const load = async () => { const t = await read($, file); return t ? JSON.parse(t) as Stats : null }
  cost = { cfg, stats: await load() }
  if (!isStale(cost.stats, Date.now(), cfg.staleDays)) return
  void (async () => { // 30-60 s on thousands of transcripts: never in the hook's way
    for await (const _ of $.process.spawn({ argv: ['node', `${$.plugin.root}/handoff-stats.ts`, '--project', project] })) { /* output: the history file has it */ }
    if (cost) cost.stats = await load()
  })().catch((err: unknown) => $.ui.log(`auto-clear: handoff stats run failed (${String(err).slice(0, 120)})`))
}
// The advice for one subagent tool call: O(1), stats from memory, the agent's context from the engine.
async function advise($: any, agentId: string): Promise<string> {
  if (!cost || !isOn) return ''
  const n = (calls.get(agentId) ?? 0) + 1
  calls.set(agentId, n)
  const a = ((await $.agent.list()) as { id: string; type: string; tokenCount: number }[]).find(x => x.id === agentId)
  if (!a) return ''
  const d = decide(a.tokenCount, a.type, n, cost.stats, cost.cfg)
  const last = told.get(agentId)
  if (d.level === 'none' || (d.level === 'advise' && last?.level === 'advise' && n - last.at < cost.cfg.remindEvery)) return ''
  told.set(agentId, { level: d.level, at: n })
  return message(d, 'docs/handoff/<task>-<mmdd>.md, or the path your task named')
}
async function read($: any, file: string): Promise<string> {
  return (await $.fs.exists(file)) ? String(await $.fs.read(file)) : ''
}
const bytes = (text: string) => new TextEncoder().encode(text).length
const stamp = () => new Date().toISOString().replace(/[:.]/g, '')
/** A full copy, read back. False: not proven to be on disk. */
async function keep($: any, file: string, text: string): Promise<boolean> {
  try {
    await $.fs.write(file, text)
    return String(await $.fs.read(file)) === text
  } catch {
    return false
  }
}
/** Full copy of the status file under .claude/. null: there is none; '': the copy failed. */
async function keepStatus($: any): Promise<string | null> {
  try {
    const root = await $.session.root()
    const file = `${root}/${statusName}`
    if (!(await $.fs.exists(file))) return null
    const name = `.claude/status-archive-${stamp()}-full.md`
    return (await keep($, `${root}/${name}`, String(await $.fs.read(file)))) ? name : ''
  } catch {
    return ''
  }
}
const sectionRule = () => `Keep exactly the sections ${sections.map(s => `"## ${s}"`).join(', ')}, with one "### " block under "## Now".`
/** The files over their limit; empty when none, or when they cannot be measured: size never holds a clear. */
async function tooBig($: any): Promise<string> {
  const out: string[] = []
  try {
    const live = (await paths($)).live
    for (const [name, file, max] of [['handoff-live.md', live, liveCap], [statusName, `${await $.session.root()}/${statusName}`, statusCap]] as const) {
      const size = bytes(await read($, file))
      if (size > max && (file === live || sections.length)) out.push(`${name} is ${size} bytes (limit ${max})`)
    }
  } catch { /* not measured */ }
  return out.join(', ')
}
function tell($: any, text: string) {
  $.ui.toast(`auto-clear: ${text}`, { timeoutMs: 15_000 })
  $.ui.log(`auto-clear: ${text}`)
}
function status($: any, text = stopped && `auto-clear STOPPED itself: ${stopped.slice(0, 120)} · /auto-clear on`) {
  if (!text && !hasShownStatus) return
  hasShownStatus = !!text
  $.ui.status(text || undefined)
}
function stop($: any, why: string) {
  stopped = why
  isOn = false
  status($)
  tell($, `STOPPED itself, no more clears in this project: ${why}. "/auto-clear on" starts it again.`)
}
/** Saves the attempt with its result. A failed one stops the mod, also after a restart. */
async function end($: any, result?: Attempt['result'], why?: string) {
  const a = cur
  if (!a) return
  cur = null
  if (result) Object.assign(a, { result, why })
  else conclude(a)
  const isFail = a.result === 'fail'
  if (isFail) stop($, a.why!) // before the write: it must hold even when that fails
  else if (a.result === 'unknown') tell($, `cleared, but not everything could be checked: ${a.why}.`)
  try {
    const rec = await save($, (await paths($)).record, a)
    if (rec.stopped && !stopped) stop($, rec.stopped.why)
  } catch (err) {
    tell($, `the result could not be saved (${String(err).slice(0, 120)}).${isFail ? ' The stop holds for this session only: type /auto-clear off to keep it off.' : ''}`)
  }
}
/** After /handoff: are the loops and agents from before the clear still there? */
async function finish($: any, a: Attempt) {
  const after = last && stopAt >= resumedAt ? last : null
  const since = stopAt
  try {
    const isWhole = (l: { full?: string }) => l.full
    let loops = after && await toLoops(after.loops, [])
    // A cut prompt needs the hook's file, which comes a moment after Stop.
    for (let i = 0; loops && !loops.every(isWhole) && i < 30; i++) {
      if (!(await hookState($, since))) {
        loops = await toLoops(after!.loops, hookLoops)
        break
      }
      await $.clock.sleep(1000)
    }
    a.loopsAfter = loops ?? undefined
    a.checks.loops = checkLoops(a.loopsBefore ?? [], loops, deleted, fired, Date.now())
    const agents: { id: string; status: string }[] = await $.agent.list()
    const killed = new Set(agents.filter(x => x.status === 'killed').map(x => x.id))
    const seen = new Set([...ended, ...(after?.tasks ?? []).map(t => t.id), ...agents.map(x => x.id).filter(id => !killed.has(id))])
    a.checks.agents = checkAgents(a.agentsBefore ?? [], seen, killed)
  } catch (err) {
    for (const k of ['loops', 'agents']) a.checks[k] ??= { result: 'unknown', why: `the check broke (${String(err).slice(0, 120)})` }
  }
  if (cur === a) await end($)
}
function reset($: any, pauseMs: number, result?: Attempt['result'], why?: string) {
  if (result) void end($, result, why)
  phase = 'idle'
  ownTurn = ''
  isOwnPrompt = false
  retryAt = Date.now() + pauseMs
  hardRetryAt = Date.now() + Math.min(pauseMs, HARD_RETRY_MS)
  status($)
  release($)
}
function fail($: any, why: string) {
  fails++
  reset($, limits.retryMs, 'postponed', why)
  if (fails >= MAX_FAILS) {
    isArmed = false
    gaveUpAt = tokens
  }
  tell($, `NOT cleared, ${why}. ${isArmed ? 'Will try again later.' : 'Giving up for now: write a handoff and /clear yourself, or type /auto-clear on.'}`)
}
/** Files of this session in the hook's index (docs/handoff/auto-handoff-v2-1220.md, "Interface for the auto-clear mod"). */
export function hookKeys(index: string, id: string): string[] {
  return [...index.matchAll(/^- session (\S+) pid \d+ savedAt \S+: auto-handoff\/([\w-]+)\.md /gm)].filter(m => m[1] === id).map(m => m[2]!)
}
/** The hook's saved state belongs to this session; `since`: and was saved after that time. */
async function hookState($: any, since = 0): Promise<string> {
  const p = await paths($)
  const id = await $.session.id()
  // The index only names the files: another session may rewrite it from an older read. After --resume two processes can have this session id.
  const keys = hookKeys(await read($, p.hook), id)
  let best: { key: string; savedAt: string; liveAt: number; loops?: typeof hookLoops } | undefined
  for (const key of keys) {
    const raw = await read($, `${p.memory}/auto-handoff/${key}.json`)
    const s = raw && JSON.parse(raw)
    if (s && s.session === id && (!best || s.savedAt > best.savedAt)) best = { key, savedAt: s.savedAt, liveAt: s.liveAt, loops: s.loops }
  }
  if (!best) return 'the auto-handoff hook has saved nothing for this session'
  const at = Date.parse(best.savedAt)
  if (!(at >= since)) return 'the auto-handoff hook has not saved this turn'
  if (since && best.liveAt !== at) return 'the auto-handoff hook could not confirm the running loops and agents'
  if (!(await read($, `${p.memory}/auto-handoff/${best.key}.md`)).includes(`\nsavedAt: ${best.savedAt}\n`)) return 'the auto-handoff file is not complete'
  hookLoops = best.loops ?? []
  return ''
}
/** Someone is here or something waits: hold, the handoff stays good. */
async function onHold($: any): Promise<string> {
  const state = (await $.session.info()).state
  if (state?.status === 'waiting') return `waiting for you (${state.waitingFor ?? 'a question'})`
  if ((await $.prompt.read()).text.trim()) return 'there is a half-typed prompt'
  return ''
}
/** Why a clear now could lose something; empty when it is safe. */
async function unsafe($: any): Promise<string> {
  if (!isOn) return 'switched off'
  if (isMainTurn) return 'a turn is running'
  if (seq !== seqAtSave) return 'something happened after the handoff was saved'
  if ((await $.session.id()) !== sessionId) return 'the session changed'
  const hold = await onHold($)
  if (hold) return hold
  if (!jobs) return 'running loops and agents are not known'
  const p = await paths($)
  const gaps = lacks(await read($, p.live), marker, jobs)
  if (isHard) {
    const text = await read($, p.live)
    if (held.some(m => !text.includes(m.text))) return 'a message that came in is not in the handoff'
  }
  if (gaps.length) return `the handoff lacks ${gaps.join(', ')}`
  if (!(await read($, p.index)).includes('handoff-live.md')) return 'MEMORY.md does not point to handoff-live.md'
  const hook = await hookState($, Math.max(askedAt, stopAt))
  if (hook) return hook
  // Again after the awaits above: a turn may have started meanwhile.
  return isMainTurn || seq !== seqAtSave ? 'a turn started' : ''
}

/** Not for loops: a new session needs their whole prompt. */
async function addLate($: any) {
  const known = asked
  const late = known && jobs ? jobs.filter(j => !known.has(j.id) && !j.what.startsWith('loop ')) : []
  if (!late.length) return
  const file = (await paths($)).live
  const text = await read($, file)
  const full = withLate(text, late)
  if (full !== text && text.includes(marker)) await $.fs.write(file, full)
}

/** Moves old blocks out of STATUS.md, which the next session reads in full. Never throws: the clear goes on without it. */
async function trimStatus($: any): Promise<string> {
  if (!sections.length) return ''
  try {
    const file = `${await $.session.root()}/${statusName}`
    if (!(await $.fs.exists(file))) return ''
    const r = await $.process.run(['node', `${$.plugin.root}/status-trim.ts`, file, String(statusCap)], { timeoutMs: 10_000 })
    // The script says everything on stdout; stderr also gets warnings of node itself.
    return (r.stdout || (r.exitCode === 0 ? '' : `${statusName} not trimmed: ${r.stderr}`)).trim().slice(0, 300)
  } catch (err) {
    return `${statusName} not trimmed: ${String(err).slice(0, 200)}`
  }
}

/** A line in the history log beside the stats (local state, outside the repo) and in the UI log. */
async function note($: any, text: string) {
  $.ui.log(`auto-clear: ${text}`)
  try {
    const f = `${(await paths($)).record.replace(/[^/]*$/, '')}handoff-history.log`
    await $.fs.write(f, `${await read($, f)}${new Date().toISOString()} ${text}\n`)
  } catch { /* the UI log has it */ }
}
async function ask($: any, isIdle = false) {
  const other = await hookState($)
  if (other) {
    retryAt = hardRetryAt = Date.now() + 60_000
    if (!hasToldOwner) tell($, `context is at ${Math.round(tokens / 1000)}k, but this session cannot be cleared safely: ${other}.`)
    hasToldOwner = true
    return
  }
  const p = await paths($)
  sessionId = await $.session.id()
  const a: Attempt = { at: new Date().toISOString(), session: sessionId, tokensBefore: tokens, checks: {}, refusals: 0, firings: 0 }
  try {
    const rec = await load($, p.record) // another session of this project may have stopped it
    if (rec.stopped) return stop($, rec.stopped.why)
    await save($, p.record, a)
  } catch (err) {
    return fail($, `the record of clears cannot be kept (${String(err).slice(0, 120)})`)
  }
  cur = a
  isIdleRun = isIdle
  deleted = new Set()
  fired = new Set()
  ended = new Set()
  const old = await read($, p.live)
  if (old) await $.fs.write(p.prev, old)
  // prev is overwritten at the next clear: an oversized handoff also gets a copy of its own
  if (bytes(old) > liveCap) await keep($, `${p.memory}/handoff-live-archive-${stamp()}.md`, old)
  const copy = await keepStatus($)
  isShortening = false
  archive = ''
  const isSame = (await $.session.id()) === sessionId
  // The user's /clear, /compact or /resume may have begun during the awaits above: the request would land in the new conversation.
  if (typed || !isSame || tokens < (isIdle ? limits.idleCtx : limits.tokens)) return void end($, 'cancelled', 'the conversation was cleared, compacted or switched')
  isHard = tokens >= limits.hard
  if (isHard && isMainTurn) return void end($, 'postponed', 'a turn started')
  marker = `auto-clear ${sessionId} ${Math.random().toString(36).slice(2, 8)}`
  askedAt = Date.now()
  phase = 'asked'
  deadline = askedAt + 60_000
  seqAtAsk = seq
  asked = jobs && new Set(jobs.map(j => j.id))
  isOwnPrompt = true
  status($, 'auto-clear: saving a handoff')
  const list = jobs === null ? '- not known: call CronList and ListAgents' : jobs.map(j => `- ${j.what}: ${j.id}`).join('\n') || '- none'
  const text = `${isIdle ? 'This session has been idle for a long time and its prompt cache is about to expire.' : 'The context is nearly full.'} Save a handoff now: this conversation will be cleared right after it, and a new one continues from the file only.
Use only Read, Write and Edit (plus CronList and ListAgents, and ToolSearch if one of them must be loaded first), no other tools and no agents.
1. Write ${p.live} (if it exists, Read it first with limit 200, then replace all of it). At most ${liveCap} bytes (a longer write may be refused); do not repeat what ${statusName} says, and put details of waiting work into ${p.memory}/lanes/<topic>.md with one pointer line here. Loops with full prompts, running ids and open questions always stay in this file. Its first line is exactly:
${marker}
Then these ${HEADINGS.length} headings, in this order, each with content or "none": ${HEADINGS.map(h => `"## ${h}"`).join(', ')}.
Loops: id, schedule, the full exact prompt, end condition. Agents: id, task, branch or files it owns, what to do with its result. Half-done: work in progress with paths, branches and shas. Dead ends: attempts that failed and causes ruled out, each with why, so nobody tries them again. Next: the next steps in order, and decisions the user made.
These still run and their ids must all be in the file:
${list}
2. In ${p.index}, keep exactly one line that points to it, near the top: "- [Live handoff](handoff-live.md) — READ FIRST (newest)". Change no other line.
${copy === null ? `3. There is no ${statusName} to update.` : copy
    ? `3. ${sections.length
      ? `Update ${statusName} in the repo root (Read it, then Edit or Write). It holds one current state block: replace that block, add no second one. ${sectionRule()} At most ${statusCap} bytes.`
      : `Update ${statusName} in the repo root briefly with Edit, never Write: correct outdated facts in place and leave every other line as it is.`} Its full old text is already kept in ${copy}.`
    : `3. Do not change ${statusName}: no copy of it could be saved.`}
No secrets in any file. Then answer with the one word READY.
${isHard
    ? 'If you asked the user something and they have not answered yet, write that question word for word under "## Open questions", with its options: it is shown again after the clear. Still answer READY.'
    : 'But if you asked the user something and they have not answered yet, do none of this and answer HOLD and the open question instead.'}`
  $.prompt.submit({ text }).catch((err: unknown) => {
    if (phase === 'asked') fail($, `the handoff request was refused (${String(err).slice(0, 120)})`)
  })
}

/** One more request for smaller files. False: no full copy of them could be saved, so nothing may be cut. */
async function shorten($: any, big: string): Promise<boolean> {
  const p = await paths($)
  firstSaved = await read($, p.live)
  const file = `${p.memory}/handoff-live-archive-${stamp()}.md`
  if (!(await keep($, file, firstSaved))) return false
  if ((await keepStatus($)) === '') return false
  archive = file
  isShortening = true
  shortWrote = undefined
  isOwnPrompt = true
  deadline = Date.now() + 60_000
  seqAtAsk = seq
  const text = `${marker}
The handoff is saved, but too big: ${big}. Shorten it once, with Read, Write and Edit only, then answer READY. The clear goes on either way, and full copies are already kept.
${p.live}: the line above stays its first line; keep every heading and every running id; copy the sections "## Loops" and "## Open questions" word for word, or the rewrite is undone; do not repeat ${statusName}; move details of waiting work to ${p.memory}/lanes/<topic>.md with one pointer line each.${big.includes(`${statusName} is `) ? `\n${statusName}: one short current block. ${sectionRule()}` : ''}`
  $.prompt.submit({ text }).catch(() => {
    if (phase === 'asked') void settle($)
  })
  return true
}
function toVerify() {
  phase = 'verify' // the hook may need a moment to save
  isOwnPrompt = false
  seqAtSave = seqAtAsk // anything since the request postpones
  isHard ||= tokens >= limits.hard
  deadline = Date.now() + (isHard ? Math.max(30_000, limits.windowMs) : 30_000)
}
function inUse($: any) {
  reset($, limits.retryMs, 'postponed', 'the session is in use')
  $.ui.toast('auto-clear: postponed, the session is in use')
}
/** Undoes a rewrite that lost the marker, a section, an id, a loop prompt or a question. Gives why that failed: the check before the clear does not compare the texts. */
async function undo($: any): Promise<string> {
  try {
    const file = (await paths($)).live
    const now = await read($, file)
    // A complete handoff that the extra turn did not write is someone else's newer one: keep it.
    const isForeign = now !== shortWrote && (shortWrote !== undefined || !now.includes(marker)) && !lacks(now, '', []).length
    if (isForeign) return ''
    const had = jobs ? lacks(firstSaved, marker, jobs) : []
    if (hasLost(firstSaved, now) || (jobs && lacks(now, marker, jobs).some(g => !had.includes(g)))) {
      // It may still be a newer one of another session, with other headings.
      const copy = `${(await paths($)).memory}/handoff-live-archive-${stamp()}.md`
      if (!(await keep($, copy, now))) return `the shortened handoff was not undone, because no copy of it could be saved. The full one: ${archive}`
      await $.fs.write(file, firstSaved)
      tell($, `the handoff had lost text, so the full one is back. The replaced version: ${copy}`)
    }
    return ''
  } catch (err) {
    return `the shortened handoff could not be checked or undone (${String(err).slice(0, 120)}). The full one: ${archive}`
  }
}
/** After the extra request, whatever became of it: go on. */
async function settle($: any) {
  if (seq !== seqAtAsk) return inUse($)
  const big = await tooBig($)
  if (phase !== 'asked') return // cancelled meanwhile
  if (big) tell($, `still too big after the second try: ${big}. Clearing anyway.`)
  toVerify()
}

async function clear($: any) {
  phase = 'clearing'
  isPending = true
  hasPassed = false
  refused = ''
  trimmed = ''
  oldSession = sessionId
  status($, 'auto-clear: clearing')
  let said = ''
  try {
    // Queued if a turn starts first; the session.load hook below then refuses it.
    said = (await $.command.run({ command: 'clear' }))?.text ?? ''
  } catch (err) {
    said = String(err).slice(0, 200)
  }
  isPending = false
  const isSame = (await $.session.id()) === oldSession
  if (isSame || !hasPassed) {
    if (phase !== 'clearing') return // cancelled, or the user's own /clear took over
    if (!isSame) return reset($, limits.retryMs, 'postponed', 'the session was switched')
    if (!refused && cur) {
      cur.checks.cleared = { result: 'fail', why: `/clear was called, but the session is the same (${said || 'no reason given'})` }
      return reset($, limits.retryMs), void end($)
    }
    reset($, limits.retryMs, 'postponed', refused)
    tell($, `not cleared now (${said || 'no reason given'}). Will try again later.${trimmed && ` ${trimmed}`}`)
    return
  }
  if (trimmed) tell($, `cleared; ${trimmed}`)
  isArmed = false
  fails = 0
  resumedAt = Date.now()
  if (cur) {
    cur.newSession = await $.session.id()
    cur.checks.cleared = { result: 'pass' }
  }
  phase = 'resuming'
  deadline = Date.now() + 60_000
  status($, 'auto-clear: continuing from the handoff')
  const p = await paths($)
  let questions = ''
  try {
    await persist($) // under the new session id first
    await persist($, oldSession)
    await addHeld($)
    if (isHard) questions = openQuestions(await read($, p.live))
  } catch (err) {
    tell($, `the files after the clear could not be written (${String(err).slice(0, 120)}). Kept messages are still sent.`)
  }
  if (questions) $.ui.log(`auto-clear: still open from before the clear:\n${questions}`)
  isOwnPrompt = true
  $.command.run({ command: 'handoff', args: `Automatic clear (${marker}). Read ${p.live} first: it is the newest handoff.${archive && ` It was shortened; the full first version: ${archive}.`} The old conversation: claude --resume ${oldSession}${questions && `\nAsk the user these open questions again at the end of your answer, word for word:\n${questions}`}` })
    .catch((err: unknown) => lost($, String(err).slice(0, 120)))
}
function lost($: any, why: string, result: 'fail' | 'unknown' = 'fail') {
  if (phase !== 'resuming') return
  reset($, limits.retryMs)
  if (cur) {
    cur.checks.handoff = { result, why }
    for (const k of ['loops', 'agents']) cur.checks[k] = { result: 'unknown', why: 'not checked without /handoff' }
    void end($)
  }
  tell($, `cleared, but /handoff did not run (${why}). Type /handoff and name handoff-live.md. Old conversation: claude --resume ${oldSession}`)
}

async function tick($: any) {
  if (isTicking || (!isOn && phase === 'idle' && !held.length)) return
  isTicking = true
  try {
    const now = Date.now()
    await unbox($)
    if (phase === 'idle') {
      // While the user's /clear, /compact or /resume runs, the figures are still those of the old conversation.
      const isOver = tokens >= limits.hard
      if (held.length) return void (now >= resendAt && !isMainTurn && release($))
      resendAt = 0
      if (!isOver && tokens < limits.tokens && lastActivity && idleDoneAt !== lastActivity && !typed && !cur && isArmed && !isMainTurn && now >= retryAt) {
        const r = idleCheck(now - lastActivity, tokens, limits.idleMin, limits.idleCtx)
        if (r === 'late' || r === 'go') {
          idleDoneAt = lastActivity
          if (r === 'late') return void note($, `idle handoff skipped: the timer fired ${Math.round((now - lastActivity) / 60_000)} min after the last activity (asleep?), the cache is cold already`)
          const hold = await onHold($)
          if (!hold) return void (await ask($, true))
        }
      }
      if (typed || cur || !isArmed || tokens < limits.tokens || isMainTurn || now < (isOver ? hardRetryAt : retryAt) || (!isOver && seq === seqAtHold) || now - lastActivity < QUIET_MS) return
      const hold = await onHold($)
      if (hold && isOver) status($, `auto-clear: over the hard limit, on hold, ${hold}`)
      if (!hold && !isMainTurn) await ask($)
    } else if (phase === 'asked') {
      if (now > deadline && !isMainTurn && !ownTurn) {
        if (isShortening) await settle($)
        else fail($, 'the handoff request did not start')
      }
    } else if (phase === 'verify') {
      await addLate($)
      if (isHard) await addHeld($)
      const why = await unsafe($)
      const hold = why && (await onHold($))
      if (phase !== 'verify') return // cancelled meanwhile
      if (isHard && !why) return void clear($)
      if (isHard && hold) {
        status($, `auto-clear: on hold, ${hold}`)
        if (now > deadline) reset($, limits.retryMs, 'postponed', hold)
      } else if (!why || hold) {
        phase = 'countdown'
        deadline = now + limits.windowMs
        if (!why) tell($, `handoff saved. Clearing in ${Math.round(limits.windowMs / 1000)} s. Esc at the prompt or /auto-clear cancel stops it.`)
      } else if (now > deadline) fail($, why)
    } else if (phase === 'countdown') {
      const hold = await onHold($)
      if (phase !== 'countdown') return // cancelled meanwhile
      if (hold) { // the full window starts again once it is gone
        deadline = now + limits.windowMs
        status($, `auto-clear: on hold, ${hold}`)
        return
      }
      if (now < deadline) return status($, `auto-clear in ${Math.ceil((deadline - now) / 1000)} s · Esc at the prompt cancels`)
      const why = await unsafe($)
      if (phase !== 'countdown') return
      if (why) fail($, why)
      else void clear($)
    } else if (phase === 'resuming' && now > deadline && !isMainTurn) lost($, 'no turn started')
  } catch (err) {
    if (phase !== 'clearing' && phase !== 'resuming') fail($, `a check failed (${String(err).slice(0, 120)})`)
  } finally {
    isTicking = false
  }
}
/** Work by others: the saved handoff is stale. */
function foreign($: any) {
  seq++
  lastActivity = Date.now()
  if (phase === 'verify' || phase === 'countdown' || (isHard && phase === 'clearing' && !hasPassed)) {
    reset($, limits.retryMs, 'postponed', 'the session is in use')
    $.ui.toast('auto-clear: postponed, the session is in use')
  }
}
function isPast() {
  return phase === 'resuming' || (phase === 'clearing' && hasPassed)
}
function cancel($: any) {
  if (phase === 'idle' || isPast()) return false
  reset($, 0, 'cancelled', 'cancelled by you')
  isArmed = isIdleRun // a cancelled idle handoff must not switch the context limit off
  tell($, 'cancelled. "/auto-clear on" starts it again.')
  return true
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (!e.isInteractive || (await $.env.get('AUTO_CLEAR')) === '0') return r
    // Optional project file: the same limits as hooks/config.ts (autoClearAt, hardLimit, statusFile); env still wins.
    try {
      const pc = JSON.parse(await read($, `${await $.session.root()}/.claude/claude-autoclear.json`))
      if (typeof pc.statusFile === 'string' && pc.statusFile) statusName = pc.statusFile
      if (pc.statusCap > 0) statusCap = pc.statusCap
      if (pc.liveCap > 0) liveCap = pc.liveCap
      if (Array.isArray(pc.statusSections)) sections = pc.statusSections.filter((s: unknown) => typeof s === 'string')
      if (pc.autoClearAt > 0) limits.tokens = pc.autoClearAt
      if (pc.hardLimit > 0) limits.hard = pc.hardLimit
    } catch { /* no file or not JSON: defaults */ }
    limits = {
      tokens: Number(await $.env.get('AUTO_CLEAR_TOKENS')) || limits.tokens,
      hard: Number(await $.env.get('AUTO_CLEAR_HARD_TOKENS')) || limits.hard,
      windowMs: Number(await $.env.get('AUTO_CLEAR_WINDOW_MS')) || limits.windowMs,
      idleMin: ((await $.env.get('AUTO_CLEAR_IDLE_MIN')) ?? '') === '' ? limits.idleMin : Math.max(0, Number(await $.env.get('AUTO_CLEAR_IDLE_MIN')) || 0), // 0 = off
      idleCtx: Number(await $.env.get('AUTO_CLEAR_IDLE_CTX')) || limits.idleCtx,
      retryMs: Number(await $.env.get('AUTO_CLEAR_RETRY_MS')) || limits.retryMs,
    }
    isOn = (await $.store.get('off')) !== true
    lastActivity ||= Date.now()
    if ((await $.env.get('AUTO_CLEAR_AGENTS')) !== '0') {
      try { await loadCost($) } catch (err) { cost = null; tell($, `subagent handoff advice is off: ${String(err).slice(0, 120)}`) }
    }
    try {
      const rec = await load($, (await paths($)).record)
      if (rec.stopped) stop($, rec.stopped.why)
    } catch (err) {
      stop($, `its record of clears cannot be read (${String(err).slice(0, 120)})`)
    }
    try { // left by a reload or a crash of this same session
      const p = `${(await paths($)).record.replace(/[^/]*$/, '')}held-${await $.session.id()}.json`
      const left = await read($, p)
      if (left && !held.length) held = JSON.parse(left) // the first tick sends them
    } catch (err) {
      tell($, `kept messages could not be read (${String(err).slice(0, 120)}): see auto-clear/held-*.json.`)
    }
    await $.command.register({ name: 'auto-clear', description: 'Automatic clear and handoff: on, off, cancel, status' })
    await $.command.register({ name: 'ac', description: 'Alias of /auto-clear: on, off, cancel, status' })
    $.clock.every(TICK_MS, () => void tick($))
    return r
  })

  on('command.run', { command: ['auto-clear', 'ac'] }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'cancel') return { text: cancel($) ? 'Cancelled.' : 'Nothing to cancel.' }
    if (arg === 'off') {
      isOn = false
      if (!isPast()) reset($, 0, 'cancelled', 'switched off')
      await $.store.set('off', true)
    } else if (arg === 'on') {
      try {
        await update($, (await paths($)).record, rec => { delete rec.stopped })
      } catch (err) {
        return { text: `auto-clear stays ${isOn ? 'on' : 'off'}: its record of clears cannot be changed (${String(err).slice(0, 120)}).` }
      }
      stopped = ''
      status($)
      await $.store.set('off', false)
      isOn = isArmed = true
      fails = retryAt = hardRetryAt = 0
      seqAtHold = -1
    }
    let record = ''
    try {
      const file = (await paths($)).record
      record = `${summary(await load($, file), cur?.at)}\nRecord: ${file}`
    } catch (err) {
      record = `The record of clears cannot be read (${String(err).slice(0, 120)}).`
    }
    return { text: `auto-clear is ${isOn ? 'on' : 'off'}${stopped && ` (STOPPED itself: ${stopped}; "/auto-clear on" starts it again)`}${isOn && !isArmed ? ' (waits until the context was below the limit)' : ''}: ${Math.round(tokens / 1000)}k of ${limits.tokens / 1000}k tokens (hard limit ${limits.hard / 1000}k), ${phase}${held.length ? `, ${held.length} kept message(s)` : ''}.\n${record}` }
  })
  on('command.run', { command: ['clear', 'compact', 'resume'] }, async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    typed = e.command
    if (!isPast()) reset($, 0, 'cancelled', `you typed /${e.command}`)
    try {
      return await next(e)
    } finally {
      typed = ''
      lastActivity = Date.now()
    }
  })
  // No turn ends after a typed /compact, so the old figure would stay and ask for a clear of the small conversation.
  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId && e.trigger !== 'precompute' && r.skip === undefined) tokens = r.tokensAfter ?? 0
    return r
  })

  on('session.load', async ($, e, next) => {
    // Only our own pending clear: not the user's /clear, /resume or rewind.
    if (isPending && typed !== 'clear' && !e.id && !e.messages?.length) { // a clear comes with messages: []
      const a = cur
      if (a && last) {
        a.loopsBefore = await toLoops(last.loops, hookLoops)
        a.agentsBefore = last.tasks.map(t => ({ id: t.id, type: t.type }))
        await save($, (await paths($)).record, a) // no record, no clear: the catch below refuses it
      }
      if (isHard) {
        await addLate($)
        await addHeld($)
      }
      refused = (a && last ? await unsafe($) : 'its record is missing') || (phase === 'clearing' ? '' : 'cancelled')
      if (refused) return { skip: `auto-clear: ${refused}` }
      hasPassed = true
      const text = () => $.session.root().then((root: string) => $.fs.read(`${root}/${statusName}`)).then(String, () => null)
      const before = await text()
      trimmed = await trimStatus($) // only here: no cancel can come any more
      a!.checks.status = checkStatus(before, await text())
    }
    return next(e)
  }).catch(($, e, next) => (isPending && typed !== 'clear' && !next.called ? { skip: `auto-clear: ${refused = 'its check failed'}` } : next(e)))

  on('session.end', ($, e, next) => {
    lost($, 'the session ended before /handoff did', 'unknown')
    tokens = 0
    jobs = null
    last = null
    hasToldOwner = false
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // The extra request is sent from a hook of this mod and comes back through here: not foreign, and never kept.
    if (isShortening && e.origin.kind === 'plugin' && e.text.startsWith(marker)) return next(e)
    const a = cur
    if (a && e.origin.kind === 'scheduled-trigger') {
      a.firings++
      void hash(e.text).then(h => fired.add(h))
    }
    if (a && e.origin.kind === 'task-notification') for (const t of [...(last?.tasks ?? []), ...(a.agentsBefore ?? [])]) if (e.text.includes(t.id)) ended.add(t.id)
    // Not while another turn runs ahead of our request: that text belongs to it.
    const canHold = isHard && (phase === 'verify' || phase === 'clearing' || (phase === 'asked' && (ownTurn || !isMainTurn)))
    if (canHold && !e.command && !e.attachments?.length) { // a command or a picture cannot be sent again unchanged
      const m: Held = { kind: e.origin.kind, text: e.text, isBoxed: e.origin.kind === 'composer' }
      held.push(m)
      try {
        await persist($)
        if (m.isBoxed) void $.clock.sleep(150).then(() => unbox($)).catch(() => {}) // at once, or the next words are typed behind it
        return { drop: 'auto-clear: kept, it goes word for word into the new conversation in a moment' }
      } catch {
        held = held.filter(x => x !== m)
        if (m.isSending) return { drop: 'auto-clear: already sent on' }
      }
    }
    foreign($)
    return next(e)
  })
  on('prompt.edit', ($, e, next) => {
    if (phase === 'countdown') deadline = Date.now() + limits.windowMs
    // Enter while a clear is pending raises no prompt.submit until after it, so the typing has to count.
    if (phase === 'clearing' && !isHard) seq++
    return next(e)
  })
  // session.stop is not raised by an Esc with no turn running, which is the normal case in the countdown.
  on('ui.key', { component: 'Prompt', key: 'escape' }, ($, e, next) => {
    if (!isMainTurn) cancel($)
    return next(e)
  })
  on('session.stop', ($, e, next) => {
    cancel($)
    return next(e)
  })
  on('turn.start', ($, e, next) => {
    if (!e.agentId) {
      isMainTurn = true
      mainTurn = e.turnId
      if (isShortening && e.text.startsWith(marker)) shortTurn = e.turnId
      if (isOwnPrompt && e.text.includes(marker)) {
        isOwnPrompt = false
        ownTurn = e.turnId
        if (isHard && phase === 'asked' && !isShortening) seqAtAsk = seq // what came before this turn is in its context; the extra request only shortens, so there it postpones
      } else foreign($)
    }
    return next(e)
  })
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    const isRefused = r.deny !== undefined || (r.isError && /hook error|hook returned/i.test(r.text ?? ''))
    if (cur && ownTurn && !e.agentId && isRefused) cur.refusals++
    const { tool, id, task_id } = e as { tool: string; id?: unknown; task_id?: unknown }
    if (cur && r.deny === undefined && !r.isError) {
      if (tool === 'CronDelete') deleted.add(String(id))
      if (tool === 'TaskStop') ended.add(String(task_id))
    }
    const path = String((e as { file_path?: unknown }).file_path ?? '')
    if (shortTurn && mainTurn === shortTurn && !e.agentId && (tool === 'Write' || tool === 'Edit') && path.endsWith('handoff-live.md') && r.deny === undefined && !r.isError)
      shortWrote = await read($, path).catch(() => undefined)
    if (e.agentId && r.deny === undefined && !r.isError) {
      const text = await advise($, e.agentId).catch(() => '') // advice only: never fails the call
      if (text) return { ...r, context: [...(r.context ?? []), text] }
    }
    return r
  })
  on('classic.Stop', ($, e, next) => {
    if (!e.agent_id) {
      stopAt = Date.now()
      const crons = e.session_crons
      const tasks = e.background_tasks
      jobs = crons && tasks
        ? [...crons.map(c => ({ id: c.id, what: `loop "${c.schedule}"`, prompt: c.prompt })), ...tasks.map(t => ({ id: t.id, what: `${t.type} "${t.description}"` }))]
        : null
      last = crons && tasks ? { loops: crons, tasks } : null
    }
    return next(e)
  })
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) {
      ended.add(e.agentId)
      return r
    }
    isMainTurn = false
    lastActivity = Date.now()
    if (shortTurn && e.turnId === shortTurn) { // before all else: Esc or a message ends the attempt, but the file stays
      shortTurn = ''
      const why = await undo($)
      if (why && phase === 'asked' && e.reason !== 'aborted') fail($, why)
      else if (why) tell($, why)
    }
    if (phase === 'resuming') deadline = lastActivity + 60_000 // /handoff may have waited for this turn
    const used = (await $.session.usage()).context?.tokens // left out until a response reported it: unknown is not "below the limit"
    tokens = used ?? tokens
    if (gaveUpAt && gaveUpAt < limits.hard && tokens >= limits.hard) { // gave up below the hard limit: try again above it
      isArmed = true
      fails = gaveUpAt = 0
    }
    if (used !== undefined && used < limits.tokens) {
      isArmed = true
      fails = 0
    }
    if (e.turnId !== ownTurn) return r
    ownTurn = ''
    if (phase === 'resuming') {
      if (e.reason !== 'answer') lost($, `the turn ended with ${e.reason}`, e.reason === 'aborted' ? 'unknown' : 'fail')
      else {
        reset($, 0)
        if (cur) {
          cur.checks.handoff = { result: 'pass' }
          cur.tokensAfter = used
          void finish($, cur)
        }
      }
    } else if (phase === 'asked') {
      if (e.reason === 'aborted') cancel($)
      else if (isShortening) await settle($)
      else if (e.reason !== 'answer') fail($, `the handoff turn ended with ${e.reason}`)
      else if (isHard && !/\bREADY\b/.test(e.answer)) fail($, 'the handoff turn did not answer READY')
      else if (!isHard && /\bHOLD\b/.test(e.answer)) {
        reset($, limits.retryMs, 'postponed', 'a question to the user is open')
        seqAtHold = seq
        tell($, 'not cleared: a question to you is still open. Answer it first.')
      } else if (seq !== seqAtAsk) inUse($) // a message came into the handoff turn: it may not be in the file
      else {
        const big = await tooBig($)
        if (phase !== 'asked' || (big && (await shorten($, big)))) return r
        if (big) tell($, `too big: ${big}. No full copy could be saved, so it is not shortened.`)
        toVerify()
      }
    }
    return r
  })
}
