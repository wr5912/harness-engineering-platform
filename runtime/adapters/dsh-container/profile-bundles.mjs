import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

const managedRoot = '/opt/dsh-managed'
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const pinnedGitHub = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9a-f]{40}$/i
export const legacyScheduleBundle = '@deepseek-ai/dsh-experimental-schedule-bundle'

export function compatibleProfileBundles(bundles) {
  if (bundles.filter(name => name === legacyScheduleBundle).length > 1) throw new Error('Legacy Schedule bundle occurs more than once')
  return bundles.filter(name => name !== legacyScheduleBundle)
}

/** 原生 Profile 依赖用固定 GitHub 来源标识，同名实体包由 Harness managed 提供。 */
export function managedProfileBundles(manifest) {
  const selected = manifest.dsh?.profile?.bundles
  if (!Array.isArray(selected)) return []
  return Object.entries(manifest.dependencies ?? {}).filter(([name, source]) =>
    packageName.test(name) && typeof source === 'string' && pinnedGitHub.test(source)
    && selected.includes(name)).map(([name]) => name)
}

export function linkManagedProfileBundles(directory, names) {
  for (const name of names) {
    const link = join(directory, name)
    const target = join(managedRoot, name)
    try {
      mkdirSync(dirname(link), { recursive: true })
      const existing = lstatSync(link, { throwIfNoEntry: false })
      if (existing?.isSymbolicLink() && readlinkSync(link) === target) continue
      if (existing?.isSymbolicLink()) unlinkSync(link)
      symlinkSync(target, link, 'dir')
    } catch (error) {
      console.warn(`DSH optional profile bundle ${name} could not be projected: ${error.code ?? error.name}`)
    }
  }
}

/** 比较受控 HOME 清单时只剥离平台可迁移的 Bundle 选择，其他字段仍须一致。 */
export function profileWithoutManagedBundles(manifest, managedNames) {
  const result = structuredClone(manifest)
  const bundles = new Set(managedProfileBundles(result).filter(name => managedNames.includes(name)))
  for (const name of bundles) delete result.dependencies[name]
  if (result.dsh?.profile?.bundles) result.dsh.profile.bundles = result.dsh.profile.bundles.filter(name => !bundles.has(name))
  return result
}
