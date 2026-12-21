import { expect, mock, test } from 'claude-code/testing'
import { checkAgents, checkLoops, checkStatus, conclude, load, save, toLoops } from '../hooks/record'
import type { Attempt, Loop } from '../hooks/record'

const none = new Set<string>()
const loop = (id: string, prompt: string, over: Partial<Loop> = {}): Loop => ({ id, schedule: '7 * * * *', recurring: true, hash: prompt, full: prompt, ...over })
const said = (before: Loop[], after: Loop[] | null, deleted = none, fired = none) => {
  const c = checkLoops(before, after, deleted, fired, 1000)
  return `${c.result} ${c.why ?? ''}`.trim()
}
const attempt = (checks: Attempt['checks'] = {}): Attempt => ({ at: '2026-01-02T03:04:05.678Z', session: 's1', tokensBefore: 5, checks, refusals: 0, firings: 0 })

test('loops: same, made again, lost, duplicated, changed, deleted, unknown', () => {
  const a = loop('a', 'A')
  expect(said([], [])).toBe('pass')
  expect(said([a], [a])).toBe('pass')
  expect(said([a], [loop('z', 'A')])).toBe('pass') // made again by the skill
  expect(said([a], [a, loop('n', 'N', { schedule: '1 1 * * *' })])).toBe('pass') // a new loop
  expect(said([a], [])).toBe('fail loop a is lost')
  expect(said([a], [a, loop('z', 'A')])).toBe('fail loop a exists 2 times, before 1')
  expect(said([a], [loop('a', 'B')])).toBe('fail the prompt of loop a changed')
  expect(said([a], [loop('z', 'B')])).toBe('fail the prompt of loop a changed')
  expect(said([a], [loop('a', 'A', { schedule: '* * * * *' })])).toContain('fail loop a has another schedule')
  expect(said([a], [], new Set(['a']))).toBe('pass')
  expect(said([a, loop('b', 'A')], [a], new Set(['b']))).toBe('pass')
  expect(said([a], [loop('z', 'B')], new Set(['a']))).toContain('unknown')
  expect(said([a], null)).toContain('unknown')
})
test('one-shot loops and cut prompts', () => {
  const once = loop('o', 'O', { recurring: false, next: 900 })
  expect(said([once], [], none, new Set(['O']))).toBe('pass')
  expect(said([once], [])).toContain('unknown')
  expect(said([{ ...once, next: 2000 }], [])).toBe('fail one-shot loop o is lost')
  expect(said([loop('a', 'A', { full: 'x' })], [loop('a', 'A', { full: 'y' })])).toBe('fail the prompt of loop a changed')
  expect(said([loop('a', 'A', { full: 'x' })], [loop('a', 'A', { full: undefined })])).toContain('unknown')
})
test('a cut prompt gets its whole text from the hook, and no prompt text is kept', async () => {
  const raw = [{ id: 'a', schedule: '* * * * *', recurring: true, prompt: 'secret... [+9 chars]' }]
  const [cut] = await toLoops(raw, [])
  const [whole] = await toLoops(raw, [{ id: 'a', prompt: 'secret and all' }])
  expect(cut!.full).toBe(undefined)
  expect(whole!.hash).toBe(cut!.hash)
  expect(whole!.full!.length).toBe(16)
  expect(JSON.stringify([cut, whole])).not.toContain('secret')
})
test('agents and STATUS.md', () => {
  const t = [{ id: 'x', type: 'subagent' }]
  expect(checkAgents(t, new Set(['x']), none).result).toBe('pass')
  expect(checkAgents(t, none, none).result).toBe('unknown')
  expect(checkAgents(t, none, new Set(['x'])).result).toBe('fail')
  const s = (standing: string, ...blocks: string[]) => `# S\n\n## Standing\n${standing}\n\n## Now\n${blocks.map(b => `### ${b}\ntext\n\n`).join('')}## After v1\nx\n`
  expect(checkStatus(null, null).result).toBe('n/a')
  expect(checkStatus(s('a', '2', '1'), s('a', '2', '1')).result).toBe('pass')
  expect(checkStatus(s('a', '2', '1'), s('a', '2')).result).toBe('pass')
  expect(checkStatus(s('a', '2', '1'), s('a', '1')).result).toBe('fail')
  expect(checkStatus(s('a', '2', '1'), s('b', '2')).result).toBe('fail')
  expect(checkStatus(s('a', '2'), null).result).toBe('fail')
})
test('an unknown never counts as a pass', () => {
  const result = (checks: Attempt['checks']) => { const a = attempt(checks); conclude(a); return a.result }
  const [p, u, f] = [{ result: 'pass' }, { result: 'unknown', why: 'w' }, { result: 'fail', why: 'w' }] as const
  expect(result({ a: p, b: { result: 'n/a' } })).toBe('pass')
  expect(result({ a: p, b: u })).toBe('unknown')
  expect(result({ a: u, b: f })).toBe('fail')
  expect(result({})).toBe('unknown')
})

const FILE = '/p/auto-clear/attempts.json'
/** The mod's world in memory; `files` outlives a restart. */
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
function world(on: any, files: Map<string, string>, isBroken = false) {
  mock.clock(on)
  mock.store(on)
  mock.env(on, {})
  const said: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  const value = (v?: unknown) => ({ value: v })
  on('session.info', () => value({ transcriptPath: '\\p\\s1.jsonl' }))
  on('command.register', () => value())
  on('ui.toast', (_: any, e: any) => { said.push(JSON.stringify(e)); return value() })
  on('ui.log', () => value())
  on('ui.status', () => value())
  on('fs.exists', (_: any, e: any) => { if (isBroken) throw new Error('EACCES'); return value(files.has(norm(e.path))) })
  on('fs.read', (_: any, e: any) => value(files.get(norm(e.path))))
  on('fs.write', (_: any, e: any) => { files.set(norm(e.path), e.text); return value() })
  on('fs.rename', (_: any, e: any) => { files.set(norm(e.to), files.get(norm(e.from))!); files.delete(norm(e.from)); return value() })
  return said
}
const disk = (files: Map<string, string>) => ({ fs: {
  exists: async (f: string) => files.has(f), read: async (f: string) => files.get(f), write: async (f: string, t: string) => { files.set(f, t) },
  rename: async (a: string, b: string) => { files.set(b, files.get(a)!); files.delete(a) },
} })
const start = ($: any) => $.session.start({ isInteractive: true, source: 'startup', cwd: '/p' })
const run = async ($: any, args: string) => String((await $.command.run({ command: 'auto-clear', args, origin: { kind: 'user' } })).text)

const failed = new Map<string, string>()
test('a failed attempt stops the mod in the record file', async () => {
  const a = attempt({ loops: { result: 'fail', why: 'loop a is lost' } })
  conclude(a)
  await save(disk(failed), FILE, a)
  expect((await load(disk(failed), FILE)).stopped!.why).toBe('loops: loop a is lost')
  await save(disk(failed), FILE, { ...attempt(), at: 'later', result: 'pass' })
  expect((await load(disk(failed), FILE)).stopped!.why).toBe('loops: loop a is lost')
})
test('the self-stop holds after a restart, until /auto-clear on', async ($, on) => {
  const toasts = world(on, failed)
  await start($)
  const text = await run($, 'status')
  expect(text).toContain('auto-clear is off (STOPPED itself: loops: loop a is lost')
  expect(text).toContain('Attempts 2: 1 passed, 1 failed, 0 unknown')
  expect(toasts.join()).toContain('loop a is lost')
  expect(await run($, 'on')).toContain('auto-clear is on')
  expect(JSON.parse(failed.get(FILE)!).stopped).toBe(undefined)
})
test('a damaged record stops the mod, is kept, and does not break the start', async ($, on) => {
  const files = new Map([[FILE, '{"stopped":{"why"']])
  world(on, files)
  await start($)
  expect(await run($, 'status')).toContain('off (STOPPED itself: its record file was damaged')
  expect([...files.keys()].some(k => k.includes('.bad-'))).toBe(true)
  expect(JSON.parse(files.get(FILE)!).stopped.why).toContain('damaged') // also for the next start
})
test('an unreadable record stops the mod', async ($, on) => {
  world(on, new Map(), true)
  await start($)
  expect(await run($, 'status')).toContain('auto-clear is off')
})
