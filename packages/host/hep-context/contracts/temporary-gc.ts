import { spawnSync, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chownSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { allocateTemporaryDirectory, contract, controlRootMountedReadOnly, ensureDirectories, gcCandidateParents,
  gcDirectory, requireLayout, requireLayoutIdentity, temporaryGcRulesFor, withPhysicalDirectory,
  workspaceDirectoryLayout } from './directory-layout.ts'
import { sameDirectoryMount } from './paths.ts'
import { commandName, directoryFlags, fdPath, fingerprint, identity, removeTemporaryDirectory, sameDirectory, snapshot, stat,
  uuid, type DirectoryIdentity, type Observation, type ObservedTarget } from './temporary-gc-tree.ts'

export { platformPackageDirectory } from './temporary-gc-tree.ts'
export const platformPackageScratchReference = 'pack:keep-staging'

type Candidate = Observation & { path: string }
type State = 'active' | 'terminal'
type CommandLease = { pid: number; boot: string; start: string }
type RegistryRecord = {
  version: 1; path: string; identity: DirectoryIdentity; state: State; references: string[]; changedAt: number
  lease?: CommandLease; contents?: 'platform-package'
}
type GcContext = { root: string; layout: string; fd: number; anchor: string; directory: string; staging: string; stage: string }
type Journal = Plan & {
  version: 1; mode: 'automatic' | 'apply'; layout: string; at: string; recovered: string[]
  status: 'running' | 'interrupted' | 'failed' | 'completed'
}
type DailyReceipt = { version: 1; status: 'completed'; layout: string; day: string; journal: string; controlGitChecked?: boolean }
type Plan = {
  candidates: Candidate[]; removed: string[]; skipped: string[]; failed: { path: string; message: string }[]
  skipReasons: Record<string, string>
}
type Occupancy = (path: string) => boolean
type GcOptions = {
  layout?: string; apply?: boolean; automatic?: boolean; now?: number
  repository?: 'control' | 'program' | 'data' | 'business' | 'managerHome'
  inspectOccupancy?: () => Occupancy
}
type Decision = { reason: string } | (ObservedTarget & { path: string })

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? ''
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

const dayMs = 86_400_000
const sameIdentity = (left: DirectoryIdentity, right: DirectoryIdentity) => left.device === right.device && left.inode === right.inode
  && left.createdAt === right.createdAt
const journalName = new RegExp('^run-' + uuid + '\\.json$')
const registryName = /^record-[a-f0-9]{64}\.json$/u
const dailyReceiptName = /^tmp-\d{4}-\d{2}-\d{2}\.json$/u
const stageName = new RegExp('^' + uuid + '\\.json$')
const taskName = new RegExp('^' + uuid + '$', 'u')
const bootName = new RegExp('^' + uuid + '$', 'u')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function inside(path: string, parent: string) {
  const child = relative(parent, path)
  return child !== '..' && !child.startsWith('../') && !isAbsolute(child)
}

function belongsToPlatform(pid: number, platformPid: number | undefined) {
  if (!platformPid) return false
  for (let current = pid; current > 0;) {
    if (current === platformPid) return true
    try {
      const status = readFileSync(`/proc/${current}/status`, 'utf8')
      current = Number(status.match(/^PPid:\s+(\d+)/mu)?.[1])
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes(errorCode(error))) return false
      throw error
    }
  }
  return false
}

function isExternalProtectedProcess(proc: string, root: string, uid: number | undefined, platformPid: number | undefined) {
  const handles = stat(join(proc, 'fd'))
  if (!handles || uid === 0 || handles.uid !== 0 || belongsToPlatform(Number(basename(proc)), platformPid)) return false
  const args = readFileSync(join(proc, 'cmdline'), 'utf8').split('\0').filter(Boolean)
  // 登录等宿主服务可能同 UID，但其受保护的句柄由 root 持有，且启动参数不引用工作区。
  return args.length > 0 && args.every(arg => !arg.includes(root))
}

type DockerMount = { Type?: string; Name?: string; Source?: string }
type DockerCommand = (...args: string[]) => string

function canonicalMountSources(source: string, managedVolume = false) {
  try { return [source, realpathSync(source)] }
  catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || managedVolume && ['EACCES', 'EPERM'].includes(code)) return [source]
    throw error
  }
}

function dockerMountSources(docker: DockerCommand) {
  const ids = docker('ps', '-aq').split('\n').filter(Boolean)
  if (!ids.length) return { mounts: [], fixed: [] }
  const rows = docker('inspect', '--format', '{{json .Mounts}}', ...ids).split('\n')
  if (rows.length !== ids.length) throw new Error('Docker 挂载清单缺少容器')
  const mounts = rows.flatMap(line => {
    const entries: DockerMount[] = JSON.parse(line) ?? []
    if (!Array.isArray(entries)) throw new Error('Docker 挂载清单格式无效')
    return entries
  })
  const paths: string[] = []
  const fixed: string[] = []
  for (const { Type, Source } of mounts) {
    if (!Source || !isAbsolute(Source)) continue
    const aliases = canonicalMountSources(Source, Type === 'volume')
    paths.push(...aliases)
    if (Type !== 'bind' || aliases.some(alias => alias !== Source)) fixed.push(...aliases)
  }
  const names = [...new Set(mounts.filter(mount => mount.Type === 'volume').map(mount => mount.Name ?? ''))]
  if (!names.length) return { mounts: paths, fixed }
  if (names.some(name => !/^[a-z0-9][a-z0-9_.-]*$/iu.test(name))) throw new Error('Docker 卷名称无效')
  const volumes = docker('volume', 'inspect', '--format', '{{json .Options}}', ...names).split('\n')
  if (volumes.length !== names.length) throw new Error('Docker 挂载卷定义不完整')
  const devices = volumes.flatMap(line => {
    const options = JSON.parse(line)
    if (typeof options?.device === 'string' && isAbsolute(options.device)) return canonicalMountSources(options.device)
    if (typeof options?.o === 'string' && /(?:^|,)(?:bind|rbind)(?:,|$)/u.test(options.o)) {
      throw new Error('Docker 本地绑定卷缺少可核对的设备路径')
    }
    return []
  })
  return { mounts: paths.concat(devices), fixed: fixed.concat(devices) }
}

function recordProcessPaths(processRoot: string, occupied: string[], includeExecutable: boolean) {
  const status = readFileSync(join(processRoot, 'status'), 'utf8')
  if (/^State:\s+[ZXx]\b/mu.test(status)) return
  const handles = ['cwd', ...readdirSync(join(processRoot, 'fd')).map(fd => 'fd/' + fd)]
  if (includeExecutable) handles.push('exe')
  for (const handle of handles) {
    try {
      const path = readlinkSync(join(processRoot, handle))
      if (isAbsolute(path)) occupied.push(path.replace(/ \(deleted\)$/u, ''))
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(errorCode(error))) throw error
    }
  }
  const temporary = readFileSync(join(processRoot, 'environ'), 'utf8').split('\0').find(item => item.startsWith('TMPDIR='))
  if (temporary && isAbsolute(temporary.slice(7))) occupied.push(temporary.slice(7))
}

function inspectProcessHandles(processRoot: string, inspect: () => void, knownExternal: () => boolean) {
  for (let attempt = 1; ; attempt++) {
    try { inspect(); return }
    catch (error) {
      const code = errorCode(error)
      if (['ENOENT', 'ESRCH'].includes(code)) return
      if (!['EACCES', 'EPERM'].includes(code)) throw error
      if (!stat(processRoot) || knownExternal()) return
      if (attempt === 3) throw error
      // 进程启动或退出时句柄可能短时不可读。持久不可读取时仍拒绝回收。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}

function occupiedProcessPaths(root: string, platformPid: number | undefined, omittedExecutablePid: string | undefined) {
  const occupied: string[] = []
  const uid = process.getuid?.()
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/u.test(name))) {
    const processRoot = join('/proc', pid)
    const info = stat(processRoot)
    if (!info || (uid !== 0 && info.uid !== uid)) continue
    inspectProcessHandles(processRoot, () => recordProcessPaths(processRoot, occupied, pid !== omittedExecutablePid),
      () => isExternalProtectedProcess(processRoot, root, uid, platformPid))
  }
  return occupied
}

function inspectDocker(args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function checkedDockerMounts(allowMissingDocker: boolean, docker: (args: string[]) => string) {
  for (let attempt = 1; ; attempt++) {
    try { return dockerMountSources((...args) => docker(args).trim()) }
    catch (error) {
      if (allowMissingDocker && errorCode(error) === 'ENOENT') return { mounts: [], fixed: [] }
      const diagnostic = (error as { stderr?: string | Buffer }).stderr?.toString() ?? ''
      // 容器和卷可能在枚举与检查之间被其他事务正常回收，重新检查完整清单。
      if (attempt === 3 || !/no such (?:container|object|volume)\b/iu.test(diagnostic)) {
        throw new Error('无法核实 Docker 挂载', { cause: error })
      }
    }
  }
}

export function inspectStorageReferences(root: string, layout: string, {
  skipOwnExecutable = false, allowMissingDocker = false, docker = inspectDocker,
} = {}) {
  const mounted = readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')
    .map(line => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))))
  const platform = layout === 'workspace'
    ? readJson<{ pid?: number }>(join(root, workspaceDirectoryLayout(root).repositories.data, '.hep/state/platform-service/state.json')) : undefined
  const occupied = occupiedProcessPaths(root, platform?.pid, skipOwnExecutable ? String(process.pid) : undefined)
  // 已停止容器的挂载声明也可能用于重启。数据磁盘本身可挂载在候选上层。
  const { mounts, fixed } = checkedDockerMounts(allowMissingDocker, docker)
  const contains = (sources: string[], path: string) => sources.some(source => inside(source, path) || inside(path, source))
  return {
    host: (path: string) => mounted.some(source => inside(source, path)) || occupied.some(handle => inside(handle, path)),
    docker: (path: string) => contains(mounts, path),
    fixedDocker: (path: string) => contains(fixed, path),
  }
}

export function inspectStorageOccupancy(root: string, layout: string, options?: Parameters<typeof inspectStorageReferences>[2]): Occupancy {
  const { host, docker } = inspectStorageReferences(root, layout, options)
  return path => host(path) || docker(path)
}

function gitTracked(path: string) {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    if (stat(join(directory, '.git'))) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
      const tracked = execFileSync('git', ['--literal-pathspecs', '-C', directory, 'ls-files', '-z', '--', relative(directory, path)],
        { env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
      if (tracked.length) return true
    }
    if (directory === dirname(directory)) break
  }
  return false
}

function location(root: string, layout: string, name: 'receiptDirectories' | 'stagingDirectories') {
  const path = gcLayout(root, layout)[name][layout]
  if (!path) throw new Error('该目录布局不支持定期 GC')
  return join(root, path)
}

function privateDirectory(path: string) {
  const entry = stat(path)
  if (!entry?.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0
    || realpathSync(path) !== path) throw new Error('GC 状态或暂存目录必须由调用者独占：' + path)
  return entry
}

function readJson<T>(path: string): T | undefined {
  const entry = stat(path)
  if (!entry) return undefined
  if (!entry.isFile() || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0 || entry.nlink !== 1) {
    throw new Error('GC 记录必须是宿主独占的普通文件：' + path)
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (fingerprint(fstatSync(fd)) !== fingerprint(entry)) throw new Error('GC 记录已变化')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

function writeAtomic(context: GcContext, name: string, value: unknown) {
  const staged = join(context.staging, randomUUID() + '.json')
  const fd = openSync(staged, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
    fsyncSync(fd)
    if (realpathSync(context.staging) !== context.stage || realpathSync(context.anchor) !== context.directory) {
      throw new Error('GC 状态或暂存目录已变化')
    }
    renameSync(staged, join(context.anchor, name))
    fsyncSync(context.fd)
  } finally {
    closeSync(fd)
    try { unlinkSync(staged) } catch (error) { if (errorCode(error) !== 'ENOENT') throw error }
  }
}

function gcLayout(root: string, layout: string) {
  return layout === 'workspace' ? workspaceDirectoryLayout(root).gc : contract.gc
}

function acquireGcLock(fd: number, wait = false) {
  const lock = spawnSync('flock', [...(wait ? ['-w', '5'] : ['-n']), '-E', '75', '3'],
    { stdio: ['ignore', 'ignore', 'pipe', fd], timeout: wait ? 6000 : 5000 })
  if (lock.status === 75) return false
  if (lock.error || lock.status !== 0) throw new Error('无法获取 GC 互斥锁', { cause: lock.error })
  return true
}

/** Linux flock 绑定打开的目录。子进程退出后由父进程持有，父进程退出即释放。 */
function withState<T, U>(root: string, layout: string, busy: () => U, action: (context: GcContext) => T, wait = false): T | U {
  const gc = gcLayout(root, layout)
  const [directory, stage] = ensureDirectories(root, [gc.receiptDirectories[layout], gc.stagingDirectories[layout]], layout)
  const initial = privateDirectory(directory)
  const fd = openSync(directory, directoryFlags)
  const anchor = fdPath(fd)
  try {
    if (!acquireGcLock(fd, wait)) return busy()
    if (!sameDirectory(initial, fstatSync(fd)) || realpathSync(anchor) !== directory) {
      throw new Error('GC 状态目录已变化')
    }
    const initialStage = privateDirectory(stage)
    return withPhysicalDirectory(stage, staging => {
      if (!sameDirectory(initialStage, statSync(staging))) throw new Error('GC 暂存目录已变化')
      if (!sameDirectoryMount(staging, anchor)) throw new Error('GC 暂存与回执目录须位于同一文件系统')
      for (const name of readdirSync(staging)) {
        const file = join(staging, name)
        const entry = stat(file)
        if (!stageName.test(name) || !entry?.isFile() || entry.uid !== process.getuid?.()
          || entry.nlink !== 1 || (entry.mode & 0o077) !== 0) throw new Error('未知 GC 暂存文件：' + join(stage, name))
        unlinkSync(file)
      }
      return action({ root, layout, fd, anchor, directory, staging, stage })
    })
  } finally {
    closeSync(fd)
  }
}

/** 串行化回收回执，暂存分配继续使用短时登记锁。 */
function withCollection<T, U>(root: string, layout: string, busy: () => U, action: () => T): T | U {
  const [directory] = ensureDirectories(root, [gcLayout(root, layout).receiptDirectories[layout]], layout)
  privateDirectory(directory)
  return withPhysicalDirectory(directory, anchor => {
    const fd = openSync(join(anchor, 'collect.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
    try {
      const entry = fstatSync(fd)
      if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0) {
        throw Error('GC 执行锁身份不符')
      }
      return acquireGcLock(fd) ? action() : busy()
    } finally { closeSync(fd) }
  })
}

const recordName = (path: string) => 'record-' + hash(path) + '.json'
const validReferences = (refs: unknown): refs is string[] => Array.isArray(refs) && refs.every(ref => typeof ref === 'string' && ref.trim().length > 0)
const validState = (state: unknown): state is State => state === 'active' || state === 'terminal'
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime())
const bootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 0

function commandStart(pid: number) {
  const proc = '/proc/' + pid
  try {
    if (stat(proc)?.uid !== process.getuid?.()) return undefined
    const status = readFileSync(join(proc, 'stat'), 'utf8')
    const fields = status.slice(status.lastIndexOf(')') + 2).trim().split(/\s+/u)
    if (!/^\d+$/u.test(fields[19])) throw new Error('无法核实命令进程的启动标识')
    return 'ZXx'.includes(fields[0]) ? undefined : fields[19]
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes(errorCode(error))) throw error
  }
}

function validCommandLease(lease: CommandLease, path: string) {
  const name = basename(path)
  return (commandName.test(name) || taskName.test(name)) && validPid(lease.pid) && bootName.test(lease.boot) && /^\d+$/u.test(lease.start)
}

function commandLease(pid: number): CommandLease {
  const start = validPid(pid) ? commandStart(pid) : undefined
  if (!start) throw new Error('须核实同账户的命令进程')
  return { pid, start, boot: bootId() }
}

function commandRunning(lease: CommandLease) {
  return lease.boot === bootId() && lease.start === commandStart(lease.pid)
}

function validateRecord(record: RegistryRecord, path: string) {
  if (record.version !== 1 || record.path !== path || !validState(record.state) || !validTime(record.changedAt)
    || !validReferences(record.references) || !record.identity
    || (record.contents !== undefined && record.contents !== 'platform-package')
    || (record.lease !== undefined && (!record.lease || !validCommandLease(record.lease, path)))
    || !([record.identity.device, record.identity.inode, record.identity.createdAt].every(Number.isFinite))) {
    throw new Error('暂存归属记录无效：' + path)
  }
  return record
}

function programPackagingScratch(root: string, layout: string, path: string) {
  return layout === 'workspace' && commandName.test(basename(path))
    && dirname(path) === join(workspaceDirectoryLayout(root).repositories.program, '.tmp/work')
}

function readRecord(directory: string, path: string) {
  const record = readJson<RegistryRecord>(join(directory, recordName(path)))
  return record && validateRecord(record, path)
}

function readArchiveRecord(directory: string, name: string) {
  const record = readJson<RegistryRecord>(join(directory, name))
  if (!record) return undefined
  if (typeof record.path !== 'string' || recordName(record.path) !== name) throw new Error('暂存归属记录文件名无效：' + name)
  return validateRecord(record, record.path)
}

function verifyRegisteredDirectory(anchor: string, target: string, record: RegistryRecord) {
  if (realpathSync(anchor) !== target || !sameIdentity(record.identity, identity(statSync(anchor)))) {
    throw new Error('暂存身份已变化：' + record.path)
  }
}

function transferGcRecord(context: GcContext, path: string, prior: RegistryRecord) {
  const target = gcDirectory(context.root, path).path
  if (!target) return
  withPhysicalDirectory(target, anchor => {
    const next = { ...prior, path }, name = recordName(path)
    verifyRegisteredDirectory(anchor, target, next)
    if (!sameDirectoryMount(context.anchor, anchor)) throw new Error('迁移暂存目录不在同一挂载：' + path)
    if (stat(join(context.anchor, name))) {
      if (!isDeepStrictEqual(readRecord(context.anchor, path), next)) throw new Error('迁移暂存归属记录冲突：' + path)
      fsyncSync(context.fd)
    } else writeAtomic(context, name, next)
    verifyRegisteredDirectory(anchor, target, next)
    unlinkSync(join(context.anchor, recordName(prior.path)))
    fsyncSync(context.fd)
  })
}

/** 布局锁内，先让数据根和目录合同就位。仅迁移仍有同一实体目录的原登记，回退时交换方向。 */
export function relocateGcDirectoryRecords(root: string, fromRelative: string, toRelative: string): void {
  const base = requireLayoutIdentity(root)
  const current = workspaceDirectoryLayout(base).repositories.data
  const previous = current === contract.splitWorkspace.data ? contract.repositories.data : contract.splitWorkspace.data
  if (toRelative !== current || fromRelative !== previous) throw new Error('暂存登记迁移必须匹配工作区数据根切换方向')
  if (!stat(location(base, 'workspace', 'receiptDirectories'))) return
  withState(base, 'workspace', () => { throw new Error('无法独占待迁移的 GC 状态') }, context => {
    for (const path of candidatePaths(base, 'workspace', current)) {
      const prior = readRecord(context.anchor, previous + path.slice(current.length))
      if (prior) transferGcRecord(context, path, prior)
    }
  }, true)
}

function disposableCommand(root: string, layout: string, record: RegistryRecord, occupied: Occupancy) {
  if (!commandName.test(basename(record.path)) || record.state !== 'terminal' || record.references.length) return false
  const target = gcDirectory(root, record.path, layout)
  if (target.kind !== 'private' || !target.path) return false
  const current = stat(target.path)
  if (!current?.isDirectory() || !sameIdentity(record.identity, identity(current))) return false
  if (record.path.startsWith('.tmp/') && controlRootMountedReadOnly(root)) return false
  return !gitTracked(target.path) && !occupied(target.path)
}

function orphanedPackageScratch(root: string, layout: string, record: RegistryRecord) {
  return record.references.length === 1 && record.references[0] === platformPackageScratchReference
    && programPackagingScratch(root, layout, record.path) && !gcDirectory(root, record.path, layout).path
}

function commandArchiveExclusions(root: string, layout: string, registry: string) {
  let occupancy: Occupancy | undefined
  const occupied = (path: string) => (occupancy ??= inspectStorageOccupancy(root, layout))(path)
  const directory = relative(root, location(root, layout, 'receiptDirectories'))
  return readdirSync(registry).filter(name => registryName.test(name)).flatMap(name => {
    const record = readArchiveRecord(registry, name)
    try {
      if (record && orphanedPackageScratch(root, layout, record)) return [join(directory, name)]
      return record && disposableCommand(root, layout, record, occupied)
        ? [record.path, join(directory, name)] : []
    } catch { return [] } // 无法确认的暂存和归属记录随原目录保留。
  })
}

/** 归档期间持有登记锁，使暂存目录和归属记录成对纳入或排除。 */
export function withCommandArchiveExclusions<T>(root: string, archive: (paths: string[]) => T, preview = false) {
  const layout = 'workspace'
  const registry = location(root, layout, 'receiptDirectories')
  if (!stat(registry)) return archive([])
  if (preview) {
    privateDirectory(registry)
    return archive(commandArchiveExclusions(root, layout, registry))
  }
  return withState(root, layout, () => { throw new Error('GC 状态正在更新，请重试备份') },
    context => archive(commandArchiveExclusions(root, layout, context.anchor)), true)
}

function restoreArchiveRecord(context: GcContext, name: string) {
  const record = readArchiveRecord(context.anchor, name)
  if (!record) return
  // 早期介质可能只带入打包机的保留登记。源目录缺失且只有该引用时，解除这一孤立登记。
  if (!record.references.length || orphanedPackageScratch(context.root, context.layout, record)) {
    unlinkSync(join(context.anchor, name))
    return
  }
  const candidate = gcDirectory(context.root, record.path, context.layout)
  const entry = candidate.path && stat(candidate.path)
  if (!entry || !entry.isDirectory() || !entry.birthtimeMs) throw new Error('备份缺少已引用的暂存目录：' + record.path)
  // 文件已通过归档校验。在新目录身份上延续保留引用，原宿主的进程租约到此结束。
  writeAtomic(context, name, { ...record, identity: identity(entry), state: 'terminal', lease: undefined })
}

/** 仅处理尚未发布的恢复副本。旧归档中无法复核的暂存内容保留供所属方确认。 */
export function restoreTemporaryState(root: string) {
  const layout = 'workspace'
  if (!stat(location(root, layout, 'receiptDirectories'))) return
  withState(root, layout, () => { throw new Error('无法独占待恢复的 GC 状态') }, context => {
    for (const name of readdirSync(context.anchor)) {
      if (registryName.test(name)) restoreArchiveRecord(context, name)
      if (dailyReceiptName.test(name)) unlinkSync(join(context.anchor, name))
    }
    fsyncSync(context.fd)
  })
}

/** 验收只读取现有登记及目录身份，不创建状态目录或改变回收状态。 */
export function inspectTemporaryRegistration(root: string, path: string, layout = 'workspace') {
  const base = requireLayoutIdentity(root, layout)
  const candidate = gcDirectory(base, path, layout)
  if (!candidate.path) return undefined
  const directory = location(base, layout, 'receiptDirectories')
  if (!stat(directory)) return undefined
  const initial = privateDirectory(directory)
  const fd = openSync(directory, directoryFlags)
  try {
    const anchor = fdPath(fd)
    if (!sameDirectory(initial, fstatSync(fd)) || realpathSync(anchor) !== directory) throw new Error('GC 状态目录已变化')
    const record = readRecord(anchor, path)
    if (!record) return undefined
    const target = candidate.path
    withPhysicalDirectory(target, dir => verifyRegisteredDirectory(dir, target, record))
    const observed = { path: record.path, state: record.state, kind: candidate.kind, identity: record.identity,
      ...(record.contents ? { contents: record.contents } : {}) }
    const lease = record.lease
    if (!lease) return observed
    const running = record.state === 'active' && commandRunning(lease)
    return { ...observed, command: { pid: lease.pid, running } }
  } finally {
    closeSync(fd)
  }
}

function requireScratchLease(path: string, kind: ReturnType<typeof gcDirectory>['kind'], state: State, lease: CommandLease) {
  const name = basename(path)
  const supported = kind === 'private' && commandName.test(name) || kind === 'agent' && taskName.test(name)
  if (!supported || state !== 'active' || !validCommandLease(lease, path)) throw new Error('命令租约须绑定受管宿主暂存或单次任务暂存')
}

/** 宿主分配和引用变更共用 GC 锁，争用时限时等待。结束态只能转换自已登记的同一目录。 */
export function trackGcDirectory(root: string, path: string, { layout = 'workspace', state, references, now = Date.now(),
  requireTracked = false, lease, contents }: {
  layout?: string; state: State; references: string[]; now?: number; requireTracked?: boolean; lease?: CommandLease
  contents?: 'platform-package'
}) {
  if (!validState(state) || !validReferences(references) || !validTime(now)) throw new Error('须提供有效的暂存状态、引用和时间')
  const base = resolve(root)
  location(base, layout, 'receiptDirectories')
  return withState(base, layout, () => { throw new Error('GC 状态正在更新，请重试') }, context => {
    const candidate = gcDirectory(base, path, layout)
    if (lease) requireScratchLease(path, candidate.kind, state, lease)
    if (!candidate.path) throw new Error('暂存目录须先按合同分配')
    const entry = stat(candidate.path)
    if (!entry?.isDirectory() || !entry.birthtimeMs) throw new Error('无法核验暂存目录的身份')
    const current = identity(entry)
    const prior = readRecord(context.anchor, path)
    if (contents !== undefined && (contents !== 'platform-package' || prior || !lease || !programPackagingScratch(base, layout, path))) {
      throw new Error('平台打包暂存须在分配时绑定程序仓命令租约')
    }
    if (!prior && (requireTracked || state !== 'active')) throw new Error('暂存目录须先登记为活动')
    if (prior && (!sameIdentity(prior.identity, current) || now < prior.changedAt)) {
      throw new Error('暂存身份或时间与既有记录冲突')
    }
    const registeredContents = contents ?? prior?.contents
    const record: RegistryRecord = { version: 1, path, identity: current, state, references: [...new Set(references)],
      ...(registeredContents ? { contents: registeredContents } : {}),
      changedAt: now, ...(state === 'active' && (lease ?? prior?.lease) ? { lease: lease ?? prior?.lease } : {}) }
    writeAtomic(context, recordName(path), record)
    return record
  }, true)
}

function allocateTracked(root: string, relative: string, layout: string, lease?: CommandLease, references: string[] = [],
  contents?: 'platform-package') {
  const path = allocateTemporaryDirectory(root, relative, layout)
  const initial = lstatSync(path)
  try { trackGcDirectory(root, relative, { layout, state: 'active', references, lease, contents }) }
  catch (error) {
    if (sameDirectory(initial, stat(path))) {
      try { rmdirSync(path) } catch { /* 只移除仍为空的本次分配。 */ }
    }
    throw error
  }
  return path
}

export function allocateCommandTemporaryDirectory(root: string, owner: string, pid: number, references: string[] = [], layout = 'workspace',
  contents?: 'platform-package') {
  const base = resolve(root)
  const { control, program, data, business } = layout === 'workspace' ? workspaceDirectoryLayout(base).repositories : contract.repositories
  const ownedPaths = layout === 'standalone' ? [''] : [control, program, data, business]
  const repository = ownedPaths.find(path => join(base, path) === owner)
  if (repository === undefined) throw new Error('须核实宿主暂存所属仓或独立安装根')
  const path = join(layout === 'standalone' ? 'state' : repository, '.tmp/work', 'operation-command-' + randomUUID())
  return allocateTracked(base, path, layout, commandLease(pid), references, contents)
}

/** 宿主能确认解除占用时清理本次分配，其余暂存由同一登记的定期 GC 处理。 */
export function allocateCommandScratch(root: string, owner: string, layout = 'workspace', {
  deferCollection = false, references = [], contents,
}: { deferCollection?: boolean; references?: string[]; contents?: 'platform-package' } = {}) {
  const base = resolve(root)
  const path = allocateCommandTemporaryDirectory(base, owner, process.pid, references, layout, contents)
  const key = relative(base, path), initial = identity(lstatSync(path))
  return {
    path,
    setReferences(references: string[]) {
      trackGcDirectory(base, key, { layout, state: 'active', references, requireTracked: true })
    },
    close() {
      let observed: ObservedTarget | undefined
      if (!deferCollection && !references.length) {
        try {
          const masked = layout === 'workspace' && key.startsWith('.tmp/') && controlRootMountedReadOnly(base)
          if (!masked && !gitTracked(path) && !inspectStorageOccupancy(base, layout)(path)) observed = snapshot(path, contents)
        } catch { /* 宿主状态暂不可核验时，保留登记供后续清理复核。 */ }
      }
      withState(base, layout, () => { throw new Error('GC 状态正在更新，请重试') }, context => {
        const record = readRecord(context.anchor, key)
        const actual = gcDirectory(base, key, layout).path
        if (!record && !actual) return
        if (!record || actual !== path || !sameIdentity(initial, record.identity) || !sameIdentity(initial, identity(lstatSync(path)))) {
          throw new Error('宿主暂存身份已变化：' + key)
        }
        if (record.state === 'active') {
          writeAtomic(context, recordName(key), { ...record, state: 'terminal', lease: undefined, changedAt: Math.max(Date.now(), record.changedAt) })
        }
        if (record.references.length || !observed || !sameIdentity(initial, observed.observation)) return
        removeTemporaryDirectory(path, observed.tree)
        unlinkSync(join(context.anchor, recordName(key)))
      }, true)
    },
  }
}

/** 维护事务只在暂存已回收或仍有其他引用时解除自己的引用。 */
export function releaseCommandScratchReference(root: string, path: string, reference: string) {
  const layout = 'workspace'
  const base = requireLayoutIdentity(root, layout)
  if (!commandName.test(basename(path)) || !reference) throw new Error('须指定受管命令暂存和事务引用')
  const pending = gcDirectory(base, path, layout)
  if (!pending.path) return
  if (pending.kind !== 'private') throw new Error('仅支持宿主命令暂存')
  return withState(base, layout, () => { throw new Error('GC 状态正在更新，请重试') }, context => {
    const candidate = gcDirectory(base, path, layout)
    if (!candidate.path) return
    const record = readRecord(context.anchor, path)
    if (!record || !sameIdentity(record.identity, identity(privateDirectory(candidate.path)))) throw new Error('宿主暂存身份已变化：' + path)
    if (!record.references.includes(reference)) return
    if (record.state === 'active' && record.lease && commandRunning(record.lease)) throw new Error('原暂存命令仍在运行')
    const references = record.references.filter(value => value !== reference)
    if (references.length) {
      writeAtomic(context, recordName(path), { ...record, references, lease: undefined, state: 'terminal', changedAt: Math.max(Date.now(), record.changedAt) })
      return
    }
    const masked = path.startsWith('.tmp/') && controlRootMountedReadOnly(base)
    if (masked || gitTracked(candidate.path) || inspectStorageOccupancy(base, layout)(candidate.path)) {
      throw new Error('无法确认维护暂存已解除占用：' + path)
    }
    // 签名包中的链接作为目录条目核对和删除。
    const observed = snapshot(candidate.path, record.contents === 'platform-package' && programPackagingScratch(base, layout, path)
      ? 'platform-package' : 'maintenance')
    if (!observed || !sameIdentity(record.identity, observed.observation)) throw new Error('无法安全回收维护暂存：' + path)
    removeTemporaryDirectory(candidate.path, observed.tree)
    unlinkSync(join(context.anchor, recordName(path)))
  }, true)
}

export function allocateTaskTemporaryDirectory(root: string, parent: string, layout = 'workspace', pid?: number,
  owner?: { uid: number; gid: number }) {
  const relative = parent + '/' + randomUUID()
  const path = allocateTracked(root, relative, layout, pid === undefined ? undefined : commandLease(pid))
  const temporary = {
    path,
    close() { trackGcDirectory(root, relative, { layout, state: 'terminal', references: [] }) },
  }
  if (!owner || process.geteuid?.() !== 0) return temporary
  try {
    // 容器既能从 /tmp 访问租约，也能从任务工作区的原生 .tmp 路径进入。
    for (const directory of [dirname(path), path]) {
      withPhysicalDirectory(directory, anchor => chownSync(anchor, owner.uid, owner.gid))
    }
    return temporary
  } catch (error) {
    temporary.close()
    throw error
  }
}

function inspectActiveTemporary(record: RegistryRecord, path: string, occupied: Occupancy, commandEnded?: (record: RegistryRecord) => void): Decision {
  if (!record.lease || commandRunning(record.lease)) return { reason: 'active' }
  if (occupied(path)) return { reason: 'mounted_or_in_use' }
  commandEnded?.(record)
  return { reason: 'command_finished' }
}

function eligible(root: string, layout: string, registry: string, path: string, now: number, occupied: Occupancy,
  commandEnded?: (record: RegistryRecord) => void): Decision {
  const candidate = gcDirectory(root, path, layout)
  if (!candidate.path) return { reason: 'missing_directory' }
  const record = readRecord(registry, path)
  if (!record) return { reason: 'untracked_directory' }
  const entry = stat(candidate.path)
  if (!entry?.isDirectory() || !sameIdentity(record.identity, identity(entry))) return { reason: 'identity_changed' }
  if (record.state === 'active') return inspectActiveTemporary(record, candidate.path, occupied, commandEnded)
  if (record.references.length > 0) return { reason: 'protected_reference' }
  const cutoff = now - candidate.retentionDays * dayMs
  if (record.changedAt > cutoff || entry.mtimeMs > cutoff) return { reason: 'retention' }
  if (layout === 'workspace' && path.startsWith('.tmp/') && controlRootMountedReadOnly(root)) {
    return { reason: 'git_tracking_unverified' }
  }
  if (gitTracked(candidate.path)) return { reason: 'git_tracked' }
  if (occupied(candidate.path)) return { reason: 'mounted_or_in_use' }
  const observed = snapshot(candidate.path, record.contents === 'platform-package' && programPackagingScratch(root, layout, path)
    ? 'platform-package' : undefined)
  if (!observed) return { reason: 'unsafe_tree' }
  if (observed.observation.modifiedAt > cutoff) return { reason: 'retention' }
  return { path: candidate.path, ...observed }
}

const newResult = (): Plan => ({ candidates: [], removed: [], skipped: [], failed: [], skipReasons: {} })
function skip(result: Plan, path: string, reason: string) {
  result.skipped.push(path)
  result.skipReasons[path] = reason
}

function belongsToRepository(root: string, path: string, repository?: GcOptions['repository']) {
  if (!repository) return true
  if (repository === 'control') return path.startsWith('.tmp/')
  return path.startsWith(workspaceDirectoryLayout(root).repositories[repository] + '/')
}

function* candidatePaths(root: string, layout: string, repository?: string) {
  for (const rule of temporaryGcRulesFor(root, layout)) {
    if (repository && !rule.parent.startsWith(repository + '/')) continue
    for (const parent of gcCandidateParents(root, rule)) {
      const paths = readdirSync(parent).map(name => relative(root, join(parent, name)))
      yield* paths.filter(path => rule.matches(path))
    }
  }
}

function plan(root: string, layout: string, registry: string, now: number, inspectOccupancy: () => Occupancy,
  repository?: GcOptions['repository'], commandEnded?: (record: RegistryRecord) => void) {
  const result = newResult()
  let occupied: Occupancy | undefined
  for (const path of candidatePaths(root, layout)) {
    if (!belongsToRepository(root, path, repository)) continue
    try {
      const checked = eligible(root, layout, registry, path, now, target => (occupied ??= inspectOccupancy())(target), commandEnded)
      if ('reason' in checked) skip(result, path, checked.reason)
      else result.candidates.push({ path, ...checked.observation })
    } catch (error) {
      result.failed.push({ path, message: message(error) })
    }
  }
  return result
}

function recoverInterrupted(context: GcContext, now: number) {
  const recovered = []
  for (const name of readdirSync(context.anchor).filter(name => journalName.test(name))) {
    const report = readJson<Journal>(join(context.anchor, name))
    if (report?.version !== 1 || !Array.isArray(report.candidates) || !Array.isArray(report.removed)) {
      throw new Error('GC 执行回执不完整：' + name)
    }
    if (report.status !== 'running') continue
    // 已删除项按实际路径核对，尚存项由本次重新判断，回执不能作为删除授权。
    const missing = []
    for (const item of report.candidates) {
      if (gcDirectory(context.root, item.path, context.layout).path) continue
      const record = readRecord(context.anchor, item.path)
      if (record && sameIdentity(record.identity, item)) unlinkSync(join(context.anchor, recordName(item.path)))
      missing.push(item.path)
    }
    writeAtomic(context, name, { ...report, status: 'interrupted', missing, recoveredAt: new Date(now).toISOString() })
    recovered.push(name)
  }
  return recovered
}

function markCommandEnded(root: string, layout: string, record: RegistryRecord, now: number) {
  withState(root, layout, () => undefined, context => {
    if (!isDeepStrictEqual(readRecord(context.anchor, record.path), record)) return
    if (record.lease && commandRunning(record.lease)) return
    writeAtomic(context, recordName(record.path), {
      ...record, state: 'terminal', lease: undefined, changedAt: Math.max(now, record.changedAt),
    })
  })
}

function applyPlan(root: string, layout: string, registry: string, now: number, result: Plan, inspectOccupancy: () => Occupancy) {
  for (const target of result.candidates) {
    try {
      const record = readRecord(registry, target.path)
      const checked = eligible(root, layout, registry, target.path, now, path => inspectOccupancy()(path))
      if ('reason' in checked) {
        skip(result, target.path, checked.reason)
      } else if (target.digest !== checked.observation.digest || !sameIdentity(target, checked.observation)) {
        skip(result, target.path, 'identity_or_contents_changed')
      } else {
        const remove = (context: GcContext) => {
          if (!record || !isDeepStrictEqual(record, readRecord(context.anchor, target.path))) {
            skip(result, target.path, 'registration_changed')
            return
          }
          removeTemporaryDirectory(checked.path, checked.tree)
          result.removed.push(target.path)
          unlinkSync(join(context.anchor, recordName(target.path)))
        }
        withState(root, layout, () => skip(result, target.path, 'registry_busy'), remove)
      }
    } catch (error) {
      result.failed.push({ path: target.path, message: message(error) })
    }
  }
}

function alreadyCollected(context: GcContext, day: string, controlGitChecked: boolean) {
  const daily = readJson<DailyReceipt>(join(context.anchor, 'tmp-' + day + '.json'))
  if (daily?.version !== 1 || daily.status !== 'completed' || daily.day !== day
    || !journalName.test(daily.journal) || controlGitChecked && daily.controlGitChecked !== true) return false
  const report = readJson<Journal>(join(context.anchor, daily.journal))
  return report?.status === 'completed' && report.layout === context.layout && report.at.startsWith(day)
    && report.mode === 'automatic' && report.failed?.length === 0
}

export function cleanTmp(root: string, {
  layout = 'workspace', apply = false, automatic = false, now = Date.now(), inspectOccupancy, repository,
}: GcOptions = {}) {
  if (automatic && !apply) throw new Error('定期清理须显式启用 apply')
  if (automatic && repository) throw new Error('定期清理使用完整布局，不能限定单个仓库')
  if (repository && !Object.hasOwn(contract.repositories, repository)) throw new Error('未知仓库清理范围')
  if (!validTime(now)) throw new Error('清理时间无效')
  const base = requireLayout(root, layout)
  const readOccupancy = inspectOccupancy ?? (() => inspectStorageOccupancy(base, layout))
  const registry = location(base, layout, 'receiptDirectories')
  if (!apply) {
    if (stat(registry)) privateDirectory(registry)
    return { mode: 'dry-run', ...plan(base, layout, registry, now, readOccupancy, repository) }
  }
  const mode = automatic ? 'automatic' : 'apply'
  const at = new Date(now).toISOString()
  const day = at.slice(0, 10)
  const checkControlGit = layout === 'workspace' && !controlRootMountedReadOnly(base)
  const busy = () => ({ mode, skipped: 'running' as const })
  return withCollection(base, layout, busy, () => {
    const start = withState(base, layout, busy, context => ({
      recovered: recoverInterrupted(context, now),
      done: automatic && alreadyCollected(context, day, checkControlGit),
    }))
    if ('skipped' in start) return start
    if (start.done) return { mode, skipped: 'today' }
    const journal = 'run-' + randomUUID() + '.json'
    const result = plan(base, layout, registry, now, readOccupancy, repository, record => markCommandEnded(base, layout, record, now))
    const report: Journal = { version: 1, mode, layout, at, recovered: start.recovered, status: 'running', ...result }
    const started = withState(base, layout, busy, context => { writeAtomic(context, journal, report); return true as const }, true)
    if (started !== true) return started
    // 中断后按回执中的计划和实体目录恢复，无需逐项重写整份回执。
    applyPlan(base, layout, registry, now, result, readOccupancy)
    report.status = result.failed.length ? 'failed' : 'completed'
    withState(base, layout, () => { throw Error('GC 状态正在更新，请重试读取回收结果') }, context => {
      writeAtomic(context, journal, report)
      if (automatic && report.status === 'completed' && !Object.values(result.skipReasons).includes('registry_busy')) {
        writeAtomic(context, 'tmp-' + day + '.json', { version: 1, status: 'completed', layout, day, journal, controlGitChecked: checkControlGit })
      }
    }, true)
    return { ...report, receipt: relative(base, join(registry, journal)) }
  })
}

export function autoClean(root: string, options: Omit<GcOptions, 'apply' | 'automatic' | 'repository'> = {}) {
  return cleanTmp(root, { ...options, apply: true, automatic: true })
}
