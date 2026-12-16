import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { harnessWorkspacePath, projectWorkspacePath, runtimeComposeHealthcheck, runtimeComposeService, sdkLaunch, webLaunch } from './instance-compose.mts'
import type { NativeStandalonePaths } from '../../../platform/plugin/src/standalone/source.ts'
import { standaloneAdapterFiles } from './runtime-role.mts'

export const standaloneRuntime = '/opt/dsh-standalone'
export const standaloneBootstrap = standaloneRuntime + '/standalone-bootstrap.js'
export const standaloneHome = '/var/lib/dsh'
const homeState = standaloneHome + '/standalone'
const sdkInputPath = '/opt/hep-sdk-input.json'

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
  nativeHome?: NativeStandalonePaths
  bundledAdapter?: boolean
}

export function standaloneUrl(host: string, port: number) {
  return new URL('http://' + host + ':' + port + '/assistant/').href
}

const escape = (value: string) => value.replaceAll('$', '$$$$')
const bind = (source: string, target: string, readOnly = true) => ({
  type: 'bind', source: escape(source), target, read_only: readOnly, bind: { create_host_path: false },
})

function standaloneMounts({ root, harness, writable, nativeHome, bundledAdapter }: StandaloneLaunch, home: string, sdkInputFile?: string) {
  const base = [bind(harness, '/opt/standalone/harness'), bind(harness, '/opt/harness-candidate')]
  if (bundledAdapter) base.push(...standaloneAdapterFiles.map(file =>
    bind(join(root, 'runtime/standalone-adapter', file), join(standaloneRuntime, file))))
  if (!nativeHome) base.push(bind(join(harness, 'dsh/workspace'), harnessWorkspacePath))
  base.push(bind(home, standaloneHome, false))
  const project = writable || nativeHome ? bind(join(root, 'state/project-workspace'), projectWorkspacePath, !writable) : undefined
  if (project) base.push(project)
  const assets = nativeHome ? [
    bind(join(harness, 'dsh/AGENTS.md'), standaloneHome + '/AGENTS.md'),
    ...['skills', 'references'].filter(name => existsSync(join(harness, 'dsh', name)))
      .map(name => bind(join(harness, 'dsh', name), standaloneHome + '/' + name)),
    bind(join(home, 'standalone/native-bundle'), standaloneHome + '/' + nativeHome.bundle.slice('dsh/'.length)),
  ] : [bind(join(home, 'standalone/managed'), '/opt/dsh-managed'), bind(join(home, 'standalone/presets'), '/opt/dsh-presets')]
  if (sdkInputFile) assets.push(bind(sdkInputFile, sdkInputPath))
  return { base, assets, cwd: project?.target ?? harnessWorkspacePath }
}

export function standaloneCompose(options: StandaloneLaunch, sdkInputFile?: string) {
  const { root, project, image, uid, gid, owner, profile, port, host, writable } = options
  const sdk = profile === 'sdk'
  const webUrl = sdk ? undefined : new URL(standaloneUrl(host, port))
  const advertisedHost = webUrl?.hostname.replace(/\.$/, '')
  const loopbackHost = advertisedHost === 'localhost' ? '127.0.0.1'
    : advertisedHost && isIPv4(advertisedHost) && advertisedHost.startsWith('127.') ? advertisedHost : undefined
  // 容器内监听供 bridge 健康检查使用，Docker 只向所选宿主环回发布本地入口。
  const portMapping = (loopbackHost ? loopbackHost + ':' : '') + port + ':' + port
  const home = join(root, 'state/home')
  const labels = { 'io.hep.standalone': owner }
  const { base: baseMounts, assets, cwd } = standaloneMounts(options, home, sdkInputFile)
  const common = runtimeComposeService({
    labels, image, working_dir: cwd, environment: {
      HOME: standaloneHome, DSH_HOME: standaloneHome, STANDALONE_ROOT: '/opt/standalone',
      STANDALONE_RUNTIME: standaloneRuntime, STANDALONE_PROFILE: profile,
      STANDALONE_UID: String(uid), STANDALONE_GID: String(gid),
      DSH_TELEMETRY_DISABLED: '1', DSH_WORKSPACE_PATH: cwd, DSH_PERMISSION_MODE: writable ? 'workspace-write' : 'read-only',
    },
  })
  const environmentLoader = standaloneRuntime + '/runtime-environment.mts'
  const bundledLoader = join(root, 'runtime/runtime-environment.mts')
  const sdkInput = sdkInputFile ? sdkInputPath : homeState + '/input.json'
  const startup = webUrl ? webLaunch({
      environmentLoader, port, patches: [homeState + '/runtime.patch.yml'],
      publicUrl: webUrl.href, trustedHosts: [...new Set([host + ':' + port, '127.0.0.1:' + port, 'localhost:' + port])],
    }) : sdkLaunch(standaloneRuntime, homeState + '/sdk-options.json', sdkInput)
  return {
    name: project,
    services: {
      'home-init': {
        ...common, volumes: baseMounts, user: '0:0', network_mode: 'none', entrypoint: ['/bin/sh', '-c'],
        secrets: [
          { source: 'standalone_seed', target: '/opt/standalone/config/seed/standalone.json' },
          { source: 'standalone_environment', target: '/opt/standalone/config/seed/environment.llm-api-key' },
        ],
        command: ['node ' + standaloneBootstrap + ' init && chown -R $$STANDALONE_UID:$$STANDALONE_GID ' + standaloneHome],
      },
      dsh: {
        ...common, ...startup, user: uid + ':' + gid,
        volumes: [...baseMounts, ...assets,
          bind(join(home, 'profiles/node_modules'), '/opt/node_modules'),
          ...(existsSync(bundledLoader) ? [bind(bundledLoader, environmentLoader)] : [])],
        environment: { ...common.environment, NODE_USE_ENV_PROXY: '1', HEP_RUNTIME_ENVIRONMENT_FILE: homeState + '/environment.llm-api-key',
          ...(sdk ? { HARNESS_SDK_OPTIONS: homeState + '/sdk-options.json',
            ...(options.offlineKnowledge ? { DSH_WEB_FETCH_PROVIDER: 'harness-offline-knowledge' } : {}) }
            : { HEP_RUNTIME_BIND_BRIDGE: '1' }) },
        env_file: [{ path: escape(join(root, 'config/deployment.env')), required: true }, { path: escape(join(root, '.env')), required: false }],
        depends_on: { 'home-init': { condition: 'service_completed_successfully' } },
        ...(!sdk ? { restart: 'unless-stopped', ports: [portMapping],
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
