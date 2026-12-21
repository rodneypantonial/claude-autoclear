import { expect, mock, test } from 'claude-code/testing'
import { buildStats, decide, isStale, message, parseAgent, type Config, type Stats } from '../hooks/handoff-cost'

const cfg: Config = { min: 120_000, max: 220_000, handoffTokens: 5000, pRead: 0.1, pWrite: 2, pOut: 5, lostDetail: 50_000, defaultK: 20, defaultStart: 30_000, minSamples: 5, bucket: 20_000, staleDays: 7, remindEvery: 10 }
// 6 lean agents starting at 30k; at 120k+ they made 50 turns in total, at 200k+ 40.
const stats: Stats = {
  generatedAt: '2026-12-21T00:00:00Z', files: 6, bucket: 20_000, all: { n: 6, start: 30_000, k: {} },
  types: { lean: { n: 6, start: 30_000, k: { 120000: [6, 40, 50, 60], 200000: [6, 30, 40, 50] } } },
}

test('below MIN never advises, even with a huge K', () => {
  expect(decide(119_999, 'lean', 0, { ...stats, types: { lean: { ...stats.types.lean!, k: { 100000: [9, 900, 900, 900] } } } }, cfg).level).toBe('none')
})

test('at MAX it always stops, even with K = 0', () => {
  const d = decide(220_000, 'lean', 500, stats, cfg)
  expect(d.level).toBe('stop')
  expect(message(d, 'h.md')).toContain('STOP NOW')
})

test('high K at 130k advises; the message gives the numbers', () => {
  const d = decide(130_000, 'lean', 10, stats, cfg) // K 40, R 35k: keep 40*0.1*95k = 380k > restart 70k+25k+50k = 145k
  expect([d.level, d.K, d.R, d.keep, d.restart, d.from]).toEqual(['advise', 40, 35_000, 380_000, 145_000, 'type'])
  const m = message(d, 'h.md')
  for (const s of ['C=130k', 'R=35k', 'K=40', 'keep=380k', 'restart=145k', 'clean point', 'h.md']) expect(m).toContain(s)
})

test('low K at 200k finishes the task', () => {
  const d = decide(205_000, 'lean', 37, stats, cfg) // K 3: keep 3*0.1*170k = 51k < 145k
  expect([d.level, d.K]).toEqual(['none', 3])
  expect(decide(205_000, 'lean', 90, stats, cfg).K).toBe(0) // floor 0
})

test('missing stats fall back: all types, then the defaults', () => {
  const all = { ...stats, types: { lean: { n: 2, start: 1, k: {} } }, all: { n: 9, start: 10_000, k: { 120000: [9, 1, 2, 3] as [number, number, number, number] } } }
  expect([decide(130_000, 'lean', 0, all, cfg).from, decide(130_000, 'lean', 0, all, cfg).R, decide(130_000, 'lean', 0, all, cfg).K]).toEqual(['all', 15_000, 2])
  const d = decide(130_000, 'x', 0, null, cfg)
  expect([d.from, d.R, d.K, d.level]).toEqual(['default', 35_000, 20, 'advise']) // 20*0.1*95k = 190k > 145k
})

test('the parser counts unique tool calls and wake-ups, context once per response, type from meta', () => {
  const a = (id: string, c: number, tools: string[]) => JSON.stringify({ type: 'assistant', message: { id, content: tools.map(t => ({ type: 'tool_use', id: t })), usage: { input_tokens: 1, cache_read_input_tokens: c, cache_creation_input_tokens: 2 } } })
  const u = (content: unknown) => JSON.stringify({ type: 'user', message: { content } })
  const text = [u('task'), a('m1', 100, ['t1']), a('m1', 100, ['t2']), u([{ type: 'tool_result' }]), a('m2', 300, []), u('<task-notification>'), a('m3', 200, ['t3']), '{cut'].join('\n')
  expect(parseAgent(text, '{"agentType":"lean"}')).toEqual({ type: 'lean', start: 103, peak: 303, turns: 4 })
  expect(parseAgent(u('task'), '')).toBe(null) // never answered: no sample
  const s = buildStats([{ type: 'a', start: 10, peak: 45_000, turns: 9 }, { type: 'a', start: 30, peak: 5000, turns: 1 }, { type: 'b', start: 20, peak: 25_000, turns: 4 }], 20_000, new Date(0))
  expect(s.types.a).toEqual({ n: 2, start: 30, k: { 0: [2, 1, 9, 9], 20000: [1, 9, 9, 9], 40000: [1, 9, 9, 9] } })
  expect([s.all.n, s.all.k[20000]]).toEqual([3, [2, 4, 9, 9]])
})

test('stats are stale when missing, unreadable, from the future, or staleDays old', () => {
  const now = Date.parse('2026-12-21T00:00:00Z'), day = 86_400_000
  expect(isStale(null, now, 7)).toBe(true)
  expect(isStale({ generatedAt: 'x' }, now, 7)).toBe(true)
  expect(isStale({ generatedAt: new Date(now + day).toISOString() }, now, 7)).toBe(true)
  expect(isStale({ generatedAt: new Date(now - 6 * day).toISOString() }, now, 7)).toBe(false)
  expect(isStale({ generatedAt: new Date(now - 7 * day).toISOString() }, now, 7)).toBe(true)
})

test('hook: a subagent call past the break-even gets the advice once, then every remindEvery calls; stale stats start the stats run', { timeoutMs: 20_000 }, async ($: any, on: any) => {
  mock.store(on)
  mock.env(on, {})
  mock.clock(on)
  const value = (v?: unknown) => ({ value: v })
  const files = new Map<string, string>([
    ['/p/auto-clear/handoff-stats.json', JSON.stringify({ ...stats, generatedAt: '2000-01-01T00:00:00Z' })],
  ])
  const norm = (p: string) => (p.endsWith('handoff-cost.json') ? '/root/handoff-cost.json' : p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')) // the test's plugin root is its own
  files.set('/root/handoff-cost.json', JSON.stringify(cfg))
  const spawned: string[][] = []
  let tokens = 130_000
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.info', () => value({ transcriptPath: '/p/s1.jsonl' }))
  on('session.id', () => value('s1'))
  for (const n of ['command.register', 'ui.toast', 'ui.log', 'ui.status']) on(n, () => value())
  on('fs.exists', (_: any, e: any) => value(files.has(norm(e.path))))
  on('fs.read', (_: any, e: any) => value(files.get(norm(e.path))))
  on('process.spawn', async function* (_: any, e: any) { spawned.push(e.argv); return value({ code: 0 }) })
  on('agent.list', () => value([{ id: 'ag1', type: 'lean', tokenCount: tokens, status: 'running' }]))
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))

  await $.session.start({ isInteractive: true, source: 'startup', cwd: '/p' })
  expect(spawned.length).toBe(1)
  expect(spawned[0]![1]!.replace(/\\/g, '/').endsWith('/handoff-stats.ts')).toBe(true)
  expect(spawned[0]!.slice(2)).toEqual(['--project', '/p'])
  const call = () => $.tool.call({ tool: 'Read', input: { file_path: 'x' }, agentId: 'ag1' })
  const said: (string | undefined)[] = []
  for (let i = 0; i < 12; i++) said.push((await call()).context?.[0])
  expect(said[0]).toContain('cheaper than going on')
  expect(said.filter(Boolean).length).toBe(2) // call 1 and call 11
  expect((await $.tool.call({ tool: 'Read', input: { file_path: 'x' } })).context).toBe(undefined) // the main loop: never
  tokens = 225_000
  expect((await call()).context?.[0]).toContain('STOP NOW')
})
