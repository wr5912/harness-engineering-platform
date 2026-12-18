import { allocateTemporaryDirectory, assertTemporaryFile, ensureDirectory, initStandaloneWorkspace, requireLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { inspectStandaloneWorkspace, migrateStandaloneWorkspace } from '../../../host/hep-context/contracts/standalone-workspace.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chownSync, cpSync, existsSync, fchownSync, lchownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, closeSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs, parseEnv } from 'node:util'
import { DEFAULT_INSTANCE_START } from '../../../host/hep-context/contracts/environment-schema.ts'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { publishStagedFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { profileFileStat, readProfileFile, sameProfileFile } from '../../../host/hep-context/contracts/profile-files.ts'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { configPath, stagedConfigName, validateStandaloneConfig } from './standalone/config.mts'
import { nativeStandaloneProfile, readNativeStandalonePaths, type NativeStandalonePaths } from './standalone/source.mts'
import { parseHarnessRuntime } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import sourceLock from './source.lock.json' with { type: 'json' }
import { installationHome, standaloneInstallRoot } from './install-location.mts'
import { initializeWorkspace } from './instance-workspace.mts'
import { compose, execute, ExecutionError, followCompose, startSdk, startWeb, verifyRuntimeDshVersion, type ComposeTarget } from './instance-execution.mts'
import { taskTemporaryEnvironment } from './instance-compose.mts'
import { parseSdkPromptInput, readSdkInput } from './sdk-input.mts'
import { verifyStandaloneRuntimeAdapter } from './standalone-runtime-adapter.mts'
import { standaloneBootstrap, standaloneCompose, standaloneHostHome, standaloneHostProfile, standaloneHostWorkspace, standaloneUrl, type StandaloneLaunch } from './standalone-compose.mts'
import { standaloneSdkAdapterPath, verifyStandaloneSdkAdapter, type StandaloneSdkAdapterRecord } from './standalone-sdk-adapter.mts'
import { inspectImageArchive, verifyImageInfo } from '../../../tooling/hep-deploy/image.mts'
import { sha256File, type Arch } from '../../../tooling/hep-deploy/manifest.mts'
import { getVerifiedStandaloneSdkRegistration } from './standalone-sdk-registration.mts'
import { allocateCommandScratch, autoClean } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { allocateStandaloneTaskTemporary, trackWebTemporary } from './standalone/temporary.mts'

const deploymentFile = 'config/deployment.env'
const recordFile = 'state/instance.json'
const runtimeArchive = 'images/dsh-runtime.tar'
const composeFile = 'state/compose.yaml'
const actionOptions = {
  install: ['prefix', 'port', 'host', 'harness-root'],
  up: ['replace', 'dry-run', 'port', 'host', 'harness-root'],
  ps: ['all'], url: [], logs: ['tail', 'follow'], stop: [], cleanup: [],
  configure: ['config-file', 'mcp-server', 'mcp-url', 'mcp-token'],
  'sdk-run': ['input-file', 'read-only'], 'sdk-prepare': [], 'sdk-example': [],
} as const
const flags = new Set(['replace', 'dry-run', 'all', 'follow', 'read-only'])
type Action = keyof typeof actionOptions
type Args = Record<string, boolean | string | undefined>
type Launch = StandaloneLaunch & { name: string; seed?: string; arch?: Arch; sdkControlMode?: string; archiveSha256?: string; imageFingerprint?: string }
type WebStartup = 'pending' | 'failed' | 'ready'
type SavedLaunch = Launch & { web_startup?: WebStartup }
type VerifiedSdkAdapter = { record: unknown; directory?: string }
const help = '用法：./dsh-dev install|up|ps|url|logs|stop|cleanup|configure|sdk-prepare|sdk-run|sdk-example [参数]\nSDK：./dsh-dev sdk-run --input-file <JSON> [--read-only]\n独立智能体首次安装到安装账户的 ~/standalone/<agent_id>'

function readDeployment(root: string) {
  return parseEnv(readFileSync(join(root, deploymentFile), 'utf8'))
}

function integer(value: string | undefined, defaultValue: number, name: string, min: number, max: number) {
  if (value === undefined || value === '') return defaultValue
  const number = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) throw new Error(name + ' 无效：' + value)
  return number
}

function option(args: Args, name: string) {
  const value = args[name]
  return typeof value === 'string' ? value : undefined
}

function runtimeUser(config: Record<string, string>) {
  return {
    uid: integer(config.AGENT_UID, process.getuid?.() || 1000, 'AGENT_UID', 1, 0x7fffffff),
    gid: integer(config.AGENT_GID, process.getgid?.() || 1000, 'AGENT_GID', 1, 0x7fffffff),
  }
}

function resolveHarnessLaunch(harness: string, profile: 'web' | 'sdk') {
  const definition = readFileSync(assertCandidatePath(harness, 'harness.yaml'), 'utf8')
  const nativeHome = readNativeStandalonePaths(definition, profile)
  if (nativeHome) nativeStandaloneProfile(harness, nativeHome)
  const directories = nativeHome
    ? ['skills', 'references'].map(name => `${nativeHome.home}/${name}`).filter(path => existsSync(join(harness, path)))
    : ['dsh/workspace', 'dsh/managed', 'dsh/presets']
  for (const path of directories) assertCandidatePath(harness, path, true)
  const seed = parseHarnessRuntime(definition)?.project_workspace?.path
  if (seed) assertCandidatePath(harness, seed, true)
  return { nativeHome, seed }
}

function readLaunch(root: string, args: Args): Launch & { sdkAdapterRecord?: unknown } {
  const config = readDeployment(root)
  const name = config.AGENT_ID
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name ?? '')) throw new Error('安装配置缺少有效的 AGENT_ID')
  if (config.AGENT_PROFILE !== 'web' && config.AGENT_PROFILE !== 'sdk') throw new Error('AGENT_PROFILE 必须是 web 或 sdk')
  const localHarness = option(args, 'harness-root')
  const harness = realpathSync(localHarness ? resolve(localHarness) : resolve(root, config.AGENT_HARNESS_ROOT || 'harness'))
  const { nativeHome, seed } = resolveHarnessLaunch(harness, config.AGENT_PROFILE)
  const owner = createHash('sha256').update(root).digest('hex')
  const project = config.COMPOSE_PROJECT_NAME || 'hep-agent-' + name + '-' + owner.slice(0, 12)
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error('COMPOSE_PROJECT_NAME 无效')
  const detectedHost = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address
  const host = option(args, 'host') || config.AGENT_HOST || detectedHost || '127.0.0.1'
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) throw new Error('--host 必须为主机名或 IPv4 地址')
  const image = config.IMAGE_ID || config.IMAGE_TAG
  if (!image || /\s/.test(image)) throw Error('安装配置缺少有效的 Runtime 镜像')
  const manifestPath = join(root, 'manifest.json')
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined
  if (manifest?.image?.id && image !== manifest.image.id) throw Error('部署配置的 Runtime Image ID 与包清单不符')
  if (manifest?.package?.arch && config.AGENT_ARCH !== manifest.package.arch) throw Error('部署配置的 Runtime 架构与包清单不符')
  if (manifest?.image?.archiveSha256 !== undefined
      && (!/^[a-f0-9]{64}$/.test(manifest.image.archiveSha256) || manifest.image.fingerprint !== config.IMAGE_FINGERPRINT
        || manifest.image.arch !== config.AGENT_ARCH || manifest.image.archive !== 'images/dsh-runtime.tar')) {
    throw Error('平台标准 Runtime 的安装清单身份与部署配置不符')
  }
  const profile = config.AGENT_PROFILE
  const seedConfiguration = join(root, 'config/seed/standalone.json')
  const offlineKnowledge = profile === 'sdk' && existsSync(seedConfiguration)
    && Boolean(JSON.parse(readFileSync(seedConfiguration, 'utf8')).offlineKnowledge?.indexPath)
  const arch = config.AGENT_ARCH
  if (arch !== undefined && arch !== 'amd64' && arch !== 'arm64') throw new Error('独立安装的运行架构无效')
  const workspaceMode = config.AGENT_WORKSPACE_MODE
  if (workspaceMode !== undefined && (profile !== 'web' || nativeHome?.home !== 'dsh-home'
    || !['workspace-write', 'read-only'].includes(workspaceMode))) {
    throw new Error('AGENT_WORKSPACE_MODE 仅支持 v4.4 Web 实例的 workspace-write 或 read-only')
  }
  const writable = profile === 'web'
    ? workspaceMode !== 'read-only' : nativeHome?.home === 'dsh-home' ? config.SDK_CONTROL_MODE !== 'local' : Boolean(seed)
  return { root, name, harness, project, image, arch, owner, host, profile, nativeHome, writable, seed, offlineKnowledge,
    archiveSha256: manifest?.image?.archiveSha256, imageFingerprint: manifest?.image?.fingerprint,
    runtimeAdapterPath: verifyStandaloneRuntimeAdapter(root, manifest?.runtimeAdapterSha256),
    sdkAdapterRecord: manifest?.sdkAdapter, sdkControlMode: config.SDK_CONTROL_MODE,
    ...runtimeUser(config),
    port: integer(option(args, 'port') ?? config.AGENT_PORT, DEFAULT_INSTANCE_START, 'Web 端口', 1, 65535) }
}

function readComposeLaunch(root: string, args: Args, requiredProfile?: Launch['profile'], verified?: VerifiedSdkAdapter): Launch {
  const { sdkAdapterRecord, ...launch } = readLaunch(root, args)
  if (requiredProfile && launch.profile !== requiredProfile) throw new Error(requiredProfile === 'web'
    ? 'SDK 智能体请通过 ./dsh-dev sdk-run --input-file 提交任务' : '当前运行包不是 SDK 智能体')
  if (launch.profile === 'sdk') {
    launch.sdkAdapterPath = verified && isDeepStrictEqual(verified.record, sdkAdapterRecord)
      ? verified.directory : verifyStandaloneSdkAdapter(root, sdkAdapterRecord)
    const version = launch.sdkAdapterPath ? (sdkAdapterRecord as StandaloneSdkAdapterRecord).schemaVersion : 0
    launch.sdkAdapterIncludesProfile = version >= 2
    if (version >= 5) launch.sdkAdapterIncludesBootstrap = true
  }
  return launch
}

function target(launch: Launch, file = join(launch.root, composeFile)): ComposeTarget {
  const environment = Object.fromEntries(['DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]))
  return { directory: launch.root, project: launch.project, file, environment }
}

function saved(root: string): Launch | undefined {
  const file = join(root, recordFile)
  if (!existsSync(file)) return undefined
  const record = JSON.parse(readFileSync(file, 'utf8')) as SavedLaunch
  const owner = createHash('sha256').update(root).digest('hex')
  if (record.root !== root || record.owner !== owner || !/^[a-z0-9][a-z0-9_-]*$/.test(record.project)) throw new Error('实例登记与当前安装目录不匹配')
  return record
}

function requireSaved(root: string) {
  const record = saved(root)
  if (!record) throw new Error('尚未登记实例，请先执行 ./dsh-dev install')
  return record
}

function docker(launch: Launch, args: string[], unchecked = false, timeout?: number) {
  return execute('docker', args, { env: composeProcessEnvironment(target(launch).environment), unchecked, timeout })
}

function verifiedRuntimeArchive(launch: Launch) {
  if (!launch.archiveSha256) throw new Error('独立安装需要平台原始标准 Runtime 归档和 SHA-256 登记')
  const archive = join(launch.root, runtimeArchive)
  if (!lstatSync(archive, { throwIfNoEntry: false })?.isFile() || realpathSync(archive) !== archive
    || sha256File(archive) !== launch.archiveSha256) {
    throw new Error('随包镜像归档与平台标准 Runtime 原始 SHA-256 不符')
  }
  return archive
}

function verifiedRuntimeImageArchive(launch: Launch) {
  const archive = verifiedRuntimeArchive(launch)
  const image = inspectImageArchive(archive, '', launch.arch)
  const problems = verifyImageInfo(image, { id: launch.image, arch: launch.arch, fingerprint: launch.imageFingerprint })
  if (problems.length) throw new Error('随包镜像归档与平台标准 Runtime 身份不一致：' + problems.join('、'))
  return archive
}

function ensureDocker(launch: Launch) {
  const native = { x64: 'amd64', arm64: 'arm64' }[process.arch as 'x64' | 'arm64']
  if (!native || launch.arch && launch.arch !== native) throw new Error(`独立包架构 ${launch.arch ?? '未知'} 与本机架构 ${native ?? process.arch} 不符`)
  const script = join(launch.root, 'runtime/bootstrap-docker.sh')
  const env = composeProcessEnvironment(target(launch).environment)
  const check = () => execute('bash', [script, '--check-compose'], { unchecked: true, env })
  if (check().code !== 0) {
    execute('bash', [script, join(launch.root, 'host-resources')], { stage: '离线准备 Docker', env, timeout: 360_000 })
    const checked = check()
    if (checked.code !== 0) throw new ExecutionError('Docker 离线准备', checked.code, checked.stderr)
  }
  const inspect = ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.harness-engineering-platform.dsh.image-build-fingerprint"}}', launch.image]
  let image = docker(launch, inspect, true)
  if (image.code !== 0) {
    const archive = verifiedRuntimeImageArchive(launch)
    docker(launch, ['load', '--input', archive], false, 600_000)
    image = docker(launch, inspect)
  }
  const [imageId, actualPlatform, fingerprint] = image.stdout.trim().split(/\s+/)
  if (launch.image.startsWith('sha256:') && imageId !== launch.image) throw new Error('实际 Runtime Image ID 与部署配置不符')
  if (actualPlatform !== `linux/${native}`) throw new Error(`实际 Runtime 镜像架构应为 linux/${native}，发现 ${actualPlatform ?? '未知'}`)
  if (launch.archiveSha256 && fingerprint !== launch.imageFingerprint) throw new Error('实际 Runtime 镜像构建指纹与随包登记不符')
  verifyRuntimeDshVersion(imageId, sourceLock.cli_version, env, launch.runtimeAdapterPath ? 'standard' : 'cli')
  return imageId
}

function ownedContainers(launch: Launch, running = false) {
  const ids = docker(launch, ['ps', ...(running ? ['-q'] : ['-aq']), '--filter', 'label=com.docker.compose.project=' + launch.project]).stdout.trim().split(/\s+/).filter(Boolean)
  if (ids.length) {
    const labels = docker(launch, ['inspect', '--format', '{{index .Config.Labels "io.hep.standalone"}}', ...ids]).stdout.trim().split('\n')
    if (labels.length !== ids.length || labels.some(label => label !== launch.owner)) throw new Error('Docker 项目包含其它安装对象：' + launch.project)
  }
  return ids
}

function writeOwned(launch: Launch, file: string, data: string) {
  const scratch = standaloneScratch(launch)
  try {
    const temporary = scratchFile(launch, scratch.path, 'write')
    writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 })
    if (process.getuid?.() === 0) chownSync(temporary, launch.uid, launch.gid)
    renameSync(temporary, file)
  } finally { scratch.close() }
}

function makeStateDirectory(path: string, user?: Pick<Launch, 'uid' | 'gid'>) {
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing ? !existing.isDirectory() || realpathSync(path) !== path : realpathSync(dirname(path)) !== dirname(path)) throw new Error('运行状态必须位于实体目录：' + path)
  if (!existing) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(path).isDirectory() || realpathSync(path) !== path) throw error
    }
  }
  if (user && process.getuid?.() === 0) chownSync(path, user.uid, user.gid)
}

function standaloneScratch(launch: Launch, leased = false) {
  const native = launch.nativeHome?.home === 'dsh-home'
  if (native && leased) return allocateCommandScratch(launch.root, launch.root, 'standalone')
  let path: string
  if (native) {
    path = allocateTemporaryDirectory(launch.root, `state/.tmp/work/operation-${randomUUID()}`, 'standalone')
  } else {
    const state = join(launch.root, 'state')
    for (const path of ['.tmp', '.tmp/work']) makeStateDirectory(join(state, path), launch)
    path = mkdtempSync(join(state, '.tmp/work/operation-'))
  }
  return { path, close() { rmSync(path, { recursive: true, force: true }) } }
}

function scratchFile(launch: Launch, directory: string, name: string) {
  const file = join(directory, name)
  return launch.nativeHome?.home === 'dsh-home'
    ? assertTemporaryFile(launch.root, relative(launch.root, file), 'standalone') : file
}

function stageNativeProfile(launch: Launch, native: NativeStandalonePaths) {
  const profile = standaloneHostProfile(launch)
  for (const directory of [profile, join(profile, 'node_modules')]) {
    ensureDirectory(launch.root, relative(launch.root, directory), 'standalone')
    if (process.getuid?.() === 0) chownSync(directory, launch.uid, launch.gid)
  }
  // DSH 启动在运行目录规范化 Profile，随包资产按原路径只读装载。
  writeOwned(launch, join(profile, 'package.json'), readFileSync(join(launch.harness, native.profileManifest), 'utf8'))
  // 随包 Patch 由启动器装配，原生配置编辑器使用独立的现场 Patch。
  const patch = join(profile, 'cordis.patch.yml')
  const existing = lstatSync(patch, { throwIfNoEntry: false })
  if (!existing) writeOwned(launch, patch, '[]\n')
  else if (!existing.isFile() || realpathSync(patch) !== patch) throw new Error('独立 Profile 的现场 Patch 必须是实体文件')
}

function initializeState(launch: Launch) {
  const home = standaloneHostHome(launch)
  makeStateDirectory(home, launch)
  for (const directory of ['standalone', 'profiles', 'profiles/node_modules']) makeStateDirectory(join(home, directory), launch)
  const seed = launch.seed ? join(launch.harness, launch.seed) : undefined
  const native = launch.nativeHome
  if (native?.home === 'dsh-home') {
    makeStateDirectory(join(home, 'standalone/native-bundle'), launch)
    const { created, projectWorkspace } = initStandaloneWorkspace(launch.root, { seed })
    if (created && process.getuid?.() === 0) setInstallationOwner(projectWorkspace, launch)
    stageNativeProfile(launch, native)
    return
  }
  const directories = native
    ? ['standalone/native-bundle', `profiles/${launch.profile}`, `profiles/${launch.profile}/node_modules`]
    : ['standalone/managed', 'standalone/presets']
  for (const directory of directories) makeStateDirectory(join(home, directory), launch)
  if (!launch.writable && !launch.nativeHome) return
  initializeWorkspace(standaloneHostWorkspace(launch), seed, launch, join(launch.root, 'state'))
}

function setInstallationOwner(path: string, launch: Launch) {
  lchownSync(path, launch.uid, launch.gid)
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) setInstallationOwner(join(path, name), launch)
}

function lockInstance(root: string, name: string) {
  const owner = process.getuid?.() === 0 ? runtimeUser(readDeployment(root)) : undefined
  makeStateDirectory(join(root, 'state'), owner)
  const fd = openConfigLock(join(root, 'state', name + '.lock'))
  try {
    if (owner) fchownSync(fd, owner.uid, owner.gid)
    return fd
  } catch (error) { closeSync(fd); throw error }
}

function withLock<T>(root: string, name: string, action: () => T): T {
  const fd = lockInstance(root, name)
  try {
    if (!tryConfigLock(fd)) throw new Error('当前实例正在执行运维操作')
    return action()
  } finally { closeSync(fd) }
}

function renderDeploymentOverrides(launch: Launch, args: Args) {
  const overrides = { ...(args.port ? { AGENT_PORT: String(launch.port) } : {}),
    ...(args.host ? { AGENT_HOST: launch.host } : {}), ...(args['harness-root'] ? { AGENT_HARNESS_ROOT: launch.harness } : {}) }
  const pairs = Object.entries(overrides)
  if (!pairs.length) return
  const file = join(launch.root, deploymentFile)
  const previous = readFileSync(file, 'utf8').split('\n').filter(line => !pairs.some(([key]) => line.startsWith(key + '=')))
  for (const [name, value] of pairs) {
    if (/['\r\n]/.test(value)) throw new Error('部署参数必须为不含单引号的单行值：' + name)
    previous.push(name + "='" + value + "'")
  }
  return previous.join('\n') + '\n'
}

function assertLaunchIdentity(launch: Launch, previous?: SavedLaunch) {
  if (previous && (previous.name !== launch.name || previous.project !== launch.project || previous.profile !== launch.profile)) {
    throw new Error('已安装实例的 Agent、Profile 或 Compose 项目名发生变化，请使用新安装目录')
  }
}

function saveLaunch(launch: Launch, webStartup?: WebStartup) {
  const record: SavedLaunch = webStartup ? { ...launch, web_startup: webStartup } : launch
  writeOwned(launch, join(launch.root, recordFile), JSON.stringify(record, null, 2) + '\n')
}

function confirmedWebLaunch(launch: SavedLaunch) {
  return launch.web_startup === undefined || launch.web_startup === 'ready'
}

function cleanStandaloneTemporary(launch: Launch) {
  if (launch.nativeHome?.home !== 'dsh-home') return
  try { autoClean(launch.root, { layout: 'standalone' }) }
  catch (error) { console.warn('独立实例暂存清理：' + (error as Error).message) }
}

function prepareWebTemporary(launch: Launch, previous: SavedLaunch | undefined, inUse: boolean) {
  launch.taskTemporaryDirectory = previous?.taskTemporaryDirectory
  if (trackWebTemporary(launch, 'active')) return
  if (launch.taskTemporaryDirectory && inUse) throw new Error('容器仍登记着缺失的暂存目录，请先清理该实例的容器')
  const temporary = allocateStandaloneTaskTemporary(launch)
  launch.taskTemporaryDirectory = temporary.path
  return temporary
}

function prepareLaunch(launch: Launch, previous?: SavedLaunch) {
  launch.image = ensureDocker(launch)
  const containers = ownedContainers(launch)
  const native = launch.nativeHome?.home === 'dsh-home'
  if (native) {
    migrateStandaloneWorkspace(launch.root, migrate => {
      if (containers.length || ownedContainers(launch).length) {
        throw new Error('旧任务工作区仍有已登记容器，须停止并移除容器后再迁移')
      }
      migrate()
    })
  }
  makeStateDirectory(join(launch.root, 'state'), launch)
  initializeState(launch)
  if (native) requireLayout(launch.root, 'standalone')
  let temporary = native && launch.profile === 'web'
    ? prepareWebTemporary(launch, previous, containers.length > 0) : undefined
  try {
    const rendered = JSON.stringify(standaloneCompose(launch), null, 2) + '\n'
    const underTest = standaloneScratch(launch)
    try {
      const file = scratchFile(launch, underTest.path, 'compose.yaml')
      writeFileSync(file, rendered, { mode: 0o600 })
      compose(target(launch, file), ['config', '--quiet'])
    } finally { underTest.close() }
    if (launch.profile === 'web') {
      saveLaunch(launch, 'pending')
      temporary = undefined
    }
    writeOwned(launch, join(launch.root, composeFile), rendered)
    if (launch.profile === 'sdk') saveLaunch(launch)
    return launch
  } finally { temporary?.close() }
}

function prepare(root: string, args: Args, requiredProfile?: Launch['profile']) {
  const launch = readComposeLaunch(root, args, requiredProfile)
  assertLaunchIdentity(launch, saved(root))
  return prepareLaunch(launch)
}

function resumeRunningWeb(desired: Launch, previous: SavedLaunch) {
  if (desired.nativeHome?.home === 'dsh-home') {
    desired.taskTemporaryDirectory = previous.taskTemporaryDirectory
    if (!trackWebTemporary(desired, 'active')) throw new Error('运行中的实例尚未登记暂存，请使用 ./dsh-dev up --replace')
  }
  desired.image = ensureDocker(desired)
  const old = readFileSync(join(desired.root, composeFile), 'utf8')
  if (old !== JSON.stringify(standaloneCompose(desired), null, 2) + '\n') throw new Error('运行配置已变化，请使用 ./dsh-dev up --replace')
  const ids = docker(previous, ['ps', '-aq', '--filter', 'label=com.docker.compose.project=' + previous.project,
    '--filter', 'label=com.docker.compose.service=dsh']).stdout.trim().split(/\s+/).filter(Boolean)
  if (ids.length && docker(previous, ['inspect', '--format', '{{.Image}}', ...ids]).stdout.trim().split('\n')
    .some(image => image !== desired.image)) throw new Error('现有容器镜像与已验证的镜像不同，请使用 ./dsh-dev up --replace')
  startWeb(target(previous), { wait: true, standalone: true })
  cleanStandaloneTemporary(previous)
  console.log(standaloneUrl(previous.host, previous.port))
  return 0
}

function up(root: string, args: Args) {
  if (args['dry-run']) {
    const launch = readComposeLaunch(root, args)
    assertLaunchIdentity(launch, saved(root))
    renderDeploymentOverrides(launch, args)
    const workspace = launch.nativeHome?.home === 'dsh-home' ? inspectStandaloneWorkspace(launch.root) : undefined
    console.log(JSON.stringify({ name: launch.name, project: launch.project, profile: launch.profile,
      base_url: standaloneUrl(launch.host, launch.port), compose: standaloneCompose(launch),
      ...(workspace ? { project_workspace: workspace } : {}) }, null, 2))
    return 0
  }
  return withLock(root, 'instance', () => {
    const desired = readComposeLaunch(root, args, 'web')
    const previous = saved(root)
    assertLaunchIdentity(desired, previous)
    const deployment = renderDeploymentOverrides(desired, args)
    if (previous && confirmedWebLaunch(previous) && !args.replace && ownedContainers(previous, true).length) {
      return resumeRunningWeb(desired, previous)
    }
    const launch = prepareLaunch(desired, previous)
    try {
      runInit(launch)
      startWeb(target(launch), { replace: true, wait: true, standalone: true })
      if (deployment !== undefined) writeOwned(launch, join(root, deploymentFile), deployment)
      saveLaunch(launch, 'ready')
    } catch (error) {
      try { saveLaunch(launch, 'failed') }
      catch { console.warn('独立 Web 启动失败，候选登记仍待确认') }
      throw error
    }
    cleanStandaloneTemporary(launch)
    console.log(standaloneUrl(launch.host, launch.port))
    return 0
  })
}

function bootstrapTarget(launch: Launch, service: 'home-init' | 'dsh', scratch: string, source = join(launch.root, composeFile)) {
  const document = JSON.parse(readFileSync(source, 'utf8'))
  const runtime = document.services[service]
  const host = scratchFile(launch, scratch, 'container-tmp')
  const container = '/opt/standalone/.tmp/work'
  makeStateDirectory(host, launch)
  runtime.volumes = [...runtime.volumes, { type: 'bind', source: host.replaceAll('$', '$$$$'), target: container, bind: { create_host_path: false } }]
  runtime.environment = { ...taskTemporaryEnvironment(container), ...runtime.environment, STANDALONE_CONFIG_STAGING: container }
  const file = scratchFile(launch, scratch, 'bootstrap-compose.yaml')
  writeFileSync(file, JSON.stringify(document), { mode: 0o600, flag: 'wx' })
  const destination = configPath(standaloneHostHome(launch))
  const previous = profileFileStat(destination)
  return {
    descriptor: target(launch, file),
    publish() {
      // HOME 与暂存分别挂载到容器。由宿主同盘发布，避免跨挂载点重命名。
      const path = join(host, stagedConfigName)
      const info = profileFileStat(path)
      if (!info) return
      if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o777n) !== 0o600n || info.size > 8n * 1024n * 1024n) {
        throw new Error('独立运行设置暂存文件不符合发布条件')
      }
      const staged = readProfileFile(path)
      if (!staged || !sameProfileFile(staged.info, info) || !sameProfileFile(profileFileStat(path), info)
        || realpathSync(path) !== path) throw new Error('独立运行设置暂存文件已变化')
      validateStandaloneConfig(JSON.parse(staged.bytes.toString('utf8')))
      publishStagedFile(scratch, destination, temporary => {
        writeFileSync(temporary, staged.bytes, { mode: 0o600, flag: 'wx', flush: true })
        if (process.geteuid?.() === 0) chownSync(temporary, launch.uid, launch.gid)
      }, (temporary, output) => {
        if (previous) {
          if (!previous.isFile() || !sameProfileFile(profileFileStat(output), previous)) throw new Error('独立运行设置已被更新')
          renameSync(temporary, output)
        } else linkSync(temporary, output)
      })
      if (sameProfileFile(profileFileStat(path), info)) rmSync(path)
    },
  }
}

function runInit(launch: Launch) {
  const scratch = standaloneScratch(launch, true)
  try {
    const init = bootstrapTarget(launch, 'home-init', scratch.path)
    compose(init.descriptor, ['run', '--rm', '-T', 'home-init'], { timeout: 360_000 })
    init.publish()
  }
  finally { scratch.close() }
}

async function bootstrap(launch: Launch, args: string[], options: { input?: string; interactive?: boolean; quiet?: boolean; composeFile?: string } = {}) {
  const command = ['run', '--rm', '--no-deps', ...(!options.interactive ? ['-T'] : []),
    '--entrypoint', 'node', 'dsh', standaloneBootstrap(launch), ...args]
  const scratch = standaloneScratch(launch, true)
  try {
    const operation = bootstrapTarget(launch, 'dsh', scratch.path, options.composeFile)
    if (options.interactive) {
      const code = await followCompose(operation.descriptor, command, { interactive: true })
      if (code === 0) operation.publish()
      return code
    }
    const result = compose(operation.descriptor, command, { input: options.input, timeout: 360_000 })
    operation.publish()
    if (!options.quiet) process.stdout.write(redactText(result.stdout))
    return 0
  } finally { scratch.close() }
}

function installationTarget(root: string) {
  const manifest = JSON.parse(readFileSync(assertCandidatePath(root, 'manifest.json'), 'utf8'))
  const agentId = manifest?.source?.agentId
  if (manifest?.schemaVersion !== 3 || manifest?.kind !== 'standalone-agent' || typeof agentId !== 'string') {
    throw new Error('安装需要 v3 独立智能体 manifest.json')
  }
  const home = installationHome()
  const destination = standaloneInstallRoot(agentId, home)
  const deployment = parseEnv(readFileSync(assertCandidatePath(root, deploymentFile), 'utf8'))
  if (deployment.AGENT_ID !== agentId) throw new Error('安装配置 AGENT_ID 与 manifest.json 的 source.agentId 不一致')
  if (deployment.AGENT_PROFILE !== (manifest.source.profile ?? 'web')) throw new Error('安装配置 AGENT_PROFILE 与 manifest.json 的 source.profile 不一致')
  if (realpathSync(home) !== home) throw new Error('安装账户主目录必须为实体路径：' + home)
  return destination
}

function assertInstalled(root: string) {
  if (!existsSync(join(root, recordFile)) && root !== installationTarget(root)) {
    throw new Error('当前目录尚未安装，请执行 ./dsh-dev install')
  }
}

function verifyCopiedSdkAdapter(staged: string, destination: string, profile: Launch['profile']): VerifiedSdkAdapter | undefined {
  if (profile !== 'sdk') return
  const { sdkAdapter: record } = JSON.parse(readFileSync(assertCandidatePath(staged, 'manifest.json'), 'utf8'))
  const verified = verifyStandaloneSdkAdapter(staged, record)
  return { record, directory: verified ? join(destination, standaloneSdkAdapterPath) : undefined }
}

function install(root: string, args: Args): { root: string; profile: Launch['profile']; sdkAdapter?: VerifiedSdkAdapter } {
  const destination = installationTarget(root)
  const prefix = option(args, 'prefix')
  if (prefix !== undefined && resolve(prefix) !== destination) throw new Error('本包固定安装到 ' + destination)
  if (lstatSync(join(root, 'state'), { throwIfNoEntry: false })) throw new Error('当前目录已有运行状态，请从原始安装介质安装')
  const launch = readLaunch(root, args)
  verifiedRuntimeImageArchive(launch)
  const parent = dirname(destination)
  if (root === destination) return { root: destination, profile: launch.profile }
  const path = relative(root, destination)
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('../')) throw new Error('安装目标不能位于当前包目录内')
  makeStateDirectory(parent)
  const checkDestination = () => {
    if (realpathSync(parent) !== parent) throw new Error('安装父目录必须为实体路径：' + parent)
    if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error('独立智能体安装目标已存在：' + destination)
  }
  checkDestination()
  const lockName = '.hep-agent-install-' + createHash('sha256').update(launch.name).digest('hex') + '.lock'
  const lock = openConfigLock(join(parent, lockName))
  try {
    if (!tryConfigLock(lock)) throw new Error('该智能体正在安装：' + destination)
    checkDestination()
    for (const path of ['.tmp', '.tmp/work']) makeStateDirectory(join(parent, path))
    const temporary = mkdtempSync(join(parent, '.tmp/work/bootstrap-'))
    const staged = join(temporary, 'package')
    try {
      cpSync(root, staged, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, preserveTimestamps: true })
      const sdkAdapter = verifyCopiedSdkAdapter(staged, destination, launch.profile)
      if (process.getuid?.() === 0) {
        setInstallationOwner(staged, launch)
      }
      checkDestination()
      renameSync(staged, destination)
      return { root: destination, profile: launch.profile, sdkAdapter }
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  } finally { closeSync(lock) }
}

async function runOrdinarySdk(launch: Launch, action: Action, request: ReturnType<typeof parseSdkPromptInput> | undefined) {
  if (action === 'sdk-prepare') return await bootstrap(launch, ['sdk-prepare'])
  if (action === 'sdk-example' && !launch.sdkAdapterIncludesBootstrap && request) {
    return await bootstrap(launch, ['sdk-example', request.input])
  }
  const native = launch.nativeHome?.home === 'dsh-home'
  if (action === 'sdk-example' && !native) return bootstrap(launch, ['sdk-example-json'], { input: JSON.stringify(request) })
  const scratch = standaloneScratch(launch, true)
  let temporary: ReturnType<typeof allocateStandaloneTaskTemporary> | undefined
  try {
    temporary = native ? allocateStandaloneTaskTemporary(launch, process.pid) : undefined
    const taskInput = action !== 'sdk-example' ? scratchFile(launch, scratch.path, 'input.json') : undefined
    if (taskInput) {
      writeFileSync(taskInput, JSON.stringify(request), { flag: 'wx', mode: 0o600 })
      if (process.getuid?.() === 0) chownSync(taskInput, launch.uid, launch.gid)
    }
    const composeFile = scratchFile(launch, scratch.path, 'compose.yaml')
    writeFileSync(composeFile, JSON.stringify(standaloneCompose({ ...launch, sdkInputFile: taskInput, taskTemporaryDirectory: temporary?.path })), { mode: 0o600, flag: 'wx' })
    if (action === 'sdk-example') return await bootstrap(launch, ['sdk-example-json'], { input: JSON.stringify(request), composeFile })
    await bootstrap(launch, ['sdk-prepare'], { quiet: true, ...(native ? { composeFile } : {}) })
    const secretFile = join(standaloneHostHome(launch), 'standalone/environment.llm-api-key')
    const environment = existsSync(secretFile) ? JSON.parse(readFileSync(secretFile, 'utf8')) as Record<string, string> : {}
    const secrets = Object.entries(environment)
      .filter(([key, value]) => /key|token|password|secret|cookie/i.test(key) && typeof value === 'string' && value)
      .map(([, value]) => value)
    return await startSdk(target(launch, composeFile), secrets)
  } finally {
    try { scratch.close() }
    finally { temporary?.close() }
  }
}

async function sdk(root: string, action: Action, args: Args, input?: string) {
  const source = option(args, 'input-file')
  const readOnly = args['read-only'] === true
  if (action === 'sdk-run' && !source) throw new Error('sdk-run 需要 --input-file <JSON>')
  const request = source ? readSdkInput(source)
    : action === 'sdk-example' ? parseSdkPromptInput({ input: input || '请介绍你的职责。' }) : undefined
  const lock = lockInstance(root, 'sdk')
  let packageLock: number | undefined
  try {
    if (!tryConfigLock(lock)) throw new Error('该 SDK 实例已有任务在执行')
    packageLock = lockInstance(root, 'package-update')
    if (!tryConfigLock(packageLock, true)) throw new Error('当前独立包正在更新')
    const { launch, enrollment } = withLock(root, 'instance', () => {
      const selected = readComposeLaunch(root, {}, 'sdk')
      assertLaunchIdentity(selected, saved(root))
      const native = selected.nativeHome?.home === 'dsh-home'
      if (readOnly && !native) throw new Error('--read-only 需要 v4.4 的独立 SDK 实例')
      const mode = selected.sdkControlMode
      if (mode !== undefined && mode !== 'local') throw new Error('独立 SDK 控制模式无效')
      const enrollment = getVerifiedStandaloneSdkRegistration(root, {
        agentId: selected.name, profile: selected.profile, effectiveHarness: selected.harness,
        sdkAdapterPath: selected.sdkAdapterPath, image: selected.image, uid: selected.uid, gid: selected.gid,
      })
      if (mode === 'local' && !enrollment) throw new Error('独立 SDK 启动要求宿主受控安装登记')
      if (native && enrollment) selected.writable = false
      return { launch: selected, enrollment }
    })
    const initialize = () => withLock(root, 'instance', () => {
      assertLaunchIdentity(launch, saved(root))
      prepareLaunch(launch)
      if (ownedContainers(launch, true).length) throw new Error('该 SDK 实例已有容器在执行')
      runInit(launch)
      cleanStandaloneTemporary(launch)
    })
    if (enrollment && action !== 'sdk-prepare') {
      if (!request) throw new Error('独立受控 SDK 缺少任务输入')
      const { runStandaloneControlledSdk } = await import('./standalone-sdk-controlled.mts')
      return await runStandaloneControlledSdk(launch, enrollment, request, {
        async prepare() {
          initialize()
          await bootstrap(launch, ['sdk-prepare'], { quiet: true })
        },
        target: file => target(launch, file),
      })
    }
    initialize()
    const taskLaunch = readOnly ? { ...launch, writable: false } : launch
    return await runOrdinarySdk(taskLaunch, action, request)
  } finally {
    if (packageLock !== undefined) closeSync(packageLock)
    closeSync(lock)
  }
}

async function configure(root: string, args: Args) {
  // 交互任务可以持续较久，文件锁和初始化只覆盖变更前的实例准备。
  const launch = withLock(root, 'instance', () => {
    const previous = saved(root)
    const desired = readComposeLaunch(root, {})
    assertLaunchIdentity(desired, previous)
    const current = previous ?? prepareLaunch(desired)
    if (previous && ensureDocker(previous) !== previous.image) throw new Error('已登记的 Runtime 未固定 Image ID，请先重新准备实例')
    ownedContainers(current)
    const home = standaloneHostHome(current)
    if (!existsSync(configPath(home)) || !existsSync(join(home, 'standalone/initialized.json'))) runInit(current)
    return current
  })
  const configFile = option(args, 'config-file')
  const mcpServer = option(args, 'mcp-server')
  const token = option(args, 'mcp-token')
  const url = option(args, 'mcp-url')
  if (mcpServer || url || token !== undefined) {
    if (configFile || !mcpServer || (!url && token === undefined)) throw new Error('请提供 --mcp-server 以及 --mcp-url 或 --mcp-token')
    if ([mcpServer, url, token].some(value => value?.includes('\0'))) throw new Error('MCP 参数格式无效')
    return await bootstrap(launch, ['configure-mcp'], { input: [mcpServer, url ?? '', ...(token === undefined ? [] : [token]), ''].join('\0') })
  }
  if (!configFile) return await bootstrap(launch, ['configure'], { interactive: true })
  const values = JSON.parse(readFileSync(resolve(configFile), 'utf8'))
  return bootstrap(launch, ['configure', '/dev/stdin'], { input: JSON.stringify(values) })
}

function observe(root: string, args: Args) {
  const launch = saved(root)
  if (!launch) { console.log('[]'); return 0 }
  ownedContainers(launch)
  const result = compose(target(launch), ['ps', ...(args.all ? ['--all'] : []), '--format', 'json'])
  console.log(redactText(result.stdout.trim() || '[]'))
  return 0
}

function runInstall(root: string, args: Args) {
  const installation = install(root, args)
  root = installation.root
  console.error('独立智能体安装目录：' + root)
  if (installation.profile === 'web') return up(root, args)
  return withLock(root, 'package-update', () => withLock(root, 'instance', () => {
    const launch = readComposeLaunch(root, args, 'sdk', installation.sdkAdapter)
    assertLaunchIdentity(launch, saved(root))
    const deployment = renderDeploymentOverrides(launch, args)
    prepareLaunch(launch)
    runInit(launch)
    if (deployment !== undefined) writeOwned(launch, join(root, deploymentFile), deployment)
    console.log('SDK 环境已准备；请使用 ./dsh-dev sdk-run --input-file 提交任务')
    return 0
  }))
}

export async function runStandaloneInstance(root: string, argv: string[]) {
  const [rawAction = 'ps', ...rest] = argv
  if (['help', '-h', '--help'].includes(rawAction) || rest.some(arg => ['-h', '--help'].includes(arg))) { console.log(help); return 0 }
  const action = rawAction as Action
  if (!Object.hasOwn(actionOptions, action)) throw new Error(help)
  const options = Object.fromEntries(actionOptions[action].map(name => [name, {
    type: flags.has(name) ? 'boolean' as const : 'string' as const,
    ...(name === 'follow' ? { short: 'f' } : name === 'all' ? { short: 'a' } : {}),
  }]))
  const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: action === 'sdk-example' })
  if (positionals.length > 1) throw new Error('sdk-example 只接受一个输入文本')
  const args = values as Args
  root = realpathSync(root)
  if (action === 'install') return runInstall(root, args)
  if (action === 'up') {
    if (!args['dry-run']) assertInstalled(root)
    return up(root, args)
  }
  if (action === 'ps') return observe(root, args)
  if (action === 'configure') {
    assertInstalled(root)
    return configure(root, args)
  }
  if (action.startsWith('sdk-')) {
    assertInstalled(root)
    // 分开 SDK 任务锁与生命周期锁，使 stop 能终止正在执行的任务。
    return sdk(root, action, args, positionals[0])
  }
  const launch = requireSaved(root)
  if (action === 'url') {
    if (launch.profile === 'sdk') throw new Error('SDK 实例没有 Web 地址')
    if (!confirmedWebLaunch(launch)) throw new Error('独立 Web 实例尚未确认就绪，请使用 ./dsh-dev ps 查看状态或用 ./dsh-dev up 重试')
    console.log(standaloneUrl(launch.host, launch.port))
    return 0
  }
  if (action === 'logs') {
    ownedContainers(launch)
    const command = ['logs', '--tail', String(integer(option(args, 'tail'), 200, '--tail', 0, 100_000)),
      ...(args.follow ? ['--follow'] : []), 'dsh']
    return followCompose(target(launch), command)
  }
  return withLock(root, 'instance', () => {
    ownedContainers(launch)
    if (action === 'stop') compose(target(launch), ['stop'])
    else {
      compose(target(launch), ['down', '--remove-orphans'])
      if (ownedContainers(launch).length || docker(launch, ['network', 'ls', '-q', '--filter', 'label=com.docker.compose.project=' + launch.project]).stdout.trim()) {
        throw new Error('清理后仍有目标容器或网络；安装介质已保留')
      }
      trackWebTemporary(launch, 'terminal')
      cleanStandaloneTemporary(launch)
      for (const path of ['images', 'offline', 'host-resources']) rmSync(join(root, path), { recursive: true, force: true })
    }
    return 0
  })
}
