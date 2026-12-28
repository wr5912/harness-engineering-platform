import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const managementSupportIndex = 'packages/tooling/hep-deploy/platform-support/plugin/lib/composition-source-index.json'

export function validateManagementSupportIndex(programRoot: string, index: string, sourceFor = (target: string): string | undefined => target) {
  if (!statSync(index, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`缺少管理平台聚合构建索引：${managementSupportIndex}`)
  }
  const value = JSON.parse(readFileSync(index, 'utf8')) as { artifacts?: Array<{ path?: unknown; sha256?: unknown }> } | null
  if (!Array.isArray(value?.artifacts)) throw new Error(`管理平台聚合构建索引格式无效：${managementSupportIndex}`)
  const targets = new Set<string>()
  for (const entry of value.artifacts) {
    const { path, sha256 } = entry ?? {}
    if (typeof path !== 'string' || !/^packages\/tooling\/hep-deploy\/platform-support\/plugin\/lib\/[A-Za-z0-9_-]+\.js$/.test(path)
      || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error(`管理平台聚合构建索引条目无效：${managementSupportIndex}`)
    }
    const target = join(programRoot, path)
    if (targets.has(target)) throw new Error(`管理平台聚合构建索引重复登记：${path}`)
    const source = sourceFor(target)
    if (!source || !statSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`管理平台聚合制品缺失：${path}`)
    if (createHash('sha256').update(readFileSync(source)).digest('hex') !== sha256) throw new Error(`管理平台聚合制品 ${path} 的 SHA-256 与构建索引不符`)
    targets.add(target)
  }
  return targets
}
