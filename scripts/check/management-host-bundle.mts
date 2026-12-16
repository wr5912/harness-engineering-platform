import { lstatSync, readlinkSync } from 'node:fs'
import { join, posix } from 'node:path'
import { parse } from 'yaml'
import type { Context, Finding } from './types.mts'

const hostRoot = 'apps/cli/management-host'
const hostManifest = hostRoot + '/package.json'
export const managementHostPatch = hostRoot + '/cordis.patch.yml'
export const managementProfileOverlay = 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml'
const profileManifest = 'packages/tooling/hep-deploy/platform-support/profile/package.json'
const legacyManifest = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
const legacyPatchEntry = './management-host.patch.yml'
const legacyPatchLink = posix.join(posix.dirname(legacyManifest), legacyPatchEntry)
const retiredPatch = 'packages/tooling/hep-deploy/platform-support/plugin/cordis.patch.yml'
const hostBundle = '@harness-engineering-platform/hep-management-host'
const legacyBundle = '@harness-engineering-platform/harness-platform'
const requiredOrder = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', hostBundle]
const modelRows = ['agent-default-model', 'llm-deepseek']

type Manifest = { name?: string; dsh?: { bundle?: { patch?: unknown }; profile?: { bundles?: unknown } } }
type Patch = { id?: string; insert?: { id?: string }[] }
type Files = Pick<Context, 'read' | 'root'>

function readManifest(read: Context['read'], path: string): Manifest | undefined {
  const content = read(path)
  try { return content && JSON.parse(content.toString('utf8')) }
  catch { return }
}

function profileUsesHostBundle(bundles: unknown) {
  return Array.isArray(bundles) && requiredOrder.every((bundle, index) => bundles[index] === bundle)
    && bundles.filter(bundle => bundle === hostBundle).length === 1 && !bundles.includes(legacyBundle)
}

function checkModelRows(read: Context['read'], path: string, expected: number): Finding[] {
  try {
    const text = read(path)!.toString('utf8').replace(/\{\{[A-Z_]+\}\}/g, 'runtime-entry')
    const rows: Patch[] = parse(text, { logLevel: 'silent' })
    const ids = rows.flatMap(({ id, insert }) => [id, ...(insert ?? []).map(entry => entry.id)])
    return modelRows.filter(id => ids.filter(row => row === id).length !== expected)
      .map(id => ({ path, message: `管理模型条目 ${id} 须仅由 Host Bundle 声明一次，保留用户配置的原生优先级` }))
  } catch {
    return [{ path, message: '无法读取管理 Host Bundle 或生成启动覆盖的模型声明' }]
  }
}

function checkLegacyHostPatch({ read, root }: Files): Finding[] {
  const findings: Finding[] = []
  if (readManifest(read, legacyManifest)?.dsh?.bundle?.patch !== legacyPatchEntry) {
    findings.push({ path: legacyManifest, message: '旧 Profile 的 Bundle 须通过包内兼容入口读取管理 Host patch' })
  }
  const link = join(root, legacyPatchLink)
  const expected = posix.relative(posix.dirname(legacyPatchLink), managementHostPatch)
  const stat = lstatSync(link, { throwIfNoEntry: false })
  if (!stat?.isSymbolicLink() || readlinkSync(link) !== expected) {
    findings.push({ path: legacyPatchLink, message: '旧 Profile 的兼容入口须为指向唯一管理 Host patch 的相对符号链接' })
  }
  if (read(retiredPatch) || lstatSync(join(root, retiredPatch), { throwIfNoEntry: false })) {
    findings.push({ path: retiredPatch, message: '旧管理 Host patch 已退役；只保留新 Bundle 的配置源' })
  }
  return findings
}

export function checkManagementHostBundle(files: Files): Finding[] {
  const { read } = files
  const findings: Finding[] = []
  const host = readManifest(read, hostManifest)
  if (host?.name !== hostBundle || host.dsh?.bundle?.patch !== './cordis.patch.yml') {
    findings.push({ path: hostManifest, message: '管理 Host Bundle 须声明独立包及本包的原生 patch 入口' })
  }
  if (!profileUsesHostBundle(readManifest(read, profileManifest)?.dsh?.profile?.bundles)) {
    findings.push({ path: profileManifest, message: '管理 Profile 须在 DSH 基础和 Web Bundle 之后唯一装配管理 Host Bundle' })
  }
  return [...findings, ...checkLegacyHostPatch(files),
    ...checkModelRows(read, managementHostPatch, 1), ...checkModelRows(read, managementProfileOverlay, 0)]
}
