import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { loadEnvironment, type EnvValue } from './config.mts'

export function managedModelCredential(root: string, dataRoot: string, instance?: string) {
  const configuration = loadEnvironment({ root, dataRoot, instance })
  const inherited = () => loadEnvironment({ root, dataRoot })
  return configuredModelCredential(configuration, instance ? inherited : undefined)
}

export function configuredModelCredential(configuration: Record<string, EnvValue>, inherited?: () => Record<string, EnvValue>) {
  const reference = configuration.HEP_LLM_API_KEY_FILE
  const path = reference?.value
  if (typeof path !== 'string') return undefined
  const owner = inherited && reference.source?.layer === 'platform' ? inherited() : configuration
  const binding = owner.HEP_LLM_API_KEY_PROVIDER
  const provider = binding?.value
  if (typeof provider !== 'string' || provider === 'deepseek-account' || binding.source?.layer !== reference.source?.layer) {
    throw Error('HEP_LLM_API_KEY_FILE 和 HEP_LLM_API_KEY_PROVIDER 需要在同一配置层声明')
  }
  return { provider, read: () => readCredential(path) }
}

export const managedModelKeyRef = 'HEP_MANAGED_LLM_API_KEY'
const nativeProviders = new Set(['deepseek-official', 'local-qwen', 'xiaomi-token-plan-cn'])

/** 已内置于管理 Profile 的提供方沿用 DSH 所有的凭据接口。 */
export function nativeModelEnvironment(configuration: Record<string, EnvValue>): Record<string, string> {
  const provider = configuration.HEP_LLM_API_KEY_PROVIDER?.value
  if (typeof provider !== 'string' || !nativeProviders.has(provider) || configuration.HEP_LLM_API_KEY_FILE?.value === undefined) return {}
  try { return { [managedModelKeyRef]: configuredModelCredential(configuration)?.read() ?? '' } }
  catch {
    console.error('dsh-platform: 受管模型凭据不可读取，所属模型连接未启用')
    return { [managedModelKeyRef]: '' }
  }
}

function readCredential(path: string) {
  let file: number | undefined
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(file)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 16 * 1024) throw Error()
    const key = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
    if (!key.trim() || /[\0\r\n]/.test(key)) throw Error()
    return key
  } catch {
    throw Error('HEP_LLM_API_KEY_FILE 必须指向可读取的 0600 普通凭据文件')
  } finally { if (file !== undefined) closeSync(file) }
}
