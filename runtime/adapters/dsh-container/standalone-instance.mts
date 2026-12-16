import { createHash } from 'node:crypto'
import { chownSync, cpSync, existsSync, fchownSync, lchownSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, closeSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs, parseEnv } from 'node:util'
import { DEFAULT_INSTANCE_START } from '../../../platform/env/schema.mts'
import { openConfigLock, tryConfigLock } from '../../../platform/env/file-lock.mts'
import { createWorkspaceOperation } from '../../../platform/workspace-scratch.mts'
import { assertCandidatePath, parseHarnessRuntime } from '../../../platform/plugin/src/models/harness-runtime.ts'
import { redactText } from '../../../platform/plugin/src/redact.ts'
import { nativeStandaloneProfile, readNativeStandalonePaths } from '../../../platform/plugin/src/standalone/source.ts'
import { composeProcessEnvironment, dshCliPath } from './instance-compose.mts'
import sourceLock from './source.lock.json' with { type: 'json' }
import { installationHome, standaloneInstallRoot } from './install-location.mts'
import { initializeWorkspace } from './instance-workspace.mts'
import { compose, execute, ExecutionError, followCompose, startSdk, startWeb, type ComposeTarget } from './instance-execution.mts'
import { readSdkInput } from './sdk-input.mts'
import { standaloneBootstrap, standaloneCompose, standaloneUrl, type StandaloneLaunch } from './standalone-compose.mts'
import { standaloneAdapterFiles, standaloneNativeHomeVersion, standaloneRuntimeManifest } from './runtime-role.mts'
import { inspectImageArchive, verifyImageInfo } from '../../../platform/deploy/image.mts'
import { sha256File, type Arch } from '../../../platform/deploy/manifest.mts'

const deploymentFile = 'config/deployment.env'
const recordFile = 'state/instance.json'
const composeFile = 'state/compose.yaml'
const actionOptions = {
  install: ['prefix', 'port', 'host', 'harness-root'],
  up: ['replace', 'dry-run', 'port', 'host', 'harness-root'],
  ps: ['all'], url: [], logs: ['tail', 'follow'], stop: [], cleanup: [],
  configure: ['config-file', 'mcp-server', 'mcp-url', 'mcp-token'],
  'sdk-run': ['input-file'], 'sdk-prepare': [], 'sdk-example': [],
} as const
const flags = new Set(['replace', 'dry-run', 'all', 'follow'])
type Action = keyof typeof actionOptions
type Args = Record<string, boolean | string | undefined>
type Launch = StandaloneLaunch & { name: string; seed?: string; arch?: Arch; imageFingerprint?: string; archiveSha256?: string }
const runtimeArchive = 'images/dsh-runtime.tar'
const immutableImageValue = /^sha256:[a-f0-9]{64}$/
const help = '用法：./dsh-dev install|up|ps|url|logs|stop|cleanup|configure|sdk-prepare|sdk-run|sdk-example [参数]\n独立智能体首次安装到安装账户的 ~/standalone/<agent_id>'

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
    ? ['dsh/skills', 'dsh/references'].filter(path => existsSync(join(harness, path)))
    : ['dsh/workspace', 'dsh/managed', 'dsh/presets']
  for (const path of directories) assertCandidatePath(harness, path, true)
  const seed = parseHarnessRuntime(definition)?.project_workspace?.path
  if (seed) assertCandidatePath(harness, seed, true)
  return { nativeHome, seed }
}

function readLaunchImage(root: string, config: Record<string, string>): Pick<Launch, 'image' | 'arch' | 'archiveSha256' | 'imageFingerprint' | 'bundledAdapter'> {
  const image = config.IMAGE_ID || config.IMAGE_TAG
  if (!image || /\s/.test(image)) throw new Error('安装配置缺少有效的 Runtime 镜像')
  const arch = config.AGENT_ARCH
  if (arch && arch !== 'amd64' && arch !== 'arm64') throw new Error('安装配置的 Runtime 架构无效')
  const manifestPath = join(root, 'manifest.json')
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined
  if (manifest?.image?.id && image !== manifest.image.id) throw new Error('部署配置的 Runtime Image ID 与包清单不符')
  if (manifest?.package?.arch && config.AGENT_ARCH !== manifest.package.arch) throw new Error('部署配置的 Runtime 架构与包清单不符')
  const imageProof = manifest?.image
  const archiveSha256 = imageProof?.archiveSha256
  if (archiveSha256 === undefined) return { image, arch: arch || undefined }
  if (!/^[a-f0-9]{64}$/.test(archiveSha256) || !immutableImageValue.test(imageProof.id)
    || !immutableImageValue.test(imageProof.fingerprint) || imageProof.fingerprint !== config.IMAGE_FINGERPRINT
    || !arch || imageProof.arch !== arch || imageProof.archive !== runtimeArchive) {
    throw new Error('平台标准 Runtime 的安装清单身份无效或与部署配置不符')
  }
  for (const file of standaloneAdapterFiles) {
    const path = assertCandidatePath(root, 'runtime/standalone-adapter/' + file)
    if (!lstatSync(path).isFile()) throw new Error('独立运行适配器应为普通文件：' + file)
  }
  return { image, arch, archiveSha256, imageFingerprint: imageProof.fingerprint, bundledAdapter: true }
}

function readLaunch(root: string, args: Args): Launch {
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
  const runtime = readLaunchImage(root, config)
  const profile = config.AGENT_PROFILE
  const seedConfiguration = join(root, 'config/seed/standalone.json')
  const offlineKnowledge = profile === 'sdk' && existsSync(seedConfiguration)
    && Boolean(JSON.parse(readFileSync(seedConfiguration, 'utf8')).offlineKnowledge?.indexPath)
  return { root, name, harness, project, owner, host, profile, writable: profile === 'web' || !!seed, seed, offlineKnowledge, nativeHome,
    ...runtime,
    ...runtimeUser(config),
    port: integer(option(args, 'port') ?? config.AGENT_PORT, DEFAULT_INSTANCE_START, 'Web 端口', 1, 65535) }
}

function target(launch: Launch, file = join(launch.root, composeFile)): ComposeTarget {
  const environment = Object.fromEntries(['DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]))
  return { directory: launch.root, project: launch.project, file, environment }
}

function saved(root: string): Launch | undefined {
  const file = join(root, recordFile)
  if (!existsSync(file)) return undefined
  const record = JSON.parse(readFileSync(file, 'utf8')) as Launch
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

function assertDshVersion(launch: Launch, image: string) {
  const versionFormat = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
  const expected = sourceLock.cli_version
  if (typeof expected !== 'string' || !versionFormat.test(expected)) throw new Error('运行包缺少锁定的 DSH 版本')
  const result = docker(launch, ['run', '--rm', '--network', 'none', '--pull', 'never', '--read-only',
    '--entrypoint', 'node', image, dshCliPath, '--version'], true)
  const actual = result.code === 0 ? result.stdout.trim() : ''
  if (actual !== expected) throw new Error('Runtime 镜像 ' + image + ' 的 DSH 版本不匹配：要求 ' + expected
    + '，实际 ' + (versionFormat.test(actual) ? actual : '无法确认'))
  if (launch.nativeHome && !launch.bundledAdapter) {
    const probe = `const fs = require('node:fs'); if (JSON.parse(fs.readFileSync(${JSON.stringify(standaloneRuntimeManifest)}, 'utf8')).nativeHarnessHome !== ${standaloneNativeHomeVersion}) process.exit(1)`
    const native = docker(launch, ['run', '--rm', '--network', 'none', '--pull', 'never', '--read-only',
      '--entrypoint', 'node', image, '--eval', probe], true)
    if (native.code !== 0) throw new Error('Runtime 镜像尚未包含原生 DSH HOME 独立运行适配器')
  }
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
  if (problems.length) throw new Error('随包镜像归档与平台标准 Runtime 身份不一致：' + problems.join('；'))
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
  if (launch.imageFingerprint && fingerprint !== launch.imageFingerprint) throw new Error('实际 Runtime 镜像构建指纹与平台归档不符')
  assertDshVersion(launch, imageId)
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
  const scratch = standaloneScratch(launch, dirname(file))
  const temporary = join(scratch, 'write')
  try {
    writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 })
    if (process.getuid?.() === 0) chownSync(temporary, launch.uid, launch.gid)
    renameSync(temporary, file)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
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

function standaloneScratch(launch: Launch, destination?: string) {
  const state = join(launch.root, 'state')
  makeStateDirectory(state, launch)
  return createWorkspaceOperation(state, 'standalone-state', destination)
}

function initializeState(launch: Launch) {
  // Compose 在 home-init 运行前创建容器，显式准备其投影目录供只读 bind 使用。
  for (const directory of ['home', 'home/standalone', 'home/standalone/managed', 'home/standalone/presets',
    'home/profiles', 'home/profiles/node_modules']) makeStateDirectory(join(launch.root, 'state', directory), launch)
  if (launch.nativeHome) {
    for (const directory of ['standalone/native-bundle', `profiles/${launch.profile}`, `profiles/${launch.profile}/node_modules`]) {
      makeStateDirectory(join(launch.root, 'state/home', directory), launch)
    }
  }
  if (!launch.writable && !launch.nativeHome) return
  const state = join(launch.root, 'state')
  initializeWorkspace(join(state, 'project-workspace'),
    launch.seed ? join(launch.harness, launch.seed) : undefined, launch, state)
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

function commitDeployment(launch: Launch, args: Args) {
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
  writeOwned(launch, file, previous.join('\n') + '\n')
}

function checkedLaunch(root: string, args: Args) {
  const launch = readLaunch(root, args)
  const previous = saved(root)
  if (previous?.archiveSha256 && (previous.archiveSha256 !== launch.archiveSha256 || previous.image !== launch.image
    || previous.imageFingerprint !== launch.imageFingerprint || previous.arch !== launch.arch)) {
    throw new Error('已安装实例的标准 Runtime 与原始归档登记不一致')
  }
  // 清理后的既有实例仍按已登记身份检查本机镜像，导入时始终需要原归档。
  if (!previous || launch.archiveSha256 && !previous.archiveSha256) {
    verifiedRuntimeImageArchive(launch)
  } else if (!launch.archiveSha256) {
    // 最早的登记只有安装位置，首次成功启动后会补记部署配置里的固定 ID。
    const registeredImage = previous.image ?? launch.image
    if (!immutableImageValue.test(registeredImage) || immutableImageValue.test(launch.image) && launch.image !== registeredImage) {
      throw new Error('既有实例的 Runtime 镜像变更需要平台原始归档')
    }
    launch.image = registeredImage
  } else if (lstatSync(join(root, runtimeArchive), { throwIfNoEntry: false })) {
    verifiedRuntimeArchive(launch)
  }
  return { launch, previous }
}

function prepare({ launch, previous }: ReturnType<typeof checkedLaunch>, requiredProfile?: Launch['profile']) {
  const { root } = launch
  if (requiredProfile && launch.profile !== requiredProfile) throw new Error(requiredProfile === 'web'
    ? 'SDK 智能体请通过 ./dsh-dev sdk-run --input-file 提交任务' : '当前运行包不是 SDK 智能体')
  if (previous && (previous.name !== launch.name || previous.project !== launch.project || previous.profile !== launch.profile
    || Boolean(previous.nativeHome) !== Boolean(launch.nativeHome))) {
    throw new Error('已安装实例的 Agent、Profile、HOME 布局或 Compose 项目名发生变化，请使用新安装目录')
  }
  launch.image = ensureDocker(launch)
  ownedContainers(launch)
  const rendered = JSON.stringify(standaloneCompose(launch), null, 2) + '\n'
  const underTest = standaloneScratch(launch)
  try {
    const file = join(underTest, 'compose.yaml')
    writeFileSync(file, rendered, { mode: 0o600 })
    compose(target(launch, file), ['config', '--quiet'])
  } finally { rmSync(underTest, { recursive: true, force: true }) }
  initializeState(launch)
  writeOwned(launch, join(root, composeFile), rendered)
  writeOwned(launch, join(root, recordFile), JSON.stringify(launch, null, 2) + '\n')
  return launch
}

function up(root: string, args: Args) {
  if (args['dry-run']) {
    const launch = readLaunch(root, args)
    console.log(JSON.stringify({ name: launch.name, project: launch.project, profile: launch.profile,
      base_url: standaloneUrl(launch.host, launch.port), compose: standaloneCompose(launch) }, null, 2))
    return 0
  }
  return withLock(root, 'instance', () => {
    const checked = checkedLaunch(root, args)
    const { launch: desired, previous } = checked
    if (desired.profile === 'sdk') throw new Error('SDK 智能体请通过 ./dsh-dev sdk-run --input-file 提交任务')
    if (previous && !args.replace && ownedContainers(previous, true).length) {
      desired.image = ensureDocker(desired)
      const old = readFileSync(join(root, composeFile), 'utf8')
      if (old !== JSON.stringify(standaloneCompose(desired), null, 2) + '\n') throw new Error('运行配置已变化，请使用 ./dsh-dev up --replace')
      const ids = docker(previous, ['ps', '-aq', '--filter', 'label=com.docker.compose.project=' + previous.project,
        '--filter', 'label=com.docker.compose.service=dsh']).stdout.trim().split(/\s+/).filter(Boolean)
      if (ids.length && docker(previous, ['inspect', '--format', '{{.Image}}', ...ids]).stdout.trim().split('\n')
        .some(image => image !== desired.image)) throw new Error('现有容器镜像与已验证的镜像不同，请使用 ./dsh-dev up --replace')
      startWeb(target(previous), { wait: true })
      console.log(standaloneUrl(previous.host, previous.port))
      return 0
    }
    const launch = prepare(checked, 'web')
    startWeb(target(launch), { replace: true, wait: true })
    commitDeployment(launch, args)
    console.log(standaloneUrl(launch.host, launch.port))
    return 0
  })
}

function runInit(launch: Launch) {
  compose(target(launch), ['run', '--rm', '-T', 'home-init'], { timeout: 360_000 })
}

function bootstrap(launch: Launch, args: string[], options: { input?: string; interactive?: boolean; quiet?: boolean } = {}) {
  const command = ['run', '--rm', '--no-deps', ...(!options.interactive ? ['-T'] : []),
    '--entrypoint', 'node', 'dsh', standaloneBootstrap, ...args]
  if (options.interactive) return followCompose(target(launch), command, { interactive: true })
  const result = compose(target(launch), command, { input: options.input, timeout: 360_000 })
  if (!options.quiet) process.stdout.write(redactText(result.stdout))
  return Promise.resolve(0)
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
  if (!saved(root) && root !== installationTarget(root)) {
    throw new Error('当前目录尚未安装，请执行 ./dsh-dev install')
  }
}

function install(root: string, args: Args) {
  const destination = installationTarget(root)
  const prefix = option(args, 'prefix')
  if (prefix !== undefined && resolve(prefix) !== destination) throw new Error('本包固定安装到 ' + destination)
  if (lstatSync(join(root, 'state'), { throwIfNoEntry: false })) throw new Error('当前目录已有运行状态，请从原始安装介质安装')
  const launch = readLaunch(root, args)
  verifiedRuntimeImageArchive(launch)
  const parent = dirname(destination)
  if (root === destination) return destination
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
    for (const directory of ['.tmp', '.tmp/work']) makeStateDirectory(join(parent, directory))
    const temporary = mkdtempSync(join(parent, '.tmp/work/bootstrap-'))
    const staged = join(temporary, 'package')
    try {
      cpSync(root, staged, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, preserveTimestamps: true })
      verifiedRuntimeArchive({ ...launch, root: staged })
      if (process.getuid?.() === 0) {
        function own(path: string) {
          lchownSync(path, launch.uid, launch.gid)
          if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) own(join(path, name))
        }
        own(staged)
      }
      checkDestination()
      renameSync(staged, destination)
      return destination
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  } finally { closeSync(lock) }
}

async function runSdkRequest(launch: Launch, request: ReturnType<typeof readSdkInput>) {
  const scratch = standaloneScratch(launch)
  try {
    const input = join(scratch, 'input.json')
    writeFileSync(input, JSON.stringify(request), { flag: 'wx', mode: 0o600 })
    if (process.getuid?.() === 0) chownSync(input, launch.uid, launch.gid)
    const file = join(scratch, 'compose.yaml')
    writeFileSync(file, JSON.stringify(standaloneCompose(launch, input)), { flag: 'wx', mode: 0o600 })
    await bootstrap(launch, ['sdk-prepare'], { quiet: true })
    const secretFile = join(launch.root, 'state/home/standalone/environment.llm-api-key')
    const environment = existsSync(secretFile) ? JSON.parse(readFileSync(secretFile, 'utf8')) as Record<string, string> : {}
    const secrets = Object.entries(environment)
      .filter(([key, value]) => /key|token|password|secret|cookie/i.test(key) && typeof value === 'string' && value)
      .map(([, value]) => value)
    return await startSdk(target(launch, file), secrets)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

async function sdk(root: string, action: Action, args: Args, input?: string) {
  const source = option(args, 'input-file')
  if (action === 'sdk-run' && !source) throw new Error('sdk-run 需要 --input-file <JSON>')
  const request = source ? readSdkInput(source) : undefined
  const lock = lockInstance(root, 'sdk')
  try {
    if (!tryConfigLock(lock)) throw new Error('该 SDK 实例已有任务在执行')
    const launch = withLock(root, 'instance', () => {
      const result = prepare(checkedLaunch(root, {}), 'sdk')
      if (ownedContainers(result, true).length) throw new Error('该 SDK 实例已有容器在执行')
      runInit(result)
      return result
    })
    if (action === 'sdk-prepare') return 0
    if (action === 'sdk-example') return await bootstrap(launch, ['sdk-example', input ?? '请介绍你的职责。'])
    return await runSdkRequest(launch, request!)
  } finally { closeSync(lock) }
}

async function configure(root: string, args: Args) {
  // 交互任务可以持续较久，文件锁和初始化只覆盖变更前的实例准备。
  const launch = withLock(root, 'instance', () => {
    const checked = checkedLaunch(root, {})
    const { previous } = checked
    const current = previous ?? prepare(checked)
    if (previous && ensureDocker(previous) !== previous.image) throw new Error('已登记的 Runtime 未固定 Image ID，请先重新准备实例')
    ownedContainers(current)
    if (!existsSync(join(root, 'state/home/standalone/initialized.json'))) runInit(current)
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
  if (action === 'install') {
    root = install(root, args)
    console.error('独立智能体安装目录：' + root)
    if (readLaunch(root, args).profile === 'web') return up(root, args)
    return withLock(root, 'instance', () => {
      const launch = prepare(checkedLaunch(root, args), 'sdk')
      runInit(launch)
      commitDeployment(launch, args)
      console.log('SDK 环境已准备；请使用 ./dsh-dev sdk-run --input-file 提交任务')
      return 0
    })
  }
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
      for (const path of ['images', 'offline', 'host-resources']) rmSync(join(root, path), { recursive: true, force: true })
    }
    return 0
  })
}
