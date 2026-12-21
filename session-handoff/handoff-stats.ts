// Weekly stats for the subagent handoff advice (hooks/handoff-cost.ts): parses the subagent transcripts of one project,
// <projects>/<project>[--claude-worktrees-*]/<session>/subagents/agent-*.jsonl (+ .meta.json), and writes
// <projects>/<project>/auto-clear/handoff-stats.json, plus one summary line per run in handoff-history.log beside it.
// Both are local state outside the repo. Pure code, no model call.
// node handoff-stats.ts --project <dir under ~/.claude/projects> [--force] [--out <file>]   (skips when the stats are < staleDays old)
// node handoff-stats.ts --self-check
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { buildStats, isStale, parseAgent, type Config, type Sample, type Stats } from './hooks/handoff-cost.ts'

const cfg: Config = JSON.parse(readFileSync(join(import.meta.dirname, 'handoff-cost.json'), 'utf8'))

/** Every agent-*.jsonl under <dir>/<session>/subagents/, for the project and its worktree projects. */
function transcripts(project: string): string[] {
  const root = dirname(project), name = basename(project)
  const dirs = readdirSync(root).filter(d => d === name || d.startsWith(`${name}--claude-worktrees-`)).map(d => join(root, d))
  const out: string[] = []
  for (const d of dirs) for (const s of readdirSync(d, { withFileTypes: true })) {
    if (!s.isDirectory()) continue
    const sub = join(d, s.name, 'subagents')
    if (existsSync(sub)) for (const f of readdirSync(sub)) if (/^agent-.*\.jsonl$/.test(f)) out.push(join(sub, f))
  }
  return out
}

function run(project: string, out: string, force: boolean, now = new Date()): string {
  const old: Stats | null = existsSync(out) ? (() => { try { return JSON.parse(readFileSync(out, 'utf8')) } catch { return null } })() : null
  if (!force && !isStale(old, now.getTime(), cfg.staleDays)) return ''
  const files = transcripts(project)
  const samples: Sample[] = []
  for (const f of files) {
    const meta = f.replace(/\.jsonl$/, '.meta.json')
    const s = parseAgent(readFileSync(f, 'utf8'), existsSync(meta) ? readFileSync(meta, 'utf8') : '')
    if (s) samples.push(s)
  }
  const stats = buildStats(samples, cfg.bucket, now, files.length)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(`${out}.tmp`, JSON.stringify(stats))
  renameSync(`${out}.tmp`, out) // the hook never reads half a file
  const top = Object.entries(stats.types).sort((a, b) => b[1].n - a[1].n).slice(0, 6)
  const line = `${stats.generatedAt} files=${files.length} agents=${samples.length} R(all)=${stats.all.start} ${top.map(([t, s]) => `${t}:n=${s.n},R=${s.start},K@120k=${s.k[120000]?.[2] ?? '-'}`).join(' ')}`
  appendFileSync(join(dirname(out), 'handoff-history.log'), line + '\n')
  return line
}

function selfCheck() {
  const root = mkdtempSync(join(tmpdir(), 'handoff-stats-'))
  try {
    const project = join(root, 'proj'), sub = join(project, 's1', 'subagents'), wt = join(root, 'proj--claude-worktrees-x', 's2', 'subagents')
    mkdirSync(sub, { recursive: true }); mkdirSync(wt, { recursive: true }); mkdirSync(join(root, 'other', 's3', 'subagents'), { recursive: true })
    const a = (id: string, c: number, tools: string[]) => JSON.stringify({ type: 'assistant', message: { id, content: tools.map(t => ({ type: 'tool_use', id: t })), usage: { input_tokens: 1, cache_read_input_tokens: c, cache_creation_input_tokens: 0 } } })
    writeFileSync(join(sub, 'agent-a1.jsonl'), [a('m1', 10, ['t1']), a('m1', 10, ['t2']), a('m2', 50, [])].join('\n'))
    writeFileSync(join(sub, 'agent-a1.meta.json'), '{"agentType":"lean"}')
    writeFileSync(join(wt, 'agent-a2.jsonl'), a('m1', 20, ['t1']))
    writeFileSync(join(root, 'other', 's3', 'subagents', 'agent-a3.jsonl'), a('m1', 20, ['t1']))
    assert.equal(transcripts(project).length, 2, 'own project and its worktree projects only')
    const out = join(project, 'auto-clear', 'handoff-stats.json'), now = new Date('2026-12-21T00:00:00Z')
    assert.match(run(project, out, false, now), /files=2 agents=2/)
    assert.equal(run(project, out, false, new Date('2026-12-27T00:00:00Z')), '', 'fresh stats are kept')
    assert.match(run(project, out, true, new Date('2026-12-27T00:00:00Z')), /agents=2/, '--force runs anyway')
    assert.match(run(project, out, false, new Date('2027-01-03T00:00:00Z')), /agents=2/, 'stale 7 days after the last run')
    const s: Stats = JSON.parse(readFileSync(out, 'utf8'))
    assert.deepEqual(s.types.lean, { n: 1, start: 11, k: { 0: [1, 2, 2, 2] } })
    assert.equal(readFileSync(join(dirname(out), 'handoff-history.log'), 'utf8').trim().split('\n').length, 3)
  } finally { rmSync(root, { recursive: true, force: true }) }
  console.log('handoff-stats self-check OK')
}

{
  const args = process.argv.slice(2)
  if (args.includes('--self-check')) selfCheck()
  else {
    const at = args.indexOf('--project'), project = at >= 0 ? args[at + 1] : ''
    if (!project) throw new Error('usage: node handoff-stats.ts --project <dir> [--force] [--out <file>]')
    const o = args.indexOf('--out')
    const line = run(project, o >= 0 ? args[o + 1]! : join(project, 'auto-clear', 'handoff-stats.json'), args.includes('--force'))
    console.log(line || 'stats are fresh, nothing to do (--force runs anyway)')
  }
}
