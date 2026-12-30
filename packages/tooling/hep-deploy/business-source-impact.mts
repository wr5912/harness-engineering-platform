import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { businessIdentityPath, readBusinessIdentity, type BusinessIdentity } from '../../host/hep-assets/contracts/business-identity.ts'
import { listInstanceRegistrations } from '../../host/hep-persistence-postgres/contracts/instance-registration.ts'
import { installedWorkspaceGit } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { bundlePaths } from './bundle-layout.mts'
import { installationGitCommand, withInstallationGit } from './fsutil.mts'
import type { InstallationLocation } from './installation-files.mts'
import type { Manifest } from './manifest.mts'
import { restoreRepository } from './repository.mts'

const commitPattern = /^[a-f0-9]{40}$/

function git(repository: string, ...args: string[]) {
  const result = spawnSync(installationGitCommand(), ['--no-replace-objects', '-C', repository, ...args], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024,
  })
  if (result.error || result.signal || result.status !== 0 && result.status !== 128) {
    throw Error('无法核对业务 Git 对象')
  }
  return result.status === 0 ? result.stdout.trim() : undefined
}

function versionIn(root: string, identity: BusinessIdentity) {
  const selector = !identity.tag ? 'HEAD' : commitPattern.test(identity.tag) ? identity.tag : 'refs/tags/' + identity.tag
  const revision = git(root, 'rev-parse', '--verify', '--end-of-options', selector + '^{commit}')
  if (!revision) return
  const path = businessIdentityPath(identity)
  if (git(root, 'cat-file', '-t', `${revision}:${path}/harness.yaml`) === 'blob') return revision
}

type Selection = {
  identity: BusinessIdentity
  registration: Awaited<ReturnType<typeof listInstanceRegistrations>>[number]
}
function businessSelections(registrations: Awaited<ReturnType<typeof listInstanceRegistrations>>): Selection[] {
  return registrations.flatMap(registration => {
    const sourceId = registration.source_id
    if (typeof sourceId !== 'string' || !sourceId.startsWith('business:')) return []
    const identity = readBusinessIdentity(sourceId)
    if (!identity) throw Error(`实例 ${registration.name} 的业务来源无法确认`)
    return [{ identity, registration }]
  })
}

function fixedSourceIssue(current: string, selection: Selection, next: string | undefined, keepsCurrentObjects: boolean) {
  const { identity, registration } = selection
  const previous = versionIn(current, identity)
  const recorded = typeof registration.source_ref === 'string' ? registration.source_ref.replace(/^git:/, '') : undefined
  if (!previous || recorded && recorded !== previous) return `实例 ${registration.name} 的实际固定来源与登记不一致`
  if (next === previous || !next && keepsCurrentObjects) return
  if (next) return `实例 ${registration.name} 的固定标签在新版本指向不同提交`
  return `更新介质缺少实例 ${registration.name} 的固定业务来源`
}

/** 单仓应用追加 Git 对象，整包更新以新介质完整替换业务仓。 */
export function compareBusinessSources(current: string, candidate: string, selections: readonly Selection[], keepsCurrentObjects = false) {
  return selections.flatMap(selection => {
    const next = versionIn(candidate, selection.identity)
    const issue = selection.identity.tag
      ? fixedSourceIssue(current, selection, next, keepsCurrentObjects)
      : !next ? `实例 ${selection.registration.name} 的业务工作树入口在目标提交中缺失` : undefined
    return issue ? [issue] : []
  })
}

export async function componentBusinessSourceImpact(location: InstallationLocation, business: string, candidate: string) {
  const source = businessSelections(await listInstanceRegistrations(location.prefix, location.dataRoot))
  return withInstallationGit(installedWorkspaceGit(location.prefix), () => compareBusinessSources(business, candidate, source, true))
}

export async function bundleBusinessSourceImpact(location: InstallationLocation, bundleRoot: string, manifest: Manifest) {
  const repository = manifest.workspace?.repositories.find(row => row.name === 'business')
  if (!repository) return []
  const selections = businessSelections(await listInstanceRegistrations(location.prefix, location.dataRoot))
  if (!selections.length) return []
  const current = join(location.roots[0]!.path, bundlePaths.business)
  const temporary = mkdtempSync(join(tmpdir(), 'hep-business-upgrade-check-'))
  try {
    const candidate = join(temporary, 'business')
    mkdirSync(candidate)
    return withInstallationGit(installedWorkspaceGit(location.prefix), () => {
      restoreRepository(candidate, join(bundleRoot, bundlePaths.repositories, 'business.bundle'), repository.commit, repository.origin, false, repository.branch)
      return compareBusinessSources(current, candidate, selections)
    })
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}
