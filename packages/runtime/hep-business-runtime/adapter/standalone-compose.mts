import { basename, join } from 'node:path'
import { existsSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { harnessWorkspacePath, projectWorkspacePath, runtimeComposeService, sdkLaunch,
  taskTemporaryEnvironment, webLaunch } from './instance-compose.mts'
import type { NativeStandalonePaths } from './standalone/source.mts'
import type { projectSdkControl } from './sdk-control-profile.mts'
import { standaloneSdkAdapterMount, standaloneSdkBootstrapFile, standaloneSdkProfileFiles } from './standalone-sdk-adapter.mts'
import { installedPluginProfilePath } from './standalone/plugin-profile.mts'
import { pluginReleaseEnvironment, type PluginObservation } from './standalone/plugin-observation.mts'

export const standaloneRuntime = '/opt/dsh-standalone'
const adapterMountPath = standaloneRuntime + '/adapter'
export function standaloneBootstrap({ runtimeAdapterPath }: StandaloneLaunch) {
  const runtime = runtimeAdapterPath ? adapterMountPath : standaloneRuntime
  return join(runtime, standaloneSdkBootstrapFile)
}
export const standaloneHome = '/var/lib/dsh'
const homeState = standaloneHome + '/standalone'
const environmentLoader = standaloneRuntime + '/runtime-environment.mts'

const standaloneWebReadiness = `
const { createHash, randomBytes } = require('node:crypto')
const { get } = require('node:http')
const { networkInterfaces } = require('node:os')
const [port, address] = process.argv.slice(1)
const browser = new URL(address)
const hostname = Object.values(networkInterfaces()).flat().find(entry => entry.family === 'IPv4' && !entry.internal)?.address
const signal = AbortSignal.timeout(2500)

function readResponse(path, headers) {
  return new Promise((resolve, reject) => {
    const fail = error => reject(new Error(path + '：' + (signal.aborted ? '探测超时' : error.message)))
    const request = get({ hostname, port, path, signal, agent: false, headers: { Host: browser.host, ...headers } })
    request.once('response', response => {
      response.once('end', () => resolve({ response, upgraded: false }))
      response.once('error', fail)
      response.resume()
    })
    request.once('upgrade', (response, socket) => {
      resolve({ response, upgraded: true })
      socket.destroy()
    })
    request.once('error', fail)
  })
}

async function check() {
  if (!hostname) throw new Error('Docker 网桥上未找到 IPv4 地址')
  const { response: page } = await readResponse(browser.pathname, { Accept: 'text/html' })
  if (page.statusCode !== 200) throw new Error(browser.pathname + ' 返回 HTTP ' + page.statusCode + '，期望 200')
  const mediaType = String(page.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (mediaType !== 'text/html') throw new Error(browser.pathname + ' 未返回 HTML')

  const path = new URL('api/remote.mux', browser).pathname
  const key = randomBytes(16).toString('base64')
  const { response, upgraded } = await readResponse(path, {
    Origin: browser.origin, Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key,
  })
  if (response.statusCode !== 101) throw new Error(path + ' WebSocket 握手返回 HTTP ' + response.statusCode + '，期望 101')
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const connection = String(response.headers.connection || '').toLowerCase().split(',').map(token => token.trim())
  if (!upgraded || !connection.includes('upgrade') || response.headers.upgrade?.toLowerCase() !== 'websocket'
    || response.headers['sec-websocket-accept'] !== accept) throw new Error(path + ' WebSocket 101 握手响应无效')
}

check().catch(error => {
  console.error('独立 Web 未就绪：' + error.message)
  process.exitCode = 1
})
`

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
  nativeHome?: NativeStandalonePaths
  sdkInputFile?: string
  taskTemporaryDirectory?: string
  offlineKnowledge?: boolean
  runtimeAdapterPath?: string
  sdkAdapterPath?: string
  sdkAdapterIncludesProfile?: boolean
  sdkAdapterIncludesBootstrap?: boolean
  pluginProfile?: string
  pluginObservation?: PluginObservation
}

export function standaloneHostHome({ root, nativeHome }: StandaloneLaunch) {
  return join(root, nativeHome?.home === 'dsh-home' ? 'harness/dsh-home' : 'state/home')
}

export function standaloneHostProfile(options: StandaloneLaunch) {
  return join(standaloneHostHome(options), 'standalone/profile')
}

export function standaloneHostWorkspace({ root, nativeHome }: StandaloneLaunch) {
  return join(root, nativeHome?.home === 'dsh-home' ? 'project-workspace' : 'state/project-workspace')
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

function standaloneBaseMounts(options: StandaloneLaunch, home: string, controlled: boolean) {
  const { harness, nativeHome, profile, writable, runtimeAdapterPath } = options
  return [
    bind(harness, '/opt/standalone/harness'), bind(harness, '/opt/harness-candidate'),
    ...(!nativeHome ? [bind(join(harness, 'dsh/workspace'), harnessWorkspacePath)] : []),
    bind(home, standaloneHome, false),
    ...(nativeHome?.home === 'dsh-home'
      ? [bind(standaloneHostProfile(options), join(standaloneHome, 'profiles', profile), controlled)] : []),
    ...(writable || nativeHome ? [bind(standaloneHostWorkspace(options), projectWorkspacePath, !writable)] : []),
    ...(runtimeAdapterPath ? [bind(runtimeAdapterPath, adapterMountPath)] : []),
    ...sdkProfileMounts(options),
  ]
}

function taskMounts(options: StandaloneLaunch, home: string, baseMounts: ReturnType<typeof bind>[]) {
  const { harness, nativeHome, taskTemporaryDirectory } = options
  const harnessMounts = nativeHome ? [
    bind(join(harness, nativeHome.home, 'AGENTS.md'), standaloneHome + '/AGENTS.md'),
    ...['skills', 'references'].filter(name => existsSync(join(harness, nativeHome.home, name)))
      .map(name => bind(join(harness, nativeHome.home, name), standaloneHome + '/' + name)),
    bind(join(home, 'standalone/native-bundle'), standaloneHome + '/' + nativeHome.bundle.slice(nativeHome.home.length + 1)),
  ] : [bind(join(home, 'standalone/managed'), '/opt/dsh-managed'),
    bind(join(home, 'standalone/presets'), '/opt/dsh-presets')]
  const mounts = [...baseMounts, ...harnessMounts, ...releasedProfileMounts(options)]
  if (!taskTemporaryDirectory) return { mounts, environment: {} }
  const temporary = join(projectWorkspacePath, '.tmp', basename(taskTemporaryDirectory))
  const temporaryMounts = [bind(taskTemporaryDirectory, temporary, false), bind(taskTemporaryDirectory, '/tmp', false)]
  return { mounts: [...mounts, ...temporaryMounts], environment: taskTemporaryEnvironment(temporary) }
}

function releasedProfileMounts({ root, profile, pluginProfile }: StandaloneLaunch) {
  if (!pluginProfile) return []
  const installation = installedPluginProfilePath(root, pluginProfile)
  const destination = join(standaloneHome, 'profiles', profile)
  return ['package.json', 'node_modules'].map(path => bind(join(installation, path), join(destination, path)))
}

function releasedProfileEnvironment({ profile, pluginObservation }: StandaloneLaunch) {
  return profile === 'web' && pluginObservation ? { [pluginReleaseEnvironment]: JSON.stringify(pluginObservation) } : {}
}

function standaloneStartup(options: StandaloneLaunch, webUrl: URL | undefined, adapterDirectory: string, sdkInput: string) {
  if (!webUrl) return sdkLaunch(adapterDirectory, homeState + '/sdk-options.json', sdkInput)
  const { nativeHome, runtimeAdapterPath, host, port } = options
  return webLaunch({
    environmentLoader: runtimeAdapterPath ? join(adapterMountPath, 'runtime-environment.mts') : environmentLoader,
    port, patches: [...(nativeHome?.home === 'dsh-home' ? [homeState + '/model.patch.yml'] : []), homeState + '/runtime.patch.yml'],
    publicUrl: webUrl.href, trustedHosts: [...new Set([host + ':' + port, '127.0.0.1:' + port, 'localhost:' + port])],
  })
}

export function standaloneCompose(options: StandaloneLaunch, controlled?: ControlledSdkLaunch) {
  const { root, project, image, uid, gid, owner, profile, port, host, writable, nativeHome, runtimeAdapterPath, sdkAdapterPath } = options
  const sdk = profile === 'sdk'
  if (controlled && (!sdk || writable || !sdkAdapterPath)) throw new Error('受控运行要求具备适配器的只读 SDK 实例')
  const webUrl = sdk ? undefined : new URL(standaloneUrl(host, port))
  const cwd = writable || nativeHome ? projectWorkspacePath : harnessWorkspacePath
  const home = standaloneHostHome(options)
  const sdkInput = options.sdkInputFile ? '/opt/harness-sdk/input.json' : homeState + '/input.json'
  const labels = { 'io.hep.standalone': owner }
  const adapter = adapterMount(options)
  const adapterVolumes = adapter.source ? [bind(adapter.source, adapter.target)] : []
  const baseMounts = standaloneBaseMounts(options, home, Boolean(controlled))
  const task = taskMounts(options, home, baseMounts)
  const common = runtimeComposeService({
    labels, image, working_dir: cwd, environment: {
      HOME: standaloneHome, DSH_HOME: standaloneHome, STANDALONE_ROOT: '/opt/standalone',
      STANDALONE_RUNTIME: runtimeAdapterPath ? adapterMountPath : standaloneRuntime, STANDALONE_PROFILE: profile,
      ...(runtimeAdapterPath ? { STANDALONE_DEPENDENCIES_ROOT: standaloneRuntime } : {}),
      STANDALONE_UID: String(uid), STANDALONE_GID: String(gid),
      DSH_TELEMETRY_DISABLED: '1', DSH_WORKSPACE_PATH: cwd, DSH_PERMISSION_MODE: writable ? 'workspace-write' : 'read-only',
    },
  })
  Object.assign(common.environment, task.environment)
  if (controlled) return controlledSdkCompose(options, controlled, common, [...task.mounts, ...adapterVolumes])
  const startup = standaloneStartup(options, webUrl, adapter.directory, sdkInput)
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
        volumes: [...task.mounts, bind(join(home, 'profiles/node_modules'), '/opt/node_modules'), ...adapterVolumes,
          ...(options.sdkInputFile ? [bind(options.sdkInputFile, sdkInput)] : [])],
        environment: { ...common.environment, ...releasedProfileEnvironment(options), NODE_USE_ENV_PROXY: '1', HEP_RUNTIME_ENVIRONMENT_FILE: homeState + '/environment.llm-api-key',
          ...(sdk ? { HARNESS_SDK_OPTIONS: homeState + '/sdk-options.json',
            ...(options.offlineKnowledge ? { DSH_WEB_FETCH_PROVIDER: 'harness-offline-knowledge' } : {}) }
            : { HEP_RUNTIME_BIND_BRIDGE: '1' }) },
        env_file: [{ path: escape(join(root, 'config/deployment.env')), required: true }, { path: escape(join(root, '.env')), required: false }],
        depends_on: { 'home-init': { condition: 'service_completed_successfully' } },
        ...(webUrl ? {
          restart: 'unless-stopped',
          ports: [webPortMapping(webUrl, port)],
          healthcheck: { test: ['CMD', 'node', '-e', standaloneWebReadiness, String(port), webUrl.href],
            interval: '2s', timeout: '3s', start_period: '180s', retries: 30 },
        } : {}),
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

type StandaloneComposeService = ReturnType<typeof runtimeComposeService<{
  image: string
  working_dir: string
  labels: Record<string, string>
  environment: Record<string, string | undefined>
}>>

function controlledSdkCompose(options: StandaloneLaunch, controlled: ControlledSdkLaunch,
  common: StandaloneComposeService, taskMounts: ReturnType<typeof bind>[]) {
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
          ...(options.taskTemporaryDirectory ? [] : ['/tmp:rw,exec,nosuid,nodev,size=64m,mode=1777']),
          `/opt/node_modules:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=${uid},gid=${gid}`,
        ],
        extra_hosts: ['host.docker.internal:host-gateway'],
      },
    },
    networks: { default: { labels: common.labels } },
  }
}
