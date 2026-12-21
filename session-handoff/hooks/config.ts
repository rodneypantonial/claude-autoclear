// Shared settings of the handoff hooks, read from <project>/.claude/claude-autoclear.json (optional; every key optional).
// exists = false when the file is absent: the size guard then enforces nothing (so it never blocks writes in a repo that did not opt in).
// Keys: tz (IANA zone for handoff times, default the system zone), tzLabel (suffix shown after the time, default the zone's short name),
// statusFile (default STATUS.md), statusCap / liveCap (bytes), statusSections (## headings STATUS must have in order, [] = not checked),
// mainWarn / autoClearAt / hardLimit (context tokens).   node .claude/hooks/config.ts --self-check
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Cfg = { tz: string; tzLabel: string; statusFile: string; statusCap: number; liveCap: number; statusSections: string[]; mainWarn: number; autoClearAt: number; hardLimit: number; exists: boolean };
export const DEFAULTS: Cfg = { tz: '', tzLabel: '', statusFile: 'STATUS.md', statusCap: 12288, liveCap: 4096, statusSections: [], mainWarn: 120000, autoClearAt: 140000, hardLimit: 180000, exists: false };

// Merge a parsed file over the defaults; a key of the wrong type keeps its default.
export function merge(raw: unknown): Cfg {
  const c: Cfg = { ...DEFAULTS, statusSections: [], exists: true };
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  for (const k of ['tz', 'tzLabel', 'statusFile'] as const) if (typeof o[k] === 'string' && o[k]) c[k] = o[k] as string;
  for (const k of ['statusCap', 'liveCap', 'mainWarn', 'autoClearAt', 'hardLimit'] as const) if (typeof o[k] === 'number' && o[k] > 0) c[k] = o[k] as number;
  if (Array.isArray(o.statusSections)) c.statusSections = o.statusSections.filter((s): s is string => typeof s === 'string');
  return c;
}

export function loadConfig(root = process.env.CLAUDE_PROJECT_DIR || process.cwd()): Cfg {
  const f = join(resolve(root), '.claude', 'claude-autoclear.json');
  try { return existsSync(f) ? merge(JSON.parse(readFileSync(f, 'utf8'))) : { ...DEFAULTS, statusSections: [] }; } catch { return merge({}); }
}

// "2026-12-21 14:30 PHT": wall time in the configured zone plus its label.
export function stamp(d: Date, c: Cfg = loadConfig()): string {
  const tz = c.tz || undefined;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).formatToParts(d);
  const g = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')} ${c.tzLabel || g('timeZoneName')}`;
}

if (process.argv.includes('--self-check') && process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const d = merge({ statusCap: 5, liveCap: 'x', statusSections: ['A', 3], tz: 'Asia/Manila', tzLabel: 'PHT' });
  assert.equal(d.statusCap, 5); assert.equal(d.liveCap, 4096); assert.deepEqual(d.statusSections, ['A']); assert.ok(d.exists);
  assert.equal(stamp(new Date('2026-12-21T06:30:00Z'), d), '2026-12-21 14:30 PHT');
  assert.equal(stamp(new Date('2026-12-21T06:30:00Z'), merge({ tz: 'UTC' })).slice(0, 16), '2026-12-21 06:30');
  assert.equal(loadConfig('/nonexistent-dir-x').exists, false);
  assert.equal(merge(null).statusFile, 'STATUS.md');
  console.log('config self-check ok');
}
