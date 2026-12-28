import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { directoryMountSource, sameDirectoryMount, userHome, workspaceLocator, workspaceLocalPath, workspaceLocalRelativePath } from '../../host/hep-context/contracts/paths.ts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { loadPostgresProjections } from './postgres-projection-entry.mts'
import { deployToolDirectory, platformLifecycleEntry } from './bundle-layout.mts'

export interface RelocateOptions {
  prefix: string
  fromDataRoot: string
  dataRoot: string
  dryRun?: boolean
  resume?: boolean
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const save = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const sameDirectory = (a: string, b: string) => existsSync(a) && existsSync(b) && statSync(a).dev === statSync(b).dev && statSync(a).ino === statSync(b).ino
const dataRootLine = /^export HARNESS_ASSET_ROOT=.*$/m
const managerHomeLine = /^export HARNESS_MANAGER_DSH_HOME=.*$/m

export function planRelocation(options: RelocateOptions) {
  const prefix = realpathSync(resolve(options.prefix)), fromDataRoot = resolve(options.fromDataRoot)
  const requested = resolve(options.dataRoot)
  const dataRoot = join(realpathSync(dirname(requested)), basename(requested))
  if ([prefix, fromDataRoot, dataRoot].some(path => /[\r\n\t]/.test(path))) throw new Error('安装路径不能包含换行或制表符')
  for (const [a, b] of [[prefix, fromDataRoot], [prefix, dataRoot], [fromDataRoot, dataRoot]]) {
    if (a === b || a.startsWith(b + sep) || b.startsWith(a + sep)) throw new Error('程序目录、新旧数据根必须相互独立')
  }
  if (!existsSync(workspaceLocalPath(prefix, 'installation.json'))) throw new Error('程序目录缺少安装清单；仅迁移已安装的平台')
  const workspace = json(join(fromDataRoot, 'workspace.json'))
  if (workspace.schemaVersion !== 1 || typeof workspace.id !== 'string' || !workspace.id.startsWith('workspace-')
    || !Array.isArray(workspace.legacyRoots) || !workspace.legacyRoots.every((root: unknown) => typeof root === 'string')) throw new Error('原数据根的工作区身份或历史路径无效')
  const mounted = sameDirectory(fromDataRoot, dataRoot)
  if (!mounted && realpathSync(fromDataRoot) !== fromDataRoot) throw new Error('原数据根是其他目录的别名；请指定实际数据根')
  if (existsSync(dataRoot) && (!lstatSync(dataRoot).isDirectory() || lstatSync(dataRoot).isSymbolicLink()
    || !mounted && readdirSync(dataRoot).length)) throw new Error('目标数据根已占用；不会覆盖或合并另一工作区')
  return { prefix, fromDataRoot, dataRoot, workspaceId: workspace.id,
    mode: mounted ? 'existing' : sameDirectoryMount(fromDataRoot, dirname(dataRoot)) ? 'rename' : 'bind' }
}

function fstabEscape(value: string) { return value.replaceAll('\\', '\\134').replaceAll(' ', '\\040') }

export function fstabForBind(current: string, source: string, target: string): string {
  const src = fstabEscape(source), dst = fstabEscape(target)
  const entries = current.split('\n').filter(line => line.trim() && !line.trimStart().startsWith('#'))
    .map(line => line.trim().split(/\s+/)).filter(fields => fields[1] === dst)
  if (entries.length) {
    if (entries.length !== 1 || entries[0][0] !== src || !entries[0][3]?.split(',').includes('bind')) throw new Error('fstab 已存在冲突的目标挂载；不会覆盖')
    return current
  }
  return current.replace(/\n?$/, '\n') + `# harness-engineering-platform data root\n${src} ${dst} none bind,x-systemd.requires-mounts-for=${src} 0 0\n`
}

async function sessionSnapshot(url: string, dataRoot: string, expected?: string[]) {
  const account = json(workspaceLocalPath(dataRoot, 'credentials/admin.json'))
  const login = await fetch(new URL('login', url), { redirect: 'manual', signal: AbortSignal.timeout(120_000), method: 'POST', headers: { connection: 'close', origin: new URL(url).origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: account.username, password: account.password }) })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  if (login.status !== 303 || !cookie) throw new Error('迁移前后平台登录核对失败')
  const rpc = async (method: string, payload: unknown) => {
    const response = await fetch(new URL('api/' + method, url), { redirect: 'manual', signal: AbortSignal.timeout(120_000), method: 'POST', headers: { connection: 'close', origin: new URL(url).origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'data-root-relocation', method, payload }) })
    const result = response.status === 200 ? (await response.json() as any)?.result : undefined
    if (!result?.ok) throw new Error(`迁移核对 ${method} 未成功`)
    return result.value
  }
  const sessions = (await rpc('session/list', { args: { _request: {} } })).items
  if (!Array.isArray(sessions) || sessions.some((item: any) => item.running)) throw new Error('管理会话仍在运行或状态未知；未执行迁移')
  const ids: string[] = sessions.map((item: any) => item.sessionId)
  if (expected?.some(id => !ids.includes(id))) throw new Error('迁移后原会话清单不完整')
  return ids
}

function platformCommand(prefix: string, root: string, args: string[], log: string) {
  console.error(`dsh-deploy relocate: ${args.join(' ')} (${root})`)
  const result = spawnSync(join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, {
    cwd: prefix, env: { ...process.env, HARNESS_PROGRAM_ROOT: prefix, HARNESS_ASSET_ROOT: root, HEP_DATA_ROOT: root }, encoding: 'utf8', timeout: 600_000, maxBuffer: 8 * 1024 * 1024,
  })
  writeFileSync(log, (result.stdout ?? '') + (result.stderr ?? ''), { mode: 0o600, flag: 'a' })
  if (result.error || result.status !== 0) throw new Error(`${args[0]} 失败；详情保存在 ${log}`)
}

function verifyWorkspace(dataRoot: string) {
  const storage = json(join(managerHome(dataRoot), 'storages/workspace.json'))
  const ids = storage.global?.workspaceIds
  if (!Array.isArray(ids) || ids.length !== 1 || storage.tables?.workspaces?.[ids[0]]?.path !== dataRoot) throw new Error('原生管理工作区未绑定新数据根')
}

async function loadWorkspaceRelocation(prefix: string) {
  const packageRoot = join(prefix, 'packages/host/hep-persistence-postgres')
  const manifestFile = join(packageRoot, 'package.json')
  let source = join(prefix, 'packages/tooling/hep-deploy/platform-support/store/workspace-relocation.mts')
  if (lstatSync(manifestFile, { throwIfNoEntry: false })) {
    const manifest = json(manifestFile) as { exports?: Record<string, unknown> } | null
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
      || (manifest.exports !== undefined && (!manifest.exports || typeof manifest.exports !== 'object' || Array.isArray(manifest.exports)))) {
      throw new Error('已安装程序的 PostgreSQL 工作区迁移包清单无效')
    }
    const entry = manifest.exports?.['./workspace-relocation']
    if (entry !== undefined) {
      if (entry !== './contracts/workspace-relocation.ts') throw new Error('已安装程序的 PostgreSQL 工作区迁移入口声明无效')
      source = join(packageRoot, entry)
    }
  }
  const { relocatePostgresWorkspace } = await import(pathToFileURL(source).href) as typeof import('@harness-engineering-platform/hep-persistence-postgres/workspace-relocation')
  if (typeof relocatePostgresWorkspace !== 'function') throw new Error('已安装程序的 PostgreSQL 工作区迁移入口缺少换根操作')
  return relocatePostgresWorkspace
}

async function relocationDatabase(plan: ReturnType<typeof planRelocation>, currentRoot: string, connection: string,
  databaseInUse: boolean, resume?: boolean) {
  const { prefix, fromDataRoot, dataRoot, workspaceId } = plan
  const relocatePostgresWorkspace = await loadWorkspaceRelocation(prefix)
  // 恢复回执可处理事务提交前或提交后的两种位置。
  const registered = await relocatePostgresWorkspace(connection, workspaceId, resume ? fromDataRoot : currentRoot,
    currentRoot, false, { allowUnregistered: !databaseInUse })
  if (registered === false) return
  const projections = databaseInUse ? await loadPostgresProjections(prefix, true) : undefined
  const connectionAt = (root: string) => connection.startsWith(currentRoot + sep) ? root + connection.slice(currentRoot.length) : connection
  return {
    async bind(from: string, to: string) { await relocatePostgresWorkspace(connectionAt(dataRoot), workspaceId, from, to, true) },
    async project(data: string) { await projections?.refreshPostgresProjections(prefix, data, connectionAt(data)) },
  }
}

async function relocationConfiguration(plan: ReturnType<typeof planRelocation>, resume?: boolean) {
  const { prefix, fromDataRoot, dataRoot, mode } = plan
  const currentRoot = mode === 'existing' ? dataRoot : fromDataRoot
  const file = join(prefix, '.hep/state/config/hep-platform.env')
  if (!existsSync(file)) return
  const manifest = join(prefix, 'packages/host/hep-context/package.json')
  const entry = existsSync(manifest) ? json(manifest).exports?.['./environment'] : undefined
  if (entry !== undefined && entry !== './contracts/environment.ts') throw new Error('已安装程序的环境配置入口无效')
  const source = entry === undefined ? join(prefix, 'platform/env/config.mts') : join(dirname(manifest), entry)
  const config = await import(pathToFileURL(source).href) as typeof import('../../host/hep-context/contracts/environment.ts')
  if (typeof config.loadEnvironment !== 'function' || typeof config.setEnvironment !== 'function') {
    throw new Error('已安装程序的环境配置入口缺少读写合同')
  }
  const settings = config.loadEnvironment({ root: prefix })
  const declared = settings.HEP_DATA_ROOT?.value
  if (declared !== undefined && declared !== currentRoot) throw new Error('安装级 HEP_DATA_ROOT 与迁移源不一致；未修改')
  const entries = [`HEP_DATA_ROOT=${dataRoot}`]
  const connection = settings.HEP_DATABASE_URL_FILE?.value
  if (typeof connection === 'string' && connection.startsWith(fromDataRoot + sep)) {
    entries.push(`HEP_DATABASE_URL_FILE=${dataRoot + connection.slice(fromDataRoot.length)}`)
  }
  const authorities = ['HEP_INSTANCE_PG_ENABLED', 'HEP_EVALUATION_PG_ENABLED', 'HEP_BUSINESS_CONTROL_PG_ENABLED', 'HEP_MCP_PG_ENABLED'] as const
  const databaseInUse = authorities.some(key => settings[key]?.value === true)
  if (databaseInUse && (typeof connection !== 'string' || !connection)) throw new Error('已启用 PostgreSQL 数据域，迁移需要工作区连接文件')
  const postgres = typeof connection === 'string' && connection
    ? await relocationDatabase(plan, currentRoot, connection, databaseInUse, resume) : undefined
  config.loadEnvironment({ root: prefix, overrides: entries })
  return { file, postgres, update: () => config.setEnvironment({ root: prefix, entries }) }
}

function relocateBindings(envFile: string, original: string, locator: string, oldHome: string, plan: ReturnType<typeof planRelocation>) {
  const { fromDataRoot, dataRoot } = plan
  const home = oldHome === fromDataRoot || oldHome.startsWith(fromDataRoot + sep) ? dataRoot + oldHome.slice(fromDataRoot.length) : oldHome
  let updated = original.replace(dataRootLine, `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-${quote(dataRoot)}}`)
  if (home !== oldHome) updated = updated.replace(managerHomeLine, `export HARNESS_MANAGER_DSH_HOME=${quote(home)}`)
  writeFileSync(envFile, updated)
  mkdirSync(dirname(locator), { recursive: true })
  const previous = existsSync(locator) ? json(locator) : {}
  save(locator, { ...previous, assetRoot: dataRoot, ...(previous.managerDshHome === oldHome ? { managerDshHome: home } : {}) })
}

async function inspectRelocation(options: RelocateOptions) {
  if (process.platform !== 'linux') throw new Error('数据根在线迁移当前支持 Linux')
  const plan = planRelocation(options)
  const { prefix, fromDataRoot, dataRoot, mode } = plan
  if (existsSync(workspaceLocalPath(prefix, 'applied-platform.json'))) {
    throw new Error('规范平台安装的数据目录随整包管理；旧安装请使用整包 --update --from-prefix --from-data-root 迁移')
  }
  const envFile = join(prefix, 'bin/hep-env.sh'), locator = workspaceLocator()
  const originalEnv = readFileSync(envFile, 'utf8')
  if (!dataRootLine.test(originalEnv)) throw new Error('安装器环境文件缺少数据根设置；未修改')
  if (mode !== 'existing' && !originalEnv.includes(`HARNESS_ASSET_ROOT:-${quote(fromDataRoot)}`)) throw new Error('原数据根与安装器启动定位不一致；未修改')
  const configuration = await relocationConfiguration(plan, options.resume)
  const lifecycle = await import(pathToFileURL(platformLifecycleEntry(prefix)).href) as typeof import('./platform-lifecycle.mts')
  const autostart = lifecycle.autostartRelocation?.(prefix, fromDataRoot, dataRoot)
  const state = lifecycle.managedState(mode === 'existing' ? dataRoot : fromDataRoot, prefix)
  if (state && !lifecycle.ownsPort(state.pid, state.host, state.port)) throw new Error('平台进程尚未就绪；未执行迁移')
  const sessions = state ? await sessionSnapshot(state.url, fromDataRoot) : []
  const fstab = mode === 'bind' ? fstabForBind(readFileSync('/etc/fstab', 'utf8'), fromDataRoot, dataRoot) : undefined
  const report = { ...plan, status: 'planned', sessionsPreserved: sessions.length, sessionIds: sessions,
    platform: state ? { host: state.host, port: state.port, url: state.url, publicUrl: state.publicUrl ?? state.url } : undefined,
    restarted: false, backup: undefined as string | undefined }
  return { plan, envFile, locator, originalEnv, configuration, lifecycle, autostart, state, sessions, fstab, report }
}

type InspectedRelocation = Awaited<ReturnType<typeof inspectRelocation>>

async function resumeRelocation(current: InspectedRelocation, options: RelocateOptions) {
  const { plan, locator, originalEnv, configuration, lifecycle, autostart, state, report } = current
  const { prefix, fromDataRoot, dataRoot } = plan
  if (json(locator).assetRoot !== dataRoot || !originalEnv.includes(`HARNESS_ASSET_ROOT:-${quote(dataRoot)}`)) throw new Error('目标已挂载但启动定位未匹配；请根据上次迁移回执恢复后重试')
  if (!options.resume) return { ...report, status: 'unchanged' }
  const directory = workspaceLocalPath(prefix, 'deploy-relocations')
  const backup = readdirSync(directory).sort().reverse().map(name => join(directory, name))
    .filter(path => existsSync(join(path, 'receipt.json')))
    .find(path => {
      const receipt = json(join(path, 'receipt.json'))
      return receipt.fromDataRoot === fromDataRoot && receipt.dataRoot === dataRoot && receipt.workspaceId === plan.workspaceId
        && ['recovery-required', 'relocated'].includes(receipt.status)
    })
  if (!backup) throw new Error('没有匹配的迁移恢复回执；未启动平台')
  const receipt = json(join(backup, 'receipt.json'))
  if (options.dryRun) return { ...receipt, status: 'resume-planned' }
  await configuration?.postgres?.bind(fromDataRoot, dataRoot)
  await configuration?.postgres?.project(dataRoot)
  autostart?.update()
  if (!state) {
    if (!receipt.platform) throw new Error('恢复回执缺少原平台地址；未使用默认地址启动')
    platformCommand(prefix, dataRoot, ['start', ...platformAddressArgs(receipt.platform)], join(backup, 'lifecycle.log'))
  }
  const next = lifecycle.managedState(dataRoot, prefix)
  if (!next || !lifecycle.ownsPort(next.pid, next.host, next.port)) throw new Error('恢复后平台进程归属核对失败')
  const ids = await sessionSnapshot(next.url, dataRoot, receipt.sessionIds)
  if (ids.length < receipt.sessionsPreserved) throw new Error('恢复后管理会话数量减少')
  verifyWorkspace(dataRoot)
  const resumed = { ...receipt, status: 'relocated', restarted: true, resumed: true }
  save(join(backup, 'receipt.json'), resumed)
  return resumed
}

export async function relocate(options: RelocateOptions) {
  const current = await inspectRelocation(options)
  const { plan: { mode, fromDataRoot }, report } = current
  if (mode === 'existing') return resumeRelocation(current, options)
  if (options.resume) throw new Error('--resume 仅用于目标已就位且定位配置匹配的中断迁移')
  if (options.dryRun) return report
  if (mode === 'bind' && process.getuid?.() !== 0) throw new Error('跨文件系统迁移需要 root 执行 bind 挂载')
  if (mode === 'bind') {
    const fsType = execFileSync('findmnt', ['-n', '-o', 'FSTYPE', '-T', fromDataRoot], { encoding: 'utf8' }).trim()
    if (['tmpfs', 'ramfs'].includes(fsType)) throw new Error('原数据位于内存文件系统，不能持久绑定；请先通过部署工具迁移到磁盘')
  }
  return executeRelocation(current)
}

function backupRelocation({ plan, envFile, locator, configuration, autostart, fstab, report }: InspectedRelocation) {
  const { prefix, fromDataRoot } = plan
  const backup = workspaceLocalPath(prefix, 'deploy-relocations', new Date().toISOString().replaceAll(':', '-') + '-' + process.pid)
  mkdirSync(backup, { recursive: true, mode: 0o700 })
  chmodSync(backup, 0o700)
  report.backup = backup
  const home = managerHome(fromDataRoot)
  const profile = join(home, 'profiles/harness-platform')
  const files = [envFile, locator, ...(configuration ? [configuration.file] : []), ...(autostart ? [autostart.path] : []), join(fromDataRoot, 'workspace.json'),
    join(home, 'storages/workspace.json'),
    ...['package.json', 'harness-platform.patch.yml', 'harness-platform.sources.json', 'cordis.patch.yml'].map(name => join(profile, name)),
    ...(fstab === undefined ? [] : ['/etc/fstab'])]
  const saved = files.map((file, index) => {
    const content = existsSync(file) ? readFileSync(file) : undefined
    const permissions = content === undefined ? undefined : statSync(file).mode & 0o777
    if (content !== undefined) writeFileSync(join(backup, String(index)), content, { mode: 0o600 })
    return { file, content, permissions }
  })
  save(join(backup, 'files.json'), saved.map(({ file, permissions }, index) => ({ file, permissions, snapshot: String(index) })))
  save(join(backup, 'receipt.json'), report)
  const log = join(backup, 'lifecycle.log')
  writeFileSync(log, '', { mode: 0o600 })
  return { backup, home, saved, log, command: (args: string[], root: string) => platformCommand(prefix, root, args, log) }
}

type RelocationProgress = {
  targetExisted: boolean; relocated: boolean; stopped: boolean; startAttempted: boolean; serviceUpdated: boolean
  database?: Awaited<ReturnType<typeof relocationDatabase>>
}

function moveRelocationDirectory({ plan, fstab }: InspectedRelocation, progress: RelocationProgress) {
  const { mode, fromDataRoot, dataRoot } = plan
  if (mode !== 'bind') {
    if (progress.targetExisted) rmSync(dataRoot, { recursive: true })
    renameSync(fromDataRoot, dataRoot)
    progress.relocated = true
    symlinkSync(dataRoot, fromDataRoot, 'dir')
    return
  }
  execFileSync('mount', ['--bind', fromDataRoot, dataRoot], { stdio: 'pipe' })
  progress.relocated = true
  if (!sameDirectory(fromDataRoot, dataRoot) || realpathSync(dataRoot) !== dataRoot) throw new Error('挂载后目录身份核对失败')
  writeFileSync('/etc/fstab', fstab!, { mode: 0o644 })
  reloadRelocationMounts(fstab)
}

function reloadRelocationMounts(fstab: string | undefined) {
  if (fstab !== undefined && existsSync('/run/systemd/system')) execFileSync('systemctl', ['daemon-reload'], { stdio: 'pipe' })
}

function restoreRelocationDirectory({ mode, fromDataRoot, dataRoot }: InspectedRelocation['plan']) {
  if (mode === 'bind') {
    execFileSync('umount', [dataRoot], { stdio: 'pipe' })
  } else {
    if (existsSync(fromDataRoot) && lstatSync(fromDataRoot).isSymbolicLink()) rmSync(fromDataRoot)
    renameSync(dataRoot, fromDataRoot)
  }
}

async function rollbackRelocation({ plan, autostart, fstab, state, report }: InspectedRelocation,
  snapshot: ReturnType<typeof backupRelocation>, progress: RelocationProgress) {
  const { fromDataRoot, dataRoot } = plan
  const { backup, saved, command } = snapshot
  if (progress.startAttempted) command(['stop'], dataRoot)
  await progress.database?.bind(dataRoot, fromDataRoot)
  if (progress.relocated) restoreRelocationDirectory(plan)
  for (const { file, content, permissions } of saved) {
    if (content === undefined) rmSync(file, { force: true })
    else { writeFileSync(file, content); chmodSync(file, permissions!) }
  }
  if (progress.serviceUpdated) autostart?.reload()
  await progress.database?.project(fromDataRoot)
  reloadRelocationMounts(fstab)
  if (existsSync(dataRoot) && !progress.targetExisted && readdirSync(dataRoot).length === 0) rmSync(dataRoot, { recursive: true })
  if (progress.targetExisted && !existsSync(dataRoot)) mkdirSync(dataRoot)
  if (state && progress.stopped) command(['start', ...platformAddressArgs(state)], fromDataRoot)
  save(join(backup, 'receipt.json'), { ...report, status: 'rolled-back' })
}

async function handleRelocationFailure(error: unknown, current: InspectedRelocation,
  snapshot: ReturnType<typeof backupRelocation>, progress: RelocationProgress): Promise<never> {
  const { backup, log } = snapshot
  writeFileSync(log, `\n${error instanceof Error ? error.stack : String(error)}\n`, { mode: 0o600, flag: 'a' })
  if (progress.startAttempted && error instanceof Error && (['TimeoutError', 'AbortError'].includes(error.name) || error.message === 'fetch failed')) {
    save(join(backup, 'receipt.json'), { ...current.report, status: 'recovery-required' })
    throw new Error(`迁移后在线核对暂未完成，保留已就位的数据与平台；请查看 ${log} 并使用 --resume 重试核对`)
  }
  console.error('dsh-deploy relocate: 失败，恢复原定位与配置')
  try {
    await rollbackRelocation(current, snapshot, progress)
  } catch (recoveryError) {
    writeFileSync(log, `\n恢复失败：${recoveryError instanceof Error ? recoveryError.stack : String(recoveryError)}\n`, { mode: 0o600, flag: 'a' })
    save(join(backup, 'receipt.json'), { ...current.report, status: 'recovery-required' })
    throw new Error(`迁移失败且自动恢复未完成；原数据未删除，请查看 ${backup}/receipt.json 和 lifecycle.log`)
  }
  throw new Error(`迁移失败，已恢复原定位；请查看 ${log}：${error instanceof Error ? error.message : '未知错误'}`)
}

async function executeRelocation(current: InspectedRelocation) {
  const { plan, envFile, locator, originalEnv, configuration, lifecycle, autostart, state, sessions, fstab, report } = current
  const { prefix, fromDataRoot, dataRoot, mode } = plan
  const postgres = configuration?.postgres
  const snapshot = backupRelocation(current)
  const { backup, home, command } = snapshot
  const progress: RelocationProgress = { targetExisted: existsSync(dataRoot), relocated: false, stopped: false, startAttempted: false, serviceUpdated: false }
  try {
    if (fstab !== undefined) {
      mkdirSync(dataRoot, { recursive: true })
      const candidate = join(backup, 'fstab.next')
      writeFileSync(candidate, fstab, { mode: 0o600 })
      execFileSync('findmnt', ['--verify', '--tab-file', candidate], { stdio: 'pipe' })
    }
    if (state) { progress.stopped = true; command(['stop'], fromDataRoot) }
    console.error(`dsh-deploy relocate: ${mode} ${fromDataRoot} -> ${dataRoot}`)
    moveRelocationDirectory(current, progress)
    const workspace = json(join(dataRoot, 'workspace.json'))
    workspace.legacyRoots = [...new Set([...workspace.legacyRoots, fromDataRoot])].filter(root => root !== dataRoot)
    save(join(dataRoot, 'workspace.json'), workspace)
    configuration?.update()
    relocateBindings(envFile, originalEnv, locator, home, plan)
    if (postgres) {
      progress.database = postgres
      await postgres.bind(fromDataRoot, dataRoot)
      await postgres.project(dataRoot)
    }
    if (autostart) { progress.serviceUpdated = true; autostart.update() }
    command(['prepare', '--offline', '--use-prebuilt'], dataRoot)
    if (state) {
      progress.startAttempted = true
      command(['start', ...platformAddressArgs(state)], dataRoot)
      report.restarted = true
      const next = lifecycle.managedState(dataRoot, prefix)
      if (!next || !lifecycle.ownsPort(next.pid, next.host, next.port)) throw new Error('迁移后平台进程归属核对失败')
      await sessionSnapshot(next.url, dataRoot, sessions)
      verifyWorkspace(dataRoot)
    }
    report.status = 'relocated'
    save(join(backup, 'receipt.json'), report)
    return report
  } catch (error) {
    return handleRelocationFailure(error, current, snapshot, progress)
  }
}

/** 远端执行的仍是本工具源码；只上传工具本身，不复制业务或程序仓库。 */
export function relocationSource(): string {
  return readFileSync(fileURLToPath(import.meta.url), 'utf8')
    .replace("import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'", () => `const managerHome = (${managerHome.toString()})`)
    .replace("import { directoryMountSource, sameDirectoryMount, userHome, workspaceLocator, workspaceLocalPath, workspaceLocalRelativePath } from '../../host/hep-context/contracts/paths.ts'",
      () => ["import { closeSync, constants, openSync } from 'node:fs'", "import { homedir } from 'node:os'", directoryMountSource(),
        ...[userHome, workspaceLocator, workspaceLocalRelativePath, workspaceLocalPath].map(helper => helper.toString())].join('\n'))
    .replace("import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'", platformAddressArgs.toString())
    .replace("import { loadPostgresProjections } from './postgres-projection-entry.mts'", loadPostgresProjections.toString())
    .replace("import { deployToolDirectory, platformLifecycleEntry } from './bundle-layout.mts'",
      () => `const deployToolDirectory = ${JSON.stringify(deployToolDirectory)}\n${platformLifecycleEntry.toString()}`)
}

export function relocateRemote(target: string, options: RelocateOptions): number {
  if (!/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*$/.test(target)) throw new Error('--ssh 需要 user@host，不接受 shell 参数')
  const source = relocationSource()
  const node = join(options.prefix, '.hep/toolchain/installed/node/bin/node')
  const script = source + '\ntry { console.log(JSON.stringify(await relocate(JSON.parse(process.argv[2])), null, 2)) } catch (error) { console.error(error.message); process.exitCode = 1 }\n'
  return spawnSync('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target,
    `${quote(node)} --input-type=module-typescript - ${quote(JSON.stringify(options))}`], { input: script, stdio: ['pipe', 'inherit', 'inherit'] }).status ?? 1
}
