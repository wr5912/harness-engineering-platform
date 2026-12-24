import { join } from 'node:path'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'
import type { Manifest } from './manifest.mts'
import { inspectFrozenBundleRevision, readRepositorySnapshot, repositorySnapshotPolicy, restoreRepository } from './repository.mts'
import { assertFullOfflineManifest } from './workspace.mts'

type Repository = { name: string; path: string; origin: string; commit?: string; branch?: string | null }
type Targets = { prefix: string; dataRoot: string; workspaceRoot?: string }

function bundlePath(bundleRoot: string, name: string) {
  return join(bundleRoot, bundlePaths.repositories, name + '.bundle')
}

function repositories(manifest: Manifest, { prefix, dataRoot, workspaceRoot }: Targets): Repository[] {
  const { source, package: program, data, workspace } = manifest
  return [
    ...(source.programOrigin ? [{ path: prefix, name: 'program', commit: program.commit, branch: program.branch, origin: source.programOrigin }] : []),
    ...(source.dataOrigin ? [{ path: dataRoot, name: 'data', commit: data?.commit, branch: data?.branch, origin: source.dataOrigin }] : []),
    ...(workspace && workspaceRoot ? workspace.repositories.map(repo => ({ ...repo, path: join(workspaceRoot, repo.path) })) : []),
  ]
}

export function inspectInstallationRepositories(bundleRoot: string, manifest: Manifest, targets: Targets) {
  if (manifest.gitSnapshotPolicy !== undefined && manifest.gitSnapshotPolicy !== repositorySnapshotPolicy) {
    throw Error('安装清单声明了不支持的 Git 快照策略')
  }
  const frozen = manifest.package.actual_commit !== undefined || manifest.workspace?.directoryLayoutVersion === 3
  if (frozen) {
    if (!manifest.package.actual_commit || manifest.package.actual_commit !== manifest.package.commit) {
      throw new Error('安装清单的实际提交与程序提交不一致')
    }
    if (manifest.workspace) assertFullOfflineManifest(manifest)
    if (!manifest.source.programOrigin || manifest.data && !manifest.source.dataOrigin) throw new Error('安装清单缺少仓库来源')
  }
  const inputs = repositories(manifest, targets)
  if (frozen) inspectFrozenInputs(bundleRoot, inputs, manifest.gitSnapshotPolicy === repositorySnapshotPolicy)
  return { inputs, frozen }
}

function inspectFrozenInputs(bundleRoot: string, inputs: Repository[], shallow: boolean) {
  for (const repo of inputs) {
    const path = bundlePath(bundleRoot, repo.name)
    inspectFrozenBundleRevision(path, repo.commit, repo.branch)
    if (shallow) readRepositorySnapshot(path, repo.commit!, repo.branch, true)
  }
}

export function restoreInstallationRepository(bundleRoot: string, repo: Repository, frozen: boolean, warnings: string[]) {
  const bundle = bundlePath(bundleRoot, repo.name)
  const actual = run('git', ['bundle', 'list-heads', bundle, 'HEAD']).trim().split(/\s+/u)[0]
  if (repo.commit !== actual) {
    if (frozen) throw new Error('Git Bundle 的 HEAD 与安装清单不符：' + repo.name + '.bundle')
    warnings.push(`${repo.path} 的清单提交 ${repo.commit ?? '缺失'} 与随包 HEAD ${actual} 不同，恢复随包 HEAD`)
  }
  restoreRepository(repo.path, bundle, actual, repo.origin, false, repo.branch)
  const restored = run('git', ['-C', repo.path, 'rev-parse', 'HEAD']).trim()
  if (restored !== actual) throw new Error('恢复后的 Git HEAD 与随包快照不一致：' + repo.name)
  return { path: repo.path, declared: repo.commit, actual: restored }
}
