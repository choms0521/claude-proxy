#!/usr/bin/env node
// Syncs cliproxy/antigravity-rules.yaml into the CLIProxyAPI config.yaml.
// The rules file is treated as opaque text (patterns are Go RE2, not JS
// RegExp) and inserted verbatim between marker lines. The config is written
// in place, never via temp file + rename: config.yaml is usually a
// single-file docker bind mount and a rename would change its inode.
// See docs/gemini-setup.md ("Claude Code 시스템 프롬프트 치환").
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_RULES = join(ROOT, 'cliproxy', 'antigravity-rules.yaml')
const BEGIN_PREFIX = '# BEGIN claude-proxy antigravity rules'
const BEGIN_LINE = `${BEGIN_PREFIX} (managed: edit cliproxy/antigravity-rules.yaml in claude-proxy, then run npm run apply-antigravity-rules)`
const END_LINE = '# END claude-proxy antigravity rules'
const TOP_KEY = /^antigravity:(?:\s|$)/
const MOUNT_FORMAT = '{{range .Mounts}}{{if eq .Destination "/CLIProxyAPI/config.yaml"}}{{.Source}}{{end}}{{end}}'

export class RulesError extends Error {}

const isBlank = (line) => line.trim() === ''
const isIndented = (line) => /^[ \t]/.test(line)
const splitLines = (text) => text.replace(/\n+$/, '').split('\n')

export function checkRulesText(text) {
  const lines = text.split('\n')
  if (!lines.some((line) => TOP_KEY.test(line))) {
    throw new RulesError('rules file has no column-0 "antigravity:" line')
  }
  const stray = lines.find((line) => !isBlank(line) && !isIndented(line)
    && !line.startsWith('#') && !TOP_KEY.test(line))
  if (stray !== undefined) {
    throw new RulesError(`rules file has an unindented line outside "antigravity:": ${stray}`)
  }
}

export function buildManagedBlock(rulesText) {
  return [BEGIN_LINE, ...splitLines(rulesText), END_LINE]
}

function findTopLevelBlocks(lines) {
  const blocks = []
  lines.forEach((line, start) => {
    if (!TOP_KEY.test(line)) return
    let end = start + 1
    while (end < lines.length && (isBlank(lines[end]) || isIndented(lines[end]))) end += 1
    while (end > start + 1 && isBlank(lines[end - 1])) end -= 1
    blocks.push({ start, end })
  })
  return blocks
}

function childKeys(lines, { start, end }) {
  return lines.slice(start + 1, end)
    .map((line) => /^ {2}([^\s#][^:]*):/.exec(line)?.[1])
    .filter(Boolean)
}

function replaceRange(lines, start, end, block) {
  return [...lines.slice(0, start), ...block, ...lines.slice(end)]
}

function planManaged(lines, begin, block) {
  const end = lines.findIndex((line, i) => i > begin && line === END_LINE)
  if (end === -1) throw new RulesError(`found "${BEGIN_PREFIX}" without a matching "${END_LINE}" line`)
  const outside = [...lines.slice(0, begin), ...lines.slice(end + 1)]
  if (outside.some((line) => TOP_KEY.test(line))) {
    throw new RulesError('config has a column-0 "antigravity:" key outside the managed block; merge it by hand and remove it')
  }
  return { kind: 'replace-managed', lines: replaceRange(lines, begin, end + 1, block) }
}

function planUnmanaged(lines, block) {
  const blocks = findTopLevelBlocks(lines)
  if (blocks.length > 1) {
    throw new RulesError('config has more than one column-0 "antigravity:" key; merge them by hand first')
  }
  if (blocks.length === 0) return null
  const found = blocks[0]
  if (!/^antigravity:\s*(#.*)?$/.test(lines[found.start])) {
    throw new RulesError('config has an inline "antigravity:" value; merge the rules by hand')
  }
  const others = childKeys(lines, found).filter((key) => key !== 'sensitive-patterns-replace')
  if (others.length > 0) {
    throw new RulesError(`config already has an "antigravity:" block with other keys (${others.join(', ')}). `
      + 'Never create a second top-level antigravity key: merge the rules by hand, or move those keys out and rerun.')
  }
  return { kind: 'adopt-unmanaged', lines: replaceRange(lines, found.start, found.end, block) }
}

// Returns { kind, text }. kind: replace-managed | adopt-unmanaged | append.
export function planChange(configText, rulesText) {
  checkRulesText(rulesText)
  const block = buildManagedBlock(rulesText)
  const lines = configText.split('\n')
  const begin = lines.findIndex((line) => line.startsWith(BEGIN_PREFIX))
  const plan = (begin !== -1 ? planManaged(lines, begin, block) : planUnmanaged(lines, block))
  if (plan) return { kind: plan.kind, text: plan.lines.join('\n') }
  const head = configText === '' ? '' : `${configText.replace(/\n*$/, '')}\n\n`
  return { kind: 'append', text: `${head}${block.join('\n')}\n` }
}

export function lookupDockerMount(env, run = execFileSync) {
  const bin = env.DOCKER_BIN || 'docker'
  const container = env.CLIPROXY_CONTAINER || 'cli-proxy-api'
  try {
    const out = run(bin, ['inspect', container, '--format', MOUNT_FORMAT],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 })
    return String(out).trim() || null
  } catch {
    return null
  }
}

export function resolveConfigPath({ config }, env, lookup = lookupDockerMount) {
  const candidate = config || env.CLIPROXY_CONFIG || lookup(env)
    || (env.CLIPROXY_DIR && existsSync(join(env.CLIPROXY_DIR, 'config.yaml'))
      ? join(env.CLIPROXY_DIR, 'config.yaml') : null)
  if (!candidate) {
    throw new RulesError('could not find the CLIProxyAPI config.yaml. Pass --config <path> or set CLIPROXY_CONFIG.')
  }
  const path = resolve(candidate)
  if (!existsSync(path)) throw new RulesError(`config file does not exist: ${path}`)
  return path
}

export function backupName(configPath, now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${configPath}.bak-${stamp}-claude-proxy`
}

// Two runs in the same second must not overwrite each other's backup.
function freeBackupPath(base) {
  let candidate = base
  for (let n = 1; existsSync(candidate); n += 1) candidate = `${base}-${n}`
  return candidate
}

export function parseArgs(argv) {
  const opts = { check: false, config: null, rules: DEFAULT_RULES }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') opts.check = true
    else if (arg === '--config' || arg === '--rules') {
      if (!argv[i + 1]) throw new RulesError(`${arg} needs a path`)
      opts[arg.slice(2)] = argv[i + 1]
      i += 1
    } else throw new RulesError(`unknown argument: ${arg}`)
  }
  return opts
}

const DESCRIPTION = {
  append: 'no antigravity block yet; the managed block would be appended',
  'adopt-unmanaged': 'an unmanaged antigravity block with only sensitive-patterns-replace would be replaced by the managed block',
  'replace-managed': 'the managed block differs from the rules file and would be replaced',
}

function applyPlan(configPath, plan, out) {
  const backup = freeBackupPath(backupName(configPath))
  copyFileSync(configPath, backup, constants.COPYFILE_EXCL)
  writeFileSync(configPath, plan.text)
  out.write(`updated (${plan.kind}): ${configPath}\n`)
  out.write(`backup: ${backup}\n`)
  out.write('CLIProxyAPI hot-reloads config.yaml. Check: docker logs --since 1m cli-proxy-api\n')
}

// Returns the process exit code.
export function run(argv, env, out, lookup = lookupDockerMount) {
  let check = argv.includes('--check')
  try {
    const opts = parseArgs(argv)
    check = opts.check
    const configPath = resolveConfigPath(opts, env, lookup)
    const current = readFileSync(configPath, 'utf-8')
    const plan = planChange(current, readFileSync(opts.rules, 'utf-8'))
    if (plan.text === current) {
      out.write(`already up to date: ${configPath}\n`)
      return 0
    }
    if (opts.check) {
      out.write(`out of date (${plan.kind}): ${DESCRIPTION[plan.kind]}\n`)
      return 1
    }
    applyPlan(configPath, plan, out)
    return 0
  } catch (err) {
    const known = err instanceof RulesError || err?.code
    out.write(`error: ${known ? err.message : String(err)}\n`, true)
    return check ? 2 : 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = { write: (text, isError) => (isError ? process.stderr : process.stdout).write(text) }
  process.exitCode = run(process.argv.slice(2), process.env, out)
}
