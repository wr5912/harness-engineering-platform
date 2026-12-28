import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import { loadEnvironment, platformEnvPath, readEnv, setEnvironment } from './environment.ts'
import { openConfigLock, tryConfigLock } from './config-lock.ts'
import { parseStrictJson } from './strict-json.ts'

type ModelRoute = Pick<ModelSelection, 'provider' | 'model'>
export type BusinessDefault = { default: ModelSelection | null; revision: string; migrationRequired: boolean; legacyDefault: ModelSelection | null }

const emptyRevision = createHash('sha256').update('').digest('hex')
const revisionOf = (text: string) => createHash('sha256').update(text).digest('hex')
const modelIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/
const modelSettings = ['HEP_LLM_PROVIDER', 'HEP_LLM_MODEL', 'HEP_LLM_REASONING_EFFORT'] as const

export class BusinessDefaultError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

function configDirectory(root: string, create: boolean): string {
  const directory = join(root, 'config')
  try {
    const stat = lstatSync(directory)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new BusinessDefaultError('path_rejected', '业务默认模型配置目录必须是实体目录')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }) }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause }
      const stat = lstatSync(directory)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new BusinessDefaultError('path_rejected', '业务默认模型配置目录必须是实体目录')
    }
  }
  return directory
}

export function businessPolicyLockFile(root: string): string {
  return join(configDirectory(root, true), '.business-model-policy.lock')
}

function modelFile(root: string, create: boolean): string {
  return join(configDirectory(root, create), 'business-model-default.json')
}

function fileText(file: string): string | null {
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new BusinessDefaultError('path_rejected', '业务默认模型配置必须是实体文件')
    if (stat.size > 16 * 1024) throw new BusinessDefaultError('invalid_asset', '业务默认模型配置文件过大')
    const bytes = readFileSync(file)
    if (bytes.byteLength > 16 * 1024) throw new BusinessDefaultError('invalid_asset', '业务默认模型配置文件过大')
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch { throw new BusinessDefaultError('invalid_asset', '业务默认模型配置无法解析') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function selection(value: unknown): ModelSelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (Object.keys(item).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))
    || typeof item.provider !== 'string' || !modelIdentifier.test(item.provider)
    || typeof item.model !== 'string' || !modelIdentifier.test(item.model)
    || (item.reasoningEffort !== undefined && (typeof item.reasoningEffort !== 'string' || !modelIdentifier.test(item.reasoningEffort)))) return null
  return item.reasoningEffort === undefined
    ? { provider: item.provider, model: item.model }
    : { provider: item.provider, model: item.model, reasoningEffort: item.reasoningEffort as string }
}

function legacyDefault(value: Record<string, unknown>): ModelSelection | null {
  const selected = value.default === null ? null : selection(value.default)
  if (value.default !== null && !selected) throw new BusinessDefaultError('invalid_asset', '旧业务默认模型配置格式无效')
  if (value.schema_version === '1.1') {
    if (!Array.isArray(value.allowed) || value.allowed.length > 200) throw new BusinessDefaultError('invalid_asset', '旧业务模型范围格式无效')
    const allowed = value.allowed.map(item => {
      const route = selection(item)
      return route && !route.reasoningEffort ? route as ModelRoute : null
    })
    if (allowed.some(item => !item || item.provider === 'deepseek-account')
      || new Set(allowed.map(item => `${item?.provider}\0${item?.model}`)).size !== allowed.length
      || (allowed.length > 0 && (!selected || !allowed.some(item => item?.provider === selected.provider && item?.model === selected.model)))
      || (allowed.length === 0 && selected)) throw new BusinessDefaultError('invalid_asset', '旧业务模型范围格式无效')
  }
  return selected
}

function decode(text: string | null): BusinessDefault {
  if (text === null) return { default: null, revision: emptyRevision, migrationRequired: false, legacyDefault: null }
  let parsed: unknown
  try { parsed = parseStrictJson(text, 'business-model-default.json') } catch { throw new BusinessDefaultError('invalid_asset', '业务默认模型配置无法解析') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BusinessDefaultError('invalid_asset', '业务默认模型配置格式无效')
  const value = parsed as Record<string, unknown>
  const revision = revisionOf(text)
  if ((value.schema_version === '1.0' && Object.keys(value).length === 2 && Object.hasOwn(value, 'default'))
    || (value.schema_version === '1.1' && Object.keys(value).length === 3 && Object.hasOwn(value, 'allowed') && Object.hasOwn(value, 'default'))) {
    return { default: null, revision, migrationRequired: true, legacyDefault: legacyDefault(value) }
  }
  if (value.schema_version !== '1.2' || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'default')) {
    throw new BusinessDefaultError('invalid_asset', '业务默认模型配置格式无效')
  }
  const selected = value.default === null ? null : selection(value.default)
  if (value.default !== null && (!selected || selected.provider === 'deepseek-account')) {
    throw new BusinessDefaultError('invalid_asset', '业务默认模型配置格式无效')
  }
  return { default: selected, revision, migrationRequired: false, legacyDefault: null }
}

export function readManagedBusinessDefault(programRoot: string): BusinessDefault | null {
  const values = readEnv(platformEnvPath(programRoot), 'platform')
  const [provider, model, reasoningEffort] = modelSettings.map(key => values[key])
  if (provider === undefined && model === undefined && reasoningEffort === undefined) return null
  const selected = selection({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
  if (!selected || selected.provider === 'deepseek-account') throw new BusinessDefaultError('invalid_asset', '平台环境需要成对配置业务模型提供方和模型，账号登录仅用于平台')
  return { default: selected, revision: revisionOf(JSON.stringify(selected)), migrationRequired: false, legacyDefault: null }
}

export function instanceModelSelection(programRoot: string, dataRoot: string, instance: string): ModelSelection | undefined {
  const values = loadEnvironment({ root: programRoot, dataRoot, instance })
  if (!modelSettings.some(key => values[key]?.source?.layer === 'instance')) return undefined
  const [provider, model, reasoningEffort] = modelSettings.map(key => values[key]?.value)
  const selected = selection({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
  if (!selected || selected.provider === 'deepseek-account') throw new BusinessDefaultError('invalid_asset', '实例环境需要成对配置可用于业务的模型提供方和模型')
  return selected
}

export function readBusinessDefault(root: string, programRoot = root): BusinessDefault {
  const managed = readManagedBusinessDefault(programRoot)
  if (managed) return managed
  const file = modelFile(root, false)
  let lock: number
  try { lock = openConfigLock(`${file}.lock`, false) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return decode(fileText(file))
    throw error
  }
  const pause = new Int32Array(new SharedArrayBuffer(4))
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (tryConfigLock(lock, true)) return decode(fileText(file))
      Atomics.wait(pause, 0, 0, 10)
    }
    throw new BusinessDefaultError('busy', '业务默认模型配置正在保存，请稍后重试')
  } finally { closeSync(lock) }
}

export function saveBusinessDefault(root: string, defaultModel: ModelSelection | null,
  revision: string, signal?: AbortSignal, programRoot = root): BusinessDefault {
  const selected = defaultModel === null ? null : selection(defaultModel)
  if (!selected || selected.provider === 'deepseek-account') {
    throw new BusinessDefaultError('invalid_request', '请选择目录中可用于业务智能体的模型')
  }
  const entries = [`HEP_LLM_PROVIDER=${selected.provider}`, `HEP_LLM_MODEL=${selected.model}`,
    ...(selected.reasoningEffort ? [`HEP_LLM_REASONING_EFFORT=${selected.reasoningEffort}`] : [])]
  setEnvironment({ root: programRoot, entries, clear: modelSettings, beforeWrite: () => {
    if (signal?.aborted) throw new BusinessDefaultError('aborted', '模型操作已取消')
    if (readBusinessDefault(root, programRoot).revision !== revision) {
      throw new BusinessDefaultError('conflict', '业务默认模型配置已变化，请刷新后重试')
    }
  } })
  return readManagedBusinessDefault(programRoot)!
}
