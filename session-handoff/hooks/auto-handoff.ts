// Auto-handoff v2: the state of each main session (loops, agents, last user messages, git) is on disk for /clear, a crash or a new terminal.
// One set of files per claude process in memory/auto-handoff/, key <pid>-<start time>: <key>.jsonl (journal from PostToolUse), <key>.md, <key>.json.
// memory/auto-handoff.md is only the index. Stop's live lists decide what runs; between two saves the journal does. A new session adopts the files of
// dead processes by naming them in its own `adopted`; their loops stay listed as NOT RUNNING until recreated, deleted or expired.
// Facts and design: docs/handoff/auto-handoff-v2-1220.md. Never blocks: every error is swallowed, exit 0 (AH_DEBUG=1 prints it).
//   node .claude/hooks/auto-handoff.ts --self-check
import { strict as assert } from 'node:assert';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, stamp } from './config.ts';
const cfg0 = loadConfig();

const ROOT = resolve(import.meta.dirname, '..', '..');
const slug = (s: string) => s.replace(/[^a-z0-9]/gi, '-').toLowerCase(); // as Claude Code names the transcript folder; worktree sessions have another one
// Prompts and messages stay readable: only the secret values are cut from them, not the whole text.
const MARK = '[secret removed]';
const PASS = String.raw`(?:db|database|user|admin|root|sql|mysql|mariadb|pg|postgres|mongo|redis|smtp|mail|email|ftp|ssh|ldap|proxy|login|auth)[_-]?(?:pass|pw)|\bpw`; // any other "pass" is mostly a test count: see WEAK
const KEY = String.raw`(?:token|secrets?|passw(?:or)?ds?|passphrase|pwd|\b(?:${PASS})|(?:api|access|private|account)[ _-]?key)(?:[_-]?(?:access|key|value|base))*`;
const WEAK = 'pass|auth|credentials?|signature'; // ordinary words too: only a random value after them counts
const VALUE = String.raw`(?:\\?"(?:\\.|[^"\\\n])*"?|\\?'(?:\\.|[^'\\\n])*'?|\S+)`; // a quote that never closes runs to the end of the line
const FORMATS = [ // known by their look alone
  /gh[pousr]_\w+|github_pat_\w+|\bsk-[\w-]{8,}|\bxox[a-z]-[\w-]{8,}|\bxapp-[\w-]{8,}|hooks\.slack\.com\/services\/\S+|\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\S+/gi,
  /\bgl(?:pat|rt|dt|cbt|ptt|ft|soat|oas|agent|imt|ffct)-[\w-]{16,}|\bnpm_[a-z0-9]{30,}|\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/gi,
  /\b(?:AKIA|ASIA)[0-9A-Z]{8,}|\b[srp]k_(?:live|test)_\w{8,}|\bAIza[\w-]{20,}|\bhf_[A-Za-z0-9]{16,}|\bSG\.[\w-]{10,}\.[\w-]{10,}/g,
  /-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)/gi, // no END: the key was cut off, so the rest is key
];
const KEYED = new RegExp([
  String.raw`(?<key>(?:--[\w-]{0,40}?)?(?:authorization|tokens|${KEY}|\b(?:key|pat|(?<weak>${WEAK}))\b))(?<sep>["'\\*]*\s*[:=]{1,2}>?\s*\**(?:\\?["']?(?:basic|bearer|token|digest)\s+)?|\s+(?:(?:is|was)(?:\s+now)?:?\s+)?)(?<val>${VALUE})`,
  String.raw`\b(?<scheme>basic|bearer)\s+(?<cred>\S+)`,
].join('|'), 'gi');
// $VAR, ${VAR}, $env:VAR, %VAR%, $(command), <placeholder>, our own mark. What follows a delimiter is checked on its own.
const REF = /^(?:\$\(|\$\{\{|\$(?:env:)?[a-z_]\w*(?![^&,;|\]}"'`\\@])|\$\{(?:env:)?\w+(?:\}(?![^&,;|\]}"'`\\@])|:?\?)|%\w+%(?![^&,;|\]}"'`\\@])|<[\w -]+>|\[secret(?: removed\])?)/i;
const WORD = /^(?:none|null|nil|undefined|true|false|yes|no|a|an|the|to|and|or|for|from|in|on|at|as|if|when|with|not|never|now|only|still|also|flag|option|string|set|unset|stored|read|used|needed|required|optional|missing|wrong|invalid|valid|expired|empty|correct|gone|ok|unchanged|same|hidden|redacted|removed|todo|auth)$/i;

/** Looks random. In prose only this counts, so "the password is hunter2" stays: no rule tells it from "the token is rc1219b". */
function opaque(v: string): boolean {
  if (v.length < 8 || /\.\w{1,4}$/.test(v)) return false; // file name
  const n = (re: RegExp) => (v.match(re) ?? []).length;
  if (!v.includes('/') && n(/\d/g) > 1 && /[a-z]/.test(v) && /[A-Z]/.test(v) && !/^[A-Z][a-z]{2,}\d+/.test(v)) return true;
  if (v.length < 16 || !/^[\w+/=.~-]+$/.test(v)) return false;
  return (n(/[a-z][A-Z]/g) > 2 && /\d|[A-Z]{2}|=$/.test(v)) || (n(/\d/g) > 3 && !/(?:^|[-_/.])[a-z]{3,}(?=[-_/.]|$)/.test(v));
}

/** Is the value after this key a literal secret, not a reference or an ordinary word? */
function isSecret(key: string, weak: boolean, sep: string, raw: string, after: string): boolean {
  const v = raw.slice(0, 1000).replace(/^[\\"'`(*]+/, '').replace(/[\\"'`)*.,;:!?]{1,20}$/, '');
  if (!/[a-z0-9]/i.test(v) || REF.test(v)) return false;
  const random = v.split(/\s+/).some(opaque);
  if (/^(?:key|pat)$/i.test(key)) return random && v.length >= 16; // plain words: only a long random value counts
  if (weak) return (random && !(v.length < 32 && /^[\da-f]+$/i.test(v))) // short hex: a commit or a byte pattern
    || (/^pass$/i.test(key) && sep === '=' && v.length > 5 && /^[a-z].*\d/i.test(v)); // PASS=hunter2, not PASS=12/13
  if (/tokens$/i.test(key) || /\n/.test(sep) || /\b(?:is|was)\b/i.test(sep)) return random;
  const flag = !/[:=]/.test(sep);
  if (flag && (!key.startsWith('--') || v.startsWith('-'))) return random; // --pass --verbose: the next option is no value
  if (WORD.test(v) || (/pwd$/i.test(key) && /^(?:[/~.]|[a-z]:[\\/])/i.test(v))) return false; // pwd is also a folder
  if (sep.includes('=') || /^\\?["']/.test(raw)) return true;
  if (/^[a-z]+(?:[-'’/._][a-z]+)*$/i.test(v)) { // words: a value only when nothing but the next option follows, else prose
    return !/[^s]s$/i.test(key) && !/^[A-Z]+(?:_[A-Z]+)+$/.test(v) && (/["']$/.test(raw) || /^[^\S\n]*(?:\n|$)/.test(after) || (flag && /^\s+[-|&;]/.test(after)));
  }
  return !/^\d{1,3}$/.test(v);
}
const literal = (v: string) => { const t = v.replace(/^[\\"']+/, ''); return !!t && !REF.test(t) && !WORD.test(t); };
const CUT = /(…|\.\.\.) ?\[\+\d+ chars\]\s*$/; // Claude Code caps prompts in hook input at 1,000 characters
const DONE = /^(completed|failed|killed|cancelled|stopped|error)$/i;


/** Times are ms. `next`: when it fires next, 0 = unknown. `from`: the dead process it ran in. `flat`: its line breaks are lost. */
export type Loop = { id: string; cron: string; prompt: string; recurring: boolean; at: number; next: number; wakeup?: boolean; flat?: boolean; from?: { pid: number; at: number } };
export type Agent = { id: string; desc: string; type: string; at: number; from?: { pid: number; at: number } };
type Event = { loop?: Loop; agent?: Agent; del?: string; stop?: boolean };
/** `seen`: journal lines already in loops and agents. `liveAt`: last save that had both live lists. `read`: how far the transcript was read. */
export type State = { session: string; savedAt: string; liveAt: number; seen: number; loops: Loop[]; agents: Agent[]; lostLoops: Loop[]; lostAgents: Agent[]; users: { at: number; text: string }[]; read: { file: string; offset: number }; adopted: string[] };
const EMPTY: State = { session: '', savedAt: '', liveAt: 0, seen: 0, loops: [], agents: [], lostLoops: [], lostAgents: [], users: [], read: { file: '', offset: 0 }, adopted: [] };
type Env = Record<string, string | undefined>;
const DAY = 24 * 3600e3;

export const redact = (s: string) => {
  const tail = CUT.exec(s)?.[0] ?? ''; // an open quote must not swallow the mark that says the prompt is cut
  let t = s.slice(0, s.length - tail.length);
  for (const re of FORMATS) t = t.replace(re, MARK);
  t = t.replace(/(?<=:\/\/)(?:[^\s\/@]*:([^\s\/]*)|[^\s\/@:]+)(?=@)/g, (m, pw) => ((pw === undefined ? opaque(m) : literal(pw)) ? MARK : m)); // scheme://user:password@host, scheme://token@host
  let out = ''; let from = 0;
  KEYED.lastIndex = 0;
  for (let m; (m = KEYED.exec(t));) {
    const g = m.groups!; const end = KEYED.lastIndex;
    if (g.key ? isSecret(g.key, !!g.weak && !/^--pass$/i.test(g.key), g.sep, g.val, t.slice(end, end + 40)) : g.cred.length >= 16 && opaque(g.cred)) { out += t.slice(from, m.index) + MARK; from = end; }
    else KEYED.lastIndex = m.index + (g.key ?? g.scheme).length; // what was read as its value may hold a key itself
  }
  t = out + t.slice(from);
  // curl -u user:password, mysql -p<password>, Cookie: name=value
  t = t.replace(/(\bcurl\b[^\n|;&]{0,400}?\s(?:-[a-zA-Z]*u\s*|--user[ =]\s*)["']?[^\s:"']*:)([^\s"']+)/g, (m, pre, v) => (literal(v) ? pre + MARK : m));
  t = t.replace(/(\b(?:mysql|mariadb)[\w-]*\b[^\n|;&]{0,400}?\s-p)(?!\d+:\d)("[^"\n]*"?|'[^'\n]*'?|[^\s"']+)/g, (m, pre, v) => (literal(v) ? pre + MARK : m));
  t = t.replace(/(\b(?:docker|podman)\s+login\b[^\n|;&]{0,400}?\s-p\s*|\bsshpass\s+-p\s*)("[^"\n]*"?|'[^'\n]*'?|[^\s"']+)/g, (m, pre, v) => (literal(v) ? pre + MARK : m));
  // Any other -p (mkdir, ssh, docker run, claude, git log) is mostly a path, port, commit or prompt: only a random value that is not hex counts.
  t = t.replace(/((?<![\w-])-p\s+["']?)([^\s"']+)/g, (m, pre, v) => (opaque(v) && !/^[\da-f]+$/i.test(v) && literal(v) ? pre + MARK : m));
  t = t.replace(/(?<=[?&]sig=)[^\s&"'`]+/g, (v) => (literal(v) ? MARK : v)); // Azure SAS
  t = t.replace(/(?:\bcookie["'\\]*\s*:|--cookie[ =])\s*["']?[^\s=;"']+=[^\s;"']*(?:;\s*[^\s=;"']+=[^\s;"']*)*/gi, (m) => m.replace(/(?<==)[^\s;"']+/g, (v) => (literal(v) ? MARK : v)));
  return t + tail;
};
const clean = (s: string, n: number) => redact(s).replace(/\s+/g, ' ').trim().slice(0, n); // redact first: half a secret no longer matches
export const pht = (d: Date) => stamp(d, cfg0);

function userText(o: any): string | null {
  const c = o.message?.content;
  const t = typeof c === 'string' ? c : Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')
    ? c.filter((b) => b?.type === 'text').map((b) => b.text).join(' ') : '';
  const s = redact(t).replace(/\s+/g, ' ').trim();
  if (!s || o.isMeta || o.isSidechain || o.isCompactSummary || /^<(task-notification|system-reminder|command-|local-command|user-prompt-submit-hook)/.test(s)) return null;
  return s.length > 200 ? `${s.slice(0, 200)}… [cut, ${s.length} characters]` : s;
}

/** The part of a transcript after the saved offset, or its last 4 MB. `made` is only a second source for full prompts. */
function transcript(file: string, read: State['read']) {
  const out = { users: [] as State['users'], dropped: [] as string[], made: [] as Loop[], read: { file: basename(file), offset: 0 } };
  if (!existsSync(file)) return out;
  const size = statSync(file).size;
  const from = read.file === out.read.file && read.offset <= size ? read.offset : Math.max(0, size - 4 * 2 ** 20);
  const buf = Buffer.alloc(size - from);
  const fd = openSync(file, 'r');
  try { readSync(fd, buf, 0, buf.length, from); } finally { closeSync(fd); }
  const end = buf.lastIndexOf(10) + 1; // a half-written last line waits for the next save
  out.read.offset = from + end;
  const calls = new Map<string, any>();
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
    if (!line.includes('"type":"user"') && !/"name":"Cron(?:Create|Delete)"/.test(line)) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const at = Date.parse(o.timestamp) || 0;
    const c = o.message?.content;
    if (Array.isArray(c)) for (const b of c) {
      if (b?.type === 'tool_use') calls.set(b.id, b);
      const call = b?.type === 'tool_result' && calls.get(b.tool_use_id);
      if (!call) continue;
      const text = JSON.stringify(b.content ?? '');
      if (call.name === 'CronDelete' && /No scheduled|Cancelled/i.test(text)) out.dropped.push(String(call.input?.id)); // not when the user refused the call
      const id = call.name === 'CronCreate' && /Scheduled [\w -]*?(?:job|task) (\w+)/.exec(text)?.[1];
      if (id) out.made.push({ id, cron: String(call.input?.cron), prompt: redact(String(call.input?.prompt)), recurring: call.input?.recurring !== false, at, next: 0 });
    }
    const text = o.type === 'user' && userText(o);
    if (text) out.users.push({ at, text });
  }
  return out;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  for (let i = 0; ; i++) try { return renameSync(tmp, file); } catch (e) { if (i > 8) { rmSync(tmp, { force: true }); throw e; } sleep(25); } // a virus scanner may hold it
}
const readJson = (file: string): any => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
/** No file is an empty state. A file that cannot be read (has a `code`) or is no state throws: saved over, its loops and `adopted` would be gone. */
function load(dir: string, key: string): State {
  for (let i = 0; ; i++) try {
    const s = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
    assert.equal(typeof s?.session, 'string');
    return { ...EMPTY, ...s };
  } catch (e: any) { if (e.code === 'ENOENT') return EMPTY; if (i > 3) throw e; sleep(25); } // a virus scanner may hold it // selftest-slow-ok: bounded retry pause, not a measurement
}
const peek = (dir: string, key: string): State | null => { try { return load(dir, key); } catch { return null; } };
/** False: unreadable now. A file that is no state (power cut) goes aside as bad-<key>..., never deleted; its process then starts again from its journal. */
function usable(dir: string, key: string): boolean {
  try { load(dir, key); return true; } catch (e: any) {
    if (e.code && e.code !== 'ERR_ASSERTION') return false;
    for (const x of ['.md', '.json']) try { renameSync(join(dir, key + x), join(dir, `bad-${key}-${Date.now()}${x}`)); } catch { /* absent or held */ } // selftest-slow-ok: timestamp in a file name
    return !existsSync(join(dir, key + '.json'));
  }
}
const keys = (dir: string) => [...new Set(readdirSync(dir).map((f) => /^(\d+-\w+)\.jsonl?$/.exec(f)?.[1] ?? '').filter(Boolean))];
const journal = (dir: string, key: string): Event[] => {
  const f = join(dir, key + '.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }) : [];
};

/** What a process had: its last save plus what its journal says since. */
function had(s: State, events: Event[]) {
  const loops = new Map(s.loops.map((l) => [l.id, l])); const agents = new Map(s.agents.map((a) => [a.id, a]));
  const noWakeup = () => { for (const l of loops.values()) if (l.wakeup) loops.delete(l.id); };
  for (const e of events.slice(s.seen)) {
    if (e.stop || e.loop?.wakeup) noWakeup(); // one wakeup at a time: the last call counts
    if (e.loop) loops.set(e.loop.id, e.loop);
    if (e.agent) agents.set(e.agent.id, e.agent);
    if (e.del) loops.delete(e.del);
  }
  return { loops: [...loops.values()], agents: [...agents.values()] };
}

/** Start time of a running process as in Claude Code's procStart (Windows file time); '' when unknown. */
function osStart(pid: number): string {
  if (process.platform !== 'win32') return '';
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)}).StartTime.ToFileTimeUtc()`], { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}
/** Unknown counts as alive: a live terminal's loops must never be offered as lost. */
function alive(key: string, sessions: string): boolean {
  const [pid, start] = key.split('-');
  if (!Number(pid)) return false;
  try { process.kill(Number(pid), 0); } catch (e: any) { return e.code === 'EPERM'; }
  const differs = (b?: string) => start !== 'x' && !!b && b !== start;
  return !differs(readJson(join(sessions, pid + '.json'))?.procStart) && !differs(osStart(Number(pid)));
}

/** Files of this claude process, or null when this is no main session of this checkout. */
function identify(inp: any, env: Env) {
  const tp = inp.transcript_path; const pid = Number(env.CLAUDE_PID);
  if (inp.agent_id || typeof tp !== 'string' || slug(basename(dirname(tp))) !== slug(ROOT) || /^sdk/.test(env.CLAUDE_CODE_ENTRYPOINT ?? '') || !pid) return null;
  const mem = join(dirname(tp), 'memory'); const dir = join(mem, 'auto-handoff'); const sessions = join(dirname(tp), '..', '..', 'sessions');
  mkdirSync(dir, { recursive: true });
  const start = readJson(join(sessions, pid + '.json'))?.procStart;
  // At the end of a session its file and process may be gone: then the saved state with this session id names the key.
  const key = start ? `${pid}-${start}` : keys(dir).find((k) => k.startsWith(pid + '-') && peek(dir, k)?.session === inp.session_id) ?? `${pid}-${osStart(pid) || 'x'}`;
  return { mem, dir, sessions, key };
}

/** The files of the v1 hook become the file of one more process, so adoption carries their loops. */
function migrate(mem: string, dir: string) {
  const [md, st] = [join(mem, 'auto-handoff.md'), join(mem, 'auto-handoff-state.json')];
  const text = existsSync(md) ? readFileSync(md, 'utf8') : '';
  const old = readJson(st);
  if (!old && (!text || text.includes('\nauto-handoff index v2\n'))) return;
  const conv = (l: any, i: number): Loop => ({ id: l.id || `wakeup-old${i}`, cron: String(l.cron), prompt: redact(String(l.prompt)), recurring: l.kind === 'cron' && !l.once, at: Date.parse(l.ts) || 0, next: 0, ...(l.kind === 'wakeup' ? { wakeup: true } : {}), ...(l.flat ? { flat: true } : {}) });
  // The first v1 had no state file, only lines like: - cron "7 * * * *" job ab12, launched 2026-12-19 20:01 PHT, prompt: text
  const listed = [...text.matchAll(/^- (?:cron "([^"]*)" job (\w+)|(wakeup \S+)), launched ([^,]*), prompt: (.*)$/gm)]
    .map((m) => ({ kind: m[3] ? 'wakeup' : 'cron', cron: m[1] ?? m[3], id: m[2], ts: m[4].replace(' PHT', '+08:00'), prompt: m[5], flat: true }));
  const savedAt = new Date(Date.parse(old?.at) || statSync(old ? st : md).mtimeMs).toISOString();
  const key = `${old?.owner?.pid ?? 0}-${old?.owner?.procStart ?? 'x'}`;
  if (!existsSync(join(dir, key + '.json'))) writeAtomic(join(dir, key + '.json'), JSON.stringify({ ...EMPTY, session: old?.owner?.session ?? '', savedAt,
    loops: (old?.loops ?? listed).map(conv), lostLoops: (old?.lost ?? []).map((l: any, i: number) => ({ ...conv(l, i + 100), from: { pid: l.from?.pid ?? 0, at: Date.parse(l.from?.at) || 0 } })),
    agents: (old?.agents ?? []).map((a: any) => ({ id: a.agentId ?? a.id, desc: redact(String(a.desc)), type: String(a.type), at: Date.parse(a.ts) || Date.parse(savedAt) })) }));
  for (const f of ['auto-handoff.md', 'auto-handoff-prev.md', 'auto-handoff-state.json']) if (existsSync(join(mem, f))) renameSync(join(mem, f), join(dir, 'old-' + f));
}

/** PostToolUse: the only place with the exact cron, full prompt and id. A failed call does not come here. */
function record(inp: any, file: string, now: number) {
  const i = inp.tool_input ?? {}; const r = inp.tool_response ?? {};
  const loop = (id: string, cron: string, more: object) => ({ loop: { id, cron, prompt: redact(String(i.prompt ?? '')), at: now, ...more } });
  const e = inp.tool_name === 'CronCreate' && r.id ? loop(r.id, i.cron, { recurring: r.recurring ?? i.recurring !== false, next: r.nextFireAt ?? 0 })
    : inp.tool_name === 'CronDelete' && r.id ? { del: r.id }
    : inp.tool_name === 'ScheduleWakeup' ? (i.stop === true ? { stop: true } : r.scheduledFor ? loop(`wakeup-${r.scheduledFor}`, `wakeup ${r.clampedDelaySeconds ?? i.delaySeconds}s`, { recurring: false, next: r.scheduledFor, wakeup: true }) : null)
    : inp.tool_name === 'Agent' && r.agentId && r.status === 'async_launched' ? { agent: { id: r.agentId, desc: clean(String(r.description ?? i.description ?? ''), 80), type: String(i.subagent_type ?? 'general-purpose'), at: now } } : null;
  if (e) appendFileSync(file, `\n${JSON.stringify(e)}\n`); // the first line end closes a line that a crash cut
}

/** A live list from Stop, or null when absent or malformed: that never means "nothing runs". */
const liveList = (x: unknown): any[] | null => (Array.isArray(x) && x.every((e) => typeof e?.id === 'string') ? x : null);
const samePrompt = (a: Loop, b: Loop) => {
  const [x, y] = [a, b].map((l) => l.prompt.replace(CUT, '').replace(/\s+/g, ' ').trim()); // a model that copies a prompt may change its line breaks
  return x === y || (CUT.test(b.prompt) && !!y && x.startsWith(y)) || (CUT.test(a.prompt) && !!x && y.startsWith(x));
};

/** Brings the own files up to date; `dead`: processes whose files may be adopted (the caller holds the lock). */
function update(me: NonNullable<ReturnType<typeof identify>>, inp: any, now: number, dead: string[]): State {
  const { dir, mem, key } = me;
  const prev = load(dir, key); const events = journal(dir, key); const own = had(prev, events);
  const t = transcript(inp.transcript_path, prev.read);
  const taken = new Set(keys(dir).flatMap((k) => peek(dir, k)?.adopted ?? []));
  const dropped = new Set(t.dropped);
  const [users, adopted, lostLoops, lostAgents] = [[...prev.users, ...t.users], [...prev.adopted], [...prev.lostLoops], [...prev.lostAgents]];
  for (const k of dead) if (!taken.has(k)) {
    const d = load(dir, k); const last = had(d, journal(dir, k));
    const from = { pid: Number(k.split('-')[0]), at: Date.parse(d.savedAt) || now };
    const end = d.read.file ? transcript(join(dirname(inp.transcript_path), d.read.file), d.read) : null; // what it did after its last save
    end?.dropped.forEach((id) => dropped.add(id));
    users.push(...d.users, ...(end?.users ?? []));
    lostLoops.push(...d.lostLoops, ...last.loops.map((l) => ({ ...l, from })));
    lostAgents.push(...d.lostAgents, ...last.agents.map((a) => ({ ...a, from })));
    adopted.push(k, ...d.adopted);
  }
  let { loops, agents } = own;
  const crons = liveList(inp.session_crons); const tasks = liveList(inp.background_tasks);
  if (crons) {
    const known = new Map([...own.loops, ...t.made, ...events.flatMap((e) => e.loop ?? [])].map((l) => [l.id, l]));
    loops = crons.map((c) => {
      const k = known.get(c.id) ?? [...known.values()].find((l) => l.wakeup && l.next === c.next_fire_at); // a wakeup call does not tell its job id
      return { id: c.id, cron: String(c.schedule ?? ''), prompt: k?.prompt ?? redact(String(c.prompt ?? '')), recurring: c.recurring !== false, at: k?.at ?? now, next: Number(c.next_fire_at) || 0, ...(c.loop ? { wakeup: true } : {}) };
    });
  }
  if (tasks) {
    const known = new Map(own.agents.map((a) => [a.id, a]));
    agents = tasks.filter((x) => !DONE.test(String(x.status ?? '')) && (known.has(x.id) || /agent|teammate|cloud/i.test(String(x.type ?? ''))))
      .map((x) => known.get(x.id) ?? { id: x.id, desc: clean(String(x.description ?? ''), 80), type: String(x.agent_type ?? x.type), at: now });
  }
  const back = [...loops, ...events.slice(prev.seen).flatMap((e) => e.loop ?? [])]; // also what was recreated and deleted again
  const s: State = {
    session: String(inp.session_id), savedAt: new Date(now).toISOString(), liveAt: crons && tasks ? now : prev.liveAt, seen: events.length, loops, agents, read: t.read,
    lostLoops: lostLoops.filter((l, i) => !dropped.has(l.id)
      && !back.some((b) => b.id === l.id || (samePrompt(l, b) && (b.cron === l.cron || !lostLoops.some((o) => o !== l && o.cron !== l.cron && samePrompt(o, l)))))
      && !lostLoops.slice(0, i).some((o) => o.id === l.id || (o.cron === l.cron && samePrompt(o, l)))
      && now < (l.recurring || l.wakeup || !l.next ? (l.at || l.from!.at) + 30 * DAY : l.next + DAY)),
    lostAgents: lostAgents.filter((a) => now - a.at < DAY && !agents.some((b) => b.id === a.id)),
    users: [...new Map(users.sort((a, b) => a.at - b.at).map((u) => [u.at + u.text, u])).values()].slice(-10),
    adopted: [...new Set(adopted)].filter((k) => existsSync(join(dir, k + '.json')) || existsSync(join(dir, k + '.jsonl'))),
  };
  const write = (lists: boolean) => { // the md first: a json with the same savedAt proves that both are complete
    writeAtomic(join(dir, key + '.md'), render(s, key, gitFacts(lists)));
    writeAtomic(join(dir, key + '.json'), JSON.stringify(s, null, 1));
  };
  write(false);
  writeAtomic(join(mem, 'auto-handoff.md'), index(dir));
  if (inp.hook_event_name === 'SessionEnd') write(true); // the git lists take seconds here, and a closing terminal may not wait
  return s;
}

/** Every event except PostToolUse. */
export function save(inp: any, env: Env = process.env, now = Date.now()): string { // selftest-slow-ok: default arg, event time
  const me = identify(inp, env);
  if (!me) return '';
  const { mem, dir, sessions, key } = me;
  if (inp.hook_event_name === 'PostToolUse') { record(inp, join(dir, key + '.jsonl'), now); return ''; }
  migrate(mem, dir);
  try { load(dir, key); } catch (e) { usable(dir, key); throw e; } // this save is lost, the next one works
  if (inp.hook_event_name !== 'SessionStart') { update(me, inp, now, []); return ''; }
  const taken = keys(dir).flatMap((k) => peek(dir, k)?.adopted ?? []);
  const dead = keys(dir).filter((k) => k !== key && !taken.includes(k) && !alive(k, sessions)); // slow, so before the lock
  const lock = join(dir, 'lock'); let held = false;
  for (let i = 0; i < 60 && !held; i++) try { mkdirSync(lock); held = true; } catch {
    try { if (Date.now() - statSync(lock).mtimeMs > 30e3) rmdirSync(lock); } catch { /* released meanwhile */ } // selftest-slow-ok: event time / retry pause, no PASS dependence
    sleep(50); // selftest-slow-ok: event time / retry pause, no PASS dependence
  }
  try {
    // What an unreadable file adopted is unknown, so then nothing is adopted, as without the lock: the next start does it. Dead processes' broken files go aside first.
    const sure = held && keys(dir).every((k) => k === key || taken.includes(k) || (dead.includes(k) ? usable(dir, k) : peek(dir, k)));
    const adopt = sure ? dead : []; const s = update(me, inp, now, adopt);
    if (held) for (const f of readdirSync(dir)) {
      const gone = /\.tmp$/.test(f) ? DAY : s.adopted.includes(f.replace(/\.\w+$/, '')) || f.startsWith('old-') ? 14 * DAY : Infinity;
      try { if (f !== 'lock' && Date.now() - statSync(join(dir, f)).mtimeMs > gone) rmSync(join(dir, f)); } catch { /* next time */ } // selftest-slow-ok: event time / retry pause, no PASS dependence
    }
    return startText(mem, key, s, inp.source, adopt.filter((k) => s.adopted.includes(k)).length);
  } finally { if (held) try { rmdirSync(lock); } catch { /* a throw here would drop the text; a lock that stays is stale after 30 s */ } }
}

function git(cwd: string, args: string[]): string {
  try { return execFileSync('git', args, { windowsHide: true, cwd, encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}
function gitFacts(lists: boolean): string[] {
  const L = [`- branch ${git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']) || '?'} @ ${git(ROOT, ['rev-parse', '--short', 'HEAD']) || '?'}`];
  if (!lists) return L;
  const since = Date.now() / 1000 - 6 * 3600; // selftest-slow-ok: wall clock only picks the 6 h git window, never asserted
  const recent = git(ROOT, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short) %(objectname:short) %(committerdate:unix)', 'refs/heads'])
    .split('\n').map((l) => l.split(' ')).filter((p) => p.length === 3 && Number(p[2]) > since).slice(0, 12);
  return [...L, `- worktrees: ${git(ROOT, ['worktree', 'list']).split('\n').filter(Boolean).length}`, '- branches committed in the last 6 h:', ...recent.map((p) => `  - ${p[0]} ${p[1]}`)];
}

const when = (ms: number) => (ms ? pht(new Date(ms)) : '?');
const title = (l: Loop) => `${l.recurring || l.wakeup ? '' : 'one-shot '}${l.wakeup ? 'self-paced loop, ' : ''}cron "${l.cron}" job ${l.id}`;
/** NOT RUNNING, or MISSED for a one-shot whose time has passed. A self-paced loop has a one-shot job, but is a loop. */
const lostMark = (l: Loop, now: number) => (l.wakeup ? 'NOT RUNNING, restart with /loop: ' : !l.recurring && l.next && l.next < now ? `MISSED (was due ${when(l.next)}): ` : 'NOT RUNNING: ');
export function loopText(l: Loop, before = ''): string {
  const label = l.prompt.includes(MARK) ? 'prompt ALTERED (a secret was removed): do not recreate as is, get the original from CronList or the user' : CUT.test(l.prompt) ? 'prompt (CUT, full text unknown)' : l.flat ? 'prompt (from the old hook: line breaks lost, words complete)' : 'full prompt';
  const fence = '~'.repeat(Math.max(4, ...(l.prompt.match(/~+/g) ?? []).map((f) => f.length + 1)));
  return `- ${before}${title(l)}, launched ${when(l.at)}${l.from ? `, last seen in claude process ${l.from.pid || '?'} at ${when(l.from.at)}` : ''}, ${label}:\n${fence}\n${l.prompt}\n${fence}`;
}

function render(s: State, key: string, gitLines: string[]): string {
  const now = Date.parse(s.savedAt);
  const agent = (a: Agent) => `${a.desc} [${a.type}] launched ${when(a.at)} id ${a.id}`;
  return [
    '---', `name: auto-handoff-${key}`, 'description: mechanical handoff of one claude process (loops, agents, last user messages, git)', 'type: project', `session: ${s.session}`, `savedAt: ${s.savedAt}`, '---',
    `# Auto handoff (${when(now)})`, 'Mechanical, not verified. Check CronList, ListAgents, git and queues before acting.',
    ...(s.liveAt === now ? [] : [`Loops and agents: last confirmed by Claude Code at ${when(s.liveAt)}, later changes from the journal.`]),
    '## Active loops (they survive /clear and die when the claude process ends)', ...(s.loops.length ? s.loops.map((l) => loopText(l)) : ['- none']),
    'After /clear: CronList; recreate a missing loop with the same cron and prompt, never two. A one-shot only if its time has not passed. An ALTERED or CUT prompt never as is.',
    ...(s.lostLoops.length ? ['## Loops of ended claude processes, not recreated yet', 'Recreate each with CronCreate (a self-paced loop with /loop) unless CronList shows it. The user stopped it: CronDelete its job id (the error is expected); that removes it here.', ...s.lostLoops.map((l) => loopText(l, lostMark(l, now)))] : []),
    `## Agents: ${s.agents.length} running at the last check`, ...s.agents.map((a) => `- RUNNING? ${agent(a)}`),
    ...(s.lostAgents.length ? ['## Agents that ended with their claude process (work may be half done)', ...s.lostAgents.map((a) => `- ENDED: ${agent(a)}`)] : []),
    '## Last user messages (oldest first)', ...s.users.map((u) => `- ${u.text}`), '## Git (main checkout)', ...gitLines,
  ].join('\n') + '\n';
}

function index(dir: string): string {
  const all = keys(dir).map((k) => ({ k, s: peek(dir, k) ?? EMPTY })).filter((x) => x.s.savedAt).sort((a, b) => b.s.savedAt.localeCompare(a.s.savedAt));
  const taken = new Set(all.flatMap((x) => x.s.adopted));
  return ['---', 'name: auto-handoff', 'description: index of the mechanical handoffs, one file per claude process; read after /clear', 'type: project', '---', 'auto-handoff index v2',
    'Read the file of your own session. The others belong to other terminals: never recreate their loops.',
    ...all.filter((x) => !taken.has(x.k)).map(({ k, s }) => `- session ${s.session || '?'} pid ${k.split('-')[0]} savedAt ${s.savedAt}: auto-handoff/${k}.md (${s.loops.length} loops, ${s.agents.length} agents, ${s.lostLoops.length} loops not running)`),
    ...(existsSync(join(dir, 'old-auto-handoff.md')) ? ['- last handoff of the old hook: auto-handoff/old-auto-handoff.md (its loops were carried over)'] : []),
    ...readdirSync(dir).filter((f) => f.startsWith('bad-')).map((f) => `- unreadable state, kept aside: auto-handoff/${f}`)].join('\n') + '\n';
}

export function newestReadFirst(memDir: string): string {
  try {
    const m = /^- \[[^\]]*\]\((?!(?:\.\/)?auto-handoff(?:\.md|\/))([^)]+)\)[^\n]*READ FIRST/m.exec(readFileSync(join(memDir, 'MEMORY.md'), 'utf8'));
    return m ? m[1] : '';
  } catch { return ''; }
}

/** Age of the newest handoff and the commits since the sha the mechanical file recorded at save; warns above 24 h. Code only. */
export function resumeNote(handoff: string, mechanical: string, now = Date.now(), commits = (sha: string) => Number(git(ROOT, ['rev-list', '--count', `${sha}..HEAD`]))): string {
  let at = 0; let md = '';
  try { at = statSync(handoff).mtimeMs; } catch { return ''; }
  try { md = readFileSync(mechanical, 'utf8'); } catch { /* no sha: age only */ }
  const h = (now - at) / 3600e3; const sha = /^- branch .* @ ([0-9a-f]{4,40})$/m.exec(md)?.[1];
  const n = sha ? commits(sha) : NaN;
  return `Handoff age: ${h < 1 ? Math.round(h * 60) + ' min' : h.toFixed(1) + ' h'}${Number.isFinite(n) ? `; ${n} commits on HEAD since it was saved (${sha})` : '; commits since save unknown'}.${h > 24 ? ' WARNING: older than 24 h, verify every fact before acting.' : ''}`;
}

function startText(mem: string, key: string, s: State, source: string, adopted: number): string {
  const file = join(mem, 'auto-handoff', key + '.md'); const rf = newestReadFirst(mem);
  const line = (l: Loop, before = '') => `- ${before}${title(l)}: ${clean(l.prompt, 100)}`;
  return [
    `Auto-handoff file of this session (${s.session}), the only one /handoff may use here: ${file}${adopted ? `; adopted ${adopted} ended processes` : ''}`,
    ...(source === 'clear' ? ['Session was cleared. Before anything else, read (do not dump them to the user):', `1. ${file} (mechanical: loops, agents, last user messages, git)`,
      `2. ${rf ? join(mem, rf) : 'the newest READ FIRST handoff listed in MEMORY.md'}`, '3. STATUS.md. Agents listed there may have finished; verify before acting.', resumeNote(rf ? join(mem, rf) : '', file)].filter(Boolean) : []),
    ...(s.loops.length ? ['Loops STILL RUNNING in this claude process (confirm with CronList, do not create them again):', ...s.loops.map((l) => line(l))] : []),
    ...(s.lostLoops.length ? [`Loops of ended claude processes, ${source === 'resume' ? 'which --resume may have restored. Call CronList first: a loop it shows is running, whatever the mark here or in the file says, so do not create it again. Tell the user which ones it does not show' : 'not recreated yet. Tell the user'}. Full prompts and what to do: ${file}`, ...s.lostLoops.map((l) => line(l, lostMark(l, Date.parse(s.savedAt))))] : []),
    ...(s.lostAgents.length ? [`${s.lostAgents.length} agents ended with their claude process; they are listed in ${file}`] : []),
  ].join('\n');
}

function selfCheck() {
  const d = mkdtempSync(join(tmpdir(), 'ah-'));
  try {
    const render = (o: { loops: Loop[] }, _?: unknown) => o.loops.map((l) => loopText(l)).join('\n');
    const tip = null; const loop = (prompt: string): Loop => ({ id: 'j', cron: '* * * * *', prompt: redact(prompt), recurring: true, at: 0, next: 0 });
    const C = ['Qx4', 'fake', 'Vb9'].join(''); const digits = '0123456789'.repeat(3); const hex = '9f3a71c0'.repeat(4);
    // Fake secrets are joined at run time so that no token-shaped literal is in this file.
    const X = ['Zq7', 'hunter', 'Kp2'].join('');
    const b64 = Buffer.from('user:' + X).toString('base64');
    const pem = (end: string) => ['-----BEGIN', ' PRIVATE KEY-----\n', X, '\n', end].join('');
    const END = ['-----END', ' PRIVATE KEY-----'].join('');
    const jwt = ['ey' + 'J' + X + X, 'ey' + 'J' + X, X].join('.');
    for (const v of [`aws_secret_access_key = ${X}`, `secretKey: ${X}`, `{"clientSecret":"${X}"}`, `the password is ${X}`, `run --token ${X}`, `--api-key "a ${X}"`,
      `Authorization: Basic ${b64}`, `Authorization: Basic ${X}`, `"Authorization": "Bearer ${X}"`, `curl Basic ${b64}`, `https://user:${X}@host/p`, `redis://:${X}@host`,
      `password: "a b ${X}"`, `password: 'a b ${X}'`, `password: "a b ${X}`, `{\\"password\\": \\"a b ${X}\\"}`, `API key: ${X}`, ['xo' + 'xb', '12345678', X].join('-'),
      ['gl' + 'pat', X + X].join('-'), ['np' + 'm', (X + X + X).slice(0, 36)].join('_'), jwt, pem(END), pem('')]) {
      const got = redact(`before ${v} \nafter`);
      assert.ok(!got.includes(X) && !got.includes(b64) && got.startsWith('before '), got.replaceAll(X, '<X>'));
      if (v !== pem('')) assert.ok(got.endsWith('after'), got);
      assert.equal(redact(got), got); // saved text is redacted again on every save
    }
    for (const v of ['use fewer tokens per agent', 'max_tokens: 4096, --max-tokens 4096', 'Token discipline: one task', 'the token is expired', 'pass it with --token or not', 'docker login --password-stdin host',
      'basic auth, bearer auth', 'http://localhost:8080/@vite and git@github.com:o/r', 'ssh://git@github.com/o/r', 'no secrets in the diff', 'key: value']) assert.equal(redact(v), v);
    assert.match(redact(`password: "a b ${X}… [+510 chars]`), /^\[secret removed\]… \[\+510 chars\]$/);
    const t0 = performance.now(); redact('a-'.repeat(200000)); redact('token '.repeat(50000)); redact('eyJ'.repeat(100000)); // selftest-slow-ok: catches quadratic matching only
    assert.ok(performance.now() - t0 < 3000); // selftest-slow-ok: event time / retry pause, no PASS dependence
    const proj = join(d, 'projects', slug(ROOT)); const mem = join(proj, 'memory'); const dir = join(mem, 'auto-handoff'); const sess = join(d, 'sessions');
    const T0 = Date.UTC(2026, 11, 20, 1);
    const reset = () => { for (const x of [proj, sess]) { rmSync(x, { recursive: true, force: true }); mkdirSync(x, { recursive: true }); } };
    const proc = (pid: number, procStart: string) => writeFileSync(join(sess, pid + '.json'), JSON.stringify({ pid, procStart }));
    const tpOf = (sid: string) => join(proj, sid + '.jsonl');
    const say = (sid: string, ...ls: object[]) => appendFileSync(tpOf(sid), ls.map((l) => JSON.stringify(l) + '\n').join(''));
    const user = (text: string, min = 0) => ({ type: 'user', timestamp: new Date(T0 + min * 60e3).toISOString(), message: { content: text } });
    const failedDelete = (id: string) => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'd' + id, name: 'CronDelete', input: { id } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'd' + id, is_error: true, content: `No scheduled job with id '${id}'` }] } }];
    const run = (ev: string, pid: number, sid: string, more: object = {}, min = 0, entry = 'cli') =>
      save({ hook_event_name: ev, session_id: sid, transcript_path: tpOf(sid), ...more }, { CLAUDE_PID: String(pid), CLAUDE_CODE_ENTRYPOINT: entry }, T0 + min * 60e3);
    const create = (pid: number, sid: string, id: string, prompt: string, cron = '*/30 * * * *', more = {}) =>
      run('PostToolUse', pid, sid, { tool_name: 'CronCreate', tool_input: { cron, prompt }, tool_response: { id, recurring: true, nextFireAt: T0 + 1800e3, ...more } });
    const cron = (id: string, prompt = 'p', more = {}) => ({ id, schedule: '*/30 * * * *', recurring: true, prompt, next_fire_at: T0 + 1800e3, ...more });
    const stop = (pid: number, sid: string, crons: object[], tasks: object[] = [], min = 0) => run('Stop', pid, sid, { session_crons: crons, background_tasks: tasks }, min);
    const st = (k: string) => readJson(join(dir, k + '.json')) as State; const md = (k: string) => readFileSync(join(dir, k + '.md'), 'utf8');
    const ids = (l: { id: string }[]) => l.map((x) => x.id).join();
    const [A, B, D] = [4111111, 4222222, 4333333]; const [a, b, c] = [A, B, D].map((p) => `${p}-1`); // no such processes
    const fresh = () => { reset(); for (const p of [A, B, D]) proc(p, '1'); };
    const long = 'cycle\n' + 'y'.repeat(1500) + ' END'; const cut = long.slice(0, 1000) + '… [+510 chars]';
    const cases: Record<string, () => void> = {
      '1 references and prose stay': () => {
        for (const v of ['GH_TOKEN="$PERSONAL_GITHUB_TOKEN" gh pr comment 3', 'x --token $TOKEN', 'x --token "${TOKEN}" y', 'the token is loaded from env', 'secrets: none', 'Secrets: never print them', 'Token: see docs',
          'GH_TOKEN=$(gh auth token) gh pr list', '$env:GH_TOKEN = $env:PERSONAL_TOKEN; gh', 'set TOKEN=%GH_TOKEN%', 'password: ${DB_PASSWORD}', 'curl -H "Authorization: Bearer $TOKEN" https://h/x', '{"token":"${TOKEN}"}',
          'TOKEN: ${{ secrets.GH_TOKEN }}', 'curl "https://h/?token=$T&page=2"', 'git push https://x-access-token:${GH_TOKEN}@github.com/o/r', 'curl -u "$USER:$PASS" https://h', 'curl -u bob https://h', 'mysql -u root -p"$DB_PASS" db', 'mysql -P3306 -p db',
          'DB_PASS=$PW', 'PASS=12 FAIL=0, first_pass=true', 'cd x; pwd=/tmp/bob', 'Cookie: session=$SESSION', 'the cookie: see docs', 'https://alice@host/x', 'my password manager, the password is now required', 'the password is Argon2id-hashed', 'the token is in APP.exe',
          'global-only-performance-patch', 'pass --token explicitly in each call', 'token == null', 'GH_TOKEN=\nrun the loop', 'the basic infrastructure-as-code setup', 'tokens: cache-read/cache-write split', 'hf_hub_download']) {
          assert.equal(redact(v), v);
          assert.match(render({ launches: [], users: [], loops: [loop(v)] }, tip), /full prompt:/);
        }
      },
      '1 altered loop is labelled': () => {
        const r = render({ launches: [], users: [], loops: [loop('GH_TOKEN=' + X + ' gh pr list')] }, tip);
        assert.match(r, /ALTERED.*do not recreate as is/i); assert.doesNotMatch(r, /full prompt:/);
      },
      '2 token formats and key=value': () => {
        for (const v of [['sk', 'live', C + C].join('_'), 'AI' + 'za' + C + digits, 'hf' + '_' + C + C, ['S' + 'G', C + C, C + C].join('.'), 'AccountKey=' + C + '==;x', 'DB_PASS=' + C, 'DB_PASS=swordfish', 'MYSQL_PWD=' + C, 'pwd=' + C, 'pwd=swordfish',
          'curl -s -u bob:' + C + ' https://h', 'curl -ubob:' + C, 'curl --user "bob:' + C + '" https://h', 'mysql -u root -p' + C + ' db', "mysqldump -p'" + C + "' db", 'https://' + C + '@host/x', 'Cookie: session=' + C, 'curl --cookie "a=$A; session=' + C + '"',
          'my password ' + C, 'password is now ' + C, 'password: swordfish', 'password=swordfish', 'x --password swordfish -v', 'GH_TOKEN="$A-' + C + '"', 'TOKEN=${A:-' + C + '}', 'TOKEN=$T&password=' + C]) {
          const got = redact(v + '\nafter');
          assert.ok(!got.includes(C), got.replaceAll(C, '<C>')); assert.doesNotMatch(got, /swordfish/);
          assert.match(got, /\[secret removed\][^]*\nafter$/); assert.equal(redact(got), got);
        }
      },
      '3 added secret forms': () => {
        for (const v of [`use token ${hex} for the api`, `docker login -u bob -p ${C} host`, `sshpass -p ${C} ssh h`, `sshpass -p'${C}' ssh h`, `key=${hex}`, `my PAT: ${hex}`, `https://x.blob.core.windows.net/c?sv=1&sig=${C}%2Babc%3D`,
          `https://discord.com/api/webhooks/123456/${C}`]) {
          const got = redact(v); assert.ok(!got.includes(C) && !got.includes(hex) && got.includes(MARK), v.slice(0, 20)); assert.equal(redact(got), got);
        }
        for (const v of ['basic AbcMono123 setup', 'docker login -p "$PW" host', 'sshpass -p $PW ssh h', 'key=value, key=Ctrl+F12', 'PAT: see docs', 'docker run -p 8080:80 x', 'x?sig=$SIG']) assert.equal(redact(v), v);
      },
      '4 live list, full prompt, cut prompt, absent list': () => {
        fresh(); create(A, 's1', 'ja', long); create(A, 's1', 'jb', 'b');
        run('PostToolUse', A, 's1', { tool_name: 'ScheduleWakeup', tool_input: { prompt: long + 'W' }, tool_response: { scheduledFor: T0 + 60e3, clampedDelaySeconds: 60 } });
        run('PostToolUse', A, 's1', { tool_name: 'Agent', tool_input: {}, tool_response: { status: 'async_launched', agentId: 'ag', description: 'work' } });
        stop(A, 's1', [cron('ja', cut), cron('ju', cut), cron('jw', cut, { recurring: false, loop: true, next_fire_at: T0 + 60e3 })], Array.from({ length: 20 }, (_, i) => ({ id: i ? 'ag' + i : 'ag', type: 'subagent', status: 'running' })));
        assert.equal(ids(st(a).loops), 'ja,ju,jw'); assert.deepEqual(st(a).loops.map((l) => l.prompt), [long, cut, long + 'W']);
        assert.match(md(a), /CUT, full text unknown/); assert.equal(md(a).match(/RUNNING\?/g)!.length, 20); assert.match(md(a), /RUNNING\? work/);
        for (const bad of [{}, { session_crons: null }, { session_crons: [{ id: 5 }] }]) { run('Stop', A, 's1', bad, 5); assert.equal(ids(st(a).loops), 'ja,ju,jw'); }
        assert.match(md(a), /last confirmed/); assert.ok(md(a).includes(`savedAt: ${st(a).savedAt}\n`) && md(a).includes('session: s1\n'));
        stop(A, 's1', []); assert.equal(ids(st(a).loops), '');
      },
      '5 /clear keeps the loop': () => {
        fresh(); create(A, 's1', 'ja', long); say('s1', user('hello', 1), user('z'.repeat(300), 2)); stop(A, 's1', [cron('ja', cut)]); run('SessionEnd', A, 's1');
        const text = run('SessionStart', A, 's2', { source: 'clear' }, 3);
        assert.match(text, /STILL RUNNING[^]*job ja/); assert.doesNotMatch(text, /NOT RUNNING/); assert.equal(st(a).session, 's2'); assert.equal(st(a).loops[0].prompt, long);
        assert.match(md(a), /- hello\n- z+… \[cut, 300 characters\]/); assert.match(readFileSync(join(mem, 'auto-handoff.md'), 'utf8'), /session s2 pid 4111111 /);
      },
      '6 crash, adoption once, recreate, delete, late write': () => {
        fresh(); create(A, 's1', 'ja', long); create(A, 's1', 'jb', 'other', '5 * * * *'); stop(A, 's1', [cron('ja', cut), cron('jb', 'other')]);
        create(A, 's1', 'jc', 'late'); run('PostToolUse', A, 's1', { tool_name: 'CronDelete', tool_response: { id: 'jb' } }); say('s1', user('last words', 4)); // killed in the middle of a turn
        const text = run('SessionStart', B, 's2', { source: 'startup' }, 5);
        assert.match(text, /NOT RUNNING[^\n]*job ja/); assert.equal(ids(st(b).lostLoops), 'ja,jc'); assert.equal(ids(st(b).loops), ''); assert.match(md(b), /last words/);
        rmSync(join(sess, A + '.json')); run('SessionEnd', A, 's1', {}, 6); // the closed terminal's hook ends late
        assert.equal(run('SessionStart', D, 's9', { source: 'startup' }, 6).split('job ja').length, 2); assert.deepEqual(st(c).adopted.sort(), [a, b]);
        create(D, 's9', 'jn', long); say('s9', ...failedDelete('jc')); stop(D, 's9', [cron('jn', cut)], [], 7);
        assert.equal(ids(st(c).lostLoops), ''); assert.equal(ids(st(c).loops), 'jn');
      },
      '7 a live terminal is not adopted': () => {
        fresh(); const start = osStart(process.ppid) || 'x'; proc(process.ppid, start); create(process.ppid, 's1', 'ja', 'p');
        assert.doesNotMatch(run('SessionStart', B, 's2', { source: 'startup' }), /job ja|adopted/); assert.deepEqual(st(b).adopted, []);
        if (start === 'x') return;
        proc(process.ppid, '7'); create(process.ppid, 's3', 'jr', 'r'); // an old key on a pid that now has another program
        assert.match(run('SessionStart', D, 's4', { source: 'startup' }), /job jr/);
      },
      '8 claude -p, sub-agents and other folders save nothing': () => {
        fresh(); run('SessionStart', A, 's1', {}, 0, 'sdk-cli'); run('Stop', A, 's1', { agent_id: 'x', session_crons: [] });
        save({ hook_event_name: 'Stop', transcript_path: join(d, 'projects', 'else', 's.jsonl') }, { CLAUDE_PID: '1' }); save({}); assert.ok(!existsSync(mem));
      },
      '9 expiry': () => {
        fresh(); create(A, 's1', 'old', 'o'); create(A, 's1', 'one', 'x', '9 9 9 9 *', { recurring: false, nextFireAt: T0 + 60e3 });
        assert.match(run('SessionStart', B, 's2', {}, 60), /MISSED[^\n]*job one/); stop(B, 's2', [], [], 60 * 26); assert.equal(ids(st(b).lostLoops), 'old');
        stop(B, 's2', [], [], 60 * 24 * 31); assert.equal(ids(st(b).lostLoops), '');
      },
      '10 files of the old hook': () => {
        fresh(); mkdirSync(mem); writeFileSync(join(mem, 'auto-handoff.md'), '# x\n- cron "7 * * * *" job ab12, launched 2026-12-19 20:01 PHT, prompt: do it\n');
        assert.match(run('SessionStart', A, 's1', {}), /NOT RUNNING: cron "7 \* \* \* \*" job ab12: do it/); assert.match(md(a), /job ab12[^\n]*line breaks lost/); assert.doesNotMatch(md(a), /full prompt/); assert.ok(existsSync(join(dir, 'old-auto-handoff.md')));
        fresh(); mkdirSync(mem); writeFileSync(join(mem, 'auto-handoff-state.json'), JSON.stringify({ owner: { session: 's0', pid: A, procStart: '1' }, at: new Date(T0).toISOString(), agents: [], loops: [{ kind: 'cron', id: 'j1', cron: '1 * * * *', ts: '', prompt: 'one' }], lost: [{ kind: 'wakeup', id: 'j2', cron: 'wakeup 60s', ts: '', prompt: 'two', from: { pid: 5, at: new Date(T0).toISOString() } }] }));
        run('SessionStart', B, 's1', {}); assert.equal(ids(st(b).lostLoops), 'j2,j1'); assert.match(md(b), /job j1,[^\n]*full prompt/);
      },
      '11 lock and pruning': () => {
        fresh(); create(A, 's1', 'ja', 'p'); mkdirSync(join(dir, 'lock')); utimesSync(join(dir, 'lock'), 1, 1); run('SessionStart', B, 's2'); assert.deepEqual(st(b).adopted, [a]); assert.ok(!existsSync(join(dir, 'lock')));
        utimesSync(join(dir, a + '.jsonl'), 1, 1); run('SessionStart', B, 's2'); assert.ok(!existsSync(join(dir, a + '.jsonl'))); assert.equal(ids(st(b).lostLoops), 'ja');
      },
      '12 the start text names the own file': () => {
        fresh(); create(A, 's1', 'ja', 'p'); stop(A, 's1', []); // nothing lost, but a process ended
        const text = run('SessionStart', B, 's2', { source: 'startup' }); assert.ok(text.includes(join(dir, b + '.md')) && text.includes('(s2)')); assert.match(text, /^[^\n]*; adopted 1 ended processes$/);
        assert.match(run('SessionStart', B, 's2', { source: 'resume' }), /^[^\n]*4222222-1\.md$/);
      },
      '12 --resume may have restored the loops': () => {
        fresh(); create(A, 's1', 'ja', 'p'); stop(A, 's1', [cron('ja')]); rmSync(join(sess, A + '.json'));
        assert.match(run('SessionStart', B, 's1', { source: 'resume' }), /--resume may have restored\. Call CronList first[^]*job ja/);
        stop(B, 's1', [cron('ja')]); assert.equal(ids(st(b).loops), 'ja'); assert.equal(ids(st(b).lostLoops), ''); // Claude Code brings it back with the same id
        fresh(); create(A, 's1', 'ja', 'p'); rmSync(join(sess, A + '.json')); assert.doesNotMatch(run('SessionStart', B, 's2', { source: 'startup' }), /--resume/);
      },
      '13 a lock that cannot be released keeps the text': () => {
        fresh(); create(A, 's1', 'ja', 'p');
        const inp = { hook_event_name: 'SessionStart', session_id: 's2', transcript_path: tpOf('s2'), get source() { rmdirSync(join(dir, 'lock')); return 'startup'; } };
        assert.match(save(inp, { CLAUDE_PID: String(B), CLAUDE_CODE_ENTRYPOINT: 'cli' }, T0), /NOT RUNNING[^\n]*job ja/);
      },
      '14 a broken state file': () => {
        const bad = () => readdirSync(dir).filter((f) => f.startsWith('bad-') && f.endsWith('.json')); const tear = (k: string, t = '{"session": "s1", "lo') => writeFileSync(join(dir, k + '.json'), t);
        for (const torn of ['{"session": "s1", "lo', '', '\0\0\0', 'null']) {
          fresh(); create(A, 's1', 'ja', long); run('SessionStart', B, 's2'); stop(B, 's2', []); tear(b, torn); // own: not saved over, next save works
          assert.throws(() => stop(B, 's2', [])); assert.ok(!existsSync(join(dir, b + '.json'))); assert.equal(readFileSync(join(dir, bad()[0]), 'utf8'), torn);
          stop(B, 's2', [cron('jb')]); assert.equal(ids(st(b).loops), 'jb'); assert.match(readFileSync(join(mem, 'auto-handoff.md'), 'utf8'), /kept aside: auto-handoff\/bad-/);
          assert.match(run('SessionStart', D, 's3'), /job ja/); // the loop it had adopted is offered again
        }
        fresh(); create(A, 's1', 'ja', long); stop(A, 's1', [cron('ja', cut)]); tear(a); stop(B, 's2', []); // of a dead process: others go on, its journal is adopted
        assert.match(run('SessionStart', B, 's2'), /adopted 1 ended[^]*job ja/); assert.equal(bad().length, 1); assert.equal(st(b).lostLoops[0].prompt, long);
        const start = osStart(process.ppid) || 'x'; const live = process.ppid + '-' + start; // of a live one: left alone, nothing adopted until it is whole again
        fresh(); proc(process.ppid, start); create(process.ppid, 's1', 'jl', 'p'); create(A, 's0', 'ja', 'p'); tear(live);
        assert.doesNotMatch(run('SessionStart', B, 's2'), /job/); assert.equal(bad().length, 0); assert.throws(() => stop(process.ppid, 's1', []));
        assert.match(run('SessionStart', B, 's2'), /job ja/);
      },
      '15 a self-paced loop after a crash': () => {
        fresh(); stop(A, 's1', [cron('jw', '/loop look', { recurring: false, loop: true, next_fire_at: T0 + 60e3 })]);
        assert.match(run('SessionStart', B, 's2', {}, 60), /NOT RUNNING, restart with \/loop: self-paced loop[^\n]*job jw/); assert.doesNotMatch(md(b), /MISSED/);
        stop(B, 's2', [], [], 60 * 24 * 29); assert.equal(ids(st(b).lostLoops), 'jw'); stop(B, 's2', [], [], 60 * 24 * 31); assert.equal(ids(st(b).lostLoops), '');
      },
      '16 recreated with other white space': () => {
        fresh(); create(A, 's1', 'ja', 'one\n\n  two'); run('SessionStart', B, 's2'); assert.equal(st(b).lostLoops[0].prompt, 'one\n\n  two');
        create(B, 's2', 'jn', 'one two\n'); stop(B, 's2', [cron('jn', 'one two\n')]); assert.equal(ids(st(b).lostLoops), ''); assert.equal(st(b).loops[0].prompt, 'one two\n');
      },
      '17 weak secret words': () => {
        for (const v of ['PASS=' + C, 'PASS=hunter2', '--pass ' + C, '--pass swordfish -v', '--pass=hunter2', 'foo -p ' + C, "foo -p '" + C + "'", 'pw: hunter2', 'DB_PW=swordfish', 'auth=' + C, '{"auth":"' + C + '"}', 'credentials: ' + C, 'SECRET_KEY_BASE=' + hex, 'signature=' + hex]) {
          const got = redact('a ' + v + '\nafter'); assert.ok(got.includes(MARK) && ![C, hex, 'hunter2', 'swordfish'].some((x) => got.includes(x)), v.slice(0, 18)); assert.match(got, /^a [^]*\nafter$/); assert.equal(redact(got), got);
        }
        for (const v of ['PASS=12 FAIL=0', 'PASS=12/13', 'PASS=12of13', 'PASS: rc1219b-smoke', 'pass=all', 'PASS=$PW', 'PASS="$PW"', '--pass "$PW" -v', '--pass --verbose', '--first-pass only', 'a pass through the code', 'pw: $PW', 'auth=$AUTH', 'auth=oauth2', 'auth: basic', 'credentials: see docs/1018-plan.md',
          'credentials: ~/.aws/credentials', '--credentials file.json -v', 'signature=$SIG', 'signature: 558BEC83E4F883EC', 'signature=sha256', 'mkdir -p /c/Users/bob/a1b2/c3d4', 'ssh -p 2222 h', 'docker run -p 8080:80 x', 'git show -p ' + hex, 'claude -p "do it"', 'foo -p $PW', 'cp -p A1b2.txt d']) assert.equal(redact(v), v);
      },
      '18 the index is no READ FIRST handoff': () => {
        fresh(); mkdirSync(mem); writeFileSync(join(mem, 'MEMORY.md'), '- [Auto](auto-handoff.md) READ FIRST\n- [x](./auto-handoff/1-1.md) READ FIRST\n- [New](handoff-9.md) READ FIRST\n');
        assert.equal(newestReadFirst(mem), 'handoff-9.md'); assert.match(run('SessionStart', A, 's1', { source: 'clear' }), /2\. [^\n]*handoff-9\.md/);
      },
    };
    cases['resume note: age, drift, 24 h warning'] = () => {
      const h = join(d, 'age-live.md'); const m = join(d, 'age-md.md');
      writeFileSync(h, 'x'); writeFileSync(m, '## Git\n- branch master @ abc1234\n');
      const t = statSync(h).mtimeMs;
      assert.equal(resumeNote(h, m, t + 5 * 60e3, () => 3), 'Handoff age: 5 min; 3 commits on HEAD since it was saved (abc1234).');
      assert.match(resumeNote(h, m, t + 30 * 3600e3, () => 0), /30\.0 h; 0 commits.*WARNING: older than 24 h/);
      assert.match(resumeNote(h, join(d, 'none.md'), t + 3600e3, () => 1), /1\.0 h; commits since save unknown\.$/);
      assert.equal(resumeNote(join(d, 'none.md'), m), '');
    };
    const broken: string[] = [];
    for (const [name, check] of Object.entries(cases)) try { check(); } catch (e: any) { broken.push(name + ': ' + String(e?.stack).slice(0, 500)); }
    assert.equal(broken.join('\n'), '');
    console.log('auto-handoff self-check ok');
  } finally { rmSync(d, { recursive: true, force: true }); }
}

// Hook-only entry: importing this file must not read stdin.
if (process.argv[1] && basename(process.argv[1]) === 'auto-handoff.ts') {
  if (process.argv.includes('--self-check')) selfCheck();
  else try {
    const inp = JSON.parse(readFileSync(0, 'utf8'));
    const additionalContext = save(inp);
    if (additionalContext) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }));
  } catch (e) { if (process.env.AH_DEBUG) console.error(e); }
}
