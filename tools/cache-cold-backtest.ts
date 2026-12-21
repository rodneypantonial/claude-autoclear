// Measures prompt-cache misses in your own Claude Code transcripts. Reads only; prints a report to stdout.
//   node cache-cold-backtest.ts [transcript-folder] [report-file]
// Default folder: ~/.claude/projects/<current folder with every non-alphanumeric character replaced by "-">.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = process.argv[2] || path.join(os.homedir(), '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
if (!fs.existsSync(dir)) { console.error('transcript folder not found: ' + dir); process.exit(1); }
const turns: any[] = []; let sessions = 0;
for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.jsonl'))) {
  const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
  sessions++;
  let lastAsstTs: number | null = null, lastModel = '', pending: any = null, flagNext = '';
  for (const l of lines) {
    if (!l) continue; let o: any; try { o = JSON.parse(l); } catch { continue; }
    if (o.isSidechain) continue;
    const ts = o.timestamp ? Date.parse(o.timestamp) : NaN;
    if (o.type === 'system' && o.subtype === 'compact_boundary') flagNext = 'compact';
    if (o.type === 'user') {
      const c = o.message?.content;
      const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: any) => b.type === 'text' ? b.text : '').join('') : '';
      const onlyTool = Array.isArray(c) && c.length && c.every((b: any) => b.type === 'tool_result');
      if (onlyTool || o.isMeta) continue;
      if (o.isCompactSummary) { flagNext = 'compact'; continue; }
      if (/<command-name>\/?(clear|compact)/.test(txt)) { flagNext = /compact/.test(txt.slice(0, 200)) ? 'compact' : 'clear'; continue; }
      if (/^<local-command-std/.test(txt) || /^<command-/.test(txt)) continue;
      pending = { ts, flag: flagNext || (lastAsstTs === null ? 'start' : ''), gap: lastAsstTs === null ? null : (ts - lastAsstTs) / 60000, session: f };
      flagNext = '';
    } else if (o.type === 'assistant' && o.message?.usage) {
      const u = o.message.usage, model = o.message.model;
      if (model === '<synthetic>') continue;
      if (pending) {
        const r = u.cache_read_input_tokens || 0, cc = u.cache_creation_input_tokens || 0;
        turns.push({ ...pending, r, cc, inp: u.input_tokens || 0, model, modelChanged: !!lastModel && model !== lastModel });
        pending = null;
      }
      lastAsstTs = ts; lastModel = model;
    }
  }
}
const cold = (t: any) => { const s = t.r + t.cc; return s > 10000 && t.r < 0.1 * s; };
const ratio = (t: any) => t.r / (t.r + t.cc);
const med = (a: number[]) => { if (!a.length) return NaN; a = [...a].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
const big = turns.filter(t => t.r + t.cc > 10000);
const withGap = turns.filter(t => t.gap !== null);
const out: string[] = [];
const dates = turns.map(t => t.ts).filter(x => x).sort();
out.push(`# Cache-cold backtest`, '',
  `## 1 Counts (measured)`, `sessions ${sessions}, turns ${turns.length} (with prior assistant ${withGap.length}, >10k tokens ${big.length}), range ${new Date(dates[0]).toISOString().slice(0, 10)} to ${new Date(dates.at(-1)).toISOString().slice(0, 10)}`, '');
const B: [number, number, string][] = [[0, 5, '<5'], [5, 30, '5-30'], [30, 55, '30-55'], [55, 65, '55-65'], [65, 120, '65-120'], [120, 1e9, '>120']];
out.push('## 2 Buckets by idle gap', '', '|bucket min|turns|turns>10k|cold|cold %|median read ratio|', '|-|-|-|-|-|-|');
for (const [a, b, n] of B) {
  const ts = withGap.filter(t => t.gap >= a && t.gap < b), bg = ts.filter(t => t.r + t.cc > 10000), c = bg.filter(cold);
  out.push(`|${n}|${ts.length}|${bg.length}|${c.length}|${bg.length ? (100 * c.length / bg.length).toFixed(1) : '-'}|${bg.length ? med(bg.map(ratio)).toFixed(3) : '-'}|`);
}
out.push('');
const bg = withGap.filter(t => t.r + t.cc > 10000);
const warm = bg.filter(t => !cold(t)), cd = bg.filter(cold);
const maxWarm = warm.reduce((m, t) => t.gap > m.gap ? t : m, warm[0]);
const cleanCold = cd.filter(t => !t.flag && !t.modelChanged);
const minCold = cleanCold.reduce((m, t) => t.gap < m.gap ? t : m, cleanCold[0]);
out.push('## 3 TTL', '', `largest warm gap: ${maxWarm?.gap.toFixed(1)} min (read ${maxWarm?.r}, cc ${maxWarm?.cc}) [measured]`,
  `smallest cold gap (excluding flagged/model change): ${minCold?.gap.toFixed(1)} min`, '');
const under60 = cd.filter(t => t.gap < 60);
const cat = (t: any) => t.flag ? t.flag : t.modelChanged ? 'model-change' : t.gap < 5 ? 'gap<5' : 'other/unexplained';
const cnt: any = {}; for (const t of under60) cnt[cat(t)] = (cnt[cat(t)] || 0) + 1;
out.push(`cold turns with gap <60 min: ${under60.length}; by cause: ${JSON.stringify(cnt)}`);
const over60 = bg.filter(t => t.gap >= 60);
out.push(`gap >=60 min turns >10k: ${over60.length}, of which warm: ${over60.filter(t => !cold(t)).length}`);
const un = under60.filter(t => cat(t) === 'other/unexplained').map(t => t.gap).sort((a, b) => a - b);
out.push(`unexplained cold <60 gap (min): n ${un.length} p10 ${un[Math.floor(un.length * .1)]?.toFixed(1)} median ${un[Math.floor(un.length / 2)]?.toFixed(1)} p90 ${un[Math.floor(un.length * .9)]?.toFixed(1)}`);
out.push('', 'cold count by finer gap (min), turns >10k:');
for (const [a, b] of [[0, 1], [1, 2], [2, 5], [5, 10], [10, 20], [20, 40], [40, 55], [55, 60], [60, 65], [65, 90], [90, 180]]) {
  const ts = bg.filter(t => t.gap >= a && t.gap < b); out.push(`  ${a}-${b}: n ${ts.length}, cold ${ts.filter(cold).length}, cold unflagged ${ts.filter(t => cold(t) && !t.flag && !t.modelChanged).length}`);
}
out.push('', '## 4 Read-ratio histogram (turns >10k, all)', '');
const h = new Array(10).fill(0); for (const t of big) h[Math.min(9, Math.floor(ratio(t) * 10))]++;
h.forEach((n, i) => out.push(`  ${i * 10}-${i * 10 + 10}%: ${n} ${'#'.repeat(Math.round(60 * n / big.length))}`));
const fine = new Array(10).fill(0); for (const t of big) { const r = ratio(t); if (r < 0.2) fine[Math.floor(r * 50)]++; }
out.push('  fine 0-20% (2% bins): ' + fine.join(','));
for (const th of [0.05, 0.1, 0.2, 0.3, 0.5]) out.push(`  threshold ${th}: cold count ${big.filter(t => ratio(t) < th).length}`);
const tot = turns.reduce((s, t) => s + t.cc, 0), totc = turns.filter(cold).reduce((s, t) => s + t.cc, 0);
out.push('', '## 5 Cost (measured; first API call of each prompt only)', '', `cache_creation total ${tot}, on cold turns ${totc} (${(100 * totc / tot).toFixed(1)}%); cold turns ${turns.filter(cold).length} of ${turns.length}`);
const bycause: any = {}; for (const t of turns.filter(cold)) { const k = t.gap === null ? 'session start' : cat(t) === 'other/unexplained' ? (t.gap >= 60 ? 'gap>=60' : 'unexplained<60') : cat(t); bycause[k] = (bycause[k] || 0) + t.cc; }
out.push('cold cc tokens by cause: ' + JSON.stringify(bycause));
if (process.argv[3]) fs.writeFileSync(process.argv[3], out.join('\n'));
console.log(out.join('\n'));
