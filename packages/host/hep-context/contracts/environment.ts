import { closeSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defaultAssetRoot, instanceStateRoot, workspaceLocalPath } from './paths.ts'
import { environmentSchema, validateEnvSetting, type EnvScalar } from './environment-schema.ts'
import { openConfigLock, tryConfigLock } from './config-lock.ts'
import { hasPlatformInstallation } from './installed-workspace-identity.ts'
import { writeMigrationFile } from './migration-file.ts'

export const platformEnvName = 'hep-platform.env'
export const instanceEnvName = 'hep-instance.env'
export type EnvLayer = 'platform' | 'instance'
export type EnvIssue = { id: 'C-CFG-01' | 'C-CFG-05', path: string, key?: string, line?: number, message: string }
type EnvRecord = Record<string, EnvScalar>
const installedPostgresFlags = ['HEP_INSTANCE_PG_ENABLED', 'HEP_BUSINESS_CONTROL_PG_ENABLED', 'HEP_EVALUATION_PG_ENABLED'] as const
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
  const parsed = decodeLines(text.split(/\r?\n/), layer, path)
  parsed.issues.push(...credentialBindingIssues(parsed.values, path))
  return parsed
}

function credentialBindingIssues(values: EnvRecord, path: string): EnvIssue[] {
  if (values.HEP_LLM_API_KEY_FILE === undefined || typeof values.HEP_LLM_API_KEY_PROVIDER === 'string' && values.HEP_LLM_API_KEY_PROVIDER !== 'deepseek-account') return []
  return [{ id: 'C-CFG-05', path, key: 'HEP_LLM_API_KEY_FILE', message: '凭据文件需要在同一层声明可用于业务的 HEP_LLM_API_KEY_PROVIDER' }]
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
  return workspaceLocalPath(root, 'config', platformEnvName)
}

export function instanceEnvPath(dataRoot: string, instance: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(instance)) throw Error('实例 ID 无效')
  return join(instanceStateRoot(dataRoot), instance, instanceEnvName)
}

function defaults(scope: EnvLayer): Record<string, EnvValue> {
  return Object.fromEntries(Object.entries(environmentSchema)
    .filter(([, definition]) => scope === 'platform' ? definition.scope !== 'instance' : definition.scope !== 'platform')
    .map(([key, definition]) => [key, definition.default === undefined ? {} : { source: { layer: 'schema' }, value: definition.default }]))
}

export function loadEnvironment(input: { root: string, dataRoot?: string, instance?: string, overrides?: string[], requirePlatform?: boolean }) {
  const layer = input.instance ? 'instance' : 'platform'
  const output = defaults(layer)
  const platform = platformEnvPath(input.root)
  const install = readEnv(platform, 'platform', input.requirePlatform)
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

export function requireInstalledPostgresConfiguration(root: string, configuration = loadEnvironment({ root })) {
  if (!hasPlatformInstallation(root)) return configuration
  const disabled = installedPostgresFlags.find(key => configuration[key]?.value !== true)
  if (disabled) throw new Error('当前安装需要启用 ' + disabled)
  if (typeof configuration.HEP_DATABASE_URL_FILE?.value !== 'string' || !configuration.HEP_DATABASE_URL_FILE.value) {
    throw new Error('当前安装缺少 PostgreSQL 连接文件配置')
  }
  return configuration
}

function writeEnv(root: string, path: string, values: EnvRecord, create = false) {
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
  writeMigrationFile(root, path, [...kept, ...additional, ''].join('\n'), 0o600, create)
}

function withEnvLock<T>(path: string, run: () => T): T {
  mkdirSync(dirname(path), { recursive: true })
  const descriptor = openConfigLock(path + '.lock')
  try {
    if (!tryConfigLock(descriptor)) throw Error(`${path} 正在被另一个配置操作编辑`)
    return run()
  } finally { closeSync(descriptor) }
}

export function ensurePlatformEnvironment(root: string, values: EnvRecord = {}) {
  const file = platformEnvPath(root)
  if (existsSync(file)) { readEnv(file, 'platform', true); return false }
  const parsed = parseEnv(Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n'), 'platform', file)
  if (parsed.issues.length) throw new EnvironmentError(parsed.issues)
  mkdirSync(dirname(file), { recursive: true })
  try { writeEnv(root, file, parsed.values, true); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    readEnv(file, 'platform', true)
    return false
  }
}

export function setEnvironment(input: {
  root: string, dataRoot?: string, instance?: string, entries: string[], clear?: readonly string[], beforeWrite?: () => void,
}) {
  const layer = input.instance ? 'instance' : 'platform'
  const platform = platformEnvPath(input.root)
  const install = input.instance ? readEnv(platform, 'platform') : {}
  const owner = input.instance ? input.dataRoot ?? (install.HEP_DATA_ROOT as string | undefined) ?? defaultAssetRoot() : input.root
  const path = input.instance ? instanceEnvPath(owner, input.instance) : platform
  const pending = commandOverrides(input.entries, layer)
  if (layer === 'platform' && hasPlatformInstallation(input.root)) {
    const disabled = installedPostgresFlags.find(key => (key in pending && pending[key] !== true) || input.clear?.includes(key))
    if (disabled) throw new Error('当前安装需要启用 ' + disabled)
    if (input.clear?.includes('HEP_DATABASE_URL_FILE') || ('HEP_DATABASE_URL_FILE' in pending && !pending.HEP_DATABASE_URL_FILE)) {
      throw new Error('当前安装需要保留 PostgreSQL 连接配置')
    }
  }
  return withEnvLock(path, () => {
    const current = readEnv(path, layer)
    input.beforeWrite?.()
    for (const key of input.clear ?? []) delete current[key]
    const updated = { ...current, ...pending }
    if (layer === 'instance') {
      for (const key of Object.keys(updated)) {
        const inherited = install[key] ?? environmentSchema[key]?.default
        if (key === 'HEP_LLM_API_KEY_PROVIDER' && typeof updated.HEP_LLM_API_KEY_FILE === 'string' && updated.HEP_LLM_API_KEY_FILE !== install.HEP_LLM_API_KEY_FILE) continue
        if (updated[key] === inherited) delete updated[key]
      }
    }
    const issues = credentialBindingIssues(updated, path)
    if (issues.length) throw new EnvironmentError(issues)
    writeEnv(owner, path, updated)
    return { path, keys: Object.keys(pending) }
  })
}

export function instancePortRange(root: string): [number, number] {
  const pair = String(loadEnvironment({ root }).HEP_INSTANCE_PORT_RANGE.value).split('-').map(Number)
  return [pair[0], pair[1]]
}
