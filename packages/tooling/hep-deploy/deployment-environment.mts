import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { load } = createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))('js-yaml') as { load(text: string): unknown }

function mapping(value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

export function deploymentEnvironment(dataRoot: string, field: 'runtimeEnvironment' | 'buildEnvironment'): Record<string, string> {
  const path = join(dataRoot, 'config/deployment.yaml')
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return {}
  let parsed: unknown
  try { parsed = load(readFileSync(path, 'utf8')) ?? {} }
  catch { throw new Error(`部署配置无法读取：${path}`) }
  if (!mapping(parsed)) throw new Error(`部署配置须为映射：${path}`)
  const value = Object.hasOwn(parsed, field) ? parsed[field] : {}
  if (!mapping(value) || Object.entries(value).some(([key, entry]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof entry !== 'string' || entry.includes('\0'))) {
    throw new Error(`${field} 必须是环境变量名到字符串的映射：${path}`)
  }
  return value as Record<string, string>
}

export function deploymentRuntimeEnvironment(dataRoot: string): Record<string, string> {
  return deploymentEnvironment(dataRoot, 'runtimeEnvironment')
}

export function sharedRuntimeDeploymentErrors(config: any): string[] {
  return Object.entries(config?.environments ?? {}).flatMap(([name, entry]) => {
    const { platform, agent } = (entry ?? {}) as { platform?: object; agent?: object }
    return [
      ...(platform && Object.hasOwn(platform, 'runtimeRole') ? [name + '.platform.runtimeRole'] : []),
      ...(agent && Object.hasOwn(agent, 'imageArchive') ? [name + '.agent.imageArchive'] : []),
    ].map(path => path + ' 已退役，请通过 platform.imageArchive 统一指定标准 Runtime')
  })
}
