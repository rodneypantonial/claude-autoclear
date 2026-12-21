// Moves the oldest "### " blocks under "## Now" of a too long STATUS.md to <its folder>/.claude/status-archive-<UTC time>.md.
// node status-trim.ts <STATUS.md> [limit in bytes]   exit 0: done (prints what moved) or nothing to do (prints nothing); 1: nothing changed, says why
// node status-trim.ts --self-check
import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const LIMIT = 20_000 // bytes, about 6k tokens
const read = (file: string) => readFileSync(file, 'latin1') // one character per byte: slices keep every byte, and length is the size

/** Where the blocks of "## Now" start (newest first) and where the section ends. Throws on any other layout. */
function layout(text: string): { blocks: number[]; end: number } {
  const heads: { at: number; text: string }[] = []
  let fence = ''
  let at = 0
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2]) fence = ''
    } else if (mark) fence = mark[1]
    else if (/^#{1,3} /.test(line)) heads.push({ at, text: line })
    at += raw.length + 1
  }
  const tops = heads.filter(h => !h.text.startsWith('###'))
  if (tops[0]?.text.startsWith('# ')) tops.shift()
  const [standing, now, after] = tops
  if (tops.length !== 3 || standing.text !== '## Standing' || now.text !== '## Now' || !after.text.startsWith('## After v')) {
    throw new Error('unknown layout, want "## Standing", "## Now", "## After v..." in this order and no other "## " heading')
  }
  const blocks = heads.filter(h => h.at > now.at && h.at < after.at)
  if (text.slice(text.indexOf('\n', now.at), blocks[0]?.at ?? after.at).trim()) throw new Error('unknown layout, text under "## Now" before its first "### " block')
  // Every heading needs the time of docs/STATUS-template.md: without it, or in another time zone, the last block may be the newest
  const times = blocks.map(b => /^### (\d{4}-\d\d-\d\d \d\d:\d\d) UTC\b/.exec(b.text)?.[1] ?? '')
  if (blocks.length > 1 && times.includes('')) {
    throw new Error(`cannot tell which block is the oldest, ${times.filter(t => !t).length} of ${blocks.length} headings under "## Now" do not start with "### YYYY-MM-DD HH:MM UTC"`)
  }
  if (times.some((t, i) => i > 0 && t > times[i - 1])) throw new Error('the blocks under "## Now" are not newest first')
  return { blocks: blocks.map(b => b.at), end: after.at }
}

function trim(file: string, limit: number, now = new Date(), beforeSwap = () => {}): string {
  const old = read(file)
  if (old.length <= limit) return ''
  const { blocks, end } = layout(old)
  let keep = blocks.length
  while (keep > 1 && old.length - (end - blocks[keep - 1]) > limit) keep--
  if (keep > 1) keep--
  if (keep === blocks.length) throw new Error(`${old.length} bytes, over ${limit}, but no old block to move: shorten it by hand`)
  const moved = old.slice(blocks[keep], end)
  const left = old.slice(0, blocks[keep]) + old.slice(end)

  const dir = join(dirname(file), '.claude')
  mkdirSync(dir, { recursive: true })
  const name = `status-archive-${now.toISOString().slice(0, 19).replace(/:/g, '')}.md`
  const archive = join(dir, name)
  const temp = join(dir, `.tmp-status-trim-${process.pid}`) // same disk, so the rename is atomic
  closeSync(openSync(archive, 'wx')) // an existing archive is never touched
  try {
    const want = `# Moved out of STATUS.md (old, newest first)\n\n${moved}`
    writeFileSync(archive, want, { encoding: 'latin1', flush: true })
    if (read(archive) !== want) throw new Error('the archive does not read back as written')
    writeFileSync(temp, left, { encoding: 'latin1', flush: true })
    if (read(temp) !== left) throw new Error('the new STATUS.md does not read back as written')
    beforeSwap()
    // shortcut: a write between this check and the rename (well under 1 ms) is lost, use a lock if STATUS.md ever gets several writers
    if (read(file) !== old) throw new Error('it was changed meanwhile')
    renameSync(temp, file)
  } catch (err) {
    rmSync(temp, { force: true })
    rmSync(archive, { force: true })
    throw err
  }
  return `moved ${blocks.length - keep} of ${blocks.length} blocks from STATUS.md to .claude/${name}${left.length > limit ? `, still ${left.length} bytes (limit ${limit}): shorten it by hand` : ''}`
}

function selfCheck() {
  const root = mkdtempSync(join(tmpdir(), 'status-trim-'))
  const at = new Date('2026-01-02T03:04:05Z')
  let n = 0
  const head = '# Status\n\n## Standing\n- rule \u00e9\u2713\n### not a block\n\n## Now\n'
  const tail = '## After v0.3.6\n- later\n### not a block either\n'
  const block = (i: number, size = 300) => `### 2026-01-01 0${i}:00 UTC, b${i}\n${'x'.repeat(size)}\u2713\n\n`
  const status = (blocks: string[]) => head + blocks.join('') + tail
  const five = status([5, 4, 3, 2, 1].map(i => block(i)))
  /** Runs one trim in a new folder; `said` is the message or the error. */
  const run = (text: string, limit: number, swap?: (file: string) => void, setup?: (dir: string) => void) => {
    const dir = join(root, String(n++))
    mkdirSync(dir)
    const file = join(dir, 'STATUS.md')
    writeFileSync(file, text)
    setup?.(dir)
    let said = '', isError = false
    try { said = trim(file, limit, at, () => swap?.(file)) } catch (err) { isError = true; said = String(err) }
    const files = existsSync(join(dir, '.claude')) ? readdirSync(join(dir, '.claude')) : []
    return { said, isError, after: readFileSync(file, 'utf8'), files, archive: files[0] ? readFileSync(join(dir, '.claude', files[0]), 'utf8') : '' }
  }
  const refused = (text: string, why: RegExp) => {
    const r = run(text, 100)
    assert.ok(r.isError)
    assert.match(r.said, why)
    assert.equal(r.after, text)
    assert.deepEqual(r.files, [])
  }
  try {
    // At the limit: nothing; one byte over: exactly the oldest block goes. CRLF stays.
    for (const text of [five, five.replace(/\n/g, '\r\n')]) {
      const size = Buffer.byteLength(text)
      assert.deepEqual(run(text, size), { said: '', isError: false, after: text, files: [], archive: '' })
      for (const [limit, left] of [[size - 1, 4], [size - 700, 2], [10, 1]]) {
        const r = run(text, limit)
        const cut = text.indexOf(`### 2026-01-01 0${5 - left}:00`)
        const end = text.indexOf('## After')
        assert.equal(r.isError, false)
        assert.deepEqual(r.files, ['status-archive-2026-01-02T030405.md'])
        assert.equal(r.after, text.slice(0, cut) + text.slice(end))
        assert.ok(r.archive.endsWith(`\n\n${text.slice(cut, end)}`)) // nothing lost
        assert.equal(/shorten it by hand/.test(r.said), limit === 10)
      }
    }
    // A heading in a code fence is text
    const fenced = status([block(3), `### 2026-01-01 02:00 UTC, b2\n\`\`\`\`md\n## Now\n\`\`\`\n### no\n\`\`\`\`\n`, block(1)])
    assert.match(run(fenced, 10).said, /moved 2 of 3/)

    refused(five.replace('## Standing', '## Handoff'), /unknown layout/)
    refused(five.replace('## After v0.3.6', '## Now'), /unknown layout/)
    refused(five + '## More\n', /unknown layout/)
    refused(tail + head + block(1), /unknown layout/)
    refused(five.replace('## Now\n', '## Now\nloose text\n'), /before its first/)
    refused(five.replace('## Now\n', '```\n## Now\n'), /unknown layout/)
    refused(status([block(1), block(2)]), /not newest first/)
    // No time in the heading, in all or one of them, or another time zone: the order is not known
    refused(five.replace(/### 2026-01-01 0(\d):00 UTC, b\d/g, '### TOPIC, ~1$1:50 PHT 01-01'), /cannot tell which .* 5 of 5/)
    refused(five.replace('### 2026-01-01 01:00 UTC', '### TOPIC'), /cannot tell which .* 1 of 5/)
    refused(five.replace('01:00 UTC', '01:00 PHT'), /cannot tell which .* 1 of 5/)
    refused(status([block(1)]), /no old block/)
    refused(status([]), /no old block/)

    // Changed meanwhile: the other writer's text stays, no archive is left
    const raced = run(five, 1000, file => writeFileSync(file, five + 'new\n'))
    assert.match(raced.said, /changed meanwhile/)
    assert.equal(raced.after, five + 'new\n')
    assert.deepEqual(raced.files, [])
    // The archive name is taken: that file and STATUS.md stay
    const taken = run(five, 1000, undefined, dir => {
      mkdirSync(join(dir, '.claude'))
      writeFileSync(join(dir, '.claude/status-archive-2026-01-02T030405.md'), 'older')
    })
    assert.match(taken.said, /EEXIST/)
    assert.equal(taken.after, five)
    assert.equal(taken.archive, 'older')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  console.log('status-trim self-check OK')
}

const [arg, limit] = process.argv.slice(2)
if (arg === '--self-check') selfCheck()
else {
  try {
    if (!arg || (limit && !(Number(limit) > 0))) throw new Error('usage: node status-trim.ts <STATUS.md> [limit in bytes]')
    const said = trim(resolve(arg), Number(limit) || LIMIT)
    if (said) console.log(said)
  } catch (err) {
    console.log(`STATUS.md not trimmed: ${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  }
}
