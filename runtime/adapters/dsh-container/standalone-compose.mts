import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { harnessWorkspacePath, projectWorkspacePath, runtimeComposeHealthcheck, runtimeComposeService, sdkLaunch, webLaunch } from './instance-compose.mts'
import type { projectSdkControl } from './sdk-control-profile.mts'
import { standaloneSdkAdapterMount, standaloneSdkBootstrapFile, standaloneSdkProfileFiles } from './standalone-sdk-adapter.mts'

export const standaloneRuntime = '/opt/dsh-standalone'
const adapterMountPath = standaloneRuntime + '/adapter'
export function standaloneBootstrap({ runtimeAdapterPath }: StandaloneLaunch) {
  const runtime = runtimeAdapterPath ? adapterMountPath : standaloneRuntime
  return join(runtime, standaloneSdkBootstrapFile)
}
export const standaloneHome = '/var/lib/dsh'
const homeState = standaloneHome + '/standalone'
const environmentLoader = standaloneRuntime + '/runtime-environment.mts'

export interface StandaloneLaunch {
  root: string
  harness: string
  project: string
  image: string
  uid: number
  gid: number
  owner: string
  profile: 'web' | 'sdk'
  port: number
  host: string
  writable: boolean
  offlineKnowledge?: boolean
  runtimeAdapterPath?: string
  sdkAdapterPath?: string
  sdkAdapterIncludesProfile?: boolean
  sdkAdapterIncludesBootstrap?: boolean
}

const escape = (value: string) => value.replaceAll('$', '$$$$')
const bind = (source: string, target: string, readOnly = true) => ({
  type: 'bind', source: escape(source), target, read_only: readOnly, bind: { create_host_path: false },
})

type ControlledSdkLaunch = { options: string; input: string; projection: ReturnType<typeof projectSdkControl> }

export function standaloneSdkContainerName(operationId: string) {
  return 'hep-sdk-' + operationId
}

export function standaloneUrl(host: string, port: number) {
  return new URL('http://' + host + ':' + port + '/assistant/').href
}

function adapterMount({ root, profile, runtimeAdapterPath, sdkAdapterPath }: StandaloneLaunch) {
  if (profile === 'sdk' && sdkAdapterPath) {
    return { directory: standaloneSdkAdapterMount, source: sdkAdapterPath, target: standaloneSdkAdapterMount }
  }
  if (runtimeAdapterPath) return { directory: adapterMountPath }
  const source = join(root, 'runtime/runtime-environment.mts')
  return { directory: standaloneRuntime, source: existsSync(source) ? source : undefined, target: environmentLoader }
}

function webPortMapping(url: URL | undefined, port: number) {
  const host = url?.hostname.replace(/\.$/, '')
  const local = host === 'localhost' ? '127.0.0.1' : host && isIPv4(host) && host.startsWith('127.') ? host : undefined
  return (local ? local + ':' : '') + port + ':' + port
}

function sdkProfileMounts({ profile, runtimeAdapterPath, sdkAdapterPath, sdkAdapterIncludesProfile, sdkAdapterIncludesBootstrap }: StandaloneLaunch) {
  if (runtimeAdapterPath || profile !== 'sdk' || !sdkAdapterPath || !sdkAdapterIncludesProfile) return []
  const files = [...standaloneSdkProfileFiles, ...(sdkAdapterIncludesBootstrap ? [standaloneSdkBootstrapFile] : [])]
  return files.map(file => bind(join(sdkAdapterPath, file), join(standaloneRuntime, file)))
}

export function standaloneCompose(options: StandaloneLaunch, controlled?: ControlledSdkLaunch) {
  const { root, harness, project, image, uid, gid, owner, profile, port, host, writable, runtimeAdapterPath, sdkAdapterPath } = options
  const sdk = profile === 'sdk'
  if (controlled && (!sdk || writable || !sdkAdapterPath)) throw new Error('受控运行要求具备适配器的只读 SDK 实例')
  const webUrl = sdk ? undefined : new URL(standaloneUrl(host, port))
  const cwd = writable ? projectWorkspacePath : harnessWorkspacePath
  const home = join(root, 'state/home')
  const labels = { 'io.hep.standalone': owner }
  const adapter = adapterMount(options)
  const adapterVolumes = adapter.source ? [bind(adapter.source, adapter.target)] : []
  const baseMounts = [
    bind(harness, '/opt/standalone/harness'), bind(harness, '/opt/harness-candidate'),
    bind(join(harness, 'dsh/workspace'), harnessWorkspacePath), bind(home, standaloneHome, false),
    ...(writable ? [bind(join(root, 'state/project-workspace'), projectWorkspacePath, false)] : []),
    ...(runtimeAdapterPath ? [bind(runtimeAdapterPath, adapterMountPath)] : []),
    ...sdkProfileMounts(options),
  ]
  const common = runtimeComposeService({
    labels, image, working_dir: cwd, environment: {
      HOME: standaloneHome, DSH_HOME: standaloneHome, STANDALONE_ROOT: '/opt/standalone',
      STANDALONE_RUNTIME: runtimeAdapterPath ? adapterMountPath : standaloneRuntime, STANDALONE_PROFILE: profile,
      ...(runtimeAdapterPath ? { STANDALONE_DEPENDENCIES_ROOT: standaloneRuntime } : {}),
      STANDALONE_UID: String(uid), STANDALONE_GID: String(gid),
      DSH_TELEMETRY_DISABLED: '1', DSH_WORKSPACE_PATH: cwd, DSH_PERMISSION_MODE: writable ? 'workspace-write' : 'read-only',
    },
  })
  const taskMounts = [...baseMounts, bind(join(home, 'standalone/managed'), '/opt/dsh-managed'),
    bind(join(home, 'standalone/presets'), '/opt/dsh-presets')]
  if (controlled) return controlledSdkCompose(options, controlled, common, [...taskMounts, ...adapterVolumes])
  const startup = webUrl ? webLaunch({
      environmentLoader: runtimeAdapterPath ? join(adapterMountPath, 'runtime-environment.mts') : environmentLoader,
      port, patches: [homeState + '/runtime.patch.yml'],
      publicUrl: webUrl.href, trustedHosts: [...new Set([host + ':' + port, '127.0.0.1:' + port, 'localhost:' + port])],
    }) : sdkLaunch(adapter.directory, homeState + '/sdk-options.json', homeState + '/input.json')
  return {
    name: project,
    services: {
      'home-init': {
        ...common, volumes: baseMounts, user: '0:0', network_mode: 'none', entrypoint: ['/bin/sh', '-c'],
        secrets: [
          { source: 'standalone_seed', target: '/opt/standalone/config/seed/standalone.json' },
          { source: 'standalone_environment', target: '/opt/standalone/config/seed/environment.llm-api-key' },
        ],
        command: ['node ' + standaloneBootstrap(options) + ' init && chown -R $$STANDALONE_UID:$$STANDALONE_GID ' + standaloneHome],
      },
      dsh: {
        ...common, ...startup, user: uid + ':' + gid,
        volumes: [...taskMounts, bind(join(home, 'profiles/node_modules'), '/opt/node_modules'), ...adapterVolumes],
        environment: { ...common.environment, NODE_USE_ENV_PROXY: '1', HEP_RUNTIME_ENVIRONMENT_FILE: homeState + '/environment.llm-api-key',
          ...(sdk ? { HARNESS_SDK_OPTIONS: homeState + '/sdk-options.json',
            ...(options.offlineKnowledge ? { DSH_WEB_FETCH_PROVIDER: 'harness-offline-knowledge' } : {}) }
            : { HEP_RUNTIME_BIND_BRIDGE: '1' }) },
        env_file: [{ path: escape(join(root, 'config/deployment.env')), required: true }, { path: escape(join(root, '.env')), required: false }],
        depends_on: { 'home-init': { condition: 'service_completed_successfully' } },
        ...(!sdk ? { restart: 'unless-stopped', ports: [webPortMapping(webUrl, port)],
          healthcheck: runtimeComposeHealthcheck(port, '/assistant/', { interval: '2s', timeout: '3s', start_period: '180s', retries: 30 }, { host: 'bridge-ipv4' }) } : {}),
        extra_hosts: ['host.docker.internal:host-gateway'],
      },
    },
    secrets: {
      standalone_seed: { file: escape(join(root, 'config/seed/standalone.json')) },
      standalone_environment: { file: escape(join(root, 'config/seed/environment.llm-api-key')) },
    },
    networks: { default: { labels } },
  }
}

function controlledSdkCompose(options: StandaloneLaunch, controlled: ControlledSdkLaunch,
  common: ReturnType<typeof runtimeComposeService>, taskMounts: ReturnType<typeof bind>[]) {
  const { project, uid, gid } = options
  const optionsFile = '/opt/harness-sdk/options.json', inputFile = '/opt/harness-sdk/input.json'
  return {
    name: project,
    services: {
      dsh: {
        ...common, ...sdkLaunch(standaloneSdkAdapterMount, optionsFile, inputFile), user: uid + ':' + gid, read_only: true,
        container_name: standaloneSdkContainerName(controlled.projection.control.operationId),
        volumes: [...taskMounts,
          bind(controlled.options, optionsFile), bind(controlled.input, inputFile),
          ...controlled.projection.mounts.map(({ source, target }) => bind(source, target))],
        environment: { ...common.environment, NODE_USE_ENV_PROXY: '1', HEP_RUNTIME_ENVIRONMENT_FILE: homeState + '/environment.llm-api-key',
          HARNESS_SDK_OPTIONS: optionsFile, ...(options.offlineKnowledge ? { DSH_WEB_FETCH_PROVIDER: 'harness-offline-knowledge' } : {}) },
        tmpfs: [
          '/tmp:rw,exec,nosuid,nodev,size=64m,mode=1777',
          `/opt/node_modules:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=${uid},gid=${gid}`,
        ],
        extra_hosts: ['host.docker.internal:host-gateway'],
      },
    },
    networks: { default: { labels: common.labels } },
  }
}
