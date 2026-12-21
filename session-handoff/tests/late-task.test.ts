import { expect, mock, test } from 'claude-code/testing'

// An agent of the old conversation starts a shell while the handoff is written: the model cannot name it, the mod does.
test('a shell started during the handoff turn: named in the file, and the clear goes ahead', { timeoutMs: 40_000 }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { AUTO_CLEAR_WINDOW_MS: '50' })
  const files = new Map([['/p/memory/MEMORY.md', '- [Live](handoff-live.md)\n']])
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  const value = (v?: unknown) => ({ value: v })
  const saved = () => {
    const at = new Date().toISOString()
    files.set('/p/memory/auto-handoff.md', `- session s1 pid 1 savedAt ${at}: auto-handoff/1-1.md (0 loops)\n`)
    files.set('/p/memory/auto-handoff/1-1.json', JSON.stringify({ session: 's1', savedAt: at, liveAt: Date.parse(at), loops: [] }))
    files.set('/p/memory/auto-handoff/1-1.md', `x\nsavedAt: ${at}\n`)
  }
  const wait = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end); } // the mod reads Date.now() itself
  const agent = { id: 'agent77', type: 'local_agent', status: 'running', description: 'build' }
  const shell = { id: 'shell42', type: 'local_bash', status: 'running', description: 'sleep' }
  const stop = (tasks: unknown[]) => $.classic.Stop({ stop_hook_active: false, session_crons: [], background_tasks: tasks })
  const asked: string[] = []
  const clears: string[] = [] // the handoff at the moment of each clear that went through
  let id = 's1'
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.info', () => value({ transcriptPath: '/p/s1.jsonl' }))
  on('session.id', () => value(id))
  on('session.root', () => value('/r'))
  on('session.usage', () => value({ context: { tokens: 155_042 } }))
  on('session.load', () => ({ skip: 'bottom' })) // the test engine takes no new id from a mock: 'bottom' means that the mod let the clear through
  on('classic.Stop', () => ({}))
  on('prompt.read', () => value({ text: '' }))
  on('prompt.submit', (_: any, e: any) => { asked.push(e.text); return { text: e.text } })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  for (const n of ['command.register', 'ui.toast', 'ui.log', 'ui.status']) on(n, () => value())
  on('fs.exists', (_: any, e: any) => value(files.has(norm(e.path))))
  on('fs.read', (_: any, e: any) => value(files.get(norm(e.path))))
  on('fs.write', (_: any, e: any) => { files.set(norm(e.path), e.text); return value() })
  on('fs.rename', (_: any, e: any) => { files.set(norm(e.to), files.get(norm(e.from))!); files.delete(norm(e.from)); return value() })
  on('command.run', { command: 'handoff' }, () => ({ text: '' }))
  on('command.run', { command: 'clear' }, async () => {
    const r = await $.session.load({ messages: [] })
    if (r.skip !== 'bottom') return { text: r.skip }
    clears.push(files.get('/p/memory/handoff-live.md')!)
    id = 's2'
    return { text: '' }
  })

  saved()
  await $.session.start({ isInteractive: true, source: 'startup', cwd: '/p' })
  await stop([agent])
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'x' })
  wait(5100)
  await clock.advance(1000)
  expect(asked.length).toBe(1)
  const marker = /auto-clear s1 \w+/.exec(asked[0]!)![0]
  expect(asked[0]!.includes('agent77')).toBe(true)
  expect(asked[0]!.includes('shell42')).toBe(false)

  await $.turn.start({ turnId: 't2', text: asked[0]! })
  files.set('/p/memory/handoff-live.md', `# Handoff\n${marker}\n\n## Loops\nnone\n\n## Agents\n- agent77 builds\n\n## Open questions\nnone\n\n## Half-done\nnone\n\n## Dead ends\nnone\n\n## Next\nwait\n`)
  await stop([agent, shell])
  saved()
  await $.turn.complete({ turnId: 't2', reason: 'answer', answer: 'READY' })
  await clock.advance(1000)
  wait(60)
  await clock.advance(2000)
  expect(clears.length).toBe(1)
  expect(/^## Agents\n- \S+ shell42: started while/m.test(clears[0]!)).toBe(true)
})
