import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultAssetRoot, instanceStateRoot } from '../paths.mts'
import { environmentSchema, validateEnvSetting, type EnvScalar } from './schema.mts'

export const platformEnvName = 'hep-platform.env'
export const instanceEnvName = 'hep-instance.env'
export type EnvLayer = 'platform' | 'instance'
export type EnvIssue = { id: 'C-CFG-01' | 'C-CFG-05', path: string, key?: string, line?: number, message: string }
type EnvRecord = Record<string, EnvScalar>
type Source = { layer: 'schema' | EnvLayer | 'command'; path?: string }
export type EnvValue = { value?: EnvScalar; source?: Source }

export class EnvironmentError extends Error {
  readonly issues: EnvIssue[]
  constructor(issues: EnvIssue[]) {
    super(issues.map(issue => `${issue.id} ${issue.path}${issue.line === undefined ? '' : ':' + issue.line}${issue.key ? ' ' + issue.key : ''} ${issue.message}`).join('\n'))
    this.issues = issues
  }
}

function decodeLines(lines: string[], layer: EnvLayer, path: string) {
  const values: EnvRecord = {}
  const issues: EnvIssue[] = []
  const seen = new Set<string>()
  for (const [index, line] of lines.entries()) {
    const row = index + 1
    if (!line.trim() || /^\s*#/.test(line)) continue
    const entry = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (!entry) {
      issues.push({ id: 'C-CFG-01', path, line: row, message: '使用单行 KEY=value 或注释' })
      continue
    }
    const [, key, value] = entry
    if (seen.has(key)) {
      issues.push({ id: 'C-CFG-01', path, key, line: row, message: '同一层只能声明一次' })
      continue
    }
    seen.add(key)
    const checked = validateEnvSetting(key, value, layer)
    if ('error' in checked) issues.push({ id: checked.id, path, key, line: row, message: checked.error })
    else values[key] = checked.value
  }
  return { values, issues }
}

export function parseEnv(text: string, layer: EnvLayer, path: string) {
  return decodeLines(text.split(/\r?\n/), layer, path)
}

function commandOverrides(entries: string[], layer: EnvLayer): EnvRecord {
  const pending = decodeLines(entries, layer, '--set')
  if (pending.issues.length) throw new EnvironmentError(pending.issues)
  if (Object.keys(pending.values).length !== entries.length || !entries.length) {
    throw new EnvironmentError([{ id: 'C-CFG-01', path: '--set', message: '每个覆盖参数须是一项 KEY=value' }])
  }
  return pending.values
}

export function readEnv(path: string, layer: EnvLayer, required = false): EnvRecord {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new EnvironmentError([{ id: 'C-CFG-01', path, message: '配置文件无法读取' }])
  }
  const parsed = parseEnv(text, layer, path)
  if (parsed.issues.length) throw new EnvironmentError(parsed.issues)
  return parsed.values
}

export function platformEnvPath(root: string) {
  return join(resolve(root), 'config', platformEnvName)
}

export function instanceEnvPath(dataRoot: string, instance: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(instance)) throw Error('实例 ID 无效')
  return join(instanceStateRoot(dataRoot), instance, instanceEnvName)
}

function defaults(scope: EnvLayer): Record<string, EnvValue> {
  return Object.fromEntries(Object.entries(environmentSchema)
    .filter(([, definition]) => scope === 'platform' ? definition.scope !== 'instance' : definition.scope !== 'platform')
    .map(([key, definition]) => [key, definition.default === undefined ? {} : { source: { layer: 'schema' }, value: definition.default }]))
}

export function loadEnvironment(input: { root: string, dataRoot?: string, instance?: string, overrides?: string[] }) {
  const layer = input.instance ? 'instance' : 'platform'
  const output = defaults(layer)
  const platform = platformEnvPath(input.root)
  const install = readEnv(platform, 'platform')
  const overlay = (values: EnvRecord, label: Source['layer'], path?: string) => {
    for (const [key, value] of Object.entries(values)) if (key in output) output[key] = { value, source: { layer: label, path } }
  }
  overlay(install, 'platform', platform)
  if (input.instance) {
    const path = instanceEnvPath(input.dataRoot ?? (install.HEP_DATA_ROOT as string | undefined) ?? defaultAssetRoot(), input.instance)
    overlay(readEnv(path, 'instance'), 'instance', path)
  }
  if (input.overrides?.length) overlay(commandOverrides(input.overrides, layer), 'command')
  return output
}

export function explainEnvironment(configuration: ReturnType<typeof loadEnvironment>) {
  return Object.entries(configuration).map(([key, entry]) => ({
    key, value: entry.value === undefined ? null : environmentSchema[key].secret ? '[已脱敏]' : entry.value,
    source: entry.source ?? null, scope: environmentSchema[key].scope, reset: environmentSchema[key].reset,
    description: environmentSchema[key].description,
  }))
}

function writeEnv(path: string, values: EnvRecord) {
  const temporary = `${path}.${randomUUID()}.tmp`
  const previous = existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split(/\r?\n/) : ['# 由 hep config 管理的单行环境配置']
  const remaining = { ...values }
  const kept = previous.flatMap(line => {
    const key = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]
    if (!key) return [line]
    if (!Object.hasOwn(remaining, key)) return []
    const result = `${key}=${remaining[key]}`
    delete remaining[key]
    return [result]
  })
  const additional = Object.keys(remaining).sort().map(key => `${key}=${remaining[key]}`)
  try {
    writeFileSync(temporary, [...kept, ...additional, ''].join('\n'), { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

function withEnvLock<T>(path: string, run: () => T): T {
  mkdirSync(dirname(path), { recursive: true })
  const lock = path + '.lock'
  let descriptor: number
  try { descriptor = openSync(lock, 'wx', 0o600) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw Error(`${path} 正在被另一个配置操作编辑`)
  }
  try { return run() } finally { closeSync(descriptor); rmSync(lock, { force: true }) }
}

export function ensurePlatformEnvironment(root: string, values: EnvRecord = {}) {
  const file = platformEnvPath(root)
  return withEnvLock(file, () => {
    if (existsSync(file)) { readEnv(file, 'platform', true); return false }
    const parsed = decodeLines(Object.entries(values).map(([key, value]) => `${key}=${value}`), 'platform', file)
    if (parsed.issues.length) throw new EnvironmentError(parsed.issues)
    writeEnv(file, parsed.values)
    return true
  })
}

export function setEnvironment(input: { root: string, dataRoot?: string, instance?: string, entries: string[] }) {
  const layer = input.instance ? 'instance' : 'platform'
  const platform = platformEnvPath(input.root)
  const install = input.instance ? readEnv(platform, 'platform') : {}
  const path = input.instance ? instanceEnvPath(input.dataRoot ?? (install.HEP_DATA_ROOT as string | undefined) ?? defaultAssetRoot(), input.instance) : platform
  const pending = commandOverrides(input.entries, layer)
  return withEnvLock(path, () => {
    const current = readEnv(path, layer)
    const updated = { ...current, ...pending }
    if (layer === 'instance') {
      for (const key of Object.keys(updated)) {
        const inherited = install[key] ?? environmentSchema[key]?.default
        if (updated[key] === inherited) delete updated[key]
      }
    }
    writeEnv(path, updated)
    return { path, keys: Object.keys(pending) }
  })
}

export function instancePortRange(root: string): [number, number] {
  const pair = String(loadEnvironment({ root }).HEP_INSTANCE_PORT_RANGE.value).split('-').map(Number)
  return [pair[0], pair[1]]
}
