// What each clear did, checked: one attempts.json per project, with the self-stop in it. Design: docs/handoff/auto-clear-mod-1220.md, State 12.
export type Result = 'pass' | 'fail' | 'unknown' | 'n/a'
export type Check = { result: Result; why?: string }
export type Raw = { id: string; schedule: string; recurring: boolean; prompt: string; next_fire_at?: number | string }
/** `hash`: of the prompt as Stop shows it, cut at 1000 characters; `full`: of the whole prompt, left out when not known. */
export type Loop = { id: string; schedule: string; recurring: boolean; hash: string; full?: string; next?: number }
export type Task = { id: string; type: string }
export type Attempt = {
  at: string; session: string; tokensBefore: number; newSession?: string; tokensAfter?: number
  result?: 'pass' | 'fail' | 'unknown' | 'cancelled' | 'postponed'; why?: string // no result: never finished
  checks: Record<string, Check>
  loopsBefore?: Loop[]; loopsAfter?: Loop[]; agentsBefore?: Task[]
  refusals: number; firings: number
}
export type Rec = { stopped?: { at: string; why: string }; attempts: Attempt[] }

const pass: Check = { result: 'pass' }
const fail = (why: string): Check => ({ result: 'fail', why })
const unknown = (why: string): Check => ({ result: 'unknown', why })

export async function hash(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return [...bytes.slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('')
}
const isCut = (prompt: string) => /\[\+\d+ chars\]$/.test(prompt)
/** `known`: whole prompts by loop id, from the auto-handoff hook. */
export function toLoops(raw: readonly Raw[], known: readonly { id: string; prompt: string }[]): Promise<Loop[]> {
  return Promise.all(raw.map(async r => {
    const whole = isCut(r.prompt) ? known.find(k => k.id === r.id)?.prompt : r.prompt
    const next = typeof r.next_fire_at === 'string' ? Date.parse(r.next_fire_at) : r.next_fire_at
    return {
      id: r.id, schedule: r.schedule, recurring: r.recurring !== false, hash: await hash(r.prompt),
      ...(whole !== undefined && !isCut(whole) ? { full: await hash(whole) } : {}), ...(next ? { next } : {}),
    }
  }))
}

/** By prompt, not by id: the skill may make a loop again. `deleted`: ids of CronDelete calls; `fired`: hashes of prompts seen firing. */
export function checkLoops(before: readonly Loop[], after: readonly Loop[] | null, deleted: ReadonlySet<string>, fired: ReadonlySet<string>, now: number): Check {
  if (!after) return unknown('the loops after the clear were not reported')
  const open: string[] = []
  // Same schedule and a prompt that was not there before: the loop in another form, or a new one. Only a missing loop proves the first.
  const fresh = after.filter(a => !before.some(b => b.hash === a.hash))
  for (const h of new Set(before.map(b => b.hash))) {
    const old = before.filter(b => b.hash === h)
    const now_ = after.filter(a => a.hash === h)
    const name = old[0]!.id
    if (now_.length > old.length) return fail(`loop ${name} exists ${now_.length} times, before ${old.length}`)
    const gone = old.length - now_.length - old.filter(b => deleted.has(b.id)).length
    if (gone > 0) {
      const changed = fresh.find(a => old.some(b => a.id === b.id || a.schedule === b.schedule))
      if (changed) return fail(`the prompt of loop ${name} changed`)
      if (old.some(b => b.recurring)) return fail(`loop ${name} is lost`)
      if (fired.has(h) || old.some(b => b.full && fired.has(b.full))) continue // a one-shot that ran
      if (!old.some(b => b.next && b.next <= now)) return fail(`one-shot loop ${name} is lost`)
      open.push(`one-shot loop ${name} was due, but was not seen firing`)
    }
    const moved = now_.find(a => old.some(b => b.recurring) && !old.some(b => b.schedule === a.schedule && b.recurring === a.recurring))
    if (moved) return fail(`loop ${name} has another schedule: "${moved.schedule}"`)
    if (now_.some(a => a.full && !old.some(b => !b.full || b.full === a.full))) return fail(`the prompt of loop ${name} changed`)
    if (now_.length && [...now_, ...old].some(l => !l.full)) open.push(`loop ${name}: the whole prompt could not be compared`)
  }
  const odd = fresh.find(a => before.some(b => b.schedule === a.schedule))
  if (odd) open.push(`new loop ${odd.id} has the schedule of an earlier one and another prompt`)
  return open.length ? unknown(open.join('; ')) : pass
}

/** `seen`: ids that are still listed, finished, or were stopped on purpose. */
export function checkAgents(before: readonly Task[], seen: ReadonlySet<string>, killed: ReadonlySet<string>): Check {
  const lost = before.filter(t => !seen.has(t.id))
  const dead = lost.filter(t => killed.has(t.id))
  if (dead.length) return fail(`${dead.map(t => `${t.type} ${t.id}`).join(', ')} was killed`)
  return lost.length ? unknown(`no sign of ${lost.map(t => `${t.type} ${t.id}`).join(', ')}`) : pass
}

/** STATUS.md around the trim; null: no file. */
export function checkStatus(before: string | null, after: string | null): Check {
  if (before === null) return { result: 'n/a' }
  if (after === before) return pass
  if (after === null) return fail('STATUS.md is gone')
  const parts = (text: string) => {
    const section = (name: string) => text.split(/^(?=## )/m).find(s => s.split('\n')[0]!.trim() === name)
    return { standing: section('## Standing')?.trim(), newest: section('## Now')?.split(/^(?=### )/m)[1]?.trim() }
  }
  const [a, b] = [parts(before), parts(after)]
  if (!a.standing || a.standing !== b.standing) return fail('"## Standing" of STATUS.md changed')
  return a.newest && a.newest === b.newest ? pass : fail('the newest block of STATUS.md is gone')
}

/** Any fail fails the attempt; an unknown never passes. */
export function conclude(a: Attempt): void {
  const all = Object.entries(a.checks)
  const bad = all.filter(([, c]) => c.result === 'fail')
  const open = all.filter(([, c]) => c.result === 'unknown')
  a.result = bad.length ? 'fail' : open.length || !all.length ? 'unknown' : 'pass'
  a.why = (bad.length ? bad : open).map(([name, c]) => `${name}: ${c.why}`).join('; ') || undefined
}

export function summary(rec: Rec, current?: string): string {
  const n = (r: string) => rec.attempts.filter(a => (a.result ?? (a.at === current ? 'running' : 'unknown')) === r).length
  const sum = (k: 'refusals' | 'firings') => rec.attempts.reduce((s, a) => s + a[k], 0)
  const last = rec.attempts.findLast(a => a.result === 'fail')
  const open = rec.attempts.findLast(a => a.at !== current && (!a.result || a.result === 'unknown'))
  return [
    `Attempts ${rec.attempts.length}: ${n('pass')} passed, ${n('fail')} failed, ${n('unknown')} unknown, ${n('cancelled')} cancelled, ${n('postponed')} postponed${n('running') ? ', 1 running' : ''}.`,
    `Refused tool calls in its turns ${sum('refusals')}, loop firings around a clear ${sum('firings')}.`,
    `Last failure: ${last ? `${last.at} ${last.why}` : 'none'}.`,
    ...(open ? [`Last unknown: ${open.at} ${open.why ?? 'not finished'}.`] : []),
  ].join('\n')
}

function parse(text: string): Rec {
  const r = JSON.parse(text)
  const isOk = r && Array.isArray(r.attempts) && (r.stopped === undefined || typeof r.stopped?.why === 'string')
    && r.attempts.every((a: any) => a && typeof a.at === 'string' && typeof a.checks === 'object' && Number.isFinite(a.refusals) && Number.isFinite(a.firings))
  if (!isOk) throw new Error('not a record')
  return r
}
async function store($: any, file: string, rec: Rec) {
  await $.fs.write(`${file}.tmp`, JSON.stringify(rec, null, 1))
  await $.fs.rename(`${file}.tmp`, file)
}
/** A record that does not parse may have held a self-stop, so it becomes one; the old file is kept beside it. Rejects when the file cannot be read or written. */
export async function load($: any, file: string): Promise<Rec> {
  if (!(await $.fs.exists(file))) return { attempts: [] }
  const text = String(await $.fs.read(file))
  try {
    return parse(text)
  } catch {
    const at = new Date().toISOString()
    const bad = `${file}.bad-${at.replace(/[:.]/g, '')}`
    await $.fs.write(bad, text)
    const rec: Rec = { stopped: { at, why: `its record file was damaged, kept as ${bad.replace(/.*\//, '')}` }, attempts: [] }
    await store($, file, rec)
    return rec
  }
}
let tail: Promise<unknown> = Promise.resolve()
/** Reads, changes and writes the record, one change after another. shortcut: not locked against another session of this project, whose write in the same few ms would be lost. */
export function update($: any, file: string, change: (rec: Rec) => void): Promise<Rec> {
  const run = tail.then(async () => {
    const rec = await load($, file)
    change(rec)
    await store($, file, rec)
    return rec
  })
  tail = run.catch(() => {})
  return run
}
/** Puts the attempt in; a failed one stops the mod in this project until "/auto-clear on". */
export function save($: any, file: string, a: Attempt): Promise<Rec> {
  return update($, file, rec => {
    const i = rec.attempts.findIndex(x => x.at === a.at && x.session === a.session)
    if (i < 0) rec.attempts.push(a)
    else rec.attempts[i] = a
    if (a.result === 'fail') rec.stopped = { at: new Date().toISOString(), why: a.why ?? 'a check failed' }
  })
}
