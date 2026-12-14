import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { copyTree, run, safeRelative } from './fsutil.mts'
import { snapshotRepository } from './repository.mts'
import type { Manifest } from './manifest.mts'
import { managerHomeSource } from '../../host/hep-context/contracts/manager-home.ts'
import { isHepLabLocalFile, isHepLabRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { bundlePaths } from './bundle-layout.mts'
import { packWorkspaceBusinessArtifacts } from './workspace-artifacts.mts'
import { copyWorkspaceBusinessOutputs } from './business-build.mts'
import { assertManagerWorkspaceHistory, isControlWorkingFile, managerWorkspaceMarker, managerWorkspaceRoot } from './manager-workspace-state.mts'
import { installationHome } from '../../../runtime/adapters/dsh-container/install-location.mts'

export function resolveFullInstallationTargets(options: { prefix?: string; dataRoot?: string } = {}, accountHome = installationHome()) {
  const root = join(accountHome, 'hep-lab')
  const prefix = join(root, bundlePaths.program), dataRoot = join(root, bundlePaths.data)
  for (const [option, actual, expected] of [['--prefix', options.prefix, prefix], ['--data-root', options.dataRoot, dataRoot]] as const) {
    if (actual !== undefined && (!isAbsolute(actual) || resolve(actual) !== expected)) throw new Error(`${option} 须为当前账户的规范安装路径：${expected}`)
  }
  return { root, prefix, dataRoot, managerHome: join(root, bundlePaths.managerHome), business: join(root, bundlePaths.business) }
}

export function assertRealInstallationDirectory(path: string, empty = false): void {
  let existing = path
  let info = lstatSync(existing, { throwIfNoEntry: false })
  while (!info) {
    existing = dirname(existing)
    info = lstatSync(existing, { throwIfNoEntry: false })
  }
  if (!info.isDirectory() || realpathSync(existing) !== existing) throw new Error(`安装路径须为真实目录：${existing}`)
  if (existing === path && process.geteuid && info.uid !== process.geteuid()) throw new Error(`安装目录不属于当前账户：${path}`)
  if (empty && existing === path && readdirSync(path).length) throw new Error(`五仓安装目录已存在且非空：${path}`)
}

export const managerSubscriptionsState = 'plugins/subscriptions'

/** Git 不记录文件读写权限，DSH 的 credentials-local 要求凭据仅可由属主访问。 */
export function restrictManagerCredentialPermissions(home: string): void {
  const credentials = join(home, '.credentials.yaml')
  if (lstatSync(credentials, { throwIfNoEntry: false })?.isFile()) chmodSync(credentials, 0o600)
}

/** 只追加未入库的原生状态，不能覆盖选定提交中的 Harness 文件。 */
export function copyManagerState(source: string, target: string, purpose: 'package' | 'update'): void {
  const transient = new Set(['.git', 'node_modules', 'cache', 'tmp', 'logs', '.cache', '__pycache__', 'runtime', 'backups', '.local', '.hep', '.tmp'])
  const runtime = workspaceLocalPath(source, 'home')
  const packaged = workspaceLocalPath(target, 'home')
  const files = run('git', ['-C', source, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  for (const file of files) {
    if (file.split('/').some(part => transient.has(part)) || ['.openai-codex-auth.json', '.openai-codex-trusted-origins.json'].includes(file)) continue
    if (purpose === 'package' && (file === managerSubscriptionsState || file.startsWith(managerSubscriptionsState + '/'))) continue
    if (/^profiles\/[^/]+\/(cordis\.yml|harness-platform\.(patch\.yml|sources\.json))$/.test(file)) continue
    const path = safeRelative(file)
    if (!existsSync(runtime)) copyTree(join(source, path), join(packaged, path))
  }
  for (const path of ['sessions', 'attachments', 'storages', 'state', 'indexes', 'office-kit/outputs',
    'llm-deepseek/files-v3.json', '.anonymous-user-id', ...(purpose === 'update' ? [managerSubscriptionsState, '.credentials.yaml'] : [])]) {
    const from = join(runtime, path)
    if (existsSync(from)) copyTree(from, join(packaged, path))
  }
  restrictManagerCredentialPermissions(packaged)
}

/** 在标准 hep-lab 工作区打包时，四个独立资产仓与控制仓一起交付。 */
export function packWorkspace(program: string, data: string, staging: string, workingTree = false): Manifest['workspace'] {
  const root = dirname(program)
  if (!isHepLabRoot(root)) return undefined
  const legacyLayout = !existsSync(join(root, '.hep/sources.json'))
  const controlFile = (file: string) => isControlWorkingFile(file) &&
    (!isHepLabLocalFile(file) || legacyLayout && /^\.hep-lab\/(?:sources\.json|workspace\.lock\.yaml|(?:PLAN|VALIDATION|history)\.md|plans\/[^/].+)$/.test(file))
  const repositories: NonNullable<Manifest['workspace']>['repositories'] = []
  for (const [name, source, path] of [
    ['control', root, '.'],
    ['manager-home', managerHomeSource(data), bundlePaths.managerHome],
    ['business', join(dirname(data), 'business-agents'), bundlePaths.business],
  ] as const) {
    const target = join(staging, path)
    const repository = snapshotRepository(source, target, join(staging, bundlePaths.repositories, `${name}.bundle`), workingTree,
      name === 'business' ? file => /^agents\/[^/]+\/(?:variants\/VAR-[A-Za-z0-9][A-Za-z0-9_-]{0,90}\/)?dsh\/(?:managed|presets|workspace)\//.test(file) : undefined,
      name === 'control' ? controlFile : undefined)
    if (name === 'control') {
      assertManagerWorkspaceHistory(target)
      const marker = lstatSync(join(target, managerWorkspaceRoot, managerWorkspaceMarker), { throwIfNoEntry: false })
      if (marker && !marker.isFile()) throw new Error('manager-workspace/.manager-workspace 须为普通文件')
    }
    rmSync(join(target, '.git'), { recursive: true, force: true })
    if (name === 'manager-home') {
      copyManagerState(source, target, 'package')
      restrictManagerCredentialPermissions(target)
    }
    if (name === 'business') copyWorkspaceBusinessOutputs(target, data, repository.commit, source, staging)
    repositories.push({ name, source, path, ...repository })
  }
  packWorkspaceBusinessArtifacts(staging, data, join(dirname(data), 'business-agents'))
  return { sourceRoot: root, repositories }
}

export function workspaceTargets(manifest: Manifest, prefix: string, dataRoot: string): { root: string; managerHome: string; business: string } | undefined {
  if (!manifest.workspace) return undefined
  const root = dirname(resolve(prefix))
  if (basename(resolve(prefix)) !== bundlePaths.program) throw new Error(`五仓包的程序目录须为 ${bundlePaths.program}`)
  if (resolve(dataRoot) !== join(root, bundlePaths.data)) {
    throw new Error('五仓包的数据目录须为程序同级的 manager-workspace/harness-engineering-platform-data')
  }
  return { root, managerHome: join(root, bundlePaths.managerHome), business: join(root, bundlePaths.business) }
}

export function assertFullOfflineManifest(manifest: Manifest) {
  const declared = manifest.workspace?.repositories
  const names = [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]] as const
  if (!manifest.data || !manifest.source?.programOrigin || !manifest.source?.dataOrigin || !Array.isArray(declared)
    || declared.length !== names.length || !names.every(([name, path]) => declared.some(item => item.name === name && item.path === path && typeof item.origin === 'string' && item.origin))) {
    throw new Error('完整离线安装介质必须按工作区路径声明五个独立仓及完整数据快照')
  }
}

/** 保留现场配置，并对齐随包恢复的业务仓路径与本地分支。 */
export function alignBusinessRepository(manifest: Manifest, prefix: string, dataRoot: string): void {
  const workspace = workspaceTargets(manifest, prefix, dataRoot)
  const business = manifest.workspace?.repositories.find(repository => repository.name === 'business')
  if (!workspace || !business) return
  const file = join(dataRoot, 'config/repositories.json')
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { schemaVersion: 1, repositories: [] }
  if (!Array.isArray(config.repositories)) throw new Error(`${file} 的 repositories 必须为数组`)
  let entry = config.repositories.find((item: { id: string }) => item.id === 'business-agents')
  if (!entry) config.repositories.push(entry = { id: 'business-agents', url: business.origin })
  Object.assign(entry, { path: relative(dataRoot, workspace.business), ref: 'main' })
  delete entry.commit
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
}
