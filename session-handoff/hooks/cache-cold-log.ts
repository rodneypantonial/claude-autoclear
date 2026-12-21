// Stop hook: logs turns whose prompt cache was cold to .claude/logs/cache-cold.jsonl (git-ignored).
// Cold = first API call after the last real user prompt has (cache_creation + cache_read) > 10000 and cache_read / that sum < COLD_RATIO.
// Logs {ts, session_id, idle_s, cache_read, cache_creation, ratio, input, model}; idle_s = prompt time minus previous assistant entry time.
// Never blocks, never prints to stdout, swallows every error, exits 0.  node .claude/hooks/cache-cold-log.ts --self-test
import { readFileSync, appendFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// Cold = read ratio below this; one-user backtest (tools/cache-cold-backtest.ts): cold 0.08-0.67, warm >= 0.867.
const COLD_RATIO = 0.75;
type Row = Record<string, any>;
const isToolResultOnly = (c: any) => Array.isArray(c) && c.length > 0 && c.every((b: any) => b?.type === 'tool_result');

export function detect(lines: string[]): Row | null {
  const rows: Row[] = [];
  for (const l of lines) { try { rows.push(JSON.parse(l)); } catch { /* skip bad line */ } }
  let u = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].type === 'user' && !rows[i].isMeta && !isToolResultOnly(rows[i].message?.content)) { u = i; break; }
  }
  if (u < 0) return null;
  const a = rows.slice(u + 1).find((r) => r.type === 'assistant' && r.message?.usage);
  if (!a) return null;
  const us = a.message.usage;
  const read = us.cache_read_input_tokens ?? 0, create = us.cache_creation_input_tokens ?? 0;
  const sum = read + create;
  const ratio = sum > 0 ? read / sum : 1;
  if (!(sum > 10000 && ratio < COLD_RATIO)) return null;
  let prev: Row | undefined;
  for (let i = u - 1; i >= 0; i--) if (rows[i].type === 'assistant' && rows[i].timestamp) { prev = rows[i]; break; }
  const idle = prev && rows[u].timestamp ? Math.round((Date.parse(rows[u].timestamp) - Date.parse(prev.timestamp)) / 1000) : null;
  return { idle_s: Number.isFinite(idle) ? idle : null, cache_read: read, cache_creation: create, ratio: Math.round(ratio * 1000) / 1000, input: us.input_tokens ?? 0, model: a.message.model ?? null };
}

function selfTest() {
  const ts = (m: number) => new Date(Date.UTC(2026, 0, 1) + m * 60000).toISOString();
  const user = (m: number, content: any) => JSON.stringify({ type: 'user', timestamp: ts(m), message: { content } });
  const asst = (m: number, read: number, create: number) => JSON.stringify({ type: 'assistant', timestamp: ts(m), message: { model: 'm', usage: { input_tokens: 3, cache_read_input_tokens: read, cache_creation_input_tokens: create } } });
  const warm = [user(0, 'hi'), asst(1, 50000, 100)];
  const cold = [...warm, user(71, 'again'), asst(72, 0, 50000)];
  const toolOnly = [...cold, user(73, [{ type: 'tool_result', content: 'x' }]), asst(74, 50000, 10)];
  const partly = detect([user(0, 'hi'), asst(1, 25000, 100000)]);
  if (!partly || partly.ratio !== 0.2) throw new Error('partly-warm cold missed ' + JSON.stringify(partly));
  if (detect([user(0, 'hi'), asst(1, 90000, 10000)]) !== null) throw new Error('ratio 0.9 flagged');
  const w = detect(warm), c = detect(cold), t = detect(toolOnly);
  if (w !== null) throw new Error('warm flagged');
  if (!c || c.idle_s !== 70 * 60 || c.cache_creation !== 50000) throw new Error('cold missed ' + JSON.stringify(c));
  if (!t || t.idle_s !== 70 * 60) throw new Error('tool_result turn counted as prompt');
  const d = mkdtempSync(join(tmpdir(), 'cc-'));
  try { writeFileSync(join(d, 't.jsonl'), cold.join('\n')); if (!detect(readFileSync(join(d, 't.jsonl'), 'utf8').split('\n'))) throw new Error('file path'); } finally { rmSync(d, { recursive: true, force: true }); }
}

if (process.argv.includes('--self-test')) {
  try { selfTest(); console.log('ok'); } catch (e) { console.log('FAIL', (e as Error).message); process.exit(1); }
} else {
  try {
    const inp = JSON.parse(readFileSync(0, 'utf8'));
    const hit = detect(readFileSync(inp.transcript_path, 'utf8').split('\n').filter(Boolean));
    if (hit) {
      const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'logs');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'cache-cold.jsonl'), JSON.stringify({ ts: new Date().toISOString(), session_id: inp.session_id, ...hit }) + '\n');
    }
  } catch { /* a logging hook must never break a turn */ }
  process.exit(0);
}
