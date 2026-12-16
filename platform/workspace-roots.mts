import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { bundlePaths } from './deploy/bundle-layout.mts'
import { workspaceLocalPath } from './paths.mts'

const { program, data, managerHome, business } = bundlePaths
const repositories = ['.', program, data, managerHome, business]
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

/** 核验五仓根和来源身份。资产及实例子目录由各阶段的装载入口核验。 */
export function verifyPlatformWorkspace(programRoot: string, dataRoot: string, home: () => string) {
  const root = dirname(resolve(programRoot))
  const marker = join(root, 'manager-workspace/.manager-workspace')
  const installation = workspaceLocalPath(programRoot, 'installation.json')
  const controlFiles = [marker, join(root, '.hep/sources.json'), join(root, 'tools/hep-lab')]
  if (!entry(installation) && !controlFiles.some(path => entry(path))) return

  if (resolve(programRoot) !== join(root, program) || resolve(dataRoot) !== join(root, data)) {
    throw new Error('程序仓和数据仓须属于同一个五仓工作区')
  }
  for (const relative of repositories) {
    const directory = join(root, relative)
    if (!entry(directory)?.isDirectory() || realpathSync(directory) !== directory) {
      throw new Error(`五仓目录缺失或不是实体目录：${directory}`)
    }
  }
  if (!entry(marker)?.isFile()) throw new Error('五仓工作区缺少管理目录标记')
  if (resolve(home()) !== join(root, managerHome)) throw new Error('管理助手 HOME 须使用对应的五仓目录')

  if (entry(join(root, '.git'))) {
    const seen = new Set<string>()
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
    for (const relative of repositories) {
      const directory = join(root, relative)
      const git = entry(join(directory, '.git'))
      if (!git?.isDirectory() && !git?.isFile()) throw new Error(`五仓目录缺少 Git 工作树身份：${directory}`)
      const [worktree, common] = execFileSync('git', [
        '-C', directory, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
      ], { env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd().split('\n')
      if (worktree !== directory || !common || seen.has(realpathSync(common))) {
        throw new Error(`五仓目录须是互相独立的 Git 工作树：${directory}`)
      }
      seen.add(realpathSync(common))
    }
    return { root, source: 'git', repositories: repositories.length }
  }

  if (!entry(installation)?.isFile()) throw new Error('五仓安装缺少安装介质清单')
  const receipt = JSON.parse(readFileSync(installation, 'utf8'))
  const installedRepositories = receipt?.workspace?.repositories
  const entries = [['control', '.'], ['manager-home', managerHome], ['business', business]]
  if (receipt?.schemaVersion !== 1 || !commit.test(receipt.package?.commit ?? '') || !receipt.data
    || !receipt.source?.programOrigin || !receipt.source?.dataOrigin
    || !Array.isArray(installedRepositories) || installedRepositories.length !== entries.length
    || !entries.every(([name, path]) => installedRepositories.some(repo => repo?.name === name && repo?.path === path
      && typeof repo.origin === 'string' && repo.origin && commit.test(repo.commit ?? '')))) {
    throw new Error('安装介质清单缺少五仓来源和目录登记')
  }
  return { root, source: 'installation', repositories: repositories.length }
}
