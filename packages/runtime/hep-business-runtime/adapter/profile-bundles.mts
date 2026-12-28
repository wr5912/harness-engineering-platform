import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

const managedRoot = '/opt/dsh-managed'
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const pinnedGitHub = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9a-f]{40}$/i
export const legacyScheduleBundle = '@deepseek-ai/dsh-experimental-schedule-bundle'
export const managedPublishedProfileRoot = '.hep/state/artifacts/managed-plugin-profiles'

export function compatibleProfileBundles(bundles: readonly string[]): string[] {
  if (bundles.filter(name => name === legacyScheduleBundle).length > 1) throw new Error('Legacy Schedule bundle occurs more than once')
  return bundles.filter(name => name !== legacyScheduleBundle)
}

interface BundleProfile {
  dependencies?: Record<string, unknown>
  dsh?: { profile?: { bundles?: unknown } }
}

export function managedProfileBundles(manifest: BundleProfile): string[] {
  const selected = manifest.dsh?.profile?.bundles
  if (!Array.isArray(selected)) return []
  return Object.entries(manifest.dependencies ?? {}).filter(([name, source]) =>
    packageName.test(name) && typeof source === 'string' && pinnedGitHub.test(source)
    && selected.includes(name)).map(([name]) => name)
}

export function nativeProfileBundle(manifest: BundleProfile) {
  const selected = manifest.dsh?.profile?.bundles
  const names = Array.isArray(selected) ? selected.filter(name => typeof name === 'string' && packageName.test(name)
    && manifest.dependencies?.[name] === 'link:./harness-bundle') : []
  if (names.length !== 1) throw new Error('原生 Profile 须装载唯一的本地 Harness Bundle')
  return names[0] as string
}

export function linkProfileBundle(directory: string, name: string, target: string, replaceLink = false) {
  const link = join(directory, name)
  mkdirSync(dirname(link), { recursive: true })
  const existing = lstatSync(link, { throwIfNoEntry: false })
  if (existing?.isSymbolicLink() && readlinkSync(link) === target) return
  if (replaceLink && existing?.isSymbolicLink()) unlinkSync(link)
  symlinkSync(target, link, 'dir')
}

export function linkManagedProfileBundles(directory: string, names: readonly string[], managedDirectory = managedRoot) {
  for (const name of names) {
    try { linkProfileBundle(directory, name, join(managedDirectory, name), true) }
    catch (error) {
      const failure = error as NodeJS.ErrnoException
      console.warn(`DSH optional profile bundle ${name} could not be projected: ${failure.code ?? failure.name}`)
    }
  }
}

export function profileWithoutManagedBundles(manifest: BundleProfile, managedNames: readonly string[]): BundleProfile {
  const result = structuredClone(manifest)
  const bundles = new Set(managedProfileBundles(result).filter(name => managedNames.includes(name)))
  if (result.dependencies) for (const name of bundles) delete result.dependencies[name]
  const profile = result.dsh?.profile
  if (profile?.bundles) {
    if (!Array.isArray(profile.bundles)) throw new TypeError('Profile bundles must be an array')
    profile.bundles = profile.bundles.filter(name => !bundles.has(name))
  }
  return result
}
