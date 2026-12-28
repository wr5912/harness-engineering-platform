import assert from 'node:assert/strict'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { sha256File } from './sha256-file.ts'

const sha256 = /^[0-9a-f]{64}$/u
const packageName = /^@[a-z0-9-]+\/[a-z0-9-]+$/u
const dependencyName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const version = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu
const business = /^business:[a-z0-9][a-z0-9-]*$/u
const archiveName = /^plugin-[0-9a-f]{64}\.tgz$/u

export const isPluginReleaseArchive = (name: string) => archiveName.test(name)

export type PluginReleasePackage = { name: string; version: string; sha256: string; bytes: number;
  domain: 'platform' | 'business'; commit: string; sharedRuntime?: Record<string, string> }

export type PluginReleaseMedia = {
  schemaVersion: 1
  indexSha256: string
  packages: PluginReleasePackage[]
  consumers: Record<string, { roots: string[]; packages: string[] }>
  publicPlatformPackages?: string[]
}

export function pluginArchiveName(digest: string) {
  assert.match(digest, sha256, '插件归档摘要格式无效')
  return `plugin-${digest}.tgz`
}

function validPackage(item: PluginReleasePackage) {
  return item && packageName.test(item.name) && version.test(item.version) && sha256.test(item.sha256)
    && /^[a-f0-9]{40}$/u.test(item.commit) && (item.domain === 'platform' || item.domain === 'business')
    && Number.isSafeInteger(item.bytes) && item.bytes > 0
}

/** 同一 Runtime 提供一份精确版本。发布文件只登记各插件实际使用的公共包。 */
export function pluginRuntimePins(packages: readonly PluginReleasePackage[]) {
  const pluginNames = new Set(packages.map(item => item.name))
  const pins = new Map<string, string>()
  for (const item of packages) {
    if (item.sharedRuntime === undefined) continue
    assert.ok(item.sharedRuntime && typeof item.sharedRuntime === 'object' && !Array.isArray(item.sharedRuntime),
      `发布插件的标准 Runtime 依赖须登记为包名和版本：${item.name}`)
    for (const [name, pinned] of Object.entries(item.sharedRuntime)) {
      assert.ok(dependencyName.test(name) && typeof pinned === 'string' && version.test(pinned) && !pluginNames.has(name),
        `发布插件的标准 Runtime 依赖名称或版本无效：${item.name} ${name}`)
      assert.equal(pins.get(name) ?? pinned, pinned, `发布插件要求同一标准 Runtime 包的不同版本：${name}`)
      pins.set(name, pinned)
    }
  }
  return Object.fromEntries([...pins].sort(([left], [right]) => left.localeCompare(right, 'en')))
}

function validateConsumers(media: PluginReleaseMedia, packages: Map<string, PluginReleasePackage>, agentId?: string) {
  assert.ok(media.consumers && typeof media.consumers === 'object' && !Array.isArray(media.consumers), '插件介质缺少消费范围')
  const targets = Object.keys(media.consumers)
  if (agentId === undefined) assert.ok(targets.includes('platform') && targets.includes('management'), '平台介质缺少平台或管理 Profile 的消费范围')
  else assert.deepEqual(targets, [`business:${agentId}`], '独立介质的插件须只属于当前智能体')
  const selected = new Set<string>()
  const publicPackages = declaredPublicPackages(media, packages)
  for (const [target, selection] of Object.entries(media.consumers)) {
    const isBusiness = business.test(target)
    assert.ok(isBusiness || target === 'platform' || target === 'management', `插件介质包含无效目标：${target}`)
    validateSelection(selection, target)
    for (const name of selection.packages) {
      const item = packages.get(name)
      assert.ok(item && (isBusiness ? item.domain === 'business' || publicPackages.has(name) : item.domain === 'platform'),
        `插件 ${name} 超出 ${target} 的介质范围`)
      selected.add(name)
    }
  }
  assert.deepEqual(selected, new Set(packages.keys()), '插件介质含未选装或缺少的插件')
}

function declaredPublicPackages(media: PluginReleaseMedia, packages: Map<string, PluginReleasePackage>) {
  const list = media.publicPlatformPackages ?? []
  assert.ok(Array.isArray(list) && new Set(list).size === list.length && list.every(name => packages.get(name)?.domain === 'platform'),
    '插件介质公开范围须由已选装的平台包组成')
  return new Set(list)
}

function validateSelection(selection: PluginReleaseMedia['consumers'][string], target: string) {
  assert.ok(Array.isArray(selection?.packages) && new Set(selection.packages).size === selection.packages.length,
    `插件介质的消费清单无效：${target}`)
  const closure = new Set(selection.packages)
  assert.ok(Array.isArray(selection.roots) && new Set(selection.roots).size === selection.roots.length
    && selection.roots.every(name => closure.has(name)), `插件介质的直接选装不在依赖闭包中：${target}`)
}

export function validatePluginReleaseMedia(media: PluginReleaseMedia, agentId?: string) {
  assert.ok(media?.schemaVersion === 1 && sha256.test(media.indexSha256) && Array.isArray(media.packages)
    && media.packages.every(validPackage), '插件介质清单格式无效')
  const packages = new Map(media.packages.map(item => [item.name, item]))
  assert.equal(packages.size, media.packages.length, '插件介质含重复包名')
  pluginRuntimePins(media.packages)
  validateConsumers(media, packages, agentId)
}

export function verifyPluginObject(path: string, item: PluginReleasePackage) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  assert.ok(stat?.isFile() && realpathSync(path) === path && stat.size === item.bytes, `插件归档缺失或大小不符：${item.name}`)
  assert.equal(sha256File(path), item.sha256, `插件归档实际摘要不符：${item.name}`)
}

export function verifyPluginReleaseMedia(root: string, media: PluginReleaseMedia | undefined, agentId?: string) {
  if (media !== undefined) validatePluginReleaseMedia(media, agentId)
  const directory = lstatSync(root, { throwIfNoEntry: false })
  assert.ok(!directory || directory.isDirectory() && realpathSync(root) === root, '插件介质目录须为实体目录')
  const actual = (directory ? readdirSync(root) : []).filter(isPluginReleaseArchive).sort()
  const packages = media?.packages ?? []
  assert.deepEqual(actual, [...new Set(packages.map(item => pluginArchiveName(item.sha256)))].sort(), '插件介质归档集合与清单不一致')
  for (const item of packages) verifyPluginObject(join(root, pluginArchiveName(item.sha256)), item)
}
