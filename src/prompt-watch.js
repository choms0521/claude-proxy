#!/usr/bin/env node
// Claude Code system prompt watcher. Captures the prompt that `claude -p`
// sends (to a local stub, so nothing leaves the machine), compares it with
// the last snapshot and, when it changed, sends ONE probe to CLIProxyAPI to
// see whether the config.yaml rewrite rules still let it through.
// See docs/launcher.md ("Claude Code 업데이트 감지").
import { spawn, execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const env = process.env
const STATE = env.CLAUDE_PROXY_PROMPT_WATCH_DIR || join(ROOT, '.claude-proxy', 'prompt-watch')
const CLAUDE_BIN = env.CLAUDE_BIN || 'claude'
const CLIPROXY_BASE_URL = (env.CLIPROXY_BASE_URL || 'http://127.0.0.1:8317').replace(/\/+$/, '')
const PROBE_MODEL = env.CLAUDE_PROXY_PROMPT_WATCH_MODEL || 'gemini-2.5-flash-lite'
const CAPTURE_TIMEOUT_MS = Number(env.CLAUDE_PROXY_PROMPT_WATCH_CAPTURE_TIMEOUT_MS) || 60000
const PROBE_TIMEOUT_MS = 90000
const MIN_CAPTURE_BYTES = 2000
const DOC_HINT = "docs/gemini-setup.md의 'Claude Code가 업데이트될 때'"

const path = (name) => join(STATE, name)
const readText = (name) => (existsSync(path(name)) ? readFileSync(path(name), 'utf-8') : null)
const write = (name, text) => writeFileSync(path(name), text)
const log = (msg) => appendFileSync(path('watch.log'), `${new Date().toISOString()} ${msg}\n`)

function runCapture(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15000, ...options }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)))
  })
}

async function readVersion() {
  const out = await runCapture(CLAUDE_BIN, ['--version'])
  const version = out.trim().split(/\s+/)[0]
  if (!version) throw new Error('claude --version printed nothing')
  return version
}

// Local stub that answers every request with a 400 and keeps the first big
// POST /v1/messages body (the main model request).
function startStub(onCapture) {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      if (req.method === 'POST' && req.url.startsWith('/v1/messages') && raw.length > MIN_CAPTURE_BYTES) {
        try { onCapture(JSON.parse(raw.toString('utf-8'))) } catch { /* not JSON */ }
      }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'captured' } }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function killGroup(child) {
  for (const target of [-child.pid, child.pid]) {
    try { process.kill(target, 'SIGKILL') } catch { /* already gone */ }
  }
}

async function captureRequest() {
  mkdirSync(path('cwd'), { recursive: true })
  let finish
  const done = new Promise((resolve, reject) => { finish = { resolve, reject } })
  const server = await startStub((body) => finish.resolve(body))
  const childEnv = {
    ...env,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    ANTHROPIC_API_KEY: 'dummy',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
  }
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']) {
    delete childEnv[name]
  }
  const child = spawn(CLAUDE_BIN, ['-p', 'ping'], {
    cwd: path('cwd'), env: childEnv, detached: true, stdio: 'ignore',
  })
  child.on('error', finish.reject)
  child.on('close', () => finish.reject(new Error('claude exited before sending a model request')))
  const timer = setTimeout(() => finish.reject(new Error('capture timed out')), CAPTURE_TIMEOUT_MS)
  try {
    return await done
  } finally {
    clearTimeout(timer)
    killGroup(child)
    server.close()
  }
}

function extractSystem(body) {
  const system = body.system
  if (typeof system === 'string') return system
  if (!Array.isArray(system) || system.length < 2) throw new Error('captured request has no system blocks')
  return system.slice(1).map((block) => (typeof block === 'string' ? block : block.text || '')).join('\n')
}

// Line diff: common prefix/suffix are trimmed, the middle uses an LCS.
// Returns lines prefixed with "+" or "-".
function diffLines(before, after) {
  const a = before.split('\n')
  const b = after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1 }
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  if (midA.length * midB.length > 4e6) {
    const setB = new Set(midB)
    const setA = new Set(midA)
    return [...midA.filter((l) => !setB.has(l)).map((l) => `-${l}`), ...midB.filter((l) => !setA.has(l)).map((l) => `+${l}`)]
  }
  return lcsDiff(midA, midB)
}

function lcsDiff(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const out = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i += 1; j += 1 }
    else if (j < b.length && (i === a.length || table[i][j + 1] >= table[i + 1][j])) { out.push(`+${b[j]}`); j += 1 }
    else { out.push(`-${a[i]}`); i += 1 }
  }
  return out
}

function buildProbe(captured) {
  const body = { ...captured, model: PROBE_MODEL, max_tokens: 64, stream: false }
  for (const key of ['thinking', 'output_config', 'context_management']) delete body[key]
  body.messages = [{ role: 'user', content: 'Reply with exactly: pong' }]
  return body
}

// Exactly one request, never retried.
async function sendProbe(captured) {
  const res = await fetch(`${CLIPROXY_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': env.CLIPROXY_KEY },
    body: JSON.stringify(buildProbe(captured)),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  })
  await res.arrayBuffer().catch(() => null)
  return res.status
}

function notifyDesktop(message) {
  const bin = env.CLAUDE_PROXY_NOTIFY_BIN || 'osascript'
  const text = message.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return new Promise((resolve) => {
    execFile(bin, ['-e', `display notification "${text}" with title "claude-proxy"`], { timeout: 10000 }, () => resolve())
  })
}

function buildNotice({ version, status, httpStatus, diffPath, message }) {
  if (status === 'ok') {
    return `Claude Code ${version} 시스템 프롬프트가 바뀌었지만 Antigravity 프로브는 통과했다. 차이: ${diffPath}.`
  }
  const why = {
    blocked: `Antigravity 프로브가 ${httpStatus}로 거절됐다`,
    'changed-unverified': 'CLIPROXY_KEY가 없어 Antigravity 프로브를 보내지 못했다',
    error: `프롬프트 점검 중 오류가 났다(${message})`,
  }[status]
  return `Claude Code ${version} 시스템 프롬프트가 바뀌었고 ${why}. 차이: ${diffPath}. ${DOC_HINT}를 참고해 cliproxy/antigravity-rules.yaml을 고치고 npm run apply-antigravity-rules를 실행한다.`
}

async function record(info) {
  const { version, previousVersion, status, httpStatus = null, diffSummary = { added: 0, removed: 0 }, message } = info
  const result = { version, previousVersion, status, httpStatus, diffSummary, checkedAt: new Date().toISOString() }
  if (message) result.message = message
  write('result.json', `${JSON.stringify(result, null, 2)}\n`)
  write('last-version', `${version}\n`)
  const noisy = ['blocked', 'changed-unverified', 'error'].includes(status)
  const diffPath = path(`diff-${version}.txt`)
  if (noisy || (status === 'ok' && info.hadSnapshot)) {
    const notice = buildNotice({ version, status, httpStatus, diffPath, message })
    write('pending-notice.txt', `${notice}\n`)
    if (noisy) await notifyDesktop(notice)
  }
  log(`version=${version} status=${status} http=${httpStatus} +${diffSummary.added} -${diffSummary.removed}${message ? ` message=${message}` : ''}`)
}

async function evaluate(version, previousVersion) {
  const captured = await captureRequest()
  const system = extractSystem(captured)
  write(`system-${version}.txt`, system)
  const previous = readText('system-latest.txt')
  const base = { version, previousVersion, hadSnapshot: previous !== null }
  if (previous !== null && previous.trimEnd() === system.trimEnd()) {
    write('system-latest.txt', system)
    return { ...base, status: 'unchanged' }
  }
  const lines = diffLines(previous ?? '', system)
  write(`diff-${version}.txt`, `${lines.join('\n')}\n`)
  const diffSummary = {
    added: lines.filter((l) => l.startsWith('+')).length,
    removed: lines.filter((l) => l.startsWith('-')).length,
  }
  if (!env.CLIPROXY_KEY) return { ...base, status: 'changed-unverified', diffSummary }
  const httpStatus = await sendProbe(captured)
  const status = httpStatus >= 200 && httpStatus < 300 ? 'ok' : httpStatus === 429 ? 'blocked' : 'error'
  if (status === 'ok') write('system-latest.txt', system)
  const message = status === 'error' ? `probe returned HTTP ${httpStatus}` : undefined
  return { ...base, status, httpStatus, diffSummary, message }
}

async function main() {
  mkdirSync(STATE, { recursive: true })
  const version = await readVersion().catch((err) => { log(`version check failed: ${err.message}`); return null })
  if (!version) return
  const previousVersion = readText('last-version')?.trim() || null
  if (version === previousVersion) return
  try {
    await record(await evaluate(version, previousVersion))
  } catch (err) {
    await record({ version, previousVersion, status: 'error', message: err.message })
  }
}

main().catch((err) => {
  try { log(`fatal: ${err.message}`) } catch { /* nothing more to do */ }
}).finally(() => process.exit(0))
