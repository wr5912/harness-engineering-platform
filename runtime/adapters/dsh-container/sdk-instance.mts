/** 为一次 SDK 应用执行生成无业务监听端口的标准容器。 */
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chownSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { runtimeComposeService, sdkComposeArgs, sdkLaunch } from './instance-compose.mts'
import { loadEnvironment } from '../../../platform/env/config.mts'
import { spawnCompose } from './instance-execution.mts'
import { observeSdkContainer, sdkExecutionStatus } from './sdk-instance-state.mts'

const adapter = dirname(fileURLToPath(import.meta.url))
const launch = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const { target, name, project, contract, identity, manifest } = launch
const native = contract.native_home
const containerName = manifest.container_name ?? name
const labels = manifest.workspace_id && project !== `dsh-dev-${name}`
  ? { 'io.hep.workspace': manifest.workspace_id, 'io.hep.instance': name }
  : undefined
const operationId = manifest.sdk_operation_id ?? randomUUID()
let result: any, stopping = false, child: ChildProcess | undefined, generationWritten = false
const programRoot = resolve(adapter, '../../..')
const postgresRegistration = loadEnvironment({ root: programRoot }).HEP_INSTANCE_PG_ENABLED.value === true
const registryCommand = (command: string, value?: unknown, expected?: string) => {
  const args = [join(programRoot, 'platform/store/instance-io-cli.mts'), command, programRoot, manifest.asset_root, name]
  if (expected) args.push(expected)
  return JSON.parse(execFileSync(process.execPath, args, {
    encoding: 'utf8', input: value === undefined ? undefined : JSON.stringify(value), timeout: 40000,
  }))
}
const stopRequested = () => stopping || Boolean(process.env.HARNESS_SDK_STOP_FILE && existsSync(process.env.HARNESS_SDK_STOP_FILE))
const ownsGeneration = () => {
  if (!generationWritten) return false
  try {
    const registered = postgresRegistration ? registryCommand('read') : JSON.parse(readFileSync(join(target, 'instance.json'), 'utf8'))
    return registered?.sdk_operation_id === operationId
  }
  catch { return false }
}
const stop = () => { stopping = true; if (ownsGeneration()) child?.kill('SIGTERM') }
process.once('SIGTERM', stop); process.once('SIGINT', stop)
const cancelBeforeRuntime = () => {
  if (!stopRequested()) return
  const report = { type: 'result', name, profile: 'sdk', status: 'stopped', runtime_started: false,
    sdk_operation_id: operationId, event_count: 0, message: 'SDK 准备已停止，尚未启动 Runtime' }
  if (ownsGeneration()) {
    write(join(target, 'sdk-result.json'), report)
    writeRegistration({ ...instance, status: 'stopped' }, operationId)
  }
  process.stdout.write(JSON.stringify(report) + '\n')
  process.exit(1)
}
cancelBeforeRuntime()
const runtime = join(target, 'sdk-runtime')
const home = launch.homeDirectory ?? join(target, 'dsh-home')
if (launch.reuseHome && (home !== join(target, 'dsh-home') || !existsSync(home) || !lstatSync(home).isDirectory()
  || lstatSync(home).isSymbolicLink() || realpathSync(home) !== resolve(home))) {
  throw new Error('既有 SDK HOME 缺失或与登记路径不一致；拒绝创建空 HOME 替代')
}
const owned = (path: string) => { if (process.getuid?.() === 0) chownSync(path, 1000, 1000) }
const write = (path: string, value: unknown, mode = 0o644) => {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode }); owned(path)
}
const writeRegistration = (value: unknown, expected?: string) => {
  if (postgresRegistration) registryCommand('write', value, expected)
  else write(join(target, 'instance.json'), value)
}
for (const directory of [target, runtime, home, join(home, 'profiles'), join(home, 'profiles/sdk')]) {
  mkdirSync(directory, { recursive: true })
  if (native && realpathSync(directory) !== directory) throw new Error('SDK 运行目录必须是普通目录')
  owned(directory)
}
// Profile 是可复现来源，用户的持久设置不随每次调用覆盖。
const profileManifest = join(home, 'profiles/sdk/package.json')
if (native) {
  const directory = dirname(profileManifest)
  const patch = join(directory, 'cordis.patch.yml')
  try {
    copyFileSync(native.profile_seed, patch, constants.COPYFILE_EXCL)
    owned(patch)
  } catch (error: any) {
    if (error.code !== 'EEXIST') throw error
  }
  const state = lstatSync(patch)
  if (!state.isFile() || state.nlink !== 1) throw new Error('SDK Profile 补丁必须是普通文件')
} else {
  copyFileSync(contract.profile_manifest, profileManifest); owned(profileManifest)
}
const sharedModules = join(runtime, 'node_modules')
mkdirSync(join(sharedModules, '@deepseek-ai'), { recursive: true })
owned(sharedModules); owned(join(sharedModules, '@deepseek-ai'))
const sdkLink = join(sharedModules, '@deepseek-ai/dsh-sdk-client')
if (existsSync(sdkLink)) {
  if (readlinkSync(sdkLink) !== '/opt/dsh/packages/sdk/client') throw new Error('SDK 共享模块投影与标准镜像不一致')
} else {
  try { symlinkSync('/opt/dsh/packages/sdk/client', sdkLink) }
  catch (error: any) { if (error.code !== 'EEXIST' || readlinkSync(sdkLink) !== '/opt/dsh/packages/sdk/client') throw error }
}
write(join(runtime, 'input.json'), launch.input, 0o600)
write(join(runtime, 'preset.patch.json'), [{ insert: [{ id: 'harness-sdk-preset',
  name: 'file:///opt/dsh-adapter/sdk-preset.mts', config: { presetId: contract.preset_id } }] }])
const options = {
  profile: 'sdk', dshBin: '/opt/dsh/apps/cli/lib/bin.js', dshHome: '/var/lib/dsh',
  cwd: contract.workspace_path ?? '/work/harness/workspace',
  patches: ['/opt/dsh-adapter/sdk-profile.patch.yml',
    ...(!native ? [contract.runtime_managed_patch ? '/opt/harness-sdk/managed.patch.yml' : contract.patch] : []),
    '/opt/harness-sdk/model.patch.json', '/opt/harness-sdk/preset.patch.json'],
  ...launch.selection,
  moduleLinksPath: '/opt/node_modules',
}
write(join(runtime, 'options.json'), options)
writeFileSync(join(runtime, 'model.patch.json'), launch.modelPatch, { mode: 0o644 }); owned(join(runtime, 'model.patch.json'))
const mount = (source: string, target: string, read_only = true) => ({ type: 'bind', source: resolve(source), target, read_only, bind: { create_host_path: false } })
const volumes = [mount(adapter, '/opt/dsh-adapter'), mount(runtime, '/opt/harness-sdk'),
  mount(home, '/var/lib/dsh', false),
  mount(launch.modelRuntime, '/opt/harness-model-runtime/model-runtime.mjs'),
  mount(sharedModules, '/opt/node_modules', false),
  mount(contract.candidate_source_root ?? dirname(contract.candidate_root), '/opt/harness-candidate'),
]
if (native) {
  for (const { source, target } of native.mounts) volumes.push(mount(source, target))
  volumes.push(mount(contract.profile_manifest, '/var/lib/dsh/profiles/sdk/package.json'))
  volumes.push(mount(contract.sdk_profile_modules, '/var/lib/dsh/profiles/sdk/node_modules'))
  if (contract.native_task) volumes.push(mount(contract.native_task, '/work/task'))
} else {
  volumes.push(mount(contract.workspace, '/work/harness/workspace'),
    mount(contract.runtime_presets_host ?? contract.presets, '/opt/dsh-presets'),
    mount(contract.managed, '/opt/dsh-managed'))
}
if (contract.harness_runtime) volumes.push(mount(launch.modelBinding, '/opt/harness-model-runtime/model-binding-runtime.mjs'))
if (contract.runtime_managed_patch && !native) volumes.push(mount(contract.runtime_managed_patch, '/opt/harness-sdk/managed.patch.yml'))
if (contract.project_workspace_host) volumes.push(mount(contract.project_workspace_host, '/work/project', false))
for (const dependency of launch.dependencyMounts ?? contract.asset_dependencies?.mounts ?? []) volumes.push(mount(dependency.source, dependency.target))
const environmentNames: string[] = launch.environmentNames
const environmentSecret = 'hep_runtime_environment'
const environmentFile = join(runtime, 'runtime-environment.secret.json')
const runtimeEnvironment = Object.fromEntries(environmentNames.flatMap(name => {
  const value = process.env[name]
  return value === undefined ? [] : [[name, value]]
}))
write(environmentFile, runtimeEnvironment, 0o600)
const service = runtimeComposeService({
  image: identity.image_id, container_name: containerName, labels,
  user: '1000:1000', working_dir: options.cwd, read_only: true,
  ...sdkLaunch('/opt/dsh-adapter', '/opt/harness-sdk/options.json', '/opt/harness-sdk/input.json'),
  environment: { DSH_TELEMETRY_DISABLED: '1', HARNESS_SDK_OPTIONS: '/opt/harness-sdk/options.json', HOME: '/var/lib/dsh', DSH_HOME: '/var/lib/dsh' },
  secrets: [environmentSecret], tmpfs: ['/tmp:rw,exec,nosuid,nodev,size=64m,mode=1777'], volumes,
})
const compose = {
  ...(labels ? { networks: { default: { labels } } } : {}),
  secrets: { [environmentSecret]: { file: environmentFile } },
  services: { dsh: service },
}
write(join(target, 'compose.yaml'), compose)
const instance = { ...manifest, profile: 'sdk', port: null, base_url: null, web_base_path: null,
  sdk_operation_id: operationId,
  status: 'starting', home_directory: home, sdk_options: join(runtime, 'options.json'), sdk_input: join(runtime, 'input.json') }
cancelBeforeRuntime()
writeRegistration(instance)
generationWritten = true
const composeTarget = { directory: target, project, file: join(target, 'compose.yaml') }
cancelBeforeRuntime()
process.stdout.write(JSON.stringify({ type: 'launching', name, sdk_operation_id: operationId }) + '\n')
cancelBeforeRuntime()
child = spawnCompose(composeTarget, sdkComposeArgs(), { cwd: target, stdio: ['ignore', 'pipe', 'pipe'] })
if (stopRequested()) stop()
createInterface({ input: child.stdout! }).on('line', line => {
  try {
    const event = JSON.parse(line)
    if (event.type === 'result' || event.type === 'error') result = event
    else process.stdout.write(JSON.stringify({ ...event, name }) + '\n')
  } catch { process.stderr.write(line + '\n') }
})
child.stderr!.pipe(process.stderr)
let code = 1
try {
  code = await new Promise<number>((done, reject) => { child!.once('error', reject); child!.once('close', value => done(value ?? 1)) })
} catch (error) {
  result = { message: error instanceof Error ? error.message : String(error) }
}
process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop)
const container = await observeSdkContainer(containerName, project, target, ownsGeneration)
const status = sdkExecutionStatus(stopping, code, result, container)
const report = { type: 'result', name, profile: 'sdk', status, port: null, base_url: null,
  sdk_operation_id: operationId, runtime_started: true,
  container_state: container.state, container_stopped: container.stopped,
  session_id: result?.session_id ?? null, final_response: result?.final_response ?? '',
  event_count: result?.event_count ?? (Array.isArray(result?.events) ? result.events.length : 0),
  trace: { kind: 'dsh-session', home_directory: home, session_id: result?.session_id ?? null },
  ...(result?.message ? { message: result.message } : {}) }
if (ownsGeneration()) {
  write(join(target, 'sdk-result.json'), report)
  writeRegistration({ ...instance, status, last_session_id: report.session_id }, operationId)
}
process.stdout.write(JSON.stringify(report) + '\n')
process.exitCode = status === 'completed' ? 0 : 1
