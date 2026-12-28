import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { loadEnvironment, type EnvValue } from './environment.ts'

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
export const platformInjectedModelRefEnv = 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF'
const nativeModelRefs = new Map([
  ['deepseek-official', 'DEEPSEEK_API_KEY'],
  ['local-qwen', 'LOCAL_LLM_API_KEY'],
  ['xiaomi-token-plan-cn', 'XIAOMI_TOKEN_PLAN_CN_API_KEY'],
])
const knownNativeModelRefs = new Set(nativeModelRefs.values())

export function platformInjectedModelRef(environment = process.env) {
  const ref = environment[platformInjectedModelRefEnv]
  return ref && knownNativeModelRefs.has(ref) ? ref : undefined
}

export function withoutPlatformInjectedModelCredential(environment = process.env) {
  const inherited = { ...environment }
  const injectedRef = platformInjectedModelRef(environment)
  if (injectedRef) delete inherited[injectedRef]
  delete inherited[platformInjectedModelRefEnv]
  return inherited
}

export function nativeModelEnvironment(configuration: Record<string, EnvValue>, environment = process.env): Record<string, string> {
  const provider = configuration.HEP_LLM_API_KEY_PROVIDER?.value
  const ref = typeof provider === 'string' ? nativeModelRefs.get(provider) : undefined
  if (!ref || environment[ref] !== undefined || configuration.HEP_LLM_API_KEY_FILE?.value === undefined) return {}
  try {
    const key = configuredModelCredential(configuration)?.read()
    return key === undefined ? {} : { [ref]: key, [platformInjectedModelRefEnv]: ref }
  }
  catch {
    console.error('dsh-platform: 受管模型凭据不可读取，未加载所属提供方的启动凭据')
    return {}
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
