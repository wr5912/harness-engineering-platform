import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { createWorkspaceOperation, workspaceLocalPath, workspaceLocalRelativePath, workspaceOperationSource } from '../../host/hep-context/contracts/paths.ts'
import { dataStatePaths, isDataState } from './state.mts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { platformHealthEndpointsMissing, waitForPlatformModules } from './platform-lifecycle.mts'
import { bundlePaths, deployToolDirectory, deployToolDirectoryForManifest, deployToolLayout, installedToolBin, legacyDeployToolDirectory, platformLifecycleEntry, programDeployLayout } from './bundle-layout.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { platformBuildEntry } from './build/platform-build-entry.mts'
import type { FileEntry, Manifest } from './manifest.mts'

type Target = { prefix: string; dataRoot: string; dryRun?: boolean; installDeps?: boolean; minimalData?: boolean; start?: boolean; cancelPrepare?: number }
type File = { path: string; before: string | null; accepted?: (string | null)[]; content: string | null; mode: number }
type Repository = { root: string; before: string; commit: string; bundle?: string; files: File[] }
type Update = { repositories: Repository[]; artifacts: File[]; deployLayout?: typeof deployToolLayout | null; blobs?: Record<string, string>; sourceDataCommit?: string; sourceManagerHomeCommit?: string; dependencies?: { directory: string; archive: string; remove: string[]; bins: Record<string,string> }[] }
const dependencyRoots = ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']
const changedDependencyRoots = (paths: string[]) => dependencyRoots.filter(directory => paths.some(path => path === `${directory}/package.json` || path === `${directory}/pnpm-lock.yaml`))
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
function run(command: string, args: string[], cwd?: string, input?: string | Buffer, environment: NodeJS.ProcessEnv = {}): Buffer {
  const result = spawnSync(command, args, { cwd, input, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, HEP_OFFLINE: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', CI: 'true', pnpm_config_verify_deps_before_run: 'false', ...environment } })
  if (result.error || result.status !== 0) {
    const output = result.stderr?.toString().trim().slice(-1500)
    const detail = result.error?.message || [result.signal ? `收到 ${result.signal}` : `退出码 ${result.status}`, output].filter(Boolean).join('，')
    throw new Error(`${command} 执行失败：${detail}`)
  }
  return result.stdout
}
const git = (root: string, ...args: string[]) => run('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args])
const head = (root: string) => git(root, 'rev-parse', 'HEAD').toString().trim()
const gitPath = (root: string, name: string) => resolve(root, git(root, 'rev-parse', '--git-path', name).toString().trim())
const indexBytes = (path: string) => existsSync(path) ? readFileSync(path) : null
const sameBytes = (left: Buffer | null, right: Buffer | null) => left === null ? right === null : right !== null && left.equals(right)
const treeEntries = (root: string, commit: string) => new Map(git(root, 'ls-tree', '-r', '-z', '--full-tree', commit).toString().split('\0').filter(Boolean).map(row => {
  const tab = row.indexOf('\t'), [mode, , object] = row.slice(0, tab).split(' ')
  return [row.slice(tab + 1), `${mode} ${object}`]
}))
type IndexState = { repo: Repository; path: string; headPath: string; headBytes: Buffer; ref: string; before: Buffer | null; mode: number; staged: Set<string>;
  baseline: Map<string, string>; flags: Map<string, { assume: boolean; skip: boolean }>; next?: Buffer; locked: boolean; advanced: boolean; published: boolean }

function captureIndex(repo: Repository): IndexState {
  if (head(repo.root) !== repo.before) throw new Error('远端 Git HEAD 已变化，未更新')
  const path = gitPath(repo.root, 'index'), before = indexBytes(path), headPath = gitPath(repo.root, 'HEAD'), headBytes = readFileSync(headPath)
  const baseline = treeEntries(repo.root, repo.before), entries = new Map<string, string[]>()
  for (const row of git(repo.root, 'ls-files', '--stage', '-z').toString().split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t'), [mode, object, stage] = row.slice(0, tab).split(' '), name = row.slice(tab + 1)
    entries.set(name, [...entries.get(name) ?? [], `${mode} ${object} ${stage}`])
  }
  const flags = new Map(git(repo.root, 'ls-files', '-v', '-z').toString().split('\0').filter(Boolean).map(row =>
    [row.slice(2), { assume: row[0] === 'h' || row[0] === 's', skip: row[0] === 'S' || row[0] === 's' }] as const))
  if (!sameBytes(before, indexBytes(path))) throw new Error('读取期间 Git index 已变化，未更新')
  const staged = new Set([...baseline.keys(), ...entries.keys()].filter(name => {
    const found = entries.get(name)
    return baseline.has(name) ? found?.length !== 1 || found[0] !== `${baseline.get(name)} 0` : Boolean(found?.length)
  }))
  return { repo, path, headPath, headBytes, ref: /^ref: ([^\r\n]+)\r?\n?$/.exec(headBytes.toString())?.[1] ?? 'HEAD', before,
    mode: before === null ? 0o644 : statSync(path).mode & 0o777, baseline, flags, staged, locked: false, advanced: false, published: false }
}

function checkIndex(state: IndexState, commit = state.repo.before, expected = state.before) {
  const expectedHead = state.ref === 'HEAD' && commit !== state.repo.before ? Buffer.from(commit + '\n') : state.headBytes
  if (!readFileSync(state.headPath).equals(expectedHead) || head(state.repo.root) !== commit) throw new Error('更新期间 Git HEAD 已变化')
  if (!sameBytes(indexBytes(state.path), expected)) throw new Error('更新期间 Git index 已变化；保留并行暂存修改')
}

/** 从原始 index 出发，只更新没有暂存差异的基线条目，保留冲突 stage 和原生 index 标志。 */
function prepareIndex(state: IndexState, temporary: string) {
  if (state.before !== null) writeFileSync(temporary, state.before, { mode: 0o600 })
  else run('git', ['-C', state.repo.root, 'read-tree', '--empty'], undefined, undefined, { GIT_INDEX_FILE: temporary })
  const next = treeEntries(state.repo.root, state.repo.commit), records: string[] = [], refreshed: string[] = []
  for (const path of new Set([...state.baseline.keys(), ...next.keys()])) {
    if (state.staged.has(path) || state.baseline.get(path) === next.get(path)) continue
    records.push(`${next.get(path) ?? `0 ${'0'.repeat(40)}`}\t${path}\0`)
    if (next.has(path)) refreshed.push(path)
  }
  if (records.length) run('git', ['-C', state.repo.root, 'update-index', '-z', '--index-info'], undefined, Buffer.from(records.join('')), { GIT_INDEX_FILE: temporary })
  for (const [key, option] of [['assume', '--assume-unchanged'], ['skip', '--skip-worktree']] as const) {
    const paths = refreshed.filter(path => state.flags.get(path)?.[key])
    if (paths.length) run('git', ['-C', state.repo.root, 'update-index', option, '-z', '--stdin'], undefined, Buffer.from(paths.join('\0') + '\0'), { GIT_INDEX_FILE: temporary })
  }
  state.next = readFileSync(temporary)
}

function lockIndex(state: IndexState) {
  closeSync(openSync(state.path + '.lock', 'wx', state.mode))
  state.locked = true
}

function publishIndex(state: IndexState, bytes: Buffer | null) {
  if (!state.locked) lockIndex(state)
  if (bytes === null) { rmSync(state.path, { force: true }); rmSync(state.path + '.lock'); state.locked = false; return }
  writeFileSync(state.path + '.lock', bytes); chmodSync(state.path + '.lock', state.mode)
  renameSync(state.path + '.lock', state.path); state.locked = false
}
function safe(root: string, path: string) {
  if (!path || path.split('/').some(part => !part || part === '..' || part === '.' || part === '.git') || /[\\\r\n\0]/.test(path)) throw new Error(`更新路径无效：${path}`)
  let current = root
  for (const part of path.split('/')) {
    current = join(current, part)
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`更新路径包含符号链接：${path}`)
  }
  if (existsSync(current) && !statSync(current).isFile()) throw new Error(`更新路径不是文件：${path}`)
  return current
}
const digest = (path: string) => existsSync(path) ? hash(readFileSync(path)) : null
const artifactPath = (path: string) => /^(packages\/tooling\/hep-deploy\/platform-support\/plugin\/(lib|business)|apps\/web\/dsh-adapter\/lib|packages\/(host|provider|client|runtime)\/hep-[a-z0-9-]+\/lib)\//.test(path) && !path.endsWith('.ts')

function artifactDirectories(root: string) {
  const installed = ['packages/tooling/hep-deploy/platform-support/plugin/lib', 'packages/tooling/hep-deploy/platform-support/plugin/business', 'apps/web/dsh-adapter/lib']
  for (const group of ['host', 'provider', 'client', 'runtime']) {
    const relative = `packages/${group}`, directory = join(root, relative)
    if (!existsSync(directory)) continue
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const output = `${relative}/${entry.name}/lib`
      if (entry.isDirectory() && /^hep-[a-z0-9-]+$/.test(entry.name) && existsSync(join(root, output))) installed.push(output)
    }
  }
  return installed
}

function readBlobs(root: string, ids: string[]) {
  const objects = new Map<string, Buffer>()
  if (!ids.length) return objects
  const sizes = run('git', ['-C', root, 'cat-file', '--batch-check'], undefined, ids.join('\n') + '\n').toString().trim().split('\n')
  let batch: string[] = [], total = 0
  function flush() {
    if (!batch.length) return
    const bytes = run('git', ['-C', root, 'cat-file', '--batch'], undefined, batch.join('\n') + '\n')
    let offset = 0
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset), [id, type, length] = bytes.subarray(offset, end).toString().split(' ')
      if (type !== 'blob') throw new Error('增量对象不是普通文件')
      const size = Number(length); offset = end + 1
      objects.set(id, bytes.subarray(offset, offset + size)); offset += size + 1
    }
    batch = []; total = 0
  }
  for (const line of sizes) {
    const [id, type, length] = line.split(' '), size = Number(length)
    if (type !== 'blob' || !Number.isSafeInteger(size)) throw new Error('增量对象不是普通文件')
    if (total + size > 64 * 1024 * 1024) flush()
    batch.push(id); total += size
  }
  flush()
  return objects
}

/** 分条编码，避免完整数据仓库超过 V8 单字符串长度上限。 */
export function encodeUpdate(update: Update) {
  const header = { ...update, blobs: {}, repositories: update.repositories.map(repo => ({ ...repo, bundle: undefined })) }
  const parts = [gzipSync(JSON.stringify({ header }) + '\n')]
  for (const [index, repo] of update.repositories.entries()) if (repo.bundle) parts.push(gzipSync(JSON.stringify({ bundle: [index, repo.bundle] }) + '\n'))
  for (const entry of Object.entries(update.blobs ?? {})) parts.push(gzipSync(JSON.stringify({ blob: entry }) + '\n'))
  return Buffer.concat(parts)
}

export function decodeUpdate(compressed: Buffer): Update {
  const bytes = gunzipSync(compressed)
  let update: Update | undefined, offset = 0
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset)
    if (end < 0) throw new Error('增量包记录不完整')
    const record = JSON.parse(bytes.subarray(offset, end).toString()); offset = end + 1
    if (record.header) update = record.header
    else if (record.bundle && update) update.repositories[record.bundle[0]].bundle = record.bundle[1]
    else if (record.blob && update) update.blobs![record.blob[0]] = record.blob[1]
    else throw new Error('增量包记录无效')
  }
  if (!update) throw new Error('增量包为空')
  return update
}

/** 仅终止本工具启动且卡住的离线 prepare 子树，不触及平台和业务进程。 */
export function cancelPreparation(target: Target, pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || target.dryRun) throw new Error('取消准备需要有效 PID，且不能与 dry-run 同用')
  const command = (id: number) => readFileSync(`/proc/${id}/cmdline`, 'utf8').split('\0').filter(Boolean)
  const parent = (id: number) => Number(readFileSync(`/proc/${id}/status`, 'utf8').match(/^PPid:\s+(\d+)/m)?.[1])
  const args = command(pid), owner = command(parent(parent(pid)))
  const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
  const prepareEntries = ['packages/tooling/hep-deploy/profile/prepare.mts', 'packages/tooling/hep-deploy/platform-support/profile/prepare.mts']
  const substrate = prepareEntries.some(path => args[1] === join(target.prefix, path))
    ? 1 : args.indexOf(join(target.prefix, 'platform/dsh-platform-internal.py'))
  const [action, offline, pnpmFlag, pnpm, ...extra] = args.slice(substrate + 1)
  const validPrepare = action === 'prepare' && offline === '--offline' && !extra.length
    && (pnpmFlag === undefined || pnpmFlag === '--native-pnpm' && pnpm?.startsWith('/'))
  if (substrate < 0 || !validPrepare
    || !owner.includes('--input-type=module-typescript') || !environment.includes(`HARNESS_ASSET_ROOT=${target.dataRoot}`)) throw new Error('PID 不是此安装中由增量工具启动的离线准备进程')
  const children = new Map<number, number[]>()
  for (const entry of readdirSync('/proc').filter(name => /^\d+$/.test(name))) try {
    const id = Number(entry), ppid = parent(id); children.set(ppid, [...children.get(ppid) ?? [], id])
  } catch { /* 短命进程可在枚举期间退出。 */ }
  function stop(id: number) { for (const child of children.get(id) ?? []) stop(child); try { process.kill(id, 'SIGTERM') } catch (error: any) { if (error.code !== 'ESRCH') throw error } }
  stop(pid)
  return { status: 'prepare-cancelled', pid }
}

function installedDependencyEntries(files: FileEntry[], directory: string) {
  const prefix = `${bundlePaths.program}/${directory}/node_modules/`
  return files.filter(entry => entry.path.startsWith(prefix)).map(entry => ({ ...entry, path: entry.path.slice(prefix.length) }))
}

function matchesDependencyEntry(modules: string, entry: FileEntry, verifyMode: boolean): boolean {
  const path = join(modules, entry.path)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (entry.type === 'symlink') return stat.isSymbolicLink() && readlinkSync(path) === entry.target
  return stat.isFile() && digest(path) === entry.sha256 && (!verifyMode || entry.mode === undefined || (stat.mode & 0o777) === entry.mode)
}

function savedDependencyFolder(prefix: string, directory: string) {
  const backups = workspaceLocalPath(prefix, 'deploy-updates')
  if (!existsSync(backups)) return undefined
  const ordered = readdirSync(backups).sort((a, b) => statSync(join(backups, b)).mtimeMs - statSync(join(backups, a)).mtimeMs)
  for (const name of ordered) {
    const backup = join(backups, name), receiptPath = join(backup, 'receipt.json')
    if (!existsSync(receiptPath)) continue
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')), index = receipt.dependencies?.indexOf(directory)
    if (index === undefined || index < 0 || receipt.status !== 'updated') continue
    const candidate = join(backup, `node_modules-${index}`)
    if (!existsSync(candidate)) continue
    const manifest: Manifest = JSON.parse(readFileSync(join(backup, 'installation.json'), 'utf8'))
    const entries = installedDependencyEntries(manifest.files, directory)
    if (entries.length && entries.every(entry => matchesDependencyEntry(candidate, entry, false))) return candidate
  }
}

function inspectDependencies(prefix: string, files: FileEntry[]) {
  const dependencyBases: Record<string, string> = {}, repairDependencies: string[] = [], dependencyDamage: Record<string, string[]> = {}
  const dependencies = Object.fromEntries(dependencyRoots.map(directory => {
    let modules = join(prefix, directory, 'node_modules')
    const packageFile = join(prefix, directory, 'package.json')
    if (existsSync(packageFile)) {
      const pkg = JSON.parse(readFileSync(packageFile, 'utf8'))
      const complete = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).every(name => existsSync(join(modules, name)))
      const damaged = installedDependencyEntries(files, directory).filter(entry => !matchesDependencyEntry(modules, entry, true)).map(entry => entry.path)
      dependencyDamage[directory] = damaged
      if (!complete || damaged.length) {
        repairDependencies.push(directory)
        const candidate = savedDependencyFolder(prefix, directory)
        if (candidate) { modules = candidate; dependencyDamage[directory] = [] }
      }
    }
    dependencyBases[directory] = modules
    const damagedFolders = new Set((dependencyDamage[directory] ?? []).filter(path => path.startsWith('.pnpm/')).map(path => path.split('/')[1]))
    return [directory, existsSync(join(modules, '.pnpm')) ? readdirSync(join(modules, '.pnpm')).filter(name => !damagedFolders.has(name)) : []]
  }))
  return { dependencies, dependencyBases, repairDependencies, dependencyDamage }
}

function rebuiltArtifactPath(path: string, plugin: boolean) {
  if (path.startsWith('packages/')) return 'native-' + path
  if (plugin && path.startsWith('runtime/')) return `dsh-web/${basename(path)}`
  if (plugin && path.startsWith('packages/tooling/hep-deploy/platform-support/plugin/business/')) return `business/${path.slice('packages/tooling/hep-deploy/platform-support/plugin/business/'.length)}`
  return basename(path)
}

function verifyRebuiltArtifacts(prefix: string, revalidated: string[], artifacts: Record<string, { sha256: string; mode: number }>) {
  if (!revalidated.length) return
  const plugin = revalidated.some(path => !path.startsWith('apps/web/dsh-adapter/lib/'))
  const adapter = plugin ? 'packages/tooling/hep-deploy/platform-support/plugin' : 'apps/web/dsh-adapter'
  const temporary = createWorkspaceOperation(prefix, 'verify-build')
  try {
    // 原生实例预检会原地构建；使用现场源码与依赖核验实际制品，不以工作树状态拒绝。
    run(process.execPath, [join(prefix, adapter, 'build.mjs'), '--out-dir', temporary], join(prefix, adapter), undefined,
      { TMPDIR: temporary, TMP: temporary, TEMP: temporary })
    for (const path of revalidated) {
      const relative = rebuiltArtifactPath(path, plugin)
      if (digest(join(temporary, relative)) !== artifacts[path].sha256) throw new Error(`现有制品与安装清单不符，且无法复现：${path}`)
    }
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function inspectArtifacts(prefix: string, entries: FileEntry[]) {
  const artifacts: Record<string, { sha256: string; mode: number }> = {}
  const revalidated: string[] = []
  for (const entry of entries.filter(entry => entry.path.startsWith(bundlePaths.program + '/') && artifactPath(entry.path.slice(bundlePaths.program.length + 1)))) {
    const path = entry.path.slice(bundlePaths.program.length + 1), absolute = safe(prefix, path)
    const current = digest(absolute)
    if (current === null) throw new Error(`现有制品与安装清单不符：${path}`)
    if (current !== entry.sha256) revalidated.push(path)
    artifacts[path] = { sha256: current, mode: entry.mode! }
  }
  verifyRebuiltArtifacts(prefix, revalidated, artifacts)
  function collect(directory: string) {
    if (!existsSync(join(prefix, directory))) return
    for (const entry of readdirSync(join(prefix, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) collect(path)
      else if (artifactPath(path) && !artifacts[path]) {
        const absolute = safe(prefix, path)
        artifacts[path] = { sha256: hash(readFileSync(absolute)), mode: statSync(absolute).mode & 0o777 }
      }
    }
  }
  // 历史安装可能在 prepare 时生成清单外制品；仍按当前摘要核对并保留备份。
  for (const directory of artifactDirectories(prefix)) collect(directory)
  return { artifacts, revalidated }
}

function revalidateCommittedSources(prefix: string, manifest: Manifest) {
  const sources: Record<string, {sha256: string; mode: number} | null> = {}
  if (!manifest.package.commit || manifest.package.commit === head(prefix)) return sources
  // 历史更新没有同步清单时，只接受精确等于当前 Git 提交的源码。
  const tracked = new Map(git(prefix, 'ls-tree', '-r', '-z', '--full-tree', 'HEAD').toString().split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t'); return [line.slice(tab + 1), line.slice(0, tab).split(' ')[2]]
  }))
  for (const entry of manifest.files.filter(item => item.type === 'file' && item.path.startsWith(bundlePaths.program + '/'))) {
    const path = entry.path.slice(bundlePaths.program.length + 1)
    if (artifactPath(path)) continue
    const id = tracked.get(path)
    if (id && digest(safe(prefix, path)) !== entry.sha256) {
      const bytes = git(prefix, 'cat-file', 'blob', id)
      // 现场修改保持原位；只有精确匹配 HEAD 的文件才修订清单基线。
      if (digest(safe(prefix, path)) === hash(bytes)) sources[path] = { sha256: hash(bytes), mode: statSync(join(prefix, path)).mode & 0o777 }
    }
  }
  const deleted = git(prefix, 'diff', '--name-only', '--diff-filter=D', '-z', manifest.package.commit, 'HEAD').toString().split('\0')
  for (const path of deleted) if (path && !existsSync(join(prefix, path))) sources[path] = null
  return sources
}

export function inspectUpdate(target: Target) {
  if (![target.prefix, target.dataRoot].every(path => path.startsWith('/') && !/[\r\n\0]/.test(path))) throw new Error('安装路径必须为绝对路径')
  if (existsSync(workspaceLocalPath(target.prefix, 'applied-platform.json'))) {
    throw new Error('该五仓安装使用整包升级与 update --component')
  }
  const manifest: Manifest = JSON.parse(readFileSync(workspaceLocalPath(target.prefix, 'installation.json'), 'utf8'))
  if (manifest.schemaVersion !== 1) throw new Error('安装清单无效')
  const { artifacts, revalidated } = inspectArtifacts(target.prefix, manifest.files)
  const dependencyState = inspectDependencies(target.prefix, manifest.files)
  const sources = revalidateCommittedSources(target.prefix, manifest)
  // Git diff 的 stat 缓存刷新独立于 GIT_OPTIONAL_LOCKS，会干扰随后对 index 原字节的并发检查。
  const dirtyData = git(target.dataRoot, '-c', 'diff.autorefreshindex=false', 'diff', '--name-only', '-z', 'HEAD').toString().split('\0').filter(Boolean).map(path => {
    let absolute: string
    try { absolute = safe(target.dataRoot, path) } catch (error) {
      if (error instanceof Error && error.message.includes('符号链接')) return { path, linked: true }
      throw error
    }
    return { path, sha256: digest(absolute), blob: existsSync(absolute) ? git(target.dataRoot, 'hash-object', '--', path).toString().trim() : null }
  })
  return { program: head(target.prefix), data: head(target.dataRoot), dataHistory: git(target.dataRoot, 'rev-list', '--max-count=100', 'HEAD').toString().trim().split('\n'), architecture: process.arch, ...dependencyState, artifacts, revalidated, sources, dirtyData }
}

export function exportHistory(root: string, common?: string) {
  const temporary = createWorkspaceOperation(root, 'export-history')
  try {
    const bundle = join(temporary, 'history.bundle')
    git(root, 'bundle', 'create', bundle, 'HEAD', ...(common ? [`^${common}`] : []))
    return readFileSync(bundle).toString('base64')
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function removeRetiredMinimalFiles(root: string, sources: string[], current: Map<string, string>) {
  const readme = join(root, 'README.md')
  const previous = existsSync(readme) && /管理助手资产来源：([0-9a-f]{40})。/.exec(readFileSync(readme, 'utf8'))?.[1]
  if (!previous) return
  const history = sources.find(repo => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${previous}^{commit}`]).status === 0)
  if (!history) return
  const installed = treeEntries(root, 'HEAD')
  const retired = [...treeEntries(history, previous)].filter(([name, entry]) =>
    /^(?:docs|skills|\.agents\/skills)\//.test(name) && !current.has(name) && installed.get(name) === entry)
  if (retired.length) git(root, 'rm', '--ignore-unmatch', '--', ...retired.map(([name]) => name))
}

/** 最小包只刷新管理身份、技能和参考资料；旧管理文件按原来源退出，现场自建资料按原路径保留。 */
export function refreshMinimalData(root: string, source: string, previousSource = source) {
  const commit = head(source)
  const skills = git(source, 'ls-tree', commit, '--', 'skills').length ? 'skills' : '.agents/skills'
  const paths = ['AGENTS.md', skills, 'docs']
  const available = git(source, 'ls-tree', '--name-only', '-z', commit, '--', ...paths).toString().split('\0')
  if (!paths.every(path => available.includes(path))) throw new Error('最小更新缺少固定管理来源的 AGENTS.md、技能目录或 docs')
  const files = new Map([...treeEntries(source, commit)].filter(([name]) =>
    paths.some(path => name === path || name.startsWith(path + '/'))))
  removeRetiredMinimalFiles(root, [source, previousSource], files)
  const archive = git(source, 'archive', commit, '--', ...paths)
  run('tar', ['-xf', '-', '-C', root], undefined, archive)
  git(root, 'add', '--', ...files.keys())
  writeFileSync(join(root, 'README.md'), `# 最小初始化数据工作区\n\n管理助手资产来源：${commit}。不包含完整数据仓库的业务智能体和实验历史；部署更新保留现场配置、会话与自行创建的资产。\n`)
  git(root, 'add', 'README.md')
  if (git(root, 'diff', '--cached', '--name-only').length) git(root, '-c', 'user.name=HEP Deployment', '-c', 'user.email=deployment@localhost', 'commit', '-qm', `更新最小管理资产，来源 ${commit}`)
  return commit
}

export function prepareDependencyDelta(root: string, directory: string, existing: string[], architecture: string) {
  const modules = realpathSync(join(root, directory, 'node_modules')), store = join(modules, '.pnpm')
  const pkg = JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
  for (const name of ['package.json', 'pnpm-lock.yaml']) {
    if (!readFileSync(join(root, directory, name)).equals(git(root, 'show', `HEAD:${directory}/${name}`))) {
      console.error(`hep-deploy warning: ${directory}/${name} 存在未提交修改；继续按当前工作树准备依赖增量`)
    }
  }
  if (!readFileSync(join(store, 'lock.yaml')).equals(readFileSync(join(root, directory, 'pnpm-lock.yaml')))) {
    console.error(`hep-deploy warning: ${directory} 的 node_modules 与锁文件不一致；继续使用当前已安装依赖并记录 warning`)
  }
  const selected = new Set<string>(), roots: string[] = [], bins: Record<string,string> = {}
  function link(path: string) {
    const resolved = resolve(dirname(path), readlinkSync(path))
    if (!resolved.startsWith(store + '/')) throw new Error(`依赖链接不属于 pnpm 资源：${path}`)
    const folder = resolved.slice(store.length + 1).split('/')[0]
    if (existing.includes(folder) || selected.has(folder)) return
    selected.add(folder); walk(join(store, folder))
  }
  function walk(path: string) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name)
      if (entry.isSymbolicLink()) link(next)
      else if (entry.isDirectory()) walk(next)
      else if (architecture !== process.arch) {
        const bytes = readFileSync(next)
        if (entry.name.endsWith('.node') || bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) || bytes.subarray(0, 2).toString() === 'MZ') throw new Error(`新增依赖含本机架构二进制，需准备目标架构资源：${next}`)
      }
    }
  }
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const path = join(modules, name)
    if (!lstatSync(path).isSymbolicLink()) throw new Error(`依赖不是已准备的 pnpm 链接：${name}`)
    roots.push(name); link(path)
    const dependency = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    for (const [bin, entry] of Object.entries(typeof dependency.bin === 'string' ? { [name.split('/').at(-1)!]: dependency.bin } : dependency.bin ?? {})) {
      if (!/^[a-zA-Z0-9_-]+$/.test(bin) || typeof entry !== 'string' || entry.startsWith('/') || entry.split('/').includes('..')) throw new Error(`依赖可执行入口无效：${name}`)
      bins[bin] = `../${name}/${entry}`
    }
  }
  const archive = run('tar', ['-czf', '-', '--hard-dereference', '-C', modules, '--', ...roots, '.pnpm/lock.yaml', ...[...selected].map(folder => `.pnpm/${folder}`)])
  return { directory, archive: archive.toString('base64'), remove: roots, bins }
}

function inventory(root: string, relative: string): any[] {
  const absolute = join(root, relative), stat = lstatSync(absolute)
  if (stat.isSymbolicLink()) return [{ path: `${bundlePaths.program}/${relative}`, type: 'symlink', target: readlinkSync(absolute), mode: stat.mode & 0o777 }]
  if (stat.isDirectory()) return readdirSync(absolute).flatMap(name => inventory(root, `${relative}/${name}`))
  return [{ path: `${bundlePaths.program}/${relative}`, type: 'file', sha256: hash(readFileSync(absolute)), mode: stat.mode & 0o777 }]
}

type ChangedFile = { path: string; file: File; before: Buffer | null; mode: number; repo: number }
function pendingFileChange(state: IndexState, index: number, file: File, content: (file: File) => Buffer | null): ChangedFile | undefined {
  const path = safe(state.repo.root, file.path), current = digest(path), bytes = content(file), desired = bytes === null ? null : hash(bytes)
  if (current !== file.before && current !== desired && !file.accepted?.includes(current)) throw new Error(`远端文件存在冲突，未覆盖：${file.path}`)
  const baselineMode = state.baseline.get(file.path)?.split(' ')[0]
  const mode = current === null ? file.mode : statSync(path).mode & 0o777
  const executable = Boolean(mode & 0o111)
  if (current !== null && baselineMode?.startsWith('100')
    && executable !== (baselineMode === '100755') && executable !== Boolean(file.mode & 0o111)) {
    throw new Error(`远端文件模式存在冲突，未覆盖：${file.path}`)
  }
  if (current !== desired || current !== null && mode !== file.mode) {
    return { path, file, before: current === null ? null : readFileSync(path), mode, repo: index }
  }
}

function pendingFileChanges(update: Update, indexes: IndexState[], content: (file: File) => Buffer | null): ChangedFile[] {
  const changed: ChangedFile[] = []
  for (const [index, repo] of update.repositories.entries()) {
    const state = indexes[index]
    checkIndex(state)
    for (const file of [...repo.files, ...(index === 0 ? update.artifacts : [])]) {
      if (index === 1 && isDataState(file.path)) throw new Error('增量更新不得覆盖现场配置或运行状态')
      const change = pendingFileChange(state, index, file, content)
      if (change) changed.push(change)
    }
  }
  return changed
}

function stageDependencySwap(prefix: string, temporary: string, backup: string, index: number, delta: NonNullable<Update['dependencies']>[number],
  base: string, damaged: readonly string[]) {
  const live = join(prefix, delta.directory, 'node_modules'), saved = join(backup, `node_modules-${index}`)
  const device = statSync(temporary).dev
  if ([dirname(live), dirname(saved)].some(path => statSync(path).dev !== device)) {
    throw new Error('离线依赖及备份须与所属程序仓 .tmp 位于同一文件系统')
  }
  const prepared = join(temporary, 'dependencies', String(index))
  const modules = join(prepared, 'node_modules')
  mkdirSync(prepared, { recursive: true })
  run('cp', ['-a', base, modules])
  for (const path of damaged) rmSync(safe(modules, path), { force: true })
  for (const path of delta.remove) {
    if (!/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(path) || path.split('/').some(part => part === '.' || part === '..')) {
      throw new Error(`依赖包名无效：${path}`)
    }
    rmSync(join(modules, path), { force: true, recursive: true })
  }
  run('tar', ['-xzf', '-', '-C', modules], undefined, Buffer.from(delta.archive, 'base64'))
  mkdirSync(join(modules, '.bin'), { recursive: true })
  for (const [name, path] of Object.entries(delta.bins)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || !path.startsWith('../') || path.slice(3).split('/').some(part => part === '..')) {
      throw new Error('依赖可执行入口无效')
    }
    const bin = join(modules, '.bin', name)
    rmSync(bin, { force: true })
    symlinkSync(path, bin)
    if (!existsSync(bin)) throw new Error(`离线可执行入口缺失：${name}`)
  }
  for (const path of delta.remove) if (!existsSync(join(modules, path))) throw new Error(`离线依赖链接未闭合：${path}`)
  return { live, saved, prepared: modules }
}

/** 仅更新 Git 差异和变化制品；配置、会话及未涉及的工作树改动保持原位。 */
export function applyUpdate(target: Target, update: Update) {
  if (update.repositories.length !== 2 || update.repositories[0].root !== target.prefix || update.repositories[1].root !== target.dataRoot) throw new Error('双仓身份不符')
  const indexes = update.repositories.map(captureIndex)
  const state = inspectUpdate(target)
  const content = (file: File) => file.content === null ? null : Buffer.from(file.content.startsWith('@') ? update.blobs?.[file.content.slice(1)] ?? (() => { throw new Error('增量内容缺失') })() : file.content, 'base64')
  const manifestPath = workspaceLocalPath(target.prefix, 'installation.json'), originalManifest = readFileSync(manifestPath)
  const manifest = JSON.parse(originalManifest.toString())
  const deployLayout = update.deployLayout === null ? undefined : update.deployLayout
  if (update.deployLayout !== undefined) deployToolDirectoryForManifest({ schemaVersion: manifest.schemaVersion, package: { deployLayout } })
  const activationPath = workspaceLocalPath(target.prefix, 'deploy-activation.json')
  const activationBefore = existsSync(activationPath) ? readFileSync(activationPath) : undefined
  const activation = activationBefore ? JSON.parse(activationBefore.toString()) : undefined
  let activationWritten = false, manifestWritten = false
  const dependencyDirectories = [...new Set([...changedDependencyRoots(update.repositories[0].files.map(file => file.path)), ...state.repairDependencies])]
  for (const directory of dependencyDirectories) {
    if (!['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter'].includes(directory)) throw new Error(`尚不支持此依赖目录的增量准备：${directory}`)
    if (!target.installDeps) throw new Error('依赖合同已变化；请使用 --install-deps 由工具在目标架构上准备匹配依赖')
    if (!update.dependencies?.some(item => item.directory === directory)) throw new Error(`缺少离线依赖增量：${directory}`)
  }
  const changed = pendingFileChanges(update, indexes, content)
  const report = { status: target.dryRun ? 'planned' : 'unchanged', activation: 'pending', files: changed.length, bytes: changed.reduce((n, x) => n + (content(x.file)?.length ?? 0), 0), commits: update.repositories.map(x => ({ before: x.before, commit: x.commit })), sourceDataCommit: update.sourceDataCommit, sourceManagerHomeCommit: update.sourceManagerHomeCommit, minimalData: !!target.minimalData, dependencies: dependencyDirectories, revalidatedArtifacts: state.revalidated, revalidatedSources: Object.keys(state.sources),
    warnings: indexes.filter(state => state.staged.size).map(state => `${state.repo.root} 有 ${state.staged.size} 项暂存路径，更新保留其原始条目`), backup: undefined as string | undefined }
  const managerSourceChanged = !!update.sourceManagerHomeCommit && (manifest.data?.sourceManagerHomeCommit !== update.sourceManagerHomeCommit || manifest.data?.sourceCommit !== update.sourceDataCommit)
  const deployLayoutChanged = update.deployLayout !== undefined && manifest.package.deployLayout !== deployLayout
  if (target.dryRun || !deployLayoutChanged && !managerSourceChanged && !changed.length && !dependencyDirectories.length && !state.revalidated.length && !Object.keys(state.sources).length && update.repositories.every(repo => repo.before === repo.commit)) return report
  const lock = workspaceLocalPath(target.prefix, 'deploy-update.lock')
  mkdirSync(lock) // 同一安装不允许并行更新。
  const backup = workspaceLocalPath(target.prefix, 'deploy-updates', randomUUID())
  let temporary: string | undefined
  const written: typeof changed = []
  const dependencySwaps: { live: string; saved: string; prepared: string }[] = []
  try {
    const stage = createWorkspaceOperation(target.prefix, 'apply-update')
    temporary = stage
    mkdirSync(backup, { recursive: true, mode: 0o700 }); report.backup = backup
    writeFileSync(join(backup, 'installation.json'), originalManifest, { mode: 0o600 })
    for (const [index, state] of indexes.entries()) if (state.before !== null) writeFileSync(join(backup, `index-${index}.before`), state.before, { mode: 0o600 })
    writeFileSync(join(backup, 'indexes.json'), JSON.stringify(indexes.map(state => ({ root: state.repo.root, path: state.path, existed: state.before !== null, mode: state.mode, head: state.repo.before, ref: state.ref }))), { mode: 0o600 })
    for (const [index, entry] of changed.entries()) if (entry.before !== null) writeFileSync(join(backup, String(index)), entry.before, { mode: 0o600 })
    writeFileSync(join(backup, 'files.json'), JSON.stringify(changed.map((x, index) => ({ path: x.path, snapshot: x.before === null ? null : String(index), mode: x.mode }))), { mode: 0o600 })
    report.status = 'applying'; writeFileSync(join(backup, 'receipt.json'), JSON.stringify(report), { mode: 0o600 })
    const manifestFiles = new Map<string, any>(manifest.files.map((file: any) => [file.path, file]))
    for (const path of state.revalidated) manifestFiles.get(`${bundlePaths.program}/${path}`).sha256 = state.artifacts[path].sha256
    for (const [path, entry] of Object.entries(state.sources)) {
      manifestFiles.delete(`${bundlePaths.program}/${path}`)
      if (entry) manifestFiles.set(`${bundlePaths.program}/${path}`, { path: `${bundlePaths.program}/${path}`, type: 'file', ...entry })
    }
    for (const [index, repo] of update.repositories.entries()) {
      if (!repo.bundle) continue
      const bundle = join(stage, `${index}.bundle`)
      writeFileSync(bundle, Buffer.from(repo.bundle, 'base64'), { mode: 0o600 })
      git(repo.root, 'fetch', '--no-tags', bundle, 'HEAD')
      if (git(repo.root, 'rev-parse', 'FETCH_HEAD').toString().trim() !== repo.commit) throw new Error('增量 Git 包提交不符')
      // 允许安装包独有的配置提交；逐文件前置摘要负责拒绝现场冲突。
    }
    for (const [index, directory] of dependencyDirectories.entries()) {
      const delta = update.dependencies!.find(item => item.directory === directory)!
      dependencySwaps.push(stageDependencySwap(target.prefix, stage, backup, index, delta, state.dependencyBases[directory], state.dependencyDamage[directory] ?? []))
    }
    for (const [index, state] of indexes.entries()) prepareIndex(state, join(stage, `index-${index}.next`))
    // 使用 Git 自身的 index 锁；准备期间允许用户暂存，进入发布时再做原始字节 CAS。
    for (const state of indexes) { lockIndex(state); checkIndex(state) }
    for (const entry of changed) {
      if (digest(entry.path) !== (entry.before === null ? null : hash(entry.before)) || entry.before !== null && (statSync(entry.path).mode & 0o777) !== entry.mode) throw new Error(`更新期间文件已变化：${entry.file.path}`)
      written.push(entry)
      if (entry.file.content === null) rmSync(entry.path)
      else { mkdirSync(dirname(entry.path), { recursive: true }); writeFileSync(entry.path, content(entry.file)!); chmodSync(entry.path, entry.file.mode) }
      // 保留既有 inode，避免单文件 bind 挂载仍读取旧制品。
      const relative = `${entry.repo === 0 ? bundlePaths.program : bundlePaths.data}/${entry.file.path}`
      manifestFiles.delete(relative)
      if (entry.file.content !== null) manifestFiles.set(relative, { path: relative, type: 'file', sha256: digest(entry.path), mode: entry.file.mode })
    }
    for (const state of indexes) {
      checkIndex(state)
      if (state.repo.before !== state.repo.commit) {
        git(state.repo.root, 'update-ref', state.ref, state.repo.commit, state.repo.before)
        state.advanced = true
      }
    }
    for (const swap of dependencySwaps) { renameSync(swap.live, swap.saved); renameSync(swap.prepared, swap.live) }
    manifest.files = [...manifestFiles.values()]
    for (const directory of dependencyDirectories) {
      const prefix = `${bundlePaths.program}/${directory}/node_modules/`
      manifest.files = manifest.files.filter((file: any) => !file.path.startsWith(prefix)).concat(inventory(target.prefix, `${directory}/node_modules`))
    }
    manifest.package.commit = update.repositories[0].commit; manifest.data.commit = update.repositories[1].commit
    if (update.deployLayout !== undefined) {
      if (programDeployLayout(target.prefix, true) !== deployLayout || deployLayout && manifest.files.some((file: File) => file.path.startsWith(`${bundlePaths.program}/${legacyDeployToolDirectory}/`))) {
        throw new Error('增量更新后的部署工具目录与冻结候选不符')
      }
      if (deployLayout) manifest.package.deployLayout = deployLayout
      else delete manifest.package.deployLayout
    }
    if (update.sourceDataCommit) { manifest.data.sourceCommit = update.sourceDataCommit; manifest.data.minimal = !!target.minimalData }
    if (update.sourceManagerHomeCommit) manifest.data.sourceManagerHomeCommit = update.sourceManagerHomeCommit
    else if (!target.minimalData) delete manifest.data.sourceManagerHomeCommit
    manifestWritten = true
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    for (const entry of changed) if (digest(entry.path) !== (entry.file.content === null ? null : hash(content(entry.file)!))) throw new Error('更新后文件摘要不符')
    // 修复后继续激活时，保留原会话快照并跟随本次已核对的提交。
    if (activation?.prefix === target.prefix && activation.dataRoot === target.dataRoot && activation.commit === update.repositories[0].before) {
      activationWritten = true
      writeFileSync(activationPath, JSON.stringify({ ...activation, commit: update.repositories[0].commit }), { mode: 0o600 })
    }
    for (const state of indexes) { checkIndex(state, state.repo.commit); publishIndex(state, state.next!); state.published = true }
    report.status = 'updated'
  } catch (error) {
    let restored = true
    for (const swap of dependencySwaps.reverse()) if (existsSync(swap.saved)) try { rmSync(swap.live, { recursive: true, force: true }); renameSync(swap.saved, swap.live) } catch { restored = false }
    const unsafe = new Set<number>()
    for (const [index, state] of indexes.entries()) {
      if (!state.advanced && !state.published) continue
      try {
        if (!state.locked) lockIndex(state)
        checkIndex(state, state.advanced ? state.repo.commit : state.repo.before, state.published ? state.next! : state.before)
        if (state.advanced) git(state.repo.root, 'update-ref', state.ref, state.repo.before, state.repo.commit)
        if (state.published) publishIndex(state, state.before)
      } catch { unsafe.add(index); restored = false }
    }
    for (const entry of written.reverse()) try {
      if (unsafe.has(entry.repo)) { restored = false; continue }
      const desired = entry.file.content === null ? null : hash(content(entry.file)!)
      if (digest(entry.path) !== desired || desired !== null && (statSync(entry.path).mode & 0o777) !== entry.file.mode) { restored = false; continue }
      if (entry.before === null) rmSync(entry.path, { force: true })
      else { writeFileSync(entry.path, entry.before); chmodSync(entry.path, entry.mode) }
    } catch { restored = false }
    if (manifestWritten) writeFileSync(manifestPath, originalManifest)
    if (activationWritten) writeFileSync(activationPath, activationBefore!)
    report.status = restored ? 'rolled-back' : 'recovery-required'
    throw new Error(`更新失败，${restored ? '已回滚' : '需根据备份恢复'}：${error instanceof Error ? error.message : error}；${backup}`)
  } finally {
    try {
      for (const state of indexes) if (state.locked) rmSync(state.path + '.lock', { force: true })
      if (existsSync(backup)) writeFileSync(join(backup, 'receipt.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
      if (temporary) rmSync(temporary, { recursive: true, force: true })
    } finally { rmSync(lock, { recursive: true }) }
  }
  return report
}

export function remoteUpdateSource() {
  return readFileSync(new URL('./remote-update.mts', import.meta.url), 'utf8')
    .replace("import { createWorkspaceOperation, workspaceLocalPath, workspaceLocalRelativePath, workspaceOperationSource } from '../../host/hep-context/contracts/paths.ts'",
      () => ["import { mkdtempSync } from 'node:fs'", workspaceLocalRelativePath.toString(),
        workspaceLocalPath.toString(), workspaceOperationSource()].join('\n'))
    .replace(/^import \{[^\r\n]+\} from '\.\/bundle-layout\.mts'$/m,
      () => [`const bundlePaths = ${JSON.stringify(bundlePaths)}`, `const deployToolDirectory = ${JSON.stringify(deployToolDirectory)}`,
        `const installedToolBin = ${JSON.stringify(installedToolBin)}`,
        `const legacyDeployToolDirectory = ${JSON.stringify(legacyDeployToolDirectory)}`, `const deployToolLayout = ${JSON.stringify(deployToolLayout)}`,
        deployToolDirectoryForManifest.toString(), platformLifecycleEntry.toString(), programDeployLayout.toString()].join('\n'))
    .replace("import { dataStatePaths, isDataState } from './state.mts'", `const dataStatePaths = ${JSON.stringify(dataStatePaths)}; const isDataState = ${isDataState.toString()}`)
    // 来源 HOME 只在发送端解析。远端工作树接收冻结内容，不解析本机的管理身份。
    .replace("import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'", '')
    .replace("import { platformBuildEntry } from './build/platform-build-entry.mts'", '')
    .replace("import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'", () => platformAddressArgs.toString())
    .replace("import { platformHealthEndpointsMissing, waitForPlatformModules } from './platform-lifecycle.mts'",
      () => [platformHealthEndpointsMissing, waitForPlatformModules].map(helper => helper.toString()).join('\n'))
}

function repositoryUpdate(root: string, index: number, target: Target, state: ReturnType<typeof inspectUpdate>,
  dataHistorySource: string, temporary: string): Repository {
  const before = index === 0 ? state.program : state.data, commit = head(root)
  if (index === 0) git(root, 'merge-base', '--is-ancestor', before, commit)
  const raw = git(root, 'diff', '--raw', '--no-abbrev', '--no-renames', '-z', before, commit).toString().split('\0')
  const entries: { path: string; oldMode: string; mode: string; old: string; next: string }[] = []
  for (let n = 0; n < raw.length - 1; n += 2) {
    const [oldMode, mode, old, next] = raw[n].slice(1).split(' ')
    entries.push({ path: raw[n + 1], oldMode, mode, old, next })
  }
  const paths = entries.map(x => x.path)
  if (index === 0 && !target.installDeps && changedDependencyRoots(paths).length) throw new Error(`依赖合同已变化：${changedDependencyRoots(paths).join('、')}；请使用 --install-deps 由工具在目标架构上准备匹配依赖`)
  const selected = entries.filter(x => index === 0 ? !artifactPath(x.path) : !x.path.startsWith('config/') && x.path !== 'workspace.json' && !(/^0+$/.test(x.next) && state.dirtyData.some((item: any) => item.path === x.path && item.linked)))
  const ids = [...new Set(selected.flatMap(x => [x.old, x.next]).filter(id => !/^0+$/.test(id)))]
  const objects = readBlobs(root, ids)
  const files = selected.map((entry): File => {
    const { path, oldMode, mode } = entry
    if ([oldMode, mode].some(value => value !== '000000' && !value.startsWith('100'))) throw new Error(`增量更新暂不支持改变链接或子模块：${path}`)
    const old = objects.get(entry.old), next = objects.get(entry.next)
    const file: File = { path, before: old ? hash(old) : null, content: next ? next.toString('base64') : null, mode: mode === '100755' ? 0o755 : 0o644 }
    const dirty = index === 1 ? state.dirtyData.find((item: any) => item.path === path) : undefined
    if (dirty?.blob && dirty.sha256 !== file.before && dirty.sha256 !== (next ? hash(next) : null)) {
      const history = git(dataHistorySource, 'log', '--format=', '--raw', '--no-abbrev', 'HEAD', '--', path).toString()
      if (history.split(/\s+/).includes(dirty.blob) && hash(git(dataHistorySource, 'cat-file', 'blob', dirty.blob)) === dirty.sha256) file.accepted = [dirty.sha256]
    }
    return file
  })
  if (before === commit) return { root: index === 0 ? target.prefix : target.dataRoot, before, commit, files }
  const bundle = join(temporary, `${index}.bundle`)
  git(root, 'bundle', 'create', bundle, 'HEAD', `^${before}`)
  if (head(root) !== commit) throw new Error('本地 HEAD 在准备增量包时变化，请重试')
  return { root: index === 0 ? target.prefix : target.dataRoot, before, commit, files, bundle: readFileSync(bundle).toString('base64') }
}

function changedBuildArtifacts(buildRoot: string, installed: ReturnType<typeof inspectUpdate>['artifacts']) {
  const artifacts: File[] = [], present = new Set<string>()
  function collect(directory: string) {
    for (const entry of readdirSync(join(buildRoot, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) collect(path)
      else if (artifactPath(path)) {
        present.add(path)
        const bytes = readFileSync(join(buildRoot, path)), old = installed[path]
        if (hash(bytes) !== old?.sha256) artifacts.push({ path, before: old?.sha256 ?? null, content: bytes.toString('base64'), mode: old?.mode ?? 0o644 })
      }
    }
  }
  for (const directory of artifactDirectories(buildRoot)) collect(directory)
  for (const [path, old] of Object.entries(installed)) if (!present.has(path)) artifacts.push({ path, before: old.sha256, content: null, mode: old.mode })
  return artifacts
}

function transferUpdate(ssh: string | undefined, target: Target, compressed: Buffer, remote: (expression: string) => any) {
  const wire = remote(`createWorkspaceOperation(${JSON.stringify(target.prefix)}, 'update-wire')`)
  try {
    const path = join(wire, 'update.gz')
    if (ssh === undefined) writeFileSync(path, compressed, { mode: 0o600 })
    else run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ssh, `umask 077; cat > ${quote(path)}`], undefined, compressed)
    return remote(`applyUpdate(${JSON.stringify(target)}, decodeUpdate(readFileSync(${JSON.stringify(path)})))`)
  } finally { remote(`(rmSync(${JSON.stringify(wire)}, {recursive:true, force:true}), true)`) }
}

function indexUpdateContents(repositories: Repository[], artifacts: File[]) {
  const blobs: Record<string, string> = {}
  for (const file of [...repositories.flatMap(repo => repo.files), ...artifacts]) {
    if (file.content === null) continue
    const id = hash(Buffer.from(file.content, 'base64'))
    blobs[id] = file.content
    file.content = `@${id}`
  }
  return blobs
}

export function updateRemote(ssh: string | undefined, target: Target, programRoot: string, dataRoot: string) {
  if (ssh !== undefined && !/^(?:[a-zA-Z0-9._-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh)) throw new Error('SSH 目标无效')
  const source = remoteUpdateSource()
  const remote = (expression: string) => {
    const environment = quote(join(target.prefix, installedToolBin, 'hep-env.sh'))
    const legacyEnvironment = quote(join(target.prefix, 'bin/hep-env.sh'))
    const root = quote(target.prefix)
    const selectEnvironment = `if [ -f ${environment} ]; then HEP_ROOT=${root} . ${environment}; else HEP_ROOT=${root} . ${legacyEnvironment}; fi`
    const command = `${selectEnvironment} && ${quote(join(target.prefix, '.hep/toolchain/installed/node/bin/node'))} --input-type=module-typescript -`
    return JSON.parse(run(ssh === undefined ? 'sh' : 'ssh', ssh === undefined ? ['-c', command] : ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ssh, command], undefined,
      source + `\ntry { console.log(JSON.stringify(await (${expression}))) } catch(e) { console.error(e.message); process.exitCode=1 }`).toString())
  }
  if (target.cancelPrepare !== undefined) console.error(JSON.stringify(remote(`cancelPreparation(${JSON.stringify(target)}, ${JSON.stringify(target.cancelPrepare)})`)))
  const state = remote(`inspectUpdate(${JSON.stringify(target)})`)
  const temporary = createWorkspaceOperation(programRoot, 'prepare-update')
  try {
    const fullDataRoot = dataRoot
    let dataHistorySource = fullDataRoot
    const sourceDataCommit = head(dataRoot)
    let sourceManagerHomeCommit: string | undefined
    // 现场初始化提交未必属于完整仓库；导入缺少的对象，不改本地工作树与分支。
    if (!target.minimalData && spawnSync('git', ['-C', dataRoot, 'cat-file', '-e', state.data]).status !== 0) {
      const common = state.dataHistory.find((id: string) => spawnSync('git', ['-C', dataRoot, 'cat-file', '-e', id]).status === 0)
      if (!common) throw new Error('远端数据仓库与本地来源没有已知共同历史；未更新')
      const bundle = join(temporary, 'remote-data.bundle')
      writeFileSync(bundle, Buffer.from(remote(`exportHistory(${JSON.stringify(target.dataRoot)}, ${JSON.stringify(common)})`), 'base64'))
      git(dataRoot, 'fetch', '--no-tags', bundle, 'HEAD')
    }
    if (target.minimalData) {
      const root = join(temporary, 'minimal'); mkdirSync(root); git(root, 'init', '-q')
      const bundle = join(temporary, 'minimal.bundle')
      writeFileSync(bundle, Buffer.from(remote(`exportHistory(${JSON.stringify(target.dataRoot)})`), 'base64'))
      git(root, 'fetch', '--no-tags', bundle, 'HEAD'); git(root, 'reset', '--hard', state.data)
      const home = managerHome(fullDataRoot)
      // 历史合仓来源按数据提交读取；现行五仓从独立管理 HOME 的已提交资产生成最小更新。
      dataHistorySource = existsSync(join(home, '.git')) ? home : fullDataRoot
      sourceManagerHomeCommit = refreshMinimalData(root, dataHistorySource, fullDataRoot)
      dataRoot = root
    }
    const repositories = [programRoot, dataRoot].map((root, index) => repositoryUpdate(root, index, target, state, dataHistorySource, temporary))
    const buildRoot = join(temporary, 'source'); mkdirSync(buildRoot)
    const archive = join(temporary, 'source.tar'); writeFileSync(archive, git(programRoot, 'archive', repositories[0].commit))
    run('tar', ['-xf', archive, '-C', buildRoot])
    const entry = platformBuildEntry(buildRoot)
    for (const path of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) symlinkSync(join(resolve(programRoot), path, 'node_modules'), join(buildRoot, path, 'node_modules'))
    run(process.execPath, [entry.file], entry.cwd)
    const artifacts = changedBuildArtifacts(buildRoot, state.artifacts)
    const directories = [...new Set([...changedDependencyRoots(repositories[0].files.map(file => file.path)), ...state.repairDependencies])]
    const dependencies = directories.map(directory => prepareDependencyDelta(programRoot, directory, state.dependencies[directory] ?? [], state.architecture))
    const blobs = indexUpdateContents(repositories, artifacts)
    const deployLayout = programDeployLayout(buildRoot, true) ?? null
    const compressed = encodeUpdate({ repositories, artifacts, deployLayout, sourceDataCommit, sourceManagerHomeCommit, dependencies, blobs })
    console.error(`增量包 ${compressed.length} 字节；两仓 Git 差异 ${repositories.map(x => x.files.length).join('/')} 个文件；变化制品 ${artifacts.length} 个；不传镜像和运行状态，离线依赖增量 ${dependencies.length} 组`)
    if (target.start) remote(`activationSnapshot(${JSON.stringify(target)}, true)`)
    const result = transferUpdate(ssh, target, compressed, remote)
    if (target.start && !target.dryRun) result.activation = remote(`activateUpdate(${JSON.stringify(target)})`)
    console.log(JSON.stringify({ ...result, transferBytes: compressed.length }, null, 2))
    return 0
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

export async function activationSnapshot(target: Target, recover = false,
  readiness?: { timeoutMs?: number; restoreWithoutHealthEndpoints?: boolean }): Promise<{state: any; sessions: string[]}> {
  const lifecycle = await import(pathToFileURL(platformLifecycleEntry(target.prefix)).href)
  const state = lifecycle.managedState(target.dataRoot, target.prefix)
  if (!state || !lifecycle.ownsPort(state.pid, state.host, state.port)) {
    const pending = workspaceLocalPath(target.prefix, 'deploy-activation.json')
    if (!readiness && recover && existsSync(pending)) {
      const saved = JSON.parse(readFileSync(pending, 'utf8'))
      if (saved.prefix === target.prefix && saved.dataRoot === target.dataRoot && saved.commit === head(target.prefix)) return saved.snapshot
    }
    throw new Error('平台当前不属于目标安装或尚未就绪；未更新')
  }
  if (readiness) {
    const checkProcess = () => {
      const current = lifecycle.managedState(target.dataRoot, target.prefix)
      if (current?.pid !== state.pid || current.birth !== state.birth || current.url !== state.url
        || !lifecycle.ownsPort(state.pid, state.host, state.port)) throw new Error('核对模块就绪时受管平台进程或监听地址已变化')
    }
    if (readiness.restoreWithoutHealthEndpoints && await platformHealthEndpointsMissing(state.url)) checkProcess()
    else await waitForPlatformModules(state.url, checkProcess, readiness.timeoutMs)
  }
  const account = JSON.parse(readFileSync(workspaceLocalPath(target.dataRoot, 'credentials/admin.json'), 'utf8'))
  const headers = { connection: 'close', origin: new URL(state.url).origin, 'content-type': 'application/x-www-form-urlencoded' }
  const login = await fetch(new URL('login', state.url), { method: 'POST', headers, body: new URLSearchParams({ username: account.username, password: account.password }), redirect: 'manual', signal: AbortSignal.timeout(120_000) })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  if (login.status !== 303 || !cookie) throw new Error('平台登录核对失败')
  const response = await fetch(new URL('api/session/list', state.url), { method: 'POST', headers: { ...headers, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'deploy-update', method: 'session/list', payload: { args: { _request: {} } } }), signal: AbortSignal.timeout(120_000) })
  const result = await response.json() as any, sessions = result?.result?.value?.items
  if (!response.ok || !result?.result?.ok || !Array.isArray(sessions) || sessions.some((item: any) => item.running)) throw new Error('管理会话仍在运行或状态未知；未更新/重启')
  return { state, sessions: sessions.map((item: any) => item.sessionId) as string[] }
}

export async function activateUpdate(target: Target) {
  let before = await activationSnapshot(target, true)
  const pending = workspaceLocalPath(target.prefix, 'deploy-activation.json')
  const command = (args: string[]) => run(join(target.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, target.prefix)
  const prepare = () => {
    command(['prepare', '--offline'])
    applyUpdate(target, { repositories: [target.prefix, target.dataRoot].map(root => ({ root, before: head(root), commit: head(root), files: [] })), artifacts: [] })
  }
  const lifecycle = await import(pathToFileURL(platformLifecycleEntry(target.prefix)).href)
  const stop = async () => {
    if (!lifecycle.ownsPort(before.state.pid, before.state.host, before.state.port)) return
    before = await activationSnapshot(target)
    writeFileSync(pending, JSON.stringify({ prefix: target.prefix, dataRoot: target.dataRoot, commit: head(target.prefix), snapshot: before }), { mode: 0o600 })
    command(['stop'])
  }
  const deployDirectory = deployToolDirectoryForManifest(JSON.parse(readFileSync(workspaceLocalPath(target.prefix, 'installation.json'), 'utf8')))
  const mcp = await import(pathToFileURL(join(target.prefix, deployDirectory, 'mcp-migrate.mts')).href)
  const migration = mcp.planIncrementalMcpUpgrade({ programRoot: target.prefix, dataRoot: target.dataRoot })
  let mcpMigration
  if (migration) {
    await stop()
    if (lifecycle.managedState(target.dataRoot, target.prefix)) throw new Error('平台仍在运行，未迁移 MCP 配置')
    mcpMigration = await mcp.applyIncrementalMcpUpgrade(target.prefix, migration, prepare)
  } else {
    prepare()
    await stop()
  }
  try { command(['start', ...platformAddressArgs(before.state)]) }
  catch (error) { throw new Error(`更新已保留，平台启动失败；可使用同一 update --start 重试：${error instanceof Error ? error.message : error}`) }
  const after = await activationSnapshot(target, false, {}).catch(error => {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`更新已保留，平台激活核验失败；可使用同一 update --start 重试：${reason}`, { cause: error })
  })
  if (before.sessions.some(id => !after.sessions.includes(id))) throw new Error('更新后会话清单不完整')
  const { verifyDeployment } = await import(pathToFileURL(join(target.prefix, deployDirectory, 'verify.mts')).href)
  const verification = await verifyDeployment({ prefix: target.prefix, dataRoot: target.dataRoot, url: after.state.url })
  if (!verification.ok) console.error(`hep-deploy warning: 更新已生效，部署诊断：${JSON.stringify(verification.checks.filter((item: any) => item.status !== 'ok'))}`)
  rmSync(pending, { force: true })
  return { status: 'active', sessionsPreserved: before.sessions.length, pid: after.state.pid, verification, ...(mcpMigration ? { mcpMigration } : {}) }
}
