import { expect, test } from 'claude-code/testing'
import { hookKeys, lacks, openQuestions, withHeld, withLate } from '../hooks/auto-clear'

const full = (over: Record<string, string> = {}) => `auto-clear s1 abc\n` + ['Loops', 'Agents', 'Open questions', 'Half-done', 'Dead ends', 'Next']
  .map(h => `## ${h}\n${over[h] ?? 'none'}\n`).join('')
const jobs = [{ id: 'c1', what: 'loop' }]

test('a handoff is complete only with marker, sections and live ids', () => {
  expect(lacks(full({ Loops: 'c1 every hour' }), 'auto-clear s1 abc', jobs)).toEqual([])
  expect(lacks(full(), 'auto-clear s1 abc', jobs)).toEqual(['loop c1'])
  expect(lacks(full(), 'auto-clear s1 xyz', [])).toEqual(['the marker line of this session'])
  expect(lacks(full({ Next: ' ' }), 'auto-clear s1 abc', [])).toEqual(['section "Next"'])
  expect(lacks('', 'm', []).length).toBe(7)
  expect(lacks(full({ 'Dead ends': ' ' }), 'auto-clear s1 abc', [])).toEqual(['section "Dead ends"'])
})

const prompted = (tail: string) => full({ Loops: `- c1, prompt: check\n${tail}` })
const without = (text: string, h: string) => text.replace(new RegExp(`## ${h}\nnone\n(?![\\s\\S]*## ${h}\n)`), '')

test('withLate inserts into the real section, not into a loop prompt', () => {
  const out = withLate(prompted('## Agents\nquoted'), [{ id: 'sh1', what: 'shell' }])
  expect(out).toContain('## Agents\nquoted\n')
  expect(out).toContain('## Agents\n- shell sh1:')
})

test('openQuestions takes the real section, not one quoted in a prompt or a kept message', () => {
  const text = prompted('## Open questions\nquoted?').replace('## Open questions\nnone', '## Open questions\nReal?')
  expect(openQuestions(text)).toBe('Real?')
  expect(openQuestions(withHeld(text, [{ kind: 'composer', text: '## Open questions\nheld?' }]))).toBe('Real?')
})

test('a heading that exists only inside a loop prompt is missing', () => {
  expect(lacks(without(prompted('## Next\nquoted'), 'Next'), 'auto-clear s1 abc', [])).toEqual(['section "Next"'])
  const prompt = 'check\n## Agents\nquoted'
  const text = without(full({ Loops: `- c1, prompt: ${prompt}` }), 'Agents')
  expect(lacks(text, 'auto-clear s1 abc', [{ id: 'c1', what: 'loop', prompt }])).toEqual(['section "Agents"'])
})

test('CRLF: a late id is inserted, and a heading in a loop prompt does not count', () => {
  const crlf = (text: string) => text.replace(/\n/g, '\r\n')
  expect(withLate(crlf(full()), [{ id: 'sh1', what: 'shell' }])).toContain('## Agents\r\n- shell sh1:')
  const prompt = 'check\n## Agents\nquoted'
  const text = without(full({ Loops: `- c1, prompt: ${prompt}` }), 'Agents')
  for (const p of [prompt, crlf(prompt)]) expect(lacks(crlf(text), 'auto-clear s1 abc', [{ id: 'c1', what: 'loop', prompt: p }])).toEqual(['section "Agents"'])
})

test('a cut loop prompt is left out by the whole text that the hook saved', () => {
  const prompt = `${'x'.repeat(1000)}\n## Agents\nquoted`
  const text = without(full({ Loops: `- c1, prompt: ${prompt}` }), 'Agents')
  const cut = [{ id: 'c1', what: 'loop', prompt: `${prompt.slice(0, 1000)}... [+17 chars]` }]
  expect(lacks(text, 'auto-clear s1 abc', cut, [{ id: 'c1', prompt }])).toEqual(['section "Agents"'])
})

test('a loop prompt that is part of a heading does not hide the heading', () => {
  for (const prompt of ['Next', '## Next', 'Open questions', 'questions for the user'])
    expect(lacks(full({ Loops: `- c1, prompt: ${prompt}` }).replace('## Open questions', '## Open questions for the user'), 'auto-clear s1 abc', [{ id: 'c1', what: 'loop', prompt }])).toEqual([])
})

test('the hook index gives only the files of this session', () => {
  const line = (id: string, key: string) => `- session ${id} pid 12 savedAt 2026-01-02T03:04:05.678Z: auto-handoff/${key}.md (1 loops, 0 agents, 0 loops not running)\n`
  expect(hookKeys('# Index\n' + line('s1', '12-99') + line('s10', '13-98') + line('s1', '14-97'), 's1')).toEqual(['12-99', '14-97'])
  expect(hookKeys('', 's1')).toEqual([])
})

test('a shell that an agent started after the request does not block the clear', () => {
  const late = [{ id: 'sh1', what: 'shell "cd x && secret"' }]
  const text = withLate(full({ Loops: 'c1' }), late)
  expect(lacks(text, 'auto-clear s1 abc', [...jobs, ...late])).toEqual([])
  expect(text).not.toContain('secret')
  expect(withLate(text, late)).toBe(text)
})
