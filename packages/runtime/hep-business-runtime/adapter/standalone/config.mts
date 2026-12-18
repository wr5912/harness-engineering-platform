import { randomBytes } from 'node:crypto'
import { chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { writeMigrationFile } from '../../../../host/hep-context/contracts/migration-file.ts'

export interface StandaloneConfig {
  agentId: string
  experimentId: string
  presetId: string
  profilePatch: string
  profile?: 'web' | 'sdk'
  modelPatch: unknown[]
  defaultModel?: { provider: string; model: string; reasoningEffort?: string }
  environmentKeys?: string[]
  mcp: { servers: any[]; groups: any[]; sharedToken: string; mountServerIds?: string[]; mountOverrides?: Record<string, { serverName?: string; tools?: any }> }
  offlineKnowledge?: unknown
  sourceDigest?: string
}

export function configuredServers(config: StandaloneConfig) { return config.mcp.servers }

export const configPath = (home = process.env.DSH_HOME || '/var/lib/dsh') => join(home, 'standalone/config.json')
export const stagedConfigName = 'standalone-config.json'
export function readStandaloneConfig(home?: string): StandaloneConfig {
  return validateStandaloneConfig(JSON.parse(readFileSync(configPath(home), 'utf8')))
}
export function validateStandaloneConfig(value: any): StandaloneConfig {
  if (!value || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.agentId ?? '') || typeof value.experimentId !== 'string'
    || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.presetId ?? '') || typeof value.profilePatch !== 'string'
    || value.profilePatch.startsWith('/') || value.profilePatch.split('/').some((part: string) => !part || ['.', '..'].includes(part))
    || value.profilePatch.includes('\\') || value.modelPatch !== undefined && !Array.isArray(value.modelPatch)
    || value.profile !== undefined && !['web', 'sdk'].includes(value.profile)
    || !value.mcp || !Array.isArray(value.mcp.servers) || !Array.isArray(value.mcp.groups)) throw new Error('独立智能体配置无效，请核对模型与 MCP 配置文件')
  if (value.environmentKeys && (!Array.isArray(value.environmentKeys) || value.environmentKeys.some((key: any) => typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(key)))) throw new Error('独立智能体环境配置键无效')
  const { compositions: _compositions, extensions: _extensions, fixedBindings: _fixedBindings, ...client } = value
  return { ...client, modelPatch: value.modelPatch || [], mcp: { ...value.mcp,
    servers: value.mcp.servers.map((server: any) => ({ enabled: true, tools: { mode: 'all', names: [] }, ...server })),
    sharedToken: value.mcp.sharedToken || '' } }
}
export function writeStandaloneConfig(value: StandaloneConfig, home?: string) {
  const path = configPath(home)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const normalized = validateStandaloneConfig(value)
  const sharedToken = normalized.mcp.sharedToken || (existsSync(path) ? readStandaloneConfig(home).mcp.sharedToken : '') || randomBytes(32).toString('hex')
  const config = { ...normalized, mcp: { ...normalized.mcp, sharedToken } }
  const { modelPatch: _modelPatch, defaultModel: _defaultModel, ...current } = config
  const content = JSON.stringify(current, null, 2) + '\n'
  const scratch = process.env.STANDALONE_CONFIG_STAGING
  if (scratch) {
    if (!resolve(scratch).split(sep).includes('.tmp')) throw new Error('独立运行设置须通过已分配的 .tmp 提交')
    const staged = join(scratch, stagedConfigName)
    writeFileSync(staged, content, { mode: 0o600, flag: 'wx' })
    if (process.geteuid?.() === 0) chownSync(staged, Number(process.env.STANDALONE_UID), Number(process.env.STANDALONE_GID))
  } else {
    writeMigrationFile(dirname(dirname(path)), path, content)
  }
  return config
}
export function readEnvironment(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  const text = readFileSync(path, 'utf8')
  let environment: unknown
  try { environment = JSON.parse(text) } catch { throw new Error('模型凭据文件必须是环境键到字符串值的 JSON 对象') }
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)
    || Object.entries(environment).some(([key, value]) => !/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string')) throw new Error('模型凭据文件的环境变量格式无效')
  return environment as Record<string, string>
}
export function runtimeRoot() { return resolve(process.env.STANDALONE_ROOT || '/opt/standalone') }
