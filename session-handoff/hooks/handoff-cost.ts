// Cost-based handoff advice for subagents: pure code, no model call. The hook (auto-clear.ts, tool.call) runs decide() on each
// subagent tool call with stats that handoff-stats.ts precomputed from past subagent transcripts (weekly, at SessionStart).
// In input-token equivalents: keep = K * pRead * (C - R), restart = pWrite * R + pOut * H + L; advise when keep > restart,
// never below min, always stop at max.

export type Config = {
  min: number; max: number; handoffTokens: number; pRead: number; pWrite: number; pOut: number; lostDetail: number
  defaultK: number; defaultStart: number; minSamples: number; bucket: number; staleDays: number; remindEvery: number
}
/** [n, p25, median, p75] of the total turns of the agents whose context reached the bucket's floor. */
export type Row = [number, number, number, number]
export type TypeStats = { n: number; start: number; k: Record<string, Row> }
export type Stats = { generatedAt: string; files: number; bucket: number; types: Record<string, TypeStats>; all: TypeStats }
export type Sample = { type: string; start: number; peak: number; turns: number }
export type Decision = { level: 'none' | 'advise' | 'stop'; C: number; R: number; K: number; keep: number; restart: number; from: string }

const quant = (sorted: readonly number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!

/** One subagent transcript (jsonl) and its .meta.json: its type, first and peak context, and turns (tool calls + wake-ups). */
export function parseAgent(text: string, meta: string): Sample | null {
  let type = 'unknown'
  try { type = String(JSON.parse(meta).agentType || 'unknown') } catch {}
  const seen = new Set<string>()
  const tools = new Set<string>()
  let start = 0, peak = 0, wakes = 0, users = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let o: any
    try { o = JSON.parse(line) } catch { continue } // a line cut by a crash or a write in progress
    const m = o?.message
    if (o?.type === 'assistant' && m) {
      for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === 'tool_use' && b.id) tools.add(b.id)
      const u = m.usage, id = m.id ?? o.requestId
      if (!u || seen.has(id)) continue // one response is split over several lines, each with the same usage
      seen.add(id)
      const c = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      if (!start) start = c
      peak = Math.max(peak, c)
    } else if (o?.type === 'user' && m) {
      const isResult = Array.isArray(m.content) && m.content.some((b: any) => b?.type === 'tool_result')
      if (!isResult && users++ > 0) wakes++ // the first is the task; any later plain message woke it from a wait
    }
  }
  return start ? { type, start, peak, turns: tools.size + wakes } : null
}

function summarize(samples: readonly Sample[], bucket: number): TypeStats {
  const starts = samples.map(s => s.start).sort((a, b) => a - b)
  const k: Record<string, Row> = {}
  const top = Math.max(0, ...samples.map(s => s.peak))
  for (let b = 0; b <= top; b += bucket) {
    const t = samples.filter(s => s.peak >= b).map(s => s.turns).sort((x, y) => x - y)
    if (t.length) k[b] = [t.length, quant(t, 0.25), quant(t, 0.5), quant(t, 0.75)]
  }
  return { n: samples.length, start: samples.length ? quant(starts, 0.5) : 0, k }
}

export function buildStats(samples: readonly Sample[], bucket: number, now: Date, files = samples.length): Stats {
  const by = new Map<string, Sample[]>()
  for (const s of samples) by.set(s.type, [...(by.get(s.type) ?? []), s])
  const types: Record<string, TypeStats> = {}
  for (const [t, list] of [...by].sort()) types[t] = summarize(list, bucket)
  return { generatedAt: now.toISOString(), files, bucket, types, all: summarize(samples, bucket) }
}

export function isStale(stats: { generatedAt?: string } | null, now: number, days: number): boolean {
  const at = Date.parse(stats?.generatedAt ?? '')
  return !(at <= now) || now - at >= days * 86_400_000
}

export function decide(C: number, type: string, calls: number, stats: Stats | null, cfg: Config): Decision {
  const none: Decision = { level: 'none', C, R: 0, K: 0, keep: 0, restart: 0, from: '' }
  if (C < cfg.min) return none
  const own = stats?.types[type]
  const pick = (ok: (t: TypeStats) => boolean) => (own && ok(own) ? ['type', own] as const : stats && ok(stats.all) ? ['all', stats.all] as const : null)
  const s = pick(t => t.n >= cfg.minSamples)
  const R = (s ? s[1].start : cfg.defaultStart) + cfg.handoffTokens
  // shortcut: the bucket's floor stands in for "reached at least C" (up to one bucket wide), fine at 20k buckets.
  const floor = String(Math.floor(C / (stats?.bucket || cfg.bucket)) * (stats?.bucket || cfg.bucket))
  const k = pick(t => (t.k[floor]?.[0] ?? 0) >= cfg.minSamples)
  const K = k ? Math.max(0, k[1].k[floor]![2] - calls) : cfg.defaultK
  const keep = Math.round(K * cfg.pRead * Math.max(0, C - R))
  const restart = Math.round(cfg.pWrite * R + cfg.pOut * cfg.handoffTokens + cfg.lostDetail)
  const level = C >= cfg.max ? 'stop' : keep > restart ? 'advise' : 'none'
  return { level, C, R, K, keep, restart, from: k ? k[0] : 'default' }
}

export function message(d: Decision, file: string): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`
  const nums = `context C=${k(d.C)}, fresh-agent start R=${k(d.R)}, expected calls left K=${d.K} (${d.from} history), keep=${k(d.keep)} vs restart=${k(d.restart)} token equivalents`
  if (d.level === 'stop') return `auto-clear: STOP NOW. Your context is at the hard limit (${nums}). Do not start new work: write a handoff file (${file}: done, half-done, next steps, branch and sha) and end with your report.`
  return `auto-clear: a handoff is now cheaper than going on (${nums}). Finish the current step at a clean point (commit or save it), write a handoff file (${file}: done, half-done, next steps, branch and sha) and end with your report.`
}
