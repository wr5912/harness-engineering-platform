import { spawn } from 'node:child_process'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { readAppliedPlatform, type AppliedPlatformBinding } from '../../host/hep-context/contracts/applied-platform.ts'
import { hasPlatformInstallation } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { bootstrapPreflight } from './bootstrap-preflight.mts'
import { launchManager, ManagerExecutionError, verifyManagerWorkspaceMount } from './manager-workspace-mount.mts'
import { initializeLocalAccount } from './bootstrap/workspace.ts'
import { workspaceExtensionPaths } from './extensions/entries.mts'
import { allocateCommandTemporaryDirectory } from './layout/temporary-gc.mts'
import { migrateNativeProfileReferences } from './native-profile-references.mts'
import { assertDurableRuntimePaths, defaultAssetRoot, isSitePath } from '../../host/hep-context/contracts/paths.ts'
import { requireLayout, requirePlatformLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { applyCodexRetirement, planCodexRetirement } from './profile/codex-retirement.mts'
import { overlayName, readManagementProjection } from './profile/management-projection.mts'
import { linkProfile } from './profile/program-links.mts'
import { composeHostPluginOverlay, readHostPluginProfiles, validateHostPluginComposition } from './profile/published-plugin-profile.mts'
import { authoredManagerRoots, dshExecutable, inspectManagementArtifacts, managerWorkspaceDescriptor,
  profileName, selectedManagerHome, type WorkspaceDescriptor } from './profile/manager-context.mts'
import { runtimeDsh } from './profile/runtime-dsh.mts'
import { checkListenPort, defaultListenIPv4 } from '../../host/hep-context/contracts/listen-address.ts'
import { runtimeEnvironment, type RuntimeRequest } from '../../host/hep-context/contracts/runtime-environment.ts'


export class LauncherExit extends Error {
  readonly exitCode: number

  constructor(exitCode: number, message = '') {
    super(message)
    this.exitCode = exitCode
  }
}

export interface StartOptions {
  host?: string
  port: number
  publicUrl?: string
  applied: boolean
  dryRun: boolean
}

function sitePath(dataRoot: string, binding?: AppliedPlatformBinding) {
  try {
    const site = (binding ?? JSON.parse(readFileSync(join(dataRoot, 'config/sites.json'), 'utf8')))?.platform
    if (isSitePath(site)) return site
  } catch { }
  throw new Error('工作区 config/sites.json 的 platform 基址无效。')
}

function asDshCommand(patches: string[], executable: string, host: string, port: number, publicUrl?: string) {
  const command = [executable, '--profile', profileName, ...patches.flatMap(patch => ['--patch', patch])]
  if (host !== '0.0.0.0') command.push('--host', host)
  command.push('--port', String(port), '--no-open')
  if (publicUrl) command.push('--public-url', publicUrl, '--trusted-host', new URL(publicUrl).host,
    `${host}:${port}`, `127.0.0.1:${port}`, `localhost:${port}`)
  return command
}

function startPlan(request: RuntimeRequest, options: StartOptions, workspace: WorkspaceDescriptor,
  binding: AppliedPlatformBinding | undefined, mark: (phase: string) => void) {
  const { programRoot, dataRoot, home } = request
  requireLayout(requirePlatformLayout(programRoot, dataRoot, home))
  assertDurableRuntimePaths([programRoot, dataRoot], [home, request.managerRoot, request.businessRoot, request.python])
  mark('workspace-mount')
  verifyManagerWorkspaceMount(request.managerRoot)
  mark('platform-artifacts')
  const artifacts = inspectManagementArtifacts(programRoot, { required: true })
  const executable = dshExecutable(process.env)
  assertDurableRuntimePaths([programRoot, dataRoot], [executable])
  mark('dsh-version')
  const packagedVersion = options.applied && options.dryRun ? runtimeDsh(programRoot, executable, 'applied-preflight') : null
  const version = packagedVersion
    ?? runtimeDsh(programRoot, executable, 'probe', runtimeEnvironment({ ...request, applied: false }))
  const profile = join(home, 'profiles', profileName)
  const patch = join(profile, overlayName)
  const host = options.host ?? defaultListenIPv4()
  const base = sitePath(dataRoot, binding)
  const publicUrl = options.publicUrl || (host === '0.0.0.0' ? `http://${defaultListenIPv4()}:${options.port}${base}` : undefined)
  const { extensions, publishedPlugins } = readManagementProjection(profile, programRoot)
  const selections = readHostPluginProfiles(programRoot, dataRoot, publishedPlugins)
  const released = composeHostPluginOverlay(dataRoot, selections)
  const overlays = [patch, ...(host === '0.0.0.0'
    ? [join(programRoot, 'packages/tooling/hep-deploy/platform-support/profile/listen-all.patch.yml')] : [])]
  const plan = {
    repository: programRoot, asset_root: dataRoot, workspace_id: workspace.id, dsh: executable, dsh_version: version,
    home, profile, patch, ...artifacts,
    base_url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${options.port}${base}`,
    public_url: publicUrl ?? `http://${host}:${options.port}${base}`, host, port: options.port,
    command: asDshCommand([...overlays, ...released.map(entry => entry.path)], executable, host, options.port, publicUrl),
  }
  return { plan, extensions, selections, released, overlays }
}

async function initializeWorkspace(programRoot: string, dataRoot: string, host: string, port: number) {
  const bootstrap = join(programRoot, 'apps/cli/manager-initialize.mts')
  const child = spawn(process.execPath, [bootstrap, 'initialize', dataRoot, host, String(port), programRoot, '3'], {
    stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
  })
  let failure: Error | undefined
  const code = new Promise<number>(resolveExit => {
    child.once('error', error => { failure = error; resolveExit(78) })
    child.once('exit', (status, signal) => resolveExit(status ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 78)))
  })
  const receipt = child.stdio[3]
  let result = ''
  if (receipt instanceof Readable) {
    receipt.setEncoding('utf8')
    for await (const chunk of receipt) {
      result += chunk
      const end = result.indexOf('\n')
      if (end >= 0) { result = result.slice(0, end); break }
    }
  }
  const exit = await code
  if (exit !== 0) throw new LauncherExit(exit, failure ? `无法启动浏览器初始化：${failure.message}` : '')
  const selected = JSON.parse(result)?.root
  if (typeof selected !== 'string' || !isAbsolute(selected)) throw new Error('初始化返回的数据根无效。')
  return selected
}

function launchRuntime(request: RuntimeRequest, plan: ReturnType<typeof startPlan>['plan'], workspace: WorkspaceDescriptor,
  records: ReturnType<typeof readManagementProjection>['extensions'], binding?: AppliedPlatformBinding) {
  const { programRoot, dataRoot, managerRoot } = request
  const dshEntry = realpathSync(plan.dsh)
  const native = binding ? { dshEntry, binding: {
    extensions: binding.extensions.map(({ id, name, disabled }) => ({ id, name, disabled })),
    dataExtensionGeneration: binding.dataExtensionGeneration,
  } } : {
    dshEntry,
    outputs: workspaceExtensionPaths(programRoot, dataRoot, workspace.extensions === undefined ? [] : workspace.extensions, { records })
      .map(({ id, output }) => ({ id, output: output! })),
  }
  process.chdir(managerRoot)
  const environment = runtimeEnvironment({ ...request, native })
  try {
    // 原生进程取代启动器，继续使用同一进程租约登记的数据仓暂存。
    const root = requirePlatformLayout(programRoot, dataRoot, request.home)
    const temporary = allocateCommandTemporaryDirectory(root, dataRoot, process.pid)
    Object.assign(environment, { TMPDIR: temporary, TMP: temporary, TEMP: temporary })
  } catch (error) { throw new LauncherExit(126, error instanceof Error ? error.message : String(error)) }
  try { return launchManager(plan.command, environment) }
  catch (error) {
    if (error instanceof ManagerExecutionError) throw new LauncherExit(126, error.message)
    throw error
  }
}

function protectManagerCredentials(home: string) {
  const path = join(home, '.credentials.yaml')
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.()) {
      throw new Error('DSH HOME 的凭据文件必须由当前用户持有，并使用单链接的实体文件')
    }
    if ((info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
}

export async function startManager(programRoot: string, options: StartOptions) {
  const mark = (phase: string) => {
    if (options.applied && !options.dryRun) {
      console.error('平台原生启动阶段：' + JSON.stringify({ phase, processMs: Math.round(performance.now()) }))
    }
  }
  mark('applied-platform')
  let dataRoot = defaultAssetRoot()
  if (hasPlatformInstallation(programRoot)) {
    const { verifyInstalledDatabaseAuthority } = await import('./fresh-database.mts')
    await verifyInstalledDatabaseAuthority(programRoot, dataRoot)
  }
  let home = selectedManagerHome(dataRoot, process.env)
  let binding = readAppliedPlatform(programRoot, dataRoot)
  let initialized = false
  if (!binding && !options.applied && !statSync(join(dataRoot, 'workspace.json'), { throwIfNoEntry: false })?.isFile()) {
    const state = await bootstrapPreflight(dataRoot, options.host ?? '', options.port, options.publicUrl)
    if (state.preview) {
      if (options.dryRun) return state.preview
      options = { ...options, host: state.preview.host }
      dataRoot = await initializeWorkspace(programRoot, dataRoot, state.preview.host, options.port)
      initialized = true
      Object.assign(process.env, { HEP_DATA_ROOT: dataRoot, HARNESS_ASSET_ROOT: dataRoot })
      home = selectedManagerHome(dataRoot, process.env)
      binding = readAppliedPlatform(programRoot, dataRoot)
    }
  }
  const workspace = binding?.workspace ?? managerWorkspaceDescriptor(dataRoot)
  const roots = binding ? { managerRoot: binding.managerWorkspaceRoot, businessRoot: binding.businessRoot } : authoredManagerRoots(dataRoot)
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || ''
  const request = { programRoot, dataRoot, home, python, ...roots, applied: Boolean(binding) }
  let runtime: Promise<NodeJS.ProcessEnv> | undefined
  if (!options.dryRun && (initialized || options.applied)) {
    const [{ nativePlatformRuntimeEnvironment }, tools] = await Promise.all([
      import('./platform-lifecycle.mts'), import('./build/build-env.mts'),
    ])
    runtime = nativePlatformRuntimeEnvironment(programRoot, process.env, false, tools)
  }
  const preflight = Promise.resolve().then(async () => {
    const { plan, extensions, selections, released, overlays } = startPlan(request, options, workspace, binding, mark)
    mark('plugin-composition')
    await validateHostPluginComposition(home, plan.profile, overlays, plan.dsh, selections, released)
    return { plan, extensions }
  })
  const [{ plan, extensions }, prepared] = await Promise.all([preflight, runtime])
  if (options.dryRun) return plan
  if (prepared) Object.assign(process.env, { HEP_PNPM: prepared.HEP_PNPM, PATH: prepared.PATH })
  mark('listen-and-home')
  await checkListenPort(plan.host, plan.port)
  initializeLocalAccount(dataRoot)
  protectManagerCredentials(home)
  applyCodexRetirement(planCodexRetirement(home), dataRoot)
  linkProfile(programRoot, plan.profile, { includeAggregate: false })
  migrateNativeProfileReferences(plan.profile, dataRoot)
  console.log(`平台地址：${plan.public_url}（打开页面登录）`)
  console.log('正在启动平台监听。可用 dsh-platform status 查询状态。')
  mark('exec-native')
  return launchRuntime(request, plan, workspace, extensions, binding)
}
