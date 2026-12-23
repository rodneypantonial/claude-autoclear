// PreToolUse hook for Write and Edit (2026-12-21). Enforces (rules moved here from the handoff skill):
//   STATUS.md: <= 12288 bytes, exactly the sections Standing, Now, After v0.3.6 (## headings), exactly one "### " block under "## Now".
//   memory handoff-live.md (inside a memory folder): <= 8192 bytes (liveCap).
//   A status file of unknown layout (statusSections missing or empty) has no rule: any size, any tool.
// Archive copies (.claude/status-archive-*) are never checked. An Edit that only shrinks an already too big file passes on the size rule.
// Auto-clear mod: status-trim.ts only moves "### " blocks out of STATUS.md (never grows it, keeps the sections), so it needs no check of its own.
// Bash/PowerShell: a command that WRITES to STATUS.md / handoff-live.md is refused (the result cannot be computed from a shell line): redirects (> >> 1> &>), tee, cp/mv/install/Copy-Item/Move-Item
// with it as destination, sed -i / perl -i, truncate, dd of=, Set-Content/Add-Content/Out-File/Clear-Content. Reads and archive paths pass.
// shortcut: regex/token scan, no shell parser: misses node -e / python writes, variables or globs holding the path, paths with spaces in quotes, a heredoc body that mentions "> STATUS.md" is a false positive; add a parser if agents route around it.
// Registered in .claude/settings.json (matcher Write|Edit|Bash|PowerShell), resolved via the git common dir like memory-guard.ts.  node .claude/hooks/handoff-size-guard.ts --self-check  (--self-test too)
// Fail open on a hook error (bad input).
import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, merge } from './config.ts';

export const STATUS_CAP = 12288;
export const LIVE_CAP = 8192;
// Caps, sections and the status file name come from .claude/claude-autoclear.json (hooks/config.ts). No config file = nothing is enforced.
let cfg = loadConfig();
const FIX = 'Archive the old file to .claude/status-archive-<MMDD>-<HHMM>.md first (never git add it), then REPLACE the ## Now block with the one new handoff; keep STATUS.md within its size cap. See the handoff skill "Writing a handoff".';

export const kind = (p: string): 'status' | 'live' | null => {
  const q = p.replace(/\\/g, '/');
  if (/\/status-archive-[^/]*$/i.test(q)) return null;
  if (q.slice(q.lastIndexOf('/') + 1) === cfg.statusFile) return 'status';
  if (/\/memory\/handoff-live\.md$/.test(q)) return 'live';
  return null;
};

// rule violation of the final text, or null
export function check(k: 'status' | 'live', text: string): string | null {
  if (!cfg.exists) return null;
  const size = Buffer.byteLength(text);
  const SECTIONS = cfg.statusSections;
  if (k === 'live') return size > cfg.liveCap ? `handoff-live.md would be ${size} bytes, limit ${cfg.liveCap}. It holds only the auto-clear line, loops, running agents, half-done steps and new decisions; do not repeat STATUS.md.` : null;
  if (!SECTIONS.length) return null;
  if (size > cfg.statusCap) return `${cfg.statusFile} would be ${size} bytes, limit ${cfg.statusCap}. ${FIX}`;
  let fence = false, sec = '', blocks = 0;
  const heads: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    if (/^## /.test(line)) { heads.push(line.slice(3).trim()); sec = heads[heads.length - 1]; }
    else if (/^### /.test(line) && sec.startsWith('Now')) blocks++;
  }
  const ok = heads.length === SECTIONS.length && SECTIONS.every((s, i) => heads[i].startsWith(s));
  if (!ok) return `${cfg.statusFile} needs exactly the sections ${SECTIONS.map(x => `"## ${x}"`).join(', ')} in that order; found [${heads.join(' | ')}]. ${FIX}`;
  if (blocks !== 1) return `${cfg.statusFile} has ${blocks} "### " blocks under "## Now", it must have exactly 1. ${FIX}`;
  return null;
}

const SHELL_MSG = 'Handoff rule: use the Write/Edit tool for STATUS.md/handoff-live.md so the size rules can be checked; archive copies go to .claude/status-archive-*.md';
const isTarget = (t: string) => {
  if (!cfg.exists) return false;
  const q = t.replace(/^["']+|["']+$/g, '').replace(/\\/g, '/');
  const base = q.slice(q.lastIndexOf('/') + 1);
  return (cfg.statusSections.length > 0 && base.toLowerCase() === cfg.statusFile.toLowerCase()) || (/^handoff-live\.md$/i.test(base) && (!q.includes('/') || /(^|\/)memory\//i.test(q)));
};
// refusal reason for a shell command line, or null
export function shellWrites(cmd: string): string | null {
  const c = cmd.replace(/"[^"\n]*\s[^"\n]*"|'[^'\n]*\s[^'\n]*'/g, '""').replace(/&>/g, '>').replace(/>&\s*\d?/g, ' ');
  for (const m of c.matchAll(/>>?\s*(["']?[^\s"'|;&<>()]+["']?)/g)) if (isTarget(m[1])) return SHELL_MSG;
  for (const seg of c.split(/\|\||&&|[;|&\n]/)) {
    const tk = seg.trim().split(/\s+/).filter(Boolean);
    while (tk.length && /^\w+=/.test(tk[0])) tk.shift();
    if (!tk.length) continue;
    const w = tk[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    const args = tk.slice(1);
    const pos = args.filter(a => !a.startsWith('-'));
    let hit = false;
    if (w === 'tee' || w === 'truncate' || /^(set-content|add-content|out-file|clear-content|sc|ac)$/.test(w)) hit = args.some(isTarget);
    else if (/^(cp|mv|install|copy|move|copy-item|move-item|ci|mi)$/.test(w)) {
      const d = args.findIndex(a => /^-destination$/i.test(a));
      hit = d >= 0 ? isTarget(args[d + 1] ?? '') : pos.length > 1 && isTarget(pos[pos.length - 1]);
    } else if (w === 'sed' || w === 'perl') hit = args.some(a => (w === 'sed' ? /^-[a-z]*i/ : /^-[a-z]*i/).test(a) && !a.startsWith('--')) && pos.some(isTarget);
    else if (w === 'dd') hit = args.some(a => a.startsWith('of=') && isTarget(a.slice(3)));
    if (hit) return SHELL_MSG;
  }
  return null;
}

export function decide(tool: string, input: { command?: string; file_path?: string; content?: string; old_string?: string; new_string?: string; replace_all?: boolean }, current: () => string | null): string | null {
  if ((tool === 'Bash' || tool === 'PowerShell') && typeof input.command === 'string') return shellWrites(input.command);
  if ((tool !== 'Write' && tool !== 'Edit') || !input.file_path) return null;
  const k = kind(input.file_path);
  if (!k) return null;
  const cur = tool === 'Edit' ? current() : null;
  let text: string;
  if (tool === 'Write') text = input.content ?? '';
  else {
    const o = input.old_string ?? '';
    if (cur === null || !o || !cur.includes(o)) return null; // the tool itself fails on this
    const n = input.new_string ?? '';
    text = input.replace_all ? cur.split(o).join(n) : cur.replace(o, () => n);
  }
  const why = check(k, text);
  if (why && cur !== null && Buffer.byteLength(text) < Buffer.byteLength(cur) && /bytes, limit/.test(why)) return null; // shrinking edit
  return why ? `Handoff rule: ${why}` : null;
}

function selfCheck() {
  cfg = merge({ statusSections: ['Standing', 'Now', 'After v0.3.6'] });
  const good = '# S\n\n## Standing\nx\n\n## Now\n\n### 2026-12-21 10:00 UTC, t\nbody\n\n## After v0.3.6\ny\n';
  const run = (tool: string, p: string, extra: object, cur: string | null = null) => decide(tool, { file_path: p, ...extra }, () => cur);
  const S = 'C:\\repo\\STATUS.md';
  const L = 'C:\\Users\\<user>\\.claude\\projects\\C--Users-x-proj\\memory\\handoff-live.md';
  assert.equal(run('Write', S, { content: good }), null, 'valid allowed');
  assert.ok(run('Write', S, { content: good + 'x'.repeat(STATUS_CAP) })?.includes('limit 12288'), 'oversize blocked');
  assert.ok(run('Write', S, { content: good.replace('body\n', 'body\n\n### 2026-12-21 11:00 UTC, u\nz\n') })?.includes('2 "### "'), 'two blocks blocked');
  assert.ok(run('Write', S, { content: good.replace('## After v0.3.6\ny\n', '') })?.includes('sections'), 'missing section blocked');
  assert.ok(run('Write', S, { content: good.replace('## Standing', '## Standing now') }) === null, 'prefix match ok');
  assert.equal(run('Write', S, { content: good.replace('body', '```\n## fake\n### fake\n```') }), null, 'fenced headings ignored');
  assert.ok(run('Edit', S, { old_string: 'body', new_string: 'x'.repeat(STATUS_CAP) }, good)?.includes('limit'), 'edit over limit blocked');
  assert.equal(run('Edit', S, { old_string: 'x'.repeat(100), new_string: '' }, good + 'x'.repeat(STATUS_CAP)), null, 'shrinking edit passes');
  assert.ok(run('Edit', S, { old_string: 'body', new_string: 'a\n### b', replace_all: true }, good)?.includes('2 "### "'), 'edit adding block blocked');
  assert.equal(run('Write', 'C:\\repo\\.claude\\status-archive-1221-1000.md', { content: 'x'.repeat(50000) }), null, 'archive allowed');
  assert.equal(run('Write', 'C:\\repo\\docs\\STATUS-template.md', { content: 'x'.repeat(50000) }), null, 'template untouched');
  assert.ok(run('Write', L, { content: 'x'.repeat(9000) })?.includes('limit 8192'), 'handoff-live 9 KB blocked');
  assert.equal(run('Write', L, { content: 'x'.repeat(8192) }), null, 'handoff-live at cap');
  assert.equal(run('Write', 'C:\\repo\\handoff-live.md', { content: 'x'.repeat(5000) }), null, 'outside memory folder untouched');
  assert.equal(decide('Read', { file_path: S }, () => null), null);
  assert.equal(decide('Write', {}, () => null), null, 'no path');
  const deny = ['echo x > STATUS.md', 'echo x >> STATUS.md', 'cat a 1> ./STATUS.md', 'foo &> STATUS.md', 'echo x | tee STATUS.md', 'echo x | tee -a "C:/r/STATUS.md"', 'cp new.md STATUS.md', 'mv /tmp/n STATUS.md',
    'install -m 644 n STATUS.md', 'sed -i s/a/b/ STATUS.md', 'sed -i.bak -e s/a/b/ STATUS.md', 'perl -pi -e s/a/b/ STATUS.md', 'truncate -s 0 STATUS.md', 'dd if=a of=STATUS.md', 'cd r && echo x > status.md',
    'echo x > ~/.claude/projects/p/memory/handoff-live.md', 'cp a handoff-live.md', 'git show HEAD:STATUS.md > STATUS.md'];
  for (const c of deny) assert.equal(shellWrites(c), SHELL_MSG, 'bash deny: ' + c);
  const denyPs = ['Set-Content STATUS.md "x y"', 'Set-Content -Path STATUS.md -Value x', 'Add-Content -Path .\\STATUS.md -Value x', '"x" | Out-File STATUS.md', 'Out-File -FilePath STATUS.md', 'Copy-Item new.md STATUS.md',
    'Copy-Item -Path n.md -Destination STATUS.md', 'Move-Item n.md -Destination C:\\r\\STATUS.md', 'Clear-Content STATUS.md', '"x" > STATUS.md', '"x" >> STATUS.md'];
  for (const c of denyPs) assert.equal(shellWrites(c), SHELL_MSG, 'ps deny: ' + c);
  const allow = ['cat STATUS.md', 'head -50 STATUS.md', 'grep Now STATUS.md', 'wc -c STATUS.md', 'Get-Content STATUS.md', 'Select-String Now STATUS.md', 'cp STATUS.md .claude/status-archive-1221-1400.md',
    'mv STATUS.md .claude/status-archive-1221-1400.md', 'echo "see STATUS.md" > /tmp/x', 'echo see STATUS.md', 'git add STATUS.md', 'git diff STATUS.md', 'echo x > .claude/status-archive-1221-1400.md', 'echo x > handoff-live-archive-1221.md',
    'cp a handoff-live-archive-1.md', 'echo x > docs/STATUS-template.md', 'echo x > docs/handoff-live.md', 'node a.ts 2>&1 | tee out.log', 'cp STATUS.md /tmp/s && echo done', 'sed s/a/b/ STATUS.md', 'sed -n 1,5p STATUS.md',
    'echo "write > STATUS.md later"', 'Copy-Item STATUS.md .claude\\status-archive-1.md', 'Copy-Item -Path STATUS.md -Destination x.md'];
  for (const c of allow) assert.equal(shellWrites(c), null, 'allow: ' + c);
  assert.equal(decide('Bash', { command: 'echo x > STATUS.md' }, () => null), SHELL_MSG);
  assert.equal(decide('PowerShell', { command: 'Get-Content STATUS.md' }, () => null), null);
  assert.equal(decide('Bash', {}, () => null), null, 'no command');
  cfg = loadConfig('/nonexistent-dir-x'); // no config file: nothing enforced
  assert.equal(run('Write', S, { content: 'x'.repeat(50000) }), null, 'no config: oversize passes');
  assert.equal(shellWrites('echo x > STATUS.md'), null, 'no config: shell write passes');
  for (const c of [{}, { statusSections: [] }]) { // a config file, but the layout is unknown
    cfg = merge({ ...c, statusCap: 100 });
    assert.equal(run('Write', S, { content: 'x'.repeat(50000) }), null, 'no sections: oversize passes');
    assert.equal(shellWrites('echo x > STATUS.md'), null, 'no sections: shell write passes');
    assert.ok(run('Write', L, { content: 'x'.repeat(9000) })?.includes('limit 8192'), 'no sections: handoff-live still capped');
    assert.equal(shellWrites('cp a handoff-live.md'), SHELL_MSG, 'no sections: handoff-live shell write denied');
  }
  cfg = merge({ statusFile: 'NOTES.md', statusCap: 100, statusSections: ['Now'] });
  assert.ok(run('Write', 'C:\\r\\NOTES.md', { content: 'x'.repeat(200) })?.includes('limit 100'), 'custom file and cap');
  assert.equal(run('Write', S, { content: 'x'.repeat(200) }), null, 'STATUS.md not special when renamed');
  console.log('handoff-size-guard self-check ok');
}

if (process.argv.includes('--self-check') || process.argv.includes('--self-test')) selfCheck();
else if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const ti = input.tool_input ?? {};
    const reason = decide(input.tool_name, ti, () => (ti.file_path && existsSync(ti.file_path) ? readFileSync(ti.file_path, 'utf8') : null));
    if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  } catch (e) {
    process.stderr.write(`handoff-size-guard: hook error, allowing: ${(e as Error).message}\n`);
  }
}
