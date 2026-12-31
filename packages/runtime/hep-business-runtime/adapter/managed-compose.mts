import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { fallbackOriginField, fallbackVolumeReference, harnessWorkspacePath, projectWorkspacePath, runtimeComposeHealthcheck,
  runtimeComposeService, taskTemporaryEnvironment, webLaunch } from './instance-compose.mts'
import { validateTrustedHost } from './managed-launch-request.mts'
import { isSitePath, managedWebBasePathEnv } from '../../../host/hep-context/contracts/paths.ts'

const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { load, dump } = require('js-yaml')
const adapter = import.meta.dirname
const compatibility = '/opt/dsh-adapter/verification-home-controls'
const analysisWorkspacePath = '/work/evaluation-run'
const modelPatch = '/opt/harness-model-runtime/model.patch.yml'

interface ManagedComposeOptions {
  template: string
  name: string
  project: string
  workspaceId?: string
  port: number
  runtimeEnvNames?: string[]
  lanAccess?: boolean
  analysisWorkspace?: boolean
  trustedHost?: string
  unsafeNoAuth?: boolean
  skipTestingNotice?: boolean
  pluginNodeModules?: boolean
  bindHome?: boolean
  imageFingerprint?: string
  imageId?: string
  fallbackOrigin?: { image_id: string; volume: string }
  scheduleCompat?: boolean
  managedPatchCompat?: boolean
  harnessRuntime?: boolean
  projectWorkspace?: boolean
  projectWorkspaceReadOnly?: boolean
  dependencyMounts?: { source: string; target: string }[]
  assetLoadDirectory?: string
  workspaceEnv?: boolean
  evaluationWait?: boolean
  healthPath?: string
  runtimeSecret?: boolean
  profileModules?: string
  nativeHome?: { mounts: { source: string; target: string }[] }
  nativeTask?: string
  taskTemporary?: string
}

const binding = (source: string, target: string, read_only = true) => ({ type: 'bind', source, target, read_only })
const literal = (value: string) => value.replaceAll('$', '$$$$')

type Mount = { source: string; target: string; read_only?: boolean }
type WorkspaceService = { volumes: Mount[]; environment: string[]; tmpfs?: string[]; working_dir?: string; env_file?: unknown; secrets?: string[] }

function validateManagedComposeOptions(options: ManagedComposeOptions, legacy: boolean) {
  const { name, workspaceId, analysisWorkspace, healthPath, lanAccess, trustedHost, imageFingerprint, imageId } = options
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || (!legacy && !workspaceId)) throw new Error('实例名与 Compose 项目名不匹配')
  if (analysisWorkspace && lanAccess) throw new Error('归因实例只允许监听 127.0.0.1，不能启用 --lan-access')
  if (analysisWorkspace && options.unsafeNoAuth) throw new Error('归因实例不能启用 --unsafe-no-auth')
  if (options.pluginNodeModules) throw new Error('实例必须使用标准 Runtime 镜像内的依赖，不支持宿主 --plugin-node-modules')
  if (!analysisWorkspace && healthPath !== undefined && !isSitePath(healthPath)) throw new Error('无效实例 Web 基址')
  validateTrustedHost(trustedHost)
  if (imageFingerprint && !/^sha256:[0-9a-f]{64}$/.test(imageFingerprint)) throw new Error('镜像构建指纹格式无效，不能确定只读安装 fallback 卷')
  if (imageId && !/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error('镜像 ID 格式无效，不能确定只读安装 fallback 卷')
}

function templateVolumes(volumes: Mount[], { evaluationWait, nativeHome, workspaceEnv, analysisWorkspace, bindHome }: ManagedComposeOptions,
  homeVolume: string, fallbackVolume: string) {
  return volumes.flatMap(mount => {
    const { source, target } = mount
    if (!evaluationWait && target === '/opt/harness-evaluation/evaluation-wait.mjs') return []
    if (nativeHome && [harnessWorkspacePath, harnessWorkspacePath + '/.env', '/opt/dsh-presets', '/opt/dsh-managed',
      '/var/lib/dsh/AGENTS.md'].includes(target)) return []
    if (target === harnessWorkspacePath + '/.env' && (!workspaceEnv || analysisWorkspace)) return []
    if (analysisWorkspace && ['/opt/dsh-presets', '/opt/dsh-managed'].includes(target)) return []
    if (analysisWorkspace && target === harnessWorkspacePath) {
      return [binding('${DSH_ANALYSIS_WORKSPACE_HOST:?归因 Run 根由启动器注入}', analysisWorkspacePath)]
    }
    if (source === 'dsh-verification-home') {
      return [bindHome ? binding('${DSH_HOME_HOST:?实例 HOME 路径由启动器注入}', target, false) : { ...mount, source: homeVolume }]
    }
    if (source === 'dsh-verification-trusted-fallback') return [{ ...mount, source: fallbackVolume }]
    if (source.startsWith('./')) return [{ ...mount, source: literal(join(adapter, source.slice(2))) }]
    return [mount]
  })
}

function attachAssetMounts(service: WorkspaceService, options: ManagedComposeOptions) {
  const { assetLoadDirectory, analysisWorkspace, nativeHome } = options
  const modules = service.volumes.find(mount => mount.target === '/var/lib/dsh/profiles/web/node_modules')
  if (modules) modules.source = literal(options.profileModules ?? join(adapter, 'verification-home-controls/module-deny'))
  service.volumes.push(binding('${DSH_MODEL_RUNTIME_HOST:?模型授权插件由启动器注入}', '/opt/harness-model-runtime/model-runtime.mjs'),
    binding('${DSH_MODEL_PATCH_HOST:?模型授权 Patch 由启动器注入}', modelPatch))
  if (assetLoadDirectory) service.volumes.push(binding(literal(assetLoadDirectory), '/opt/harness-asset-load'))
  if (options.harnessRuntime && !analysisWorkspace) service.volumes.push(
    binding('${DSH_MODEL_BINDING_HOST:?角色绑定插件由启动器注入}', '/opt/harness-model-runtime/model-binding-runtime.mjs'),
    binding('${DSH_CANDIDATE_SOURCE_HOST:?Candidate 来源由启动器注入}', '/opt/harness-candidate'))
  if (options.managedPatchCompat) service.volumes.push(binding('${DSH_RUNTIME_MANAGED_PATCH_HOST:?兼容 Patch 由启动器注入}', '/opt/dsh-profile-compat/managed.patch.yml'))
  for (const mount of nativeHome?.mounts ?? []) service.volumes.push(binding(literal(mount.source), literal(mount.target)))
  if (!analysisWorkspace) for (const mount of options.dependencyMounts ?? []) service.volumes.push(binding(literal(mount.source), literal(mount.target)))
}

function attachTaskTemporary(service: WorkspaceService, { taskTemporary, analysisWorkspace }: ManagedComposeOptions) {
  if (!taskTemporary) return {}
  const guest = projectWorkspacePath + '/.tmp/' + basename(taskTemporary)
  const environment = taskTemporaryEnvironment(guest)
  service.tmpfs = (service.tmpfs ?? []).filter(path => path.split(':', 1)[0] !== '/tmp')
  const source = literal(taskTemporary)
  const mounts = ['/tmp', guest].map(target => ({ ...binding(source, target, false), bind: { create_host_path: false } }))
  service.volumes.push(...mounts)
  if (analysisWorkspace) {
    service.volumes.push(binding(literal(dirname(dirname(taskTemporary))), projectWorkspacePath))
  }
  service.environment.push(...Object.entries(environment).map(([name, value]) => `${name}=${value}`))
  return environment
}

function attachWorkspace(service: WorkspaceService, compose: Record<string, unknown>, options: ManagedComposeOptions, healthPath: string) {
  const { analysisWorkspace, nativeHome, nativeTask, runtimeSecret } = options
  const temporaryEnvironment = attachTaskTemporary(service, options)
  if (!analysisWorkspace) service.environment.push(`${managedWebBasePathEnv}=${healthPath}`)
  if (runtimeSecret) {
    delete service.env_file
    service.secrets = ['hep_runtime_environment']
    compose.secrets = { hep_runtime_environment: { file: './runtime-environment.secret.json' } }
  } else service.environment.push(...[...new Set(options.runtimeEnvNames)]
    .filter(name => name !== managedWebBasePathEnv && !Object.hasOwn(temporaryEnvironment, name)))
  if (analysisWorkspace) service.working_dir = analysisWorkspacePath
  else if (options.projectWorkspace) {
    service.volumes.push(binding('${DSH_PROJECT_WORKSPACE_HOST:?业务工作副本由启动器注入}', projectWorkspacePath, options.projectWorkspaceReadOnly === true))
    service.working_dir = projectWorkspacePath
    if (!options.projectWorkspaceReadOnly) {
      service.environment[service.environment.indexOf('DSH_PERMISSION_MODE=read-only')] = 'DSH_PERMISSION_MODE=workspace-write'
    }
  } else if (nativeHome) {
    if (!nativeTask) throw new Error('原生 HOME 实例缺少只读任务工作区')
    service.working_dir = '/work/task'
    service.volumes.push(binding(literal(nativeTask), service.working_dir))
  }
}

function managedWebPatches(compose: Record<string, unknown>, options: ManagedComposeOptions) {
  const { analysisWorkspace, nativeHome, assetLoadDirectory, lanAccess } = options
  const declared: unknown = compose['x-hep-web-patches']
  if (!Array.isArray(declared) || !declared.length
    || declared.some(patch => typeof patch !== 'string' || !patch || patch.startsWith('--'))) {
    throw new Error('Compose 模板的 x-hep-web-patches 声明无效')
  }
  delete compose['x-hep-web-patches']
  const patches = analysisWorkspace || nativeHome ? declared.filter(path => !path.startsWith('${DSH_MANAGED_PATCH:')) : declared
  if (analysisWorkspace && patches.length !== declared.length - 1) throw new Error('Compose 模板缺少业务 managed patch')
  if (analysisWorkspace) {
    const mountedWeb = patches.indexOf(compatibility + '/web-base-path.patch.yml')
    if (mountedWeb >= 0) patches.splice(mountedWeb, 1)
  }
  if (options.scheduleCompat) patches.push('/opt/dsh-adapter/schedule-compat/cordis.patch.yml')
  if (assetLoadDirectory) patches.push('/opt/dsh-adapter/instance-load.patch.yml')
  if (options.unsafeNoAuth) patches.push(compatibility + '/web-unsafe-no-auth.patch.yml')
  if (options.skipTestingNotice) patches.push(compatibility + '/web-skip-testing-notice.patch.yml')
  if (!analysisWorkspace) patches.push(compatibility + '/web-disable-hmr.patch.yml')
  if (lanAccess) patches.push(compatibility + '/lan-listen.patch.yml')
  patches.push('/opt/dsh-adapter/runtime-model.patch.yml', modelPatch)
  return patches
}

function fallbackVolumeName({ imageId, imageFingerprint, fallbackOrigin, project }: ManagedComposeOptions) {
  if (fallbackOrigin?.volume != null) return fallbackOrigin.volume
  const suffix = !imageId && imageFingerprint ? '-' + imageFingerprint.slice(7, 19) : ''
  return project + '-fallback' + suffix
}

export function renderManagedCompose(options: ManagedComposeOptions): string {
  const { name, project, workspaceId, port, nativeHome, lanAccess, trustedHost, bindHome,
    imageId, fallbackOrigin, runtimeSecret, assetLoadDirectory } = options
  const healthPath = options.healthPath ?? (options.analysisWorkspace ? '/' : '/assistant/')
  const legacy = project === 'dsh-dev-' + name
  validateManagedComposeOptions(options, legacy)

  const compose = load(options.template)
  const init = compose?.services?.['home-init']
  if (!init || !compose.services.dsh) throw new Error('Compose 模板必须定义 home-init 和 dsh 两个服务')
  if (nativeHome) init.environment.push('DSH_NATIVE_HARNESS_HOME=1')
  const service = runtimeComposeService(compose.services.dsh)
  const fallbackVolume = fallbackVolumeName(options)
  const homeVolume = project + '-home'
  compose.name = project
  compose.services.dsh = service
  compose.volumes = { [fallbackVolume]: imageId ? { name: fallbackVolumeReference } : {},
    ...(!bindHome ? { [homeVolume]: {} } : {}) }
  if (fallbackOrigin) compose[fallbackOriginField] = fallbackOrigin

  for (const entry of [init, service]) {
    entry.volumes = templateVolumes(entry.volumes, options, homeVolume, fallbackVolume)
  }

  service.container_name = legacy ? name : project + '-dsh'
  service.network_mode = 'host'
  service.extra_hosts = ['host.docker.internal:host-gateway']
  if (!legacy) {
    const labels = { 'io.hep.workspace': workspaceId, 'io.hep.instance': name }
    init.labels = service.labels = labels
    for (const volume of Object.values(compose.volumes) as Record<string, unknown>[]) volume.labels = labels
    compose.networks = { default: { labels } }
  }

  attachAssetMounts(service, options)
  attachWorkspace(service, compose, options, healthPath)
  const patches = managedWebPatches(compose, options)
  Object.assign(service, webLaunch({ patches, port, host: lanAccess ? undefined : '127.0.0.1',
    trustedHosts: trustedHost ? [trustedHost] : [], environmentLoader: runtimeSecret ? '/opt/dsh-adapter/runtime-environment.mts' : undefined }))
  service.healthcheck = runtimeComposeHealthcheck(port, healthPath)
  if (assetLoadDirectory) service.healthcheck.test = ['CMD', 'node', '/opt/dsh-adapter/instance-healthcheck.mts', String(port), healthPath]
  return dump(compose, { lineWidth: -1, noRefs: true })
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { process.stdout.write(renderManagedCompose(JSON.parse(readFileSync(0, 'utf8')))) }
  catch (error) { console.error((error as Error).message); process.exitCode = 1 }
}
