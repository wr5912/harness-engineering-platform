import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { managedState, ownsPort, platformNodeOptions, processBirth, restoreManagedProcess, serviceOwner } from '../lifecycle.mts'
import { workspaceIdentity, instanceContainerName, workspaceLocalPath, workspaceOwnsCwd, workspaceOwnsInstance, mcpLocalPath } from '../plugin/src/workspace.ts'
import { managerHome } from '../manager-home.mts'
import { createWorkspaceOperation, platformUpdateRecordDirectory, workspaceScratchDirectory } from '../workspace-scratch.mts'
import { platformAddressArgs } from '../plugin/src/business-control/runtime-address.ts'
import { redactText } from '../plugin/src/redact.ts'
import { readInstanceRegistration } from '../store/registration.mts'
import { resolveWorkspaceExtensionEntry } from '../extensions/entries.mts'
import { extensionReadyTimeout, installWorkspaceExtension, planWorkspaceExtension, stageWorkspaceExtension, verifyExtensionOnDisk, verifyExtensionRollback, type ExtensionArtifact, type ExtensionPlan } from './workspace-extension-artifact.mts'
import { businessRuntimeSha, planBusinessRuntimeProjection } from './business-runtime-projection.mts'

export type UpdateOptions = {
  programRoot: string; dataRoot: string; dryRun?: boolean; interruptSessions?: boolean; clientOnly?: boolean; interruptSessionId?: string; managementOnly?: boolean
  preparedArtifact?: { scope: 'client' | 'mcp-manager' | 'business-runtime'; path: string; baseSha256: string } | ExtensionArtifact
}
type ServiceState = NonNullable<ReturnType<typeof managedState>>
export type BusyItem = { kind: string; id: string; state: string }
export type UpdateInspection = {
  state: ServiceState; workspaceId: string; environment: NodeJS.ProcessEnv; busy: BusyItem[]
  command?: string[]
  pendingActivation?: boolean
  loadedExtension?: { id: string; sourceDigest: string }
  overlay?: { path: string; text: string }; userPatch?: { path: string; text: string }; extensions?: Array<{ entry: string; output: string }>
}
export type UpdateEntry = { source: string; target: string }
export interface UpdateServices {
  inspect(options: UpdateOptions): Promise<UpdateInspection>
  build(options: UpdateOptions, stage: string, inspection: UpdateInspection, record: string): Promise<UpdateEntry[]>
  prepareMcpManagerReload?(options: UpdateOptions, inspection: UpdateInspection): Promise<() => Promise<void>>
  lifecycle(action: 'stop' | 'start' | 'restore', options: UpdateOptions, inspection: UpdateInspection): Promise<void>
  verify(options: UpdateOptions): Promise<UpdateInspection>
}
export type UpdateReport = {
  status: 'planned' | 'busy' | 'unchanged' | 'applied' | 'failed'; programRoot: string; dataRoot: string; workspaceId: string
  pid: number; activation: 'none' | 'native-hmr' | 'next-sdk-operation' | 'next-instance-reload' | 'managed-restart'; busy: BusyItem[]
  artifact?: { target: string; baseSha256: string; candidateSha256: string; appliedSha256?: string }
  activityChecked?: false
  extensionArtifact?: ExtensionPlan['identity'] & { loadedDigest?: string; readyTimeoutMs: number }
  changed: string[]; stage?: string; scratch?: string; receipt?: string; error?: string; recovery?: 'verified' | 'unknown'
  cleanupWarnings?: { directory: string; reason: string }[]
}
type UpdateBackup = { target: string; path: string; mode: number; existed: boolean; workspaceRoot: string }
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const sha = (path: string) => existsSync(path) ? hash(readFileSync(path)) : null
const scopedFiles = { client: 'client.js', 'mcp-manager': 'platform-mcp-manager.js', 'business-runtime': 'business-runtime.js' } as const
function scopedTarget(options: UpdateOptions) {
  const scope = options.clientOnly ? 'client' : options.preparedArtifact?.scope
  return scope && scope !== 'extension' ? join(options.programRoot, 'platform/plugin/lib', scopedFiles[scope]) : undefined
}
function atomic(workspaceRoot: string, path: string, value: string | Uint8Array, mode: number, beforeRename?: () => void) {
  const parent = dirname(path)
  mkdirSync(parent, { recursive: true })
  const staging = createWorkspaceOperation(workspaceRoot, 'write', parent)
  const temporary = join(staging, 'content')
  try {
    writeFileSync(temporary, value, { flag: 'wx', mode })
    chmodSync(temporary, mode)
    beforeRename?.()
    renameSync(temporary, path)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

function removeStageEntry(path: string): string | undefined {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return
    if (entry.isDirectory() || entry.isFile()) rmSync(path, { recursive: entry.isDirectory(), force: true })
    else return '路径已不是普通目录或文件，原样保留'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? '清理暂存内容失败'
  }
}

function cleanupUpdateStage(stage: string): NonNullable<UpdateReport['cleanupWarnings']> {
  try {
    if (!lstatSync(stage).isDirectory() || realpathSync(stage) !== stage) {
      return [{ directory: stage, reason: '暂存路径已变更，原样保留' }]
    }
    const warnings = readdirSync(stage).flatMap(directory => {
      const reason = removeStageEntry(join(stage, directory))
      return reason ? [{ directory, reason }] : []
    })
    if (!warnings.length) rmdirSync(stage)
    return warnings
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code
    return reason === 'ENOENT' ? [] : [{ directory: stage, reason: reason ?? '清理暂存目录失败' }]
  }
}

function finishUpdate(stage: string | undefined, lock: string, report: UpdateReport) {
  try {
    if (!report.stage) return
    if (stage) report.scratch = stage
    if (stage && (report.status === 'applied' || report.status === 'unchanged' || report.recovery === 'verified')) {
      const warnings = cleanupUpdateStage(stage)
      if (warnings.length) report.cleanupWarnings = warnings
      else delete report.scratch
    }
    report.receipt = join(report.stage, 'receipt.json')
    writeFileSync(report.receipt, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  } finally { rmSync(lock, { recursive: true, force: true }) }
}

function files(path: string): string[] {
  if (!existsSync(path)) return []
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) throw new Error(`更新来源不能是符号链接：${path}`)
  return stat.isDirectory() ? readdirSync(path).sort().filter(name => !['node_modules', '.git', '__pycache__'].includes(name)).flatMap(name => files(join(path, name))) : stat.isFile() ? [path] : []
}
function sourceSnapshot(options: UpdateOptions) {
  if (options.preparedArtifact?.scope === 'extension') {
    return hash(JSON.stringify(['plugin.js', 'package.json'].map(name => sha(join(options.preparedArtifact!.path, name)))))
  }
  if (options.preparedArtifact) return sha(options.preparedArtifact.path)
  const roots = ['platform/plugin/src', 'platform/plugin/assets', 'platform/plugin/business', 'platform/mcp/lfx', 'platform/extensions', 'plugins/mcp-manager', 'runtime/adapters/dsh-web/src', 'platform/profile']
  const selected = roots.flatMap(path => files(join(options.programRoot, path)))
  selected.push(join(options.programRoot, 'runtime/adapters/dsh-container/dsh-browser-inspect.mjs'), join(options.programRoot, 'platform/plugin/build-runtime.mts'))
  for (const folder of ['platform/plugin', 'runtime/adapters/dsh-web']) for (const name of ['package.json', 'pnpm-lock.yaml', 'build.mjs']) selected.push(join(options.programRoot, folder, name))
  for (const name of ['platform/dsh-platform-internal.py', 'platform/dsh-platform', 'platform/lifecycle.mts', 'platform/deploy/update.mts']) selected.push(join(options.programRoot, name))
  if (!options.clientOnly) selected.push(join(options.programRoot, 'platform/plugin/cordis.patch.yml'))
  if (options.managementOnly) {
    for (const directory of ['platform/store', 'platform/env']) selected.push(...files(join(options.programRoot, directory)))
  }
  for (const name of ['workspace.json']) if (existsSync(join(options.dataRoot, name))) selected.push(join(options.dataRoot, name))
  for (const extension of options.clientOnly || options.managementOnly ? [] : json(join(options.dataRoot, 'workspace.json')).extensions ?? []) {
    const directory = resolve(options.dataRoot, extension.path)
    if (!directory.startsWith(options.dataRoot + '/') || !(extension.path === 'mcp' || extension.path.startsWith('extensions/'))) throw new Error('扩展路径不属于当前数据根')
    const entry = resolveWorkspaceExtensionEntry(options.programRoot, options.dataRoot, extension)
    const sourceRoot = extension.entry === undefined ? options.programRoot : directory
    if (!entry.startsWith(sourceRoot + '/') || realpathSync(entry) !== entry) throw new Error('扩展入口不属于声明的源码目录')
    selected.push(...files(dirname(entry)))
    for (const name of ['manager.json', 'compositions.json']) if (existsSync(join(directory, name))) selected.push(join(directory, name))
    if (extension.path === 'mcp') for (const entry of readdirSync(join(directory, 'compositions'))) {
      selected.push(...files(join(directory, 'compositions', entry, 'src')))
      const flow = join(directory, 'compositions', entry, 'flow.json'); if (existsSync(flow)) selected.push(flow)
    }
  }
  return hash([...new Set(selected)].sort().map(path => `${path}\0${sha(path)}`).join('\n'))
}
function liveSnapshot(options: UpdateOptions, businessPaths?: string[]) {
  if (businessPaths) return Object.fromEntries(businessPaths.map(path => [path, businessRuntimeSha(path)]))
  if (options.clientOnly) {
    const path = join(options.programRoot, 'platform/plugin/lib/client.js')
    return Object.fromEntries(files(path).map(file => [file, sha(file)]))
  }
  const overlay = join(managerHome(options.dataRoot), 'profiles/harness-platform/harness-platform.patch.yml')
  const activeExtensions = existsSync(overlay) ? readFileSync(overlay, 'utf8').split('\n').flatMap(line => {
    const value = line.match(/^\s+name: (.+)$/)?.[1]
    if (!value?.includes('/.hep/state/build-cache/')) return []
    const path = JSON.parse(value)
    if (typeof path !== 'string' || ![workspaceLocalPath(options.dataRoot, 'build-cache'), join(options.dataRoot, '.hep/state/mcp/build-cache')].some(root => path.startsWith(root + '/'))) throw new Error('已加载扩展缓存不属于当前数据根')
    return files(dirname(path))
  }) : []
  return Object.fromEntries([
    ...files(join(options.programRoot, 'platform/plugin/lib')),
    ...files(join(options.programRoot, 'runtime/adapters/dsh-web/lib')),
    ...[join(options.programRoot, 'runtime/adapters/dsh-container/dsh-browser-inspect.mjs')].filter(existsSync),
    ...['runtime.js', 'mcp-manager.js'].map(name => join(options.programRoot, 'platform/plugin/business', name)).filter(existsSync),
    ...files(join(managerHome(options.dataRoot), 'profiles/harness-platform')).filter(path => !path.includes('/node_modules/') && !path.endsWith('/node_modules')),
    ...activeExtensions,
  ].map(path => [path, sha(path)]))
}
function extensionSnapshot(inspection: UpdateInspection) {
  return Object.fromEntries((inspection.extensions ?? []).flatMap(extension => files(extension.output)).map(path => [path, sha(path)]))
}
function sameSnapshot(before: Record<string, string | null>, after: Record<string, string | null>) { return JSON.stringify(before) === JSON.stringify(after) }
const processIdentityKeys = new Set(['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME', 'HARNESS_ASSET_ROOT', 'HARNESS_MANAGER_DSH_HOME', 'HARNESS_PROGRAM_ROOT'])
function processEnvironment(pid: number, identityOnly = false): NodeJS.ProcessEnv {
  return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').flatMap(line => {
    const index = line.indexOf('='), key = line.slice(0, index)
    return index > 0 && (!identityOnly || processIdentityKeys.has(key)) ? [[key, line.slice(index + 1)]] : []
  }))
}
function command(program: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; log?: string; timeout?: number }) {
  const result = spawnSync(program, args, { cwd: options.cwd, env: options.env, encoding: 'utf8', timeout: options.timeout ?? 120_000, maxBuffer: 16 * 1024 * 1024 })
  if (options.log) writeFileSync(options.log, (result.stdout ?? '') + (result.stderr ?? ''), { mode: 0o600 })
  if (result.error || result.status !== 0) {
    const detail = redactText((result.stderr || result.error?.message || '').trim()).slice(-4000)
    throw new Error(`更新步骤未完成：${program.split('/').at(-1)}（退出码 ${result.status ?? 'unknown'}）${options.log ? `；详见 ${options.log}` : detail ? `\n${detail}` : ''}`)
  }
  return result.stdout
}
function preparedProfile(options: UpdateOptions, environment: NodeJS.ProcessEnv) {
  for (const directory of ['platform/plugin', 'runtime/adapters/dsh-web']) {
    const root = join(options.programRoot, directory)
    if (sha(join(root, 'pnpm-lock.yaml')) !== sha(join(root, 'node_modules/.pnpm/lock.yaml')) || !sha(join(root, 'pnpm-lock.yaml'))) {
      console.error(`hep-deploy warning: ${directory} 已装依赖与锁文件不符；继续使用当前已安装依赖并记录 warning`)
    }
  }
  if (options.clientOnly || options.managementOnly) return {}
  // 渲染当前配置并使用现场已安装依赖，不调用会修改运行目录的 prepare。
  const script = `import importlib.util,json,sys\nfrom pathlib import Path\nspec=importlib.util.spec_from_file_location('platform_update_source',sys.argv[1])\nm=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\nhome=m.platform_home();m.runtime_dsh(home);r=m.rendered_profile();p=home/'profiles'/m.PROFILE_NAME\nprint(json.dumps({'overlay':r[m.PLATFORM_PATCH],'userPatch':m.without_codex_patch((p/'cordis.patch.yml').read_text()),'extensions':[{'entry':str(m.extension_entry(e)),'output':str(m.extension_output(e,path_only=True))} for e in m.workspace_extensions()]}))\n`
  const value = JSON.parse(command(environment.HEP_PYTHON || environment.HARNESS_PYTHON || '/usr/bin/python3.10', ['-c', script, join(options.programRoot, 'platform/dsh-platform-internal.py')], { cwd: options.programRoot, env: environment }))
  const path = join(managerHome(options.dataRoot), 'profiles/harness-platform/harness-platform.patch.yml')
  // 渲染后的配置与程序制品一起暂存、应用和恢复。
  return { overlay: { path, text: value.overlay as string }, userPatch: { path: join(dirname(path), 'cordis.patch.yml'), text: value.userPatch as string }, extensions: value.extensions as Array<{ entry: string; output: string }> }
}

async function connectUpdateRpc(options: UpdateOptions, state: ServiceState) {
  const url = new URL(state.publicUrl ?? state.url), account = json(workspaceLocalPath(options.dataRoot, 'credentials/admin.json'))
  const request = { redirect: 'error' as const, signal: AbortSignal.timeout(30_000) }
  // 启停通过同步子进程执行，旧连接的关闭事件可能尚未处理；核验不得复用上一进程的连接。
  const headers = { origin: url.origin, connection: 'close' }
  const authenticate = () => fetch(new URL('login', url), { ...request, signal: AbortSignal.timeout(30_000), redirect: 'manual', method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: account.username, password: account.password }) })
  let login = await authenticate()
  // 启动器可先返回 bootstrap；认证路由尚未装载时等待，不把错误凭据当成启动延迟。
  for (let attempt = 0; attempt < 60 && [404, 503].includes(login.status); attempt++) {
    await login.body?.cancel(); await delay(500); login = await authenticate()
  }
  const cookieName = `dsh-auth-${createHash('sha256').update(url.host).digest('base64url')}`
  const cookie = login.headers.getSetCookie().filter(value => value.startsWith(`${cookieName}=`) || value.startsWith('harness_platform_session=') && !/Max-Age=0(?:;|$)/i.test(value)).map(value => value.split(';')[0]).join('; ')
  if (login.status !== 303 || !cookie) throw new Error(`更新前平台认证失败（HTTP ${login.status}），未应用`)
  async function rpc(endpoint: string, payload: object, native = false) {
    const failure = endpoint === 'pluginManager/setPluginEnabled' ? '插件热加载失败' : '更新前只读核对失败'
    const response = await fetch(new URL(`${native ? 'api' : 'harness-platform'}/${endpoint}`, url), { ...request, signal: AbortSignal.timeout(native ? 120_000 : 30_000), method: 'POST', headers: { ...headers, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: `platform-update-${randomUUID()}`, method: endpoint, payload }) })
      .catch(error => { throw new Error(`${failure}：${endpoint}（${error.cause?.code ?? error.name}）`) })
    if (!response.ok) throw new Error(`${failure}：${endpoint} HTTP ${response.status}`)
    const value = await response.json() as any
    if (value?.result?.ok !== true) throw new Error(`${failure}：${endpoint}`)
    return value.result.value
  }
  return rpc
}

async function prepareMcpManagerReload(options: UpdateOptions, inspection: UpdateInspection) {
  const rpc = await connectUpdateRpc(options, inspection.state)
  const rows = await rpc('pluginManager/listPlugins', { args: {} }, true)
  const entry = Array.isArray(rows) && rows.find(row => row.patchId === 'mcp-session-manager' && row.enabled === true && row.fiberPhase === 'active' && !row.readOnlyReason)
  if (!entry || typeof entry.entryId !== 'string' || typeof entry.moduleName !== 'string' || !entry.moduleName.startsWith('file:')
    || realpathSync(fileURLToPath(entry.moduleName)) !== scopedTarget(options)) throw new Error('未找到与更新目标一致的活动 MCP 管理插件')
  return async () => {
    const result = await rpc('pluginManager/setPluginEnabled', { args: { id: entry.entryId, enabled: true } }, true)
    if (result?.application !== 'applied') throw new Error('DSH 未确认 MCP 管理插件热加载')
  }
}

/** 只读取已有会话与操作，不创建管理任务。凭据仅留在本次HTTP连接内。 */
export async function readUpdateActivity(options: UpdateOptions, state: ServiceState, workspaceId: string, connection?: Awaited<ReturnType<typeof connectUpdateRpc>>): Promise<BusyItem[]> {
  const rpc = connection ?? await connectUpdateRpc(options, state)
  const inventory = await rpc('inventory', {})
  if (inventory?.root !== options.dataRoot || inventory.workspace?.id !== workspaceId || inventory.workspace?.root !== options.dataRoot) throw new Error('在线工作区身份不符，未应用')
  // 仅客户端更新保留所有会话；无需扫描不会阻塞这次更新的历史记录。
  const [sessions, evaluations, operations] = await Promise.all([options.clientOnly || options.interruptSessions ? Promise.resolve({ items: [] }) : rpc('session/list', { args: { _request: {} } }, true), rpc('agents/eval/list', {}), rpc('agents/sdk/list', {})])
  const evaluationRuns = Array.isArray(evaluations?.runs) ? [...evaluations.runs, ...(Array.isArray(evaluations.pending) ? evaluations.pending : [])] : evaluations?.jobs
  if (!Array.isArray(sessions?.items) || !Array.isArray(evaluationRuns) || !Array.isArray(operations)
    || evaluations?.pending !== undefined && !Array.isArray(evaluations.pending)
    || evaluations?.errors !== undefined && !Array.isArray(evaluations.errors)) throw new Error('在途状态响应不完整，不能判断为空闲')
  for (const error of evaluations.errors ?? []) {
    // 历史 Run 的证据读取失败与进程在途分开核对，避免阻塞修复读取器本身。
    const id = /^evaluation-jobs\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/.exec(error.path ?? '')?.[1]
    let finished = false
    try {
      const path = join(workspaceLocalPath(options.dataRoot, 'evaluation-jobs'), `${id}.json`)
      const job = json(path)
      const birth = Number.isInteger(job.pid) && job.pid > 1 ? processBirth(job.pid) : undefined
      finished = !!id && error.code === 'run_read_failed' && lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink()
        && job.schema_version === undefined && job.job_id === id && job.workspace_id === workspaceId && workspaceOwnsCwd(options.dataRoot, job.asset_root)
        && ['completed', 'failed', 'cancelled'].includes(job.status) && Number.isInteger(job.pid) && job.pid > 1
        && typeof job.process_start === 'string' && /^\d+$/.test(job.process_start)
        && (!existsSync(`/proc/${job.pid}`) || !!birth && birth !== job.process_start)
    } catch {}
    if (!finished) throw new Error('评测状态存在未核对项，不能判断为空闲')
  }
  const busy: BusyItem[] = options.clientOnly ? [{ kind: 'session', id: '*', state: 'client-update-preserved-not-enumerated' }]
    : options.interruptSessions ? [{ kind: 'session', id: '*', state: 'interruption-authorized-not-enumerated' }] : []
  for (const session of sessions.items) {
    if (typeof session.sessionId !== 'string' || typeof session.running !== 'boolean') throw new Error('会话运行状态缺失，不能判断为空闲')
    if (session.running) busy.push({ kind: 'session', id: session.sessionId, state: 'running' })
    const hint = session.projections?.values?.harnessPlatformAssistant
    // 子会话由 DSH 子代理路由持有，继承的助手投影不是独立管理会话；运行状态仍在上方核对。
    if (hint?.workspace_id === workspaceId && session.origin !== 'subagent') {
      if (Number.isInteger(hint.running_proposals) && hint.running_proposals >= 0 && Number.isInteger(hint.pending_submissions) && hint.pending_submissions >= 0) {
        if (hint.running_proposals || hint.pending_submissions) busy.push({ kind: 'assistant', id: session.sessionId, state: 'pending' })
        continue
      }
      throw new Error(`管理会话 ${session.sessionId} 缺少在途计数，不能判断为空闲；需明确允许中断会话后再更新`)
    }
  }
  for (const run of evaluationRuns) {
    const id = run.run_id ?? run.legacy_id ?? run.job_id
    if (typeof id !== 'string' || !['preparing', 'running', 'cancelling', 'unknown', 'completed', 'failed', 'cancelled'].includes(run.status)) throw new Error('评测运行状态不完整，不能判断为空闲')
    if (['preparing', 'running', 'cancelling', 'unknown'].includes(run.status)) busy.push({ kind: 'evaluation', id, state: run.status })
  }
  for (const operation of operations) {
    if (typeof operation.id !== 'string' || !['starting', 'running', 'stopping', 'completed', 'failed', 'stopped', 'unknown'].includes(operation.status)) throw new Error('SDK任务状态不完整，不能判断为空闲')
    if (['starting', 'running', 'stopping'].includes(operation.status)) busy.push({ kind: 'sdk', id: operation.id, state: operation.status })
    else if (operation.status === 'unknown') {
      if (typeof operation.instance_id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(operation.instance_id)) throw new Error('SDK实例标识无效，未应用')
      let alive = false
      try { alive = !!operation.worker_pid && readFileSync(`/proc/${operation.worker_pid}/cmdline`, 'utf8').split('\0').includes(workspaceLocalPath(options.dataRoot, 'sdk-operations', operation.id)) }
      catch (error) { if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error('未知SDK worker的存活状态无法核对，未应用') }
      const instance = await readInstanceRegistration(options.programRoot, options.dataRoot, operation.instance_id)
      if (instance?.sdk_operation_id === operation.id) {
        if (!workspaceOwnsInstance(options.dataRoot, instance)) throw new Error('未知SDK实例的工作区归属无法核对，未应用')
        const container = instanceContainerName(instance, operation.instance_id)
        const found = spawnSync('docker', ['container', 'inspect', '--format', '{{json .State.Running}}', container], { encoding: 'utf8', timeout: 10_000 })
        const observed = found.stdout?.trim()
        if (found.error || (found.status === 0 ? !/^(true|false)$/.test(observed ?? '') : !/No such (object|container)/i.test(found.stderr))) {
          throw new Error('未知SDK实例的存活状态无法核对，未应用')
        }
        alive ||= found.status === 0 && observed === 'true'
      }
      if (alive) busy.push({ kind: 'sdk', id: operation.id, state: 'unknown-live' })
    }
  }
  const directory = mcpLocalPath(options.dataRoot, 'executions')
  let receipts: string[]
  try { receipts = readdirSync(directory).filter(name => name.endsWith('.json')).sort() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('组合执行回执目录无法读取，不能判断为空闲')
    receipts = []
  }
  for (const name of receipts) {
    let saved: { execution_id?: string; workspace_id?: string }
    try { saved = json(join(directory, name)) }
    catch { throw new Error('组合执行回执无法读取，不能判断为空闲') }
    if (!saved || saved.workspace_id !== workspaceId || typeof saved.execution_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(saved.execution_id) || `${saved.execution_id}.json` !== name) throw new Error('组合执行回执身份不符，不能判断为空闲')
    // 磁盘running可能来自已退出的旧进程，只以当前服务器的只读核对为准。
    const current = await rpc('mcp/compositionExecution', { execution_id: saved.execution_id })
    if (current?.execution_id !== saved.execution_id || current.workspace_id !== workspaceId || !['running', 'responded', 'unknown'].includes(current.state)) throw new Error('组合执行状态不完整，不能判断为空闲')
    if (current.state === 'running') busy.push({ kind: 'composition', id: saved.execution_id, state: 'running' })
  }
  const runs = join(options.dataRoot, '.hep/state/mcp/runs')
  if (existsSync(runs)) for (const name of readdirSync(runs).filter(name => /^run-[0-9a-f-]{36}\.json$/.test(name))) {
    const saved = json(join(runs, name))
    if (saved.engine !== 'workflow' || !['accepted', 'running'].includes(saved.status)) continue
    const current = await rpc('mcp/compositionRun', { run_id: saved.run_id })
    if (!current || current.run_id !== saved.run_id) throw new Error('工作流运行状态无法核对，未应用')
    if (['accepted', 'running'].includes(current.status)) busy.push({ kind: 'workflow', id: saved.run_id, state: current.status })
  }
  return busy
}
async function inspect(options: UpdateOptions): Promise<UpdateInspection> {
  const businessRuntime = options.preparedArtifact?.scope === 'business-runtime'
  const extensionUpdate = options.preparedArtifact?.scope === 'extension' ? options.preparedArtifact : undefined
  const state = managedState(options.dataRoot, options.programRoot)
  if (!state || !state.detached || (businessRuntime && state.phase !== 'running') || !ownsPort(state.pid, state.host, state.port)) throw new Error('更新只支持当前已启动并受管的本机平台')
  const environment = processEnvironment(state.pid, businessRuntime)
  if (environment.HARNESS_PROGRAM_ROOT !== options.programRoot || environment.HARNESS_ASSET_ROOT !== options.dataRoot || environment.DSH_HOME !== managerHome(options.dataRoot, environment) || !environment.HOME || !isAbsolute(environment.HOME)) throw new Error('进程程序根、数据根或HOME身份不符，未应用')
  const workspaceId = workspaceIdentity(options.dataRoot).id
  // 只核对宿主磁盘和受管进程；不登录、不枚举任务、不触发平台或实例装载。
  if (businessRuntime) return { state, workspaceId, environment, busy: [] }
  const prepared = options.preparedArtifact ? {} : preparedProfile(options, environment)
  const command = [readlinkSync(`/proc/${state.pid}/exe`), ...readFileSync(`/proc/${state.pid}/cmdline`, 'utf8').split('\0').filter(Boolean).slice(1)]
  // 原地构建可能先于 update；启动记录之后写入的服务端制品不能视为已装载。
  const started = statSync(workspaceLocalPath(options.dataRoot, 'platform-service/state.json')).mtimeMs
  const pendingActivation = !extensionUpdate && !scopedTarget(options) && (environment.NODE_OPTIONS !== platformNodeOptions(environment.NODE_OPTIONS, state.nodeHeapMb)
    || Object.keys(liveSnapshot(options)).some(path => path.endsWith('.js')
      && !['client.js', 'sdk-worker.js'].includes(path.split('/').at(-1)!) && statSync(path).mtimeMs > started))
  if (extensionUpdate) {
    const rpc = await connectUpdateRpc(options, state)
    const busy = await readUpdateActivity(options, state, workspaceId, rpc)
    const mcp = await rpc('mcp/list', {})
    const loadedExtension = mcp?.implementation?.businessExtension
    if (mcp?.workspace_id !== workspaceId || mcp?.extension?.id !== extensionUpdate.extensionId
      || loadedExtension?.id !== extensionUpdate.extensionId || !/^[a-f0-9]{64}$/.test(loadedExtension.sourceDigest)) throw new Error('在线工作区扩展身份未核验')
    return { state, workspaceId, environment, command, busy, loadedExtension }
  }
  return { state, workspaceId, environment, command, pendingActivation, ...prepared, busy: await readUpdateActivity(options, state, workspaceId) }
}
async function build(options: UpdateOptions, stage: string, inspection: UpdateInspection, record: string): Promise<UpdateEntry[]> {
  const output = join(stage, 'artifacts')
  const stageEnvironment = { ...inspection.environment, TMPDIR: stage, TMP: stage, TEMP: stage }
  const environment = { ...stageEnvironment, HEP_OFFLINE: '1' }
  const selected = scopedTarget(options)
  if (options.preparedArtifact && selected) {
    const source = join(output, basename(selected))
    mkdirSync(output, { recursive: true })
    writeFileSync(source, readFileSync(options.preparedArtifact.path))
    command(process.execPath, ['--check', source], { cwd: options.programRoot, env: environment, log: join(record, 'build.log') })
    return [{ source, target: selected }]
  }
  const requirements = join(options.programRoot, 'platform/mcp/lfx/requirements.txt')
  if (!options.clientOnly && !options.managementOnly && existsSync(requirements)) {
    const directory = workspaceLocalPath(options.programRoot, 'lfx', sha(requirements)!)
    const python = join(directory, 'bin/python'), ready = join(directory, '.ready')
    if (!existsSync(ready)) {
      command('uv', ['venv', '--python', '3.12', directory], { cwd: options.programRoot, env: stageEnvironment, log: join(record, 'lfx-venv.log'), timeout: 300_000 })
      command('uv', ['pip', 'sync', '--python', python, requirements], { cwd: options.programRoot, env: stageEnvironment, log: join(record, 'lfx-dependencies.log'), timeout: 300_000 })
      command(python, ['-c', 'from importlib.metadata import version; assert version("lfx") == "1.13.1"; import hep_lfx'], { cwd: join(options.programRoot, 'platform/mcp/lfx'), env: stageEnvironment, log: join(record, 'lfx-check.log') })
      writeFileSync(ready, sha(requirements)!)
    }
  }
  const buildOptions = ['build.mjs', '--out-dir', output]
  if (options.clientOnly) buildOptions.push('--client-only')
  if (options.managementOnly) buildOptions.push('--management-only')
  command(process.execPath, buildOptions, { cwd: join(options.programRoot, 'platform/plugin'), env: environment, log: join(record, 'build.log'), timeout: 300_000 })
  if (options.clientOnly) {
    const source = join(output, 'client.js')
    if (!existsSync(source)) throw new Error('平台客户端构建产物缺失，未应用')
    return [{ source, target: join(options.programRoot, 'platform/plugin/lib/client.js') }]
  }
  for (const extension of inspection.extensions ?? []) if (!existsSync(join(extension.output, 'plugin.js'))) command(process.execPath, [extension.entry], { cwd: options.programRoot, env: environment, log: join(record, `extension-${hash(extension.entry).slice(0, 10)}.log`) })
  const entries: UpdateEntry[] = []
  for (const file of files(output)) {
    const path = relative(output, file)
    const target = path.startsWith('dsh-web/') ? join(options.programRoot, 'runtime/adapters/dsh-web/lib', path.slice(8))
      : path.startsWith('business/') ? join(options.programRoot, 'platform/plugin/business', path.slice(9)) : join(options.programRoot, 'platform/plugin/lib', path)
    if (path.startsWith('business/')) writeFileSync(file, readFileSync(file, 'utf8').replaceAll("'../", "'../lib/").replaceAll('"../', '"../lib/'))
    if (path === 'composition-source-index.json') {
      const value = json(file)
      value.artifacts = value.artifacts.map((artifact: { path: string; sha256: string }) => {
        const file = basename(artifact.path)
        return { path: 'platform/plugin/lib/' + file, sha256: sha(join(output, file)) }
      })
      writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
    }
    entries.push({ source: file, target })
  }
  if (options.managementOnly) return entries
  const browserDriver = join(options.programRoot, 'runtime/adapters/dsh-container/dsh-browser-inspect.mjs')
  if (existsSync(browserDriver)) {
    const stagedDriver = join(stage, 'dsh-browser-inspect.mjs')
    writeFileSync(stagedDriver, readFileSync(browserDriver))
    entries.push({ source: stagedDriver, target: browserDriver })
  }
  if (inspection.overlay) { const file = join(stage, 'harness-platform.patch.yml'); writeFileSync(file, inspection.overlay.text); entries.push({ source: file, target: inspection.overlay.path }) }
  if (inspection.userPatch) { const file = join(stage, 'cordis.patch.yml'); writeFileSync(file, inspection.userPatch.text, { mode: 0o600 }); entries.push({ source: file, target: inspection.userPatch.path }) }
  const node = inspection.environment.HEP_NODE || inspection.command?.[0] || process.execPath
  const prepare = "import { pathToFileURL } from 'node:url'; const { preparePlatformBusinessBuilds } = await import(pathToFileURL(process.argv[1]).href); await preparePlatformBusinessBuilds(process.argv[2], {}, { offline: true });"
  command(node, ['--input-type=module', '--eval', prepare, join(options.programRoot, 'platform/deploy/business-build.mts'), options.dataRoot],
    { cwd: options.programRoot, env: environment, log: join(record, 'business-build.log'), timeout: 300_000 })
  return entries
}
async function lifecycle(action: 'stop' | 'start' | 'restore', options: UpdateOptions, inspection: UpdateInspection) {
  const extensionUpdate = options.preparedArtifact?.scope === 'extension'
  if (action === 'restore') { await restoreManagedProcess(inspection.state, inspection.command ?? [], inspection.environment, extensionUpdate ? extensionReadyTimeout : undefined); return }
  if (action === 'stop' && !extensionUpdate && serviceOwner(options.dataRoot)) command(join(options.programRoot, 'platform/dsh-platform'), ['autostart', 'enable'], { cwd: options.programRoot, env: inspection.environment })
  const args = action === 'start' ? ['start', ...platformAddressArgs(inspection.state), ...(extensionUpdate ? ['--ready-timeout-ms', String(extensionReadyTimeout)] : [])] : ['stop']
  command(join(options.programRoot, 'platform/dsh-platform'), args, { cwd: options.programRoot, env: inspection.environment, timeout: extensionUpdate && action === 'start' ? 840_000 : 120_000 })
}
const defaults: UpdateServices = { inspect, build, lifecycle, verify: inspect, prepareMcpManagerReload }

function validateManagementArtifacts(programRoot: string, entries: UpdateEntry[]) {
  const lib = join(programRoot, 'platform/plugin/lib')
  const manifest = entries.find(entry => entry.target === join(lib, 'composition-source-index.json'))
  if (!manifest) throw new Error('管理平台更新缺少服务端构建清单')
  const artifacts = json(manifest.source).artifacts as Array<{ path: string; sha256: string }>
  if (!Array.isArray(artifacts)) throw new Error('管理平台服务端构建清单格式无效')
  const byTarget = new Map(entries.map(entry => [entry.target, entry.source]))
  const clientTarget = join(lib, 'client.js')
  const expected = new Set([manifest.target, clientTarget])
  for (const artifact of artifacts) {
    const filename = basename(artifact.path)
    const target = join(lib, filename)
    const source = byTarget.get(target)
    if (!/^[A-Za-z0-9_-]+\.js$/.test(filename) || artifact.path !== relative(programRoot, target)
      || !source || expected.has(target) || !/^[a-f0-9]{64}$/.test(artifact.sha256)
      || sha(source) !== artifact.sha256) throw new Error('管理平台服务端制品与构建清单不符')
    expected.add(target)
  }
  const client = byTarget.get(clientTarget)
  if (!expected.has(join(lib, 'index.js')) || !client || !sha(client)
    || entries.length !== expected.size || entries.some(entry => !expected.has(entry.target))) {
    throw new Error('管理平台更新包含其他目标或缺少平台入口，未应用')
  }
}

/** 本机源码制品更新；历史数据和安装清单始终由原工作区维护。 */
export async function updatePlatform(input: UpdateOptions, services: UpdateServices = defaults): Promise<UpdateReport> {
  const artifact = input.preparedArtifact
  const clientOnly = input.clientOnly || artifact?.scope === 'client'
  const mcpManagerUpdate = artifact?.scope === 'mcp-manager', businessRuntime = artifact?.scope === 'business-runtime'
  const extensionArtifact = artifact?.scope === 'extension' ? artifact : undefined
  if (input.interruptSessionId !== undefined && (!extensionArtifact || !/^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.interruptSessionId))) throw new Error('--interrupt-session-id 仅接受定向扩展更新中明确指定的原生会话 ID')
  if (input.managementOnly && (clientOnly || artifact)) throw new Error('--management-only 须独立于客户端和指定制品更新使用')
  if (mcpManagerUpdate && (clientOnly || input.interruptSessions)) throw new Error('--mcp-manager-artifact 需要独立使用并保留在途会话')
  if (businessRuntime && (clientOnly || input.interruptSessions)) throw new Error('--business-runtime-artifact 不可与 --client-only 或 --interrupt-sessions 一起使用')
  if (extensionArtifact && (clientOnly || input.interruptSessions)) throw new Error('--extension-artifact 不可与 --client-only 或 --interrupt-sessions 一起使用')
  const options = { ...input, clientOnly, programRoot: realpathSync(input.programRoot), dataRoot: realpathSync(input.dataRoot) }
  if ((businessRuntime || extensionArtifact) && existsSync(workspaceLocalPath(options.programRoot, 'installation.json'))) throw new Error(`--${artifact!.scope}-artifact 仅适用于当前本机源码平台`)
  const target = scopedTarget(options)
  const expectedBase = artifact?.baseSha256
  const artifactLabel = mcpManagerUpdate ? ' MCP 管理插件' : businessRuntime ? '业务 Runtime' : '客户端'
  const baseError = `${businessRuntime ? '宿主现有' : '运行中的'}${artifactLabel}摘要与预期不符，未应用`
  let artifactIdentity: UpdateReport['artifact']
  let businessPlan: ReturnType<typeof planBusinessRuntimeProjection> | undefined
  if (artifact && !extensionArtifact) {
    if (!target || !expectedBase || !/^[a-f0-9]{64}$/.test(expectedBase)
      || (businessRuntime && (!lstatSync(target, { throwIfNoEntry: false })?.isFile() || realpathSync(target) !== target))
      || sha(target) !== expectedBase) throw new Error(baseError)
    const path = resolve(artifact.path)
    if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`更新${artifactLabel}需要本机常规文件`)
    if (businessRuntime) {
      const candidateSha256 = sha(path)
      if (!candidateSha256) throw new Error('指定业务 Runtime 制品不可读取')
      artifactIdentity = { target: relative(options.programRoot, target), baseSha256: expectedBase, candidateSha256 }
      businessPlan = planBusinessRuntimeProjection(target, path, expectedBase, candidateSha256)
    }
    options.preparedArtifact = { ...artifact, path }
  }
  const businessPaths = businessPlan && Object.keys(businessPlan.before)
  const matchesBusinessRuntime = (expected: Record<string, string | null>) => sameSnapshot(liveSnapshot(options, businessPaths), expected)
  const matchesBusinessSource = () => {
    const projection = businessPlan?.projection, candidate = options.preparedArtifact!.path
    return existsSync(candidate) && lstatSync(candidate).isFile() && sha(candidate) === artifactIdentity!.candidateSha256
      && (!projection || (dirname(realpathSync(candidate)) === dirname(projection.evidencePath)
        && businessRuntimeSha(projection.evidencePath) === projection.evidenceSha256))
  }
  const observed = await services.inspect(options)
  const extensionPlan = extensionArtifact ? planWorkspaceExtension(options.programRoot, options.dataRoot, observed.environment, extensionArtifact) : undefined
  const checkLoadedExtension = (inspection: UpdateInspection, expected: string) => {
    if (inspection.loadedExtension?.id !== extensionArtifact!.extensionId || inspection.loadedExtension.sourceDigest !== expected) throw new Error('在线装载的工作区扩展与预期摘要不符')
  }
  const isBlocking = (item: BusyItem) => extensionPlan
    ? !(item.kind === 'session' && item.state === 'running' && item.id === options.interruptSessionId)
    : !options.interruptSessions || !['session', 'assistant'].includes(item.kind)
  if (extensionPlan) checkLoadedExtension(observed, extensionPlan.identity.previousDigest)
  const report: UpdateReport = { status: options.dryRun ? 'planned' : 'unchanged', programRoot: options.programRoot, dataRoot: options.dataRoot, workspaceId: observed.workspaceId, pid: observed.state.pid, activation: 'none', busy: observed.busy, changed: [],
    ...(artifactIdentity ? { artifact: artifactIdentity, activityChecked: false } : {}),
    ...(extensionPlan ? { extensionArtifact: { ...extensionPlan.identity, readyTimeoutMs: extensionReadyTimeout } } : {}) }
  if (businessPlan && (!matchesBusinessRuntime(businessPlan.before) || !matchesBusinessSource())) throw new Error('核对进程期间业务 Runtime 制品或依赖投影发生变化，未应用')
  if (options.dryRun) {
    if (businessPlan?.projection) report.changed = Object.keys(businessPlan.before)
      .filter(path => businessPlan.before[path] !== businessPlan.after[path]).map(path => relative(options.programRoot, path))
    if (extensionPlan) report.changed = extensionPlan.updates.filter(item => item.before !== item.next).map(item => relative(options.programRoot, item.path))
    if ((extensionPlan ? observed.busy.some(isBlocking) : observed.busy.length) && (!target || mcpManagerUpdate)) report.status = 'busy'
    return report
  }
  const base = platformUpdateRecordDirectory(options.programRoot), lock = join(base, 'update.lock')
  try { mkdirSync(lock); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, birth: processBirth(process.pid) })) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    let stale = false
    try { const owner = json(join(lock, 'owner.json')); stale = !!owner.birth && processBirth(owner.pid) !== owner.birth } catch { /* 不清理来源未知的锁。 */ }
    if (!stale) throw new Error('另一个平台更新仍在执行，请稍后重试')
    rmSync(lock, { recursive: true }); return updatePlatform(input, services)
  }
  const record = join(base, randomUUID())
  let scratch: string | undefined
  let stopped = false, applied = false
  let reloadMcpManager: (() => Promise<void>) | undefined
  const backups: UpdateBackup[] = []
  const writtenBusinessTargets = new Set<string>()
  const verifyApplication = async () => {
    const verified = await services.verify(options)
    if (verified.workspaceId !== observed.workspaceId) throw new Error('更新后工作区身份不符')
    if (report.activation !== 'managed-restart' && (verified.state.pid !== observed.state.pid || verified.state.birth !== observed.state.birth)) throw new Error('无需启停的更新不应改变平台进程')
    if (verified.state.host !== observed.state.host || verified.state.port !== observed.state.port || verified.state.publicUrl !== observed.state.publicUrl
      || verified.environment.HOME !== observed.environment.HOME || verified.environment.DSH_HOME !== observed.environment.DSH_HOME) throw new Error('更新后监听地址或平台HOME发生变化')
    return verified
  }
  try {
    mkdirSync(record, { mode: 0o700 })
    report.stage = record
    const stage = createWorkspaceOperation(extensionPlan ? options.dataRoot : options.programRoot, 'platform-update')
    scratch = stage
    const source = sourceSnapshot(options), live = liveSnapshot(options, businessPaths)
    const sourcesMatch = () => businessPlan ? matchesBusinessSource() : sourceSnapshot(options) === source
    if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
    if (target && expectedBase && live[target] !== expectedBase) throw new Error(baseError)
    if (businessPlan && (!sameSnapshot(live, businessPlan.before) || !matchesBusinessSource())) throw new Error('指定业务 Runtime 制品或依赖投影在准备期间变化，未应用')
    const entries = extensionPlan ? stageWorkspaceExtension(extensionPlan, stage) : await services.build(options, stage, observed, record)
    if (options.managementOnly) validateManagementArtifacts(options.programRoot, entries)
    if (target && entries.some(entry => entry.target !== target)) throw new Error(`仅${artifactLabel.trim()}更新包含其他目标，未应用`)
    if (artifact && !extensionPlan && (entries.length !== 1 || !existsSync(entries[0].source))) throw new Error('定向更新需要一个有效构建制品，未应用')
    if (businessPlan?.projection) {
      const projection = businessPlan.projection, source = join(stage, basename(projection.path))
      writeFileSync(source, projection.bytes, { flag: 'wx' })
      entries.push({ source, target: projection.path })
    }
    const staged = entries.map(entry => sha(entry.source)), extensions = extensionSnapshot(observed)
    if (artifact && !extensionPlan && staged[0] !== source) throw new Error('指定制品在准备期间变化，未应用')
    if (!sourcesMatch() || !sameSnapshot(liveSnapshot(options, businessPaths), live)) throw new Error('源码、Profile或运行制品在构建期间变化；保留构建结果，未应用')
    const current = await services.inspect(options)
    if (current.state.pid !== observed.state.pid || current.state.birth !== observed.state.birth || current.workspaceId !== observed.workspaceId) throw new Error('受管进程在构建期间变化，未应用')
    report.busy = current.busy
    if (JSON.stringify(current.userPatch) !== JSON.stringify(observed.userPatch) || JSON.stringify(current.overlay) !== JSON.stringify(observed.overlay) || JSON.stringify(current.extensions) !== JSON.stringify(observed.extensions)) throw new Error('生成Profile来源在更新准备期间变化；保留构建结果，未应用')
    if (!sourcesMatch() || !sameSnapshot(liveSnapshot(options, businessPaths), live) || !sameSnapshot(extensionSnapshot(observed), extensions) || entries.some((entry, index) => sha(entry.source) !== staged[index])) throw new Error('应用前来源或制品摘要变化；保留构建结果，未应用')
    const changed = entries.filter(entry => businessPlan ? businessPlan.before[entry.target] !== businessPlan.after[entry.target] : sha(entry.source) !== sha(entry.target))
    report.changed = changed.map(entry => relative(options.programRoot, entry.target))
    if (extensionPlan) checkLoadedExtension(current, extensionPlan.identity.previousDigest)
    const pendingActivation = !extensionPlan && !target && current.pendingActivation
    if (!changed.length && !pendingActivation) return report
    const clientOnly = !pendingActivation && changed.every(entry => entry.target === join(options.programRoot, 'platform/plugin/lib/client.js'))
    const workerOnly = !pendingActivation && changed.every(entry => entry.target === join(options.programRoot, 'platform/plugin/lib/sdk-worker.js'))
    const blocking = current.busy.filter(isBlocking)
    if (!clientOnly && !workerOnly && !businessRuntime && blocking.length) { report.status = 'busy'; return report }
    if (mcpManagerUpdate) {
      if (!services.prepareMcpManagerReload) throw new Error('MCP 管理插件原生热加载不可用')
      reloadMcpManager = await services.prepareMcpManagerReload(options, current)
      if (sourceSnapshot(options) !== source || sha(target!) !== expectedBase || sha(entries[0].source) !== staged[0]) throw new Error('应用前来源或制品摘要变化；保留构建结果，未应用')
    }
    report.activation = businessRuntime ? 'next-instance-reload' : clientOnly || reloadMcpManager ? 'native-hmr' : workerOnly ? 'next-sdk-operation' : 'managed-restart'
    for (const [index, entry] of changed.entries()) {
      const existed = existsSync(entry.target), path = join(record, 'backup', String(index)), mode = existed ? statSync(entry.target).mode & 0o777 : 0o644
      const workspaceRoot = extensionPlan || [observed.overlay?.path, observed.userPatch?.path].includes(entry.target) ? options.dataRoot : options.programRoot
      let parent = dirname(entry.target)
      let directory = lstatSync(parent, { throwIfNoEntry: false })
      while (!directory) {
        parent = dirname(parent)
        directory = lstatSync(parent, { throwIfNoEntry: false })
      }
      if (!directory.isDirectory() || realpathSync(parent) !== parent) throw new Error(`更新目标的父路径须为实体目录：${parent}`)
      if (directory.dev !== statSync(workspaceScratchDirectory(workspaceRoot)).dev) {
        throw new Error(`更新目标与所属工作区 .tmp 必须位于同一文件系统：${entry.target}`)
      }
      if (existed) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, readFileSync(entry.target), { mode: 0o600 }) }
      backups.push({ target: entry.target, path, mode, existed, workspaceRoot })
    }
    if (extensionPlan) {
      installWorkspaceExtension(extensionPlan)
      verifyExtensionOnDisk(extensionPlan, 'before')
      if (extensionPlan.updates.some(item => sha(backups.find(backup => backup.target === item.path)!.path) !== hash(item.before))) throw new Error('扩展装载记录备份摘要不符，未应用')
    }
    if (report.activation === 'managed-restart') { stopped = true; await services.lifecycle('stop', options, observed) }
    if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
    if (businessPlan) {
      const expected = { ...businessPlan.before }
      if (backups.some(backup => sha(backup.path) !== expected[backup.target])) throw new Error('业务 Runtime 备份摘要不符，未应用')
      for (const [index, entry] of changed.entries()) {
        const bytes = readFileSync(entry.source), candidate = businessPlan.after[entry.target]!
        if (hash(bytes) !== candidate) throw new Error('写入前业务 Runtime 暂存制品摘要变化，未应用')
        atomic(backups[index].workspaceRoot, entry.target, bytes, backups[index].mode, () => {
          if (!matchesBusinessSource() || !matchesBusinessRuntime(expected) || (statSync(entry.target).mode & 0o777) !== backups[index].mode) {
            throw new Error('写入前业务 Runtime 来源、现用制品或依赖投影发生变化')
          }
        })
        writtenBusinessTargets.add(entry.target)
        applied = true
        expected[entry.target] = candidate
      }
    } else {
      applied = true
      for (const [index, entry] of changed.entries()) atomic(backups[index].workspaceRoot, entry.target, readFileSync(entry.source), backups[index].mode)
    }
    if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'candidate')
    await reloadMcpManager?.()
    if (stopped) { await services.lifecycle('start', options, observed); stopped = false }
    const verified = await verifyApplication()
    if (extensionPlan) {
      if (verified.state.pid === observed.state.pid && verified.state.birth === observed.state.birth) throw new Error('平台仍在原进程代次，未确认装载新扩展')
      checkLoadedExtension(verified, extensionPlan.identity.candidateDigest)
      verifyExtensionOnDisk(extensionPlan, 'candidate')
      report.extensionArtifact!.loadedDigest = verified.loadedExtension!.sourceDigest
    }
    if (businessPlan && artifactIdentity) {
      if (!matchesBusinessRuntime(businessPlan.after)) throw new Error('业务 Runtime 制品或依赖投影回读摘要不符')
      artifactIdentity.appliedSha256 = artifactIdentity.candidateSha256
    }
    report.pid = verified.state.pid; report.status = 'applied'
    return report
  } catch (error) {
    report.status = 'failed'; report.error = error instanceof Error ? error.message : '更新失败'
    if (applied || stopped) {
      let restored = false
      try {
        if (!applied) {
          try {
            const verified = await verifyApplication()
            if (extensionPlan) {
              checkLoadedExtension(verified, extensionPlan.identity.previousDigest)
              verifyExtensionOnDisk(extensionPlan, 'before')
            }
            restored = true; stopped = false
          } catch { /* 停止已生效时按原参数恢复。 */ }
        }
        if (businessPlan) {
          let rollbackConflict = false
          for (const backup of [...backups].reverse()) {
            if (!writtenBusinessTargets.has(backup.target)) continue
            try {
              // 逐一恢复本次写入的候选，保留锁外的并行替换。
              if (businessRuntimeSha(backup.target) === businessPlan.before[backup.target]) continue
              const bytes = readFileSync(backup.path)
              if (hash(bytes) !== businessPlan.before[backup.target]) throw new Error('业务 Runtime 备份摘要不符')
              atomic(backup.workspaceRoot, backup.target, bytes, backup.mode, () => {
                if (businessRuntimeSha(backup.target) !== businessPlan.after[backup.target]
                  || (statSync(backup.target).mode & 0o777) !== backup.mode) throw new Error('业务 Runtime 制品或依赖投影已被并行替换')
              })
            } catch { rollbackConflict = true }
          }
          if (!rollbackConflict && matchesBusinessRuntime(businessPlan.before)) {
            await verifyApplication()
            restored = matchesBusinessRuntime(businessPlan.before)
          }
        } else if (!restored) {
          if (extensionPlan) verifyExtensionRollback(extensionPlan)
          if (report.activation === 'managed-restart') { stopped = true; await services.lifecycle('stop', options, observed) }
          if (extensionPlan) {
            verifyExtensionRollback(extensionPlan)
            if (extensionPlan.updates.some(item => sha(backups.find(backup => backup.target === item.path)!.path) !== hash(item.before))) throw new Error('扩展装载记录备份摘要不符，未恢复')
          }
          for (const backup of backups) if (backup.existed) atomic(backup.workspaceRoot, backup.target, readFileSync(backup.path), backup.mode); else rmSync(backup.target, { force: true })
          if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
          await reloadMcpManager?.()
          if (stopped) { await services.lifecycle('restore', options, observed); stopped = false }
          const verified = await verifyApplication()
          if (extensionPlan) checkLoadedExtension(verified, extensionPlan.identity.previousDigest)
          restored = true
        }
      } catch { /* 回执明确保留恢复未确认，不覆盖原始失败。 */ }
      report.recovery = restored ? 'verified' : 'unknown'
      throw new Error(`${report.error}；旧制品${restored ? '已恢复并核验' : '恢复未确认，请查看保留目录'}：${record}`)
    }
    throw error
  } finally {
    finishUpdate(scratch, lock, report)
  }
}
