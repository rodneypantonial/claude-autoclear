import { expect, test } from 'claude-code/testing'
import { IDLE_LATE_MS, idleCheck } from '../hooks/auto-clear'

const min = 60_000
test('idle handoff: threshold, context floor, late timer, off', () => {
  expect(idleCheck(51 * min, 100_000, 52, 70_000)).toBe('wait')
  expect(idleCheck(52 * min, 100_000, 52, 70_000)).toBe('go')
  expect(idleCheck(52 * min, 69_999, 52, 70_000)).toBe('small')
  expect(idleCheck(52 * min, 70_000, 52, 70_000)).toBe('go')
  expect(idleCheck(52 * min + IDLE_LATE_MS, 100_000, 52, 70_000)).toBe('go')
  expect(idleCheck(52 * min + IDLE_LATE_MS + 1, 100_000, 52, 70_000)).toBe('late')
  expect(idleCheck(10 * 60 * min, 100_000, 0, 70_000)).toBe('off')
})
