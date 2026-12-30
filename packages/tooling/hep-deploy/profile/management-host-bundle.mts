import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

export const managementHostBundle = { package: '@harness-engineering-platform/hep-management-host', directory: 'apps/cli/management-host' }
export const legacyManagementHostBundle = { package: '@harness-engineering-platform/harness-platform', directory: 'packages/tooling/hep-deploy/platform-support/plugin' }
const bundleManifestPath = `${managementHostBundle.directory}/package.json`
const patchName = 'cordis.patch.yml'
export const managementHostPatch = `${managementHostBundle.directory}/${patchName}`
const legacyPatchName = 'management-host.patch.yml'
export const legacyManagementHostPatch = `${legacyManagementHostBundle.directory}/${legacyPatchName}`

function bundleList(manifest: string) {
  let data
  try { data = JSON.parse(manifest) }
  catch { throw new Error('管理 Profile 的 package.json 格式无效。') }
  const bundles: unknown = data?.dsh?.profile?.bundles
  if (bundles === undefined) return []
  if (!Array.isArray(bundles) || bundles.some(bundle => typeof bundle !== 'string')) {
    throw new Error('管理 Profile 的 dsh.profile.bundles 必须为字符串列表。')
  }
  return bundles as string[]
}

function usesManagementHostBundle(program: string) {
  if (existsSync(join(program, bundleManifestPath)) || existsSync(join(program, managementHostPatch))) return true
  const template = join(program, 'packages/tooling/hep-deploy/platform-support/profile/package.json')
  return existsSync(template) && bundleList(readFileSync(template, 'utf8')).includes(managementHostBundle.package)
}

function readBundleFile(program: string, path: string) {
  try {
    const file = join(program, path)
    if (!lstatSync(file).isFile()) throw new Error('管理 Host Bundle 文件必须是常规文件。')
    return readFileSync(file)
  }
  catch (cause) { throw new Error(`无法读取管理 Host Bundle 文件：${path}`, { cause }) }
}

export function managementHostBundleInputs(program: string): Record<string, string> {
  if (!usesManagementHostBundle(program)) return {}
  const manifest = readBundleFile(program, bundleManifestPath)
  const declaration = JSON.parse(manifest.toString())
  if (declaration?.name !== managementHostBundle.package || declaration?.dsh?.bundle?.patch !== `./${patchName}`) {
    throw new Error(`管理 Host Bundle 清单声明无效：${bundleManifestPath}`)
  }
  const patch = readBundleFile(program, managementHostPatch)
  if (!patch.toString().trim()) throw new Error(`管理 Host Bundle 的 Patch 为空：${managementHostPatch}`)
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  return { [bundleManifestPath]: digest(manifest), [managementHostPatch]: digest(patch) }
}

export function managementHostLink(program: string, profileManifest: string | undefined, includeHistorical: boolean) {
  if (!usesManagementHostBundle(program)) {
    if (profileManifest && bundleList(profileManifest).includes(managementHostBundle.package)) {
      throw new Error('所选程序没有管理 Profile 要求的 Host Bundle。')
    }
    return includeHistorical ? legacyManagementHostBundle : undefined
  }
  if (profileManifest === undefined) throw new Error('缺少管理 Profile 的 package.json。请先准备平台。')
  const selected = bundleList(profileManifest).filter(bundle => [managementHostBundle.package, legacyManagementHostBundle.package].includes(bundle))
  if (selected.length !== 1) throw new Error('管理 Profile 须且只能选择一个管理 Host Bundle。')
  if (selected[0] === managementHostBundle.package) return managementHostBundle
  const { directory, package: name } = legacyManagementHostBundle
  const declaration = JSON.parse(readBundleFile(program, `${directory}/package.json`).toString())
  const legacyPatch = join(program, legacyManagementHostPatch)
  if (declaration?.name !== name || declaration?.dsh?.bundle?.patch !== `./${legacyPatchName}`
    || !lstatSync(legacyPatch, { throwIfNoEntry: false })?.isSymbolicLink()
    || readlinkSync(legacyPatch) !== relative(dirname(legacyPatch), join(program, managementHostPatch))) {
    throw new Error('旧管理 Host Bundle 须指向当前程序的管理 Host Patch。')
  }
  return legacyManagementHostBundle
}
