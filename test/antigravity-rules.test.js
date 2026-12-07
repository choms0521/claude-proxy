import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { checkRulesText, planChange, RulesError, run } from '../src/antigravity-rules.js'

// All config fixtures live in temp dirs and use dummy keys only. The docker
// lookup is stubbed with a temp shell script, so no real engine is touched.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'src', 'antigravity-rules.js')
const REPO_RULES = join(ROOT, 'cliproxy', 'antigravity-rules.yaml')
const RULES = readFileSync(REPO_RULES, 'utf-8')
const RULE_LINES = RULES.split('\n').filter((line) => /^ {4}- pattern:|^ {6}replacement:/.test(line))
const DECOYS = [
  '# antigravity:',
  '#   antigravity:',
  'antigravity-credits: true',
  'antigravity-signature-cache-enabled: false',
  'nested:',
  '  antigravity:',
  '    keep: me',
].join('\n')
const BASE = `port: 8317\napi-keys:\n  - "dummy-key-not-real"\n${DECOYS}\n`
const MARKER = '# BEGIN claude-proxy antigravity rules'

const dirs = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true })
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-rules-'))
  dirs.push(dir)
  return dir
}

function makeConfig(text) {
  const path = join(tempDir(), 'config.yaml')
  writeFileSync(path, text)
  return path
}

function runInProcess(args, env = {}) {
  let output = ''
  const out = { write: (text) => { output += text } }
  const code = run(args, env, out, () => null)
  return { code, output }
}

const backups = (configPath) => readdirSync(dirname(configPath)).filter((n) => n.includes('.bak-'))
const topLevelKeys = (text) => text.split('\n').filter((l) => /^antigravity:/.test(l)).length

test('repo rules file passes the sanity check', () => {
  assert.doesNotThrow(() => checkRulesText(RULES))
  assert.equal(RULE_LINES.length, 6)
})

test('sanity check rejects missing key and unindented stray lines', () => {
  assert.throws(() => checkRulesText('other:\n  a: 1\n'), RulesError)
  assert.throws(() => checkRulesText('antigravity:\n  a: 1\nstray: 2\n'), RulesError)
})

test('appends the managed block when the config has none', () => {
  const path = makeConfig(BASE)
  const result = runInProcess(['--config', path])
  const text = readFileSync(path, 'utf-8')
  assert.equal(result.code, 0)
  assert.ok(text.startsWith(BASE + '\n' + MARKER))
  assert.ok(text.endsWith('# END claude-proxy antigravity rules\n'))
  for (const line of RULE_LINES) assert.ok(text.includes(line))
  assert.equal(topLevelKeys(text), 1)
  assert.equal(backups(path).length, 1)
})

test('appends after adding a newline when the file lacks a trailing newline', () => {
  const path = makeConfig('port: 8317')
  runInProcess(['--config', path])
  const text = readFileSync(path, 'utf-8')
  assert.ok(text.startsWith(`port: 8317\n\n${MARKER}`))
})

test('second run is idempotent: no write, no new backup', () => {
  const path = makeConfig(BASE)
  runInProcess(['--config', path])
  const after = readFileSync(path, 'utf-8')
  const mtime = statSync(path).mtimeMs
  const second = runInProcess(['--config', path])
  assert.equal(second.code, 0)
  assert.match(second.output, /already up to date/)
  assert.equal(readFileSync(path, 'utf-8'), after)
  assert.equal(statSync(path).mtimeMs, mtime)
  assert.equal(backups(path).length, 1)
})

test('replaces the managed block when the rules file changes', () => {
  const path = makeConfig(BASE)
  runInProcess(['--config', path])
  const changed = join(tempDir(), 'rules.yaml')
  writeFileSync(changed, 'antigravity:\n  sensitive-patterns-replace:\n    - pattern: \'(?m)^x\'\n      replacement: ""\n')
  const result = runInProcess(['--config', path, '--rules', changed])
  const text = readFileSync(path, 'utf-8')
  assert.equal(result.code, 0)
  assert.ok(text.includes("- pattern: '(?m)^x'"))
  assert.ok(!text.includes('Claude Code|a Claude agent'))
  assert.equal(text.split(MARKER).length, 2)
  assert.equal(topLevelKeys(text), 1)
  assert.ok(text.startsWith(BASE))
})

test('adopts an unmanaged block that has only sensitive-patterns-replace', () => {
  const unmanaged = `port: 8317\n${RULES.replace(/^#.*\n/gm, '')}\n# trailing comment\nremote:\n  x: 1\n`
  const path = makeConfig(unmanaged)
  const result = runInProcess(['--config', path])
  const text = readFileSync(path, 'utf-8')
  assert.equal(result.code, 0)
  assert.equal(topLevelKeys(text), 1)
  assert.ok(text.includes(MARKER))
  for (const line of RULE_LINES) assert.ok(text.split('\n').includes(line))
  assert.ok(text.endsWith('# trailing comment\nremote:\n  x: 1\n'))
  assert.equal(backups(path).length, 1)
  assert.equal(runInProcess(['--config', path]).code, 0)
  assert.equal(backups(path).length, 1)
})

test('refuses an unmanaged block with another child key and leaves the file untouched', () => {
  const original = `${BASE}antigravity:\n  sensitive-words:\n    - foo\n  sensitive-patterns-replace: []\n`
  const path = makeConfig(original)
  const result = runInProcess(['--config', path])
  assert.equal(result.code, 1)
  assert.match(result.output, /sensitive-words/)
  assert.equal(readFileSync(path, 'utf-8'), original)
  assert.equal(backups(path).length, 0)
})

test('decoy lines are left untouched', () => {
  const path = makeConfig(BASE)
  runInProcess(['--config', path])
  const text = readFileSync(path, 'utf-8')
  for (const line of DECOYS.split('\n')) assert.ok(text.split('\n').includes(line), line)
  assert.equal(planChange(BASE, RULES).kind, 'append')
})

test('writes in place so the inode is preserved', () => {
  const path = makeConfig(BASE)
  const before = statSync(path).ino
  runInProcess(['--config', path])
  assert.equal(statSync(path).ino, before)
})

test('--check reports exit codes 0, 1 and 2 without writing', () => {
  const path = makeConfig(BASE)
  const stale = spawnSync(process.execPath, [CLI, '--check', '--config', path], { encoding: 'utf-8' })
  assert.equal(stale.status, 1)
  assert.match(stale.stdout, /out of date \(append\)/)
  assert.equal(readFileSync(path, 'utf-8'), BASE)
  assert.equal(backups(path).length, 0)

  runInProcess(['--config', path])
  const fresh = spawnSync(process.execPath, [CLI, '--check', '--config', path], { encoding: 'utf-8' })
  assert.equal(fresh.status, 0)

  const missing = spawnSync(process.execPath, [CLI, '--check', '--config', join(tempDir(), 'none.yaml')], { encoding: 'utf-8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /does not exist/)
})

test('config path comes from CLIPROXY_CONFIG', () => {
  const path = makeConfig(BASE)
  const result = spawnSync(process.execPath, [CLI], { encoding: 'utf-8', env: { PATH: process.env.PATH, CLIPROXY_CONFIG: path } })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /backup: /)
  assert.match(result.stdout, /docker logs --since 1m cli-proxy-api/)
  assert.ok(readFileSync(path, 'utf-8').includes(MARKER))
})

test('config path comes from the docker mount lookup', () => {
  const path = makeConfig(BASE)
  const stub = join(tempDir(), 'docker')
  writeFileSync(stub, `#!/bin/sh\n[ "$1" = inspect ] && [ "$2" = my-container ] && echo '${path}'\n`)
  chmodSync(stub, 0o755)
  const env = { PATH: process.env.PATH, DOCKER_BIN: stub, CLIPROXY_CONTAINER: 'my-container' }
  const result = spawnSync(process.execPath, [CLI], { encoding: 'utf-8', env })
  assert.equal(result.status, 0)
  assert.ok(readFileSync(path, 'utf-8').includes(MARKER))
})

test('fails with guidance when no config can be found', () => {
  const stub = join(tempDir(), 'docker')
  writeFileSync(stub, '#!/bin/sh\nexit 1\n')
  chmodSync(stub, 0o755)
  const env = { PATH: process.env.PATH, DOCKER_BIN: stub }
  const result = spawnSync(process.execPath, [CLI], { encoding: 'utf-8', env })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--config .*CLIPROXY_CONFIG/)
})

test('config path falls back to CLIPROXY_DIR/config.yaml', () => {
  const path = makeConfig(BASE)
  const stub = join(tempDir(), 'docker')
  writeFileSync(stub, '#!/bin/sh\nexit 1\n')
  chmodSync(stub, 0o755)
  const env = { PATH: process.env.PATH, DOCKER_BIN: stub, CLIPROXY_DIR: dirname(path) }
  const result = spawnSync(process.execPath, [CLI], { encoding: 'utf-8', env })
  assert.equal(result.status, 0)
  assert.ok(readFileSync(path, 'utf-8').includes(MARKER))
})
