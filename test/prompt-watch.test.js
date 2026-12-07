import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

// The watcher runs against a fake `claude` executable and a fake CLIProxyAPI
// server. Nothing here reaches the real Claude Code, :8317 or the network.

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'prompt-watch.js')

const POSTER = `
const body = process.env.FAKE_FIXTURE_TEXT
const url = process.env.ANTHROPIC_BASE_URL + '/v1/messages'
const headers = { 'content-type': 'application/json' }
await fetch(url, { method: 'POST', headers, body: JSON.stringify({ small: true }) }).catch(() => {})
await fetch(url, { method: 'POST', headers, body }).catch(() => {})
`

const FAKE_CLAUDE = `#!/bin/sh
echo "$@" >> "$FAKE_LOG"
if [ "$1" = "--version" ]; then echo "$FAKE_VERSION (Claude Code)"; exit 0; fi
[ -n "$FAKE_NOPOST" ] && exit 0
echo "cwd=$(pwd) key=$ANTHROPIC_API_KEY" >> "$FAKE_LOG"
FAKE_FIXTURE_TEXT="$(cat "$FAKE_FIXTURE")" exec "$FAKE_NODE" "$FAKE_POSTER"
`

const NOTIFIER = `#!/bin/sh
echo "$@" >> "$FAKE_NOTIFY_LOG"
`

const cleanups = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()()
})

function fixture(lines) {
  return {
    model: 'claude-opus-4-8',
    max_tokens: 32000,
    stream: true,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    context_management: { edits: [] },
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.337.abc;' },
      { type: 'text', text: lines.join('\n') + '\n' + 'filler line\n'.repeat(250) },
    ],
    tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object' } }],
    messages: [{ role: 'user', content: 'ping' }],
  }
}

const BASE_LINES = ['You are Claude Code.', 'Rule one.', 'Rule two.']

async function startCliproxy(status) {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) })
      res.writeHead(state.status, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  const state = { status, requests }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise((resolve) => server.close(resolve)))
  state.url = `http://127.0.0.1:${server.address().port}`
  return state
}

async function setup({ status = 200, key = 'test-key' } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'prompt-watch-'))
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
  const cliproxy = await startCliproxy(status)
  const files = {
    claude: join(base, 'claude'),
    notifier: join(base, 'notify'),
    poster: join(base, 'poster.mjs'),
    fixture: join(base, 'fixture.json'),
    log: join(base, 'claude.log'),
    notifyLog: join(base, 'notify.log'),
    dir: join(base, 'state'),
  }
  writeFileSync(files.claude, FAKE_CLAUDE)
  writeFileSync(files.notifier, NOTIFIER)
  writeFileSync(files.poster, POSTER)
  for (const f of [files.claude, files.notifier]) chmodSync(f, 0o755)
  const env = {
    PATH: process.env.PATH,
    HOME: base,
    CLAUDE_BIN: files.claude,
    CLAUDE_PROXY_NOTIFY_BIN: files.notifier,
    CLAUDE_PROXY_PROMPT_WATCH_DIR: files.dir,
    CLAUDE_PROXY_PROMPT_WATCH_CAPTURE_TIMEOUT_MS: '10000',
    CLIPROXY_BASE_URL: cliproxy.url,
    FAKE_LOG: files.log,
    FAKE_NOTIFY_LOG: files.notifyLog,
    FAKE_FIXTURE: files.fixture,
    FAKE_POSTER: files.poster,
    FAKE_NODE: process.execPath,
    ...(key ? { CLIPROXY_KEY: key } : {}),
  }
  const ctx = { files, env, cliproxy }
  setPrompt(ctx, BASE_LINES)
  return ctx
}

function setPrompt(ctx, lines) {
  writeFileSync(ctx.files.fixture, JSON.stringify(fixture(lines)))
}

function runWatch(ctx, extraEnv = {}) {
  const child = spawn(process.execPath, [SCRIPT], {
    env: { ...ctx.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out })))
}

const read = (ctx, name) => readFileSync(join(ctx.files.dir, name), 'utf-8')
const result = (ctx) => JSON.parse(read(ctx, 'result.json'))
const notifyCalls = (ctx) => (existsSync(ctx.files.notifyLog) ? readFileSync(ctx.files.notifyLog, 'utf-8') : '')

test('exits immediately when the version matches last-version', async () => {
  const ctx = await setup()
  mkdirSync(ctx.files.dir, { recursive: true })
  writeFileSync(join(ctx.files.dir, 'last-version'), '2.1.337\n')
  const r = await runWatch(ctx, { FAKE_VERSION: '2.1.337' })
  assert.equal(r.code, 0)
  assert.equal(readFileSync(ctx.files.log, 'utf-8').trim(), '--version')
  assert.equal(ctx.cliproxy.requests.length, 0)
  assert.ok(!existsSync(join(ctx.files.dir, 'result.json')))
})

test('first run captures, sends one probe and records ok', async () => {
  const ctx = await setup()
  const r = await runWatch(ctx, { FAKE_VERSION: '2.1.337' })
  assert.equal(r.code, 0, r.out)
  assert.equal(ctx.cliproxy.requests.length, 1)
  const res = result(ctx)
  assert.equal(res.status, 'ok')
  assert.equal(res.httpStatus, 200)
  assert.equal(res.version, '2.1.337')
  assert.equal(read(ctx, 'last-version').trim(), '2.1.337')
  assert.match(read(ctx, 'system-2.1.337.txt'), /Rule one\./)
  assert.ok(!read(ctx, 'system-2.1.337.txt').includes('billing-header'))
  assert.equal(read(ctx, 'system-latest.txt'), read(ctx, 'system-2.1.337.txt'))
  assert.ok(!existsSync(join(ctx.files.dir, 'pending-notice.txt')))
  assert.equal(notifyCalls(ctx), '')
  assert.match(readFileSync(ctx.files.log, 'utf-8'), new RegExp(`cwd=.*${ctx.files.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/cwd key=dummy`))
})

test('a new version with the same prompt is unchanged and sends no probe', async () => {
  const ctx = await setup()
  await runWatch(ctx, { FAKE_VERSION: '2.1.337' })
  const r = await runWatch(ctx, { FAKE_VERSION: '2.1.338' })
  assert.equal(r.code, 0, r.out)
  assert.equal(ctx.cliproxy.requests.length, 1)
  assert.equal(result(ctx).status, 'unchanged')
  assert.equal(result(ctx).previousVersion, '2.1.337')
  assert.equal(read(ctx, 'last-version').trim(), '2.1.338')
  assert.ok(!existsSync(join(ctx.files.dir, 'pending-notice.txt')))
})

test('a changed prompt rejected with 429 is blocked, noticed and notified', async () => {
  const ctx = await setup()
  await runWatch(ctx, { FAKE_VERSION: '2.1.337' })
  const before = read(ctx, 'system-latest.txt')
  setPrompt(ctx, ['You are Claude Code.', 'Rule two.', 'Rule three.'])
  ctx.cliproxy.status = 429
  const r = await runWatch(ctx, { FAKE_VERSION: '2.1.340' })
  assert.equal(r.code, 0, r.out)
  assert.equal(ctx.cliproxy.requests.length, 2)
  const res = result(ctx)
  assert.equal(res.status, 'blocked')
  assert.equal(res.httpStatus, 429)
  assert.equal(res.previousVersion, '2.1.337')
  assert.deepEqual(res.diffSummary, { added: 1, removed: 1 })
  const diff = read(ctx, 'diff-2.1.340.txt')
  assert.match(diff, /^-Rule one\.$/m)
  assert.match(diff, /^\+Rule three\.$/m)
  assert.equal(read(ctx, 'last-version').trim(), '2.1.340')
  assert.equal(read(ctx, 'system-latest.txt'), before)
  const notice = read(ctx, 'pending-notice.txt')
  assert.match(notice, /2\.1\.340/)
  assert.match(notice, /429/)
  assert.match(notice, /diff-2\.1\.340\.txt/)
  assert.match(notice, /Claude Code가 업데이트될 때/)
  assert.match(notifyCalls(ctx), /display notification/)
})

test('without CLIPROXY_KEY a changed prompt is changed-unverified and not probed', async () => {
  const ctx = await setup({ key: null })
  const r = await runWatch(ctx, { FAKE_VERSION: '2.1.337' })
  assert.equal(r.code, 0, r.out)
  assert.equal(ctx.cliproxy.requests.length, 0)
  assert.equal(result(ctx).status, 'changed-unverified')
  assert.ok(existsSync(join(ctx.files.dir, 'pending-notice.txt')))
  assert.match(notifyCalls(ctx), /display notification/)
  assert.equal(read(ctx, 'last-version').trim(), '2.1.337')
})

test('the probe uses the watcher model, one user message and keeps system and tools', async () => {
  const ctx = await setup({ status: 429 })
  await runWatch(ctx, { FAKE_VERSION: '2.1.337' })
  assert.equal(ctx.cliproxy.requests.length, 1)
  const [req] = ctx.cliproxy.requests
  const sent = fixture(BASE_LINES)
  assert.equal(req.url, '/v1/messages')
  assert.equal(req.headers['x-api-key'], 'test-key')
  assert.equal(req.body.model, 'gemini-2.5-flash-lite')
  assert.equal(req.body.max_tokens, 64)
  assert.equal(req.body.stream, false)
  for (const key of ['thinking', 'output_config', 'context_management']) assert.ok(!(key in req.body))
  assert.deepEqual(req.body.messages, [{ role: 'user', content: 'Reply with exactly: pong' }])
  assert.deepEqual(req.body.system, sent.system)
  assert.deepEqual(req.body.tools, sent.tools)

  await runWatch(ctx, {
    FAKE_VERSION: '2.1.338',
    CLAUDE_PROXY_PROMPT_WATCH_MODEL: 'gemini-test',
  })
  assert.equal(ctx.cliproxy.requests.length, 2)
  assert.equal(ctx.cliproxy.requests[1].body.model, 'gemini-test')
})

test('a capture failure is recorded as error with exit code 0', async () => {
  const ctx = await setup()
  const r = await runWatch(ctx, { FAKE_VERSION: '2.1.337', FAKE_NOPOST: '1' })
  assert.equal(r.code, 0, r.out)
  assert.equal(ctx.cliproxy.requests.length, 0)
  assert.equal(result(ctx).status, 'error')
  assert.ok(result(ctx).message)
  assert.match(notifyCalls(ctx), /display notification/)
})
