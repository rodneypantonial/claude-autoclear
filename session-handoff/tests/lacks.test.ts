import { expect, test } from 'claude-code/testing'
import { hookKeys, lacks, withLate } from '../hooks/auto-clear'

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
