import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { requireDeclaredBusinessRepository, businessRepositoryLocation } from '../../host/hep-assets/contracts/business-repository.ts'
import { developerBranchSuffix, developerRepositoryIds, platformDeveloper } from '../../host/hep-context/contracts/platform-account-store.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { sameRepositorySource } from '../../host/hep-context/contracts/repository-remotes.ts'
import { dataRepositoryUrl } from './bootstrap/repository-draft.ts'
import { bundlePaths, installedGitDirectory } from './bundle-layout.mts'
import { copyTree, run } from './fsutil.mts'
import { readManifest, type Manifest } from './manifest.mts'
import { inspectFrozenBundleRevision, readRepositorySnapshot, repositorySnapshotPolicy, restoreRepository } from './repository.mts'
import { assertFullOfflineManifest } from './workspace.mts'

type Repository = { name: string; path: string; origin: string; commit?: string; branch?: string | null }
type Targets = { prefix: string; dataRoot: string; workspaceRoot?: string }

function siteGit(program: string) {
  const bundled = join(program, installedGitDirectory, 'git')
  return lstatSync(bundled, { throwIfNoEntry: false })?.isFile() ? bundled : 'git'
}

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

/** 数据仓以 Git 自身登记站点远端，完整更新时沿用现场选择。 */
export function preserveInstallationDataOrigin(previous: { prefix: string; dataRoot: string }, dataRoot: string) {
  const { source } = readManifest(workspaceLocalPath(previous.prefix, 'installation.json'))
  if (!lstatSync(join(previous.dataRoot, '.git'), { throwIfNoEntry: false })) return
  const origin = run(siteGit(previous.prefix), ['-C', previous.dataRoot, 'remote', 'get-url', '--all', 'origin']).trim()
  if (!origin || /[\r\n]/u.test(origin)) throw new Error('数据仓须使用唯一的 Git origin')
  if (!source.dataOrigin || !sameRepositorySource(source.dataOrigin, origin)) {
    run('git', ['-C', dataRoot, 'remote', 'set-url', '--', 'origin', dataRepositoryUrl(origin)])
  }
}

/** 全量升级已把原安装整体搬到回退目录。个人工作树和索引从该原件恢复。 */
export function inspectPersonalWorktrees(data: string) {
  const developer = platformDeveloper(data)
  if (!developer) {
    assertNoUnboundPersonalWorktrees(data)
    return
  }
  const repositories = developerRepositoryIds.map(id => {
    const { owner, target: path } = requireDeclaredBusinessRepository(data, id)
    const gitDirectory = join(path, '.git')
    if (!lstatSync(gitDirectory, { throwIfNoEntry: false })?.isDirectory() || realpathSync(gitDirectory) !== gitDirectory
      || lstatSync(join(gitDirectory, 'objects/info/alternates'), { throwIfNoEntry: false })) {
      throw new Error(`${id} 的 Git 状态须完全保存在可回退的本机工作树中`)
    }
    const git = (...args: string[]) => run(siteGit(join(owner, bundlePaths.program)), ['--no-optional-locks', '-C', path, ...args]).trim()
    if (git('branch', '--show-current') !== developer.branch
      || git('rev-parse', '--abbrev-ref', '@{upstream}') !== 'origin/' + developer.branch) {
      throw new Error(`${id} 当前分支或上游偏离个人绑定，先保全开发现场`)
    }
    return { id, path, actual: git('rev-parse', 'HEAD') }
  })
  return { developer, repositories }
}

export function assertNoUnboundPersonalWorktrees(data: string) {
  for (const id of developerRepositoryIds) {
    const { owner, target } = businessRepositoryLocation(data, id)
    if (!lstatSync(join(target, '.git'), { throwIfNoEntry: false })) continue
    const refs = run(siteGit(join(owner, bundlePaths.program)), ['-C', target, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/hep/installation'])
    const personal = refs.split('\n').some(ref => ref.startsWith('refs/hep/installation/') ||
      /^refs\/heads\/[^/]+$/.test(ref) && ref.endsWith(developerBranchSuffix))
    if (personal) {
      throw new Error(`${id} 含尚未完成绑定的个人工作树，先保全开发现场并完成双仓绑定`)
    }
  }
}

export function restorePersonalWorktrees(sourceData: string, targetData: string) {
  const source = inspectPersonalWorktrees(sourceData)
  if (!source) return
  for (const repo of source.repositories) copyTree(repo.path, businessRepositoryLocation(targetData, repo.id).target)
  copyTree(join(sourceData, 'config/repositories.json'), join(targetData, 'config/repositories.json'))
  const result = inspectPersonalWorktrees(targetData)
  if (!result || JSON.stringify(source.developer) !== JSON.stringify(result.developer)
    || result.repositories.some((repo, index) => repo.actual !== source.repositories[index]?.actual)) {
    throw new Error('升级后的开发者账号或业务仓提交与回退原件不一致')
  }
  return result.repositories
}
