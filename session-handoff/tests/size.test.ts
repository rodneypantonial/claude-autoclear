import { expect, mock, test } from 'claude-code/testing'
import { hasLost } from '../hooks/auto-clear'

async function play($: any, on: any, o: { env?: Record<string, string>; tokens?: number; noDisk?: boolean; during?: (x: any) => Promise<unknown>; after?: (x: any) => Promise<unknown>; questions?: string; left?: string; reason?: string; status?: string; config?: object; loops?: string; noWrite?: RegExp; refuse?: boolean }) {
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, o.env ?? {})
  const files = new Map([['/p/memory/MEMORY.md', '- [Live](handoff-live.md)\n']])
  if (o.status !== undefined) files.set('/r/STATUS.md', o.status)
  if (o.config) files.set('/r/.claude/claude-autoclear.json', JSON.stringify(o.config))
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  const value = (v?: unknown) => ({ value: v })
  const saved = () => {
    const at = new Date().toISOString()
    files.set('/p/memory/auto-handoff.md', `- session s1 pid 1 savedAt ${at}: auto-handoff/1-1.md (0 loops)\n`)
    files.set('/p/memory/auto-handoff/1-1.json', JSON.stringify({ session: 's1', savedAt: at, liveAt: Date.parse(at), loops: [] }))
    files.set('/p/memory/auto-handoff/1-1.md', `x\nsavedAt: ${at}\n`)
  }
  const sent: any[] = []
  const entered: string[] = []
  const x: any = { $, ran: [], sent, entered, files, said: [], handoff: '', args: '', draft: '', clears: 0, say: (text: string, kind = 'composer', more = {}) => $.prompt.submit({ text, origin: { kind }, wait: false, ...more }) }
  let id = 's1'
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.info', () => value({ transcriptPath: '/p/s1.jsonl' }))
  on('session.id', () => value(id))
  on('session.root', () => value('/r'))
  on('session.usage', () => value({ context: { tokens: o.tokens ?? 190_000 } }))
  on('session.load', () => ({ skip: 'bottom' }))
  on('classic.Stop', () => ({}))
  on('session.stop', () => ({ isTurnRunning: true }))
  on('prompt.read', () => value({ text: x.draft }))
  on('prompt.fill', (_: any, e: any) => { x.draft = e.text; return { isFilled: true, text: e.text, cursor: 0 } })
  on('prompt.submit', (_: any, e: any) => { (e.origin?.kind === 'plugin' || !e.origin ? sent : entered).push(e.origin?.kind === 'plugin' || !e.origin ? e : e.text); if (o.refuse && sent.length === 2) throw new Error('no'); return { text: e.text } })
  on('process.run', (_: any, e: any) => { x.ran.push(e); return value({ exitCode: 0, stdout: '', stderr: '' }) })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: 'ok', text: 'ok' }))
  for (const n of ['command.register', 'ui.toast', 'ui.log', 'ui.status']) on(n, (_: any, e: any) => { if (n === 'ui.toast') x.said.push(JSON.stringify(e)); return value() })
  on('fs.exists', (_: any, e: any) => value(files.has(norm(e.path))))
  on('fs.read', (_: any, e: any) => value(files.get(norm(e.path))))
  on('fs.write', (_: any, e: any) => { if (o.noDisk && e.path.includes('held-')) throw new Error('disk'); if (o.noWrite?.test(e.path)) throw new Error('full'); files.set(norm(e.path), e.text); return value() })
  on('fs.rename', (_: any, e: any) => { files.set(norm(e.to), files.get(norm(e.from))!); files.delete(norm(e.from)); return value() })
  on('command.run', { command: 'handoff' }, (_: any, e: any) => { x.args = e.args; return { text: '' } })
  on('command.run', { command: 'clear' }, async () => {
    const r = await $.session.load({ messages: [] })
    if (r.skip !== 'bottom') return { text: r.skip }
    x.handoff = files.get('/p/memory/handoff-live.md')!
    x.clears++
    id = 's2'
    return { text: '' }
  })
  saved()
  if (o.left) files.set('/p/auto-clear/held-s1.json', o.left)
  await $.session.start({ isInteractive: true, source: 'startup', cwd: '/p' })
  await $.classic.Stop({ stop_hook_active: false, session_crons: [], background_tasks: [] })
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'x' })
  x.wait = async (ms: number) => { // the mod reads Date.now() itself
    for (const end = Date.now() + ms; Date.now() < end;);
    await clock.advance(1000)
  }
  await x.wait(5100)
  if (o.left) return x
  const ask = sent[0].text
  await $.turn.start({ turnId: 't2', text: ask })
  await o.during?.(x)
  files.set('/p/memory/handoff-live.md', `${/auto-clear s1 \w+/.exec(ask)![0]}\n\n## Loops\n${o.loops ?? 'none'}\n\n## Agents\nnone\n\n## Open questions\n${o.questions ?? 'none'}\n\n## Half-done\nnone\n\n## Dead ends\nnone\n\n## Next\nwait\n${(o as any).pad ?? ''}`)
  await $.classic.Stop({ stop_hook_active: false, session_crons: [], background_tasks: [] })
  saved()
  await $.turn.complete({ turnId: 't2', reason: o.reason ?? 'answer', answer: 'READY' })
  await o.after?.(x)
  await clock.advance(3000)
  if (x.clears) {
    await $.turn.start({ turnId: 't3', text: x.args })
    await $.turn.complete({ turnId: 't3', reason: 'answer', answer: 'ok' })
    await clock.advance(1000)
  }
  return x
}
const slow = { timeoutMs: 20_000 }

const big = (head: string) => `${head}\n${'y'.repeat(20_000)}\n`
const status = big('# S\n\n## Standing\n- a\n\n## Now\n### 2026-01-01 00:00 UTC, t')
const config = { statusSections: ['Standing', 'Now', 'Later'] }
/** A first handoff (and STATUS.md) as given; `second` plays the turn of the extra request. */
async function sized($: any, on: any, pad: string, old: string | null, second: (x: any) => unknown = () => {}, tokens = 150_000, more: object = {}) {
  return play($, on, {
    tokens,
    env: { AUTO_CLEAR_WINDOW_MS: '1000' }, // under the hard limit: the real 60 s window would outlast the tests
    status: old ?? undefined,
    during: async x => { x.files.set('/p/memory/handoff-live.md', 'previous') },
    after: async x => {
      await x.wait(0)
      if (x.sent.length < 2) return
      x.first = x.files.get('/p/memory/handoff-live.md')
      if ((more as any).noTurn) return
      await (more as any).between?.(x)
      await x.$.turn.start({ turnId: 't2b', text: x.sent[1].text })
      await second(x)
      await x.$.classic.Stop({ stop_hook_active: false, session_crons: [], background_tasks: (more as any).tasks ?? [] })
      const at = new Date().toISOString()
      x.files.set('/p/memory/auto-handoff.md', `- session s1 pid 1 savedAt ${at}: auto-handoff/1-1.md (0 loops)\n`)
      x.files.set('/p/memory/auto-handoff/1-1.json', JSON.stringify({ session: 's1', savedAt: at, liveAt: Date.parse(at), loops: [] }))
      x.files.set('/p/memory/auto-handoff/1-1.md', `x\nsavedAt: ${at}\n`)
      await x.$.turn.complete({ turnId: 't2b', reason: (more as any).ends ?? 'answer', answer: 'done' })
      await x.wait(61_000 - 55_000)
    },
    pad,
    ...more,
  } as any)
}
const copies = (x: any, part: string) => [...x.files].filter(([k]: any) => k.includes(part)).map(([, v]: any) => v)
const count = (x: any) => x.sent.filter((e: any) => !String(e.text).startsWith('/')).length
const end = async (x: any) => { for (let i = 0; i < 65 && !x.clears; i++) await x.wait(1000); return x }

test('small files: one request, no extra one', slow, async ($: any, on: any) => {
  const x = await end(await sized($, on, '', '# S\n', undefined, undefined, { config }))
  expect([x.clears, count(x)]).toEqual([1, 1])
  expect(x.sent[0].text).toMatch(/At most 8192 bytes[\s\S]*At most 12288 bytes\. Its full old text is already kept in \.claude\/status-archive-/)
})
test('a big handoff: one extra request naming the size, then the clear goes on, the full text is kept', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null))
  expect([x.clears, count(x)]).toEqual([1, 2])
  expect(x.sent[1].text).toMatch(/handoff-live\.md is \d+ bytes \(limit 8192\)/)
  expect(copies(x, 'handoff-live-archive-')).toContain(x.first)
})
test('a big STATUS.md with one block: asked once, copied whole, then cleared', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, '', status, x => x.files.set('/r/STATUS.md', '# S\nshort\n'), undefined, { config }))
  expect([x.clears, count(x)]).toEqual([1, 2])
  expect(x.sent[1].text).toMatch(/STATUS\.md is \d+ bytes \(limit 12288\)/)
  expect(x.sent[1].text).toContain('STATUS.md: one short current block. Keep exactly the sections "## Standing", "## Now", "## Later"')
  expect(x.ran.length).toBe(1)
  expect(copies(x, 'status-archive-')).toContain(status)
})
test('a second try that breaks the handoff is undone, and the clear goes on', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null, x => x.files.set('/p/memory/handoff-live.md', 'gone')))
  expect([x.clears, x.handoff]).toEqual([1, x.first])
})
test('a message of the user during the extra request postpones the clear', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null, x => x.say('wait')))
  expect([x.clears, count(x), x.entered]).toEqual([0, 2, ['wait']])
})
test('over the hard limit the extra request is sent, not kept as a message', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null, undefined, 190_000))
  expect([x.clears, count(x)]).toEqual([1, 2])
})
for (const none of [undefined, { statusSections: [] }]) {
  test(`a big STATUS.md of unknown layout (${none ? 'empty statusSections' : 'no config file'}): edited in place, no size limit, no trim`, { timeoutMs: 100_000 }, async ($: any, on: any) => {
    const x = await end(await sized($, on, '', status, undefined, undefined, { config: none }))
    expect([x.clears, count(x), x.ran.length]).toEqual([1, 1, 0])
    expect(x.sent[0].text).toContain('Update STATUS.md in the repo root briefly with Edit, never Write: correct outdated facts in place')
    expect(x.sent[0].text).not.toMatch(/replace that block|12288/)
    expect(x.files.get('/r/STATUS.md')).toBe(status)
  })
}
test('only the handoff is too big: the extra request does not ask for a new STATUS.md', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), '# S\n', undefined, undefined, { config }))
  expect([x.clears, count(x)]).toEqual([1, 2])
  expect(x.sent[1].text).not.toContain('one short current block')
})
const archived = (x: any) => /full first version: (\S+)\. /.exec(x.args)?.[1] ?? ''
const LOOP = '- c1, "7 * * * *", prompt: check the build\n## Report\nand say what failed'
for (const [what, from] of [['a loop prompt', 'and say what failed'], ['an open question', 'Deploy now, A or B?']] as const) {
  test(`a second try that drops ${what} is undone`, { timeoutMs: 100_000 }, async ($: any, on: any) => {
    const x = await end(await sized($, on, 'y'.repeat(20_000), null, x => x.files.set('/p/memory/handoff-live.md', x.first.replace(/y{99,}/, '').replace(from, 'see above')), undefined, { loops: LOOP, questions: 'Deploy now, A or B?' }))
    expect([x.clears, x.handoff]).toEqual([1, x.first])
  })
}
const lossy = (x: any) => x.files.set('/p/memory/handoff-live.md', x.first.replace(/y{99,}/, '').replace('Deploy now, A or B?', 'see above'))
const live = (x: any) => x.files.get('/p/memory/handoff-live.md')
const foreignTurn = async (x: any) => {
  await x.$.turn.start({ turnId: 't9', text: 'other work' })
  await x.$.turn.complete({ turnId: 't9', reason: 'answer', answer: 'x' })
}
for (const [what, second, more] of [
  ['a message of the user', async (x: any) => { lossy(x); await x.say('wait') }, {}],
  ['a foreign turn', lossy, { between: foreignTurn }],
  ['Esc', lossy, { ends: 'aborted' }],
  ['Esc that raises session.stop first', async (x: any) => { lossy(x); await x.$.session.stop({}) }, { ends: 'aborted' }],
  ['/auto-clear cancel', async (x: any) => { await x.$.command.run({ command: 'auto-clear', args: 'cancel' }); lossy(x) }, {}],
] as const) {
  test(`a second try that lost text is undone, also after ${what}`, { timeoutMs: 100_000 }, async ($: any, on: any) => {
    const x = await sized($, on, 'y'.repeat(20_000), null, second, undefined, { questions: 'Deploy now, A or B?', ...more })
    expect([x.clears, live(x) === x.first]).toEqual([0, true])
  })
}
test('a newer complete handoff that someone else wrote during the extra request is kept', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const newer = `newer\n## Loops\nnone\n## Agents\nnone\n## Open questions\nnone\n## Half-done\nnone\n## Dead ends\nnone\n## Next\ntheirs\n`
  const x = await sized($, on, 'y'.repeat(20_000), null, async x => {
    lossy(x)
    await x.$.tool.call({ tool: 'Write', file_path: '/p/memory/handoff-live.md', content: live(x) })
    await x.say('wait')
    x.files.set('/p/memory/handoff-live.md', newer)
  }, undefined, { questions: 'Deploy now, A or B?' })
  expect(live(x)).toBe(newer)
})
for (const isFull of [false, true]) {
  test(`a newer handoff with other headings, written during the extra request: ${isFull ? 'no copy could be saved, so it stays' : 'copied and named before the undo'}`, { timeoutMs: 100_000 }, async ($: any, on: any) => {
    const newer = 'newer\n## State\ntheirs\n'
    let noCopy = false
    const x = await sized($, on, 'y'.repeat(20_000), null, async x => {
      lossy(x)
      await x.$.tool.call({ tool: 'Write', file_path: '/p/memory/handoff-live.md', content: live(x) })
      await x.say('wait')
      x.files.set('/p/memory/handoff-live.md', newer)
      noCopy = isFull
    }, undefined, { noWrite: { test: (p: string) => noCopy && p.includes('handoff-live-archive-') } })
    expect(live(x)).toBe(isFull ? newer : x.first)
    const copy = [...x.files].find(([k, v]: any) => k.includes('handoff-live-archive-') && v === newer)?.[0]
    expect(!copy).toBe(isFull)
    expect(x.said.some((s: string) => s.includes(copy ?? 'was not undone'))).toBe(true)
  })
}
for (const [what, more] of [['', {}], [', also when the first one lacked the id of a newer task', { tasks: [{ id: 'sh9', type: 'shell', status: 'running', description: 'd' }] }]] as const) {
  test(`a second try that drops only "## Dead ends" is undone${what}`, { timeoutMs: 100_000 }, async ($: any, on: any) => {
    const x = await sized($, on, 'y'.repeat(20_000), null, async x => {
      x.files.set('/p/memory/handoff-live.md', x.first.replace('## Dead ends\nnone\n', ''))
      await x.say('wait')
    }, undefined, more)
    expect(live(x)).toBe(x.first)
  })
}
test('hasLost: a section that had content and is now "none"', () => {
  const text = (agents: string, half: string, dead: string, next: string) => `## Loops\nnone\n## Agents\n${agents}\n## Open questions\nnone\n## Half-done\n${half}\n## Dead ends\n${dead}\n## Next\n${next}\n`
  const first = text('a1 builds the thing', 'x', 'y', 'z')
  expect(hasLost(first, text('a1', 'x short', 'y', 'z'))).toBe(false)
  for (const now of [text('none', 'x', 'y', 'z'), text('a1', 'None.', 'y', 'z'), text('a1', 'x', ' ', 'z'), text('a1', 'x', 'y', 'none')]) expect(hasLost(first, now)).toBe(true)
})
test('the undo cannot be written: no clear', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const o: any = { questions: 'Deploy now, A or B?' }
  const x = await sized($, on, 'y'.repeat(20_000), null, x => { lossy(x); o.noWrite.test = (p: string) => p.endsWith('handoff-live.md') }, undefined, Object.assign(o, { noWrite: { test: () => false } }))
  for (let i = 0; i < 5; i++) await x.wait(1000)
  expect([x.clears, live(x).includes('see above')]).toEqual([0, true])
})
test('a good second try stays, and the new session gets the path of the full first version', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null, x => x.files.set('/p/memory/handoff-live.md', x.first.replace(/y{99,}/, '')), undefined, { loops: LOOP, questions: 'Deploy now, A or B?' }))
  expect([x.clears, x.handoff]).toEqual([1, x.first.replace(/y{99,}/, '')])
  expect(x.files.get(archived(x))).toBe(x.first)
})
test('hasLost: white space may change, words may not', () => {
  const text = (loops: string, open: string) => `## Loops\n${loops}\n\n## Agents\nnone\n\n## Open questions\n${open}\n\n## Half-done\nnone\n\n## Next\nx\n`
  expect(hasLost(text(LOOP, 'A?'), text(LOOP.replace(/\n/g, '\n\n'), 'A?\nB?'))).toBe(false)
  expect(hasLost(text(LOOP, 'A?'), text(LOOP, 'none'))).toBe(true)
  expect(hasLost(text(LOOP, 'A?'), '')).toBe(true)
  expect(hasLost('', text('none', 'none'))).toBe(false)
})
for (const inner of ['Next steps', 'Open questions', 'Agents', 'Loops', 'Half-done']) {
  test(`hasLost: "## ${inner}" inside a loop prompt`, () => {
    const text = (tail: string, open: string) => `## Loops\n- c1, prompt: check\n## ${inner}\n${tail}\n\n## Agents\nnone\n\n## Open questions\n${open}\n\n## Half-done\nnone\n\n## Next\nx\n`
    const first = text('say what failed', 'Deploy, A or B?')
    expect(hasLost(first, first.replace('\nx\n', '\ny\n'))).toBe(false)
    expect(hasLost(first, text('see above', 'Deploy, A or B?'))).toBe(true)
    expect(hasLost(first, text('say what failed', 'none'))).toBe(true)
  })
}
test('hasLost: a heading that is missing or in another order', () => {
  const loops = '## Loops\nc1 ## x\n', agents = '## Agents\nnone\n', open = '## Open questions\nA?\n', half = '## Half-done\nnone\n'
  const first = loops + agents + open + half
  expect(hasLost(first, loops + open + half)).toBe(true) // the end of the loops is not known
  expect(hasLost(first, loops + agents + half + 'A?')).toBe(true)
  expect(hasLost(first, agents + loops + open + half)).toBe(true)
  expect(hasLost(half + agents + loops + open, first.replace('A?', 'none'))).toBe(true) // old one in another order: compared up to its end
  expect(hasLost(agents + half, agents)).toBe(false)
  const inPrompt = '## Loops\nc1\n## Open questions\nask A?\n' + agents
  expect(hasLost(inPrompt + open + half, inPrompt + half)).toBe(true) // only the copy in the prompt is left
})
test('over the hard limit a foreign turn before the extra one postpones the clear, and a later try starts afresh', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await sized($, on, 'y'.repeat(20_000), null, undefined, 190_000, { between: async (x: any) => {
    await x.$.turn.start({ turnId: 't9', text: 'other work' })
    await x.$.turn.complete({ turnId: 't9', reason: 'answer', answer: 'x' })
  } })
  expect([x.clears, count(x)]).toEqual([0, 2])
  for (let i = 0; i < 65 && x.sent.length < 3; i++) await x.wait(1000)
  expect(x.sent[2].text).toMatch(/Save a handoff now/)
})
test('a refused extra request: the clear goes on at once with the first handoff', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await sized($, on, 'y'.repeat(20_000), null, undefined, undefined, { refuse: true, noTurn: true })
  for (let i = 0; i < 10 && !x.clears; i++) await x.wait(1000)
  expect([x.clears, count(x), x.handoff]).toEqual([1, 2, x.first])
  expect(x.files.get(archived(x))).toBe(x.first)
})
test('an extra request that never starts: the clear goes on after a minute with the first handoff', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null, undefined, undefined, { noTurn: true }))
  expect([x.clears, count(x), x.handoff]).toEqual([1, 2, x.first])
  expect(x.files.get(archived(x))).toBe(x.first)
})
test('no copy of the handoff could be saved: it is not shortened, and the clear goes on', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, 'y'.repeat(20_000), null, undefined, undefined, { noWrite: /handoff-live-archive-/ }))
  expect([x.clears, count(x), archived(x)]).toEqual([1, 1, ''])
  expect(x.handoff).toContain('y'.repeat(20_000))
})
test('no copy of STATUS.md could be saved: it is not to be changed, nothing is shortened, and the clear goes on', { timeoutMs: 100_000 }, async ($: any, on: any) => {
  const x = await end(await sized($, on, '', status, undefined, undefined, { config, noWrite: /status-archive-/ }))
  expect([x.clears, count(x), archived(x)]).toEqual([1, 1, ''])
  expect(x.sent[0].text).toContain('3. Do not change STATUS.md: no copy of it could be saved.')
})
