import template from './instance.compose.json' with { type: 'json' }

export const dshCliPath = '/opt/dsh/apps/cli/lib/bin.js'
export const harnessWorkspacePath = '/work/harness/workspace'
export const projectWorkspacePath = '/work/project'
export const instanceComposeStartTimeoutMs = 360_000
export const fallbackOriginField = 'x-hep-trusted-fallback-origin'
export const fallbackVolumeReference = '${DSH_FALLBACK_VOLUME:?镜像派生卷由启动器注入}'

export function taskTemporaryEnvironment(directory: string) {
  return { TMPDIR: directory, TMP: directory, TEMP: directory, XDG_CACHE_HOME: directory + '/xdg-cache' }
}

export function isLegacyFallbackVolume(project: string, key: string) {
  const origin = project + '-fallback'
  return key === origin || key.startsWith(origin + '-') && /^[0-9a-f]{12}$/.test(key.slice(origin.length + 1))
}

const fallbackMounts = [['home-init', '/var/lib/dsh/profiles/node_modules', false],
  ['dsh', '/opt/node_modules', true], ['dsh', '/var/lib/dsh/profiles/node_modules', true]] as const
const immutableImage = /^sha256:[a-f0-9]{64}$/

type LegacyFallbackCompose = {
  name?: string
  services?: Record<string, { volumes?: { target?: string; type?: string; read_only?: boolean; source?: string }[] }>
  volumes?: Record<string, { name?: string; external?: boolean } | null>
  [fallbackOriginField]?: { image_id?: string; volume?: string }
}

export function legacyComposeFallbackOrigin(compose: LegacyFallbackCompose | null, project: string, imageId?: unknown) {
  if (compose?.name !== project) return
  const origin = compose[fallbackOriginField]
  if (typeof origin?.volume === 'string' && isLegacyFallbackVolume(project, origin.volume)
    && typeof origin.image_id === 'string' && immutableImage.test(origin.image_id)) return { image_id: origin.image_id, volume: origin.volume }
  if (typeof imageId !== 'string' || !immutableImage.test(imageId)) return
  const sources = fallbackMounts.map(([service, target, readOnly]) => {
    const mounts = compose.services?.[service]?.volumes
    const matches = Array.isArray(mounts)
      ? mounts.filter(entry => entry?.target === target && entry.type === 'volume' && (entry.read_only ?? false) === readOnly) : []
    return matches.length === 1 && typeof matches[0].source === 'string' ? matches[0].source : undefined
  })
  const volume = sources[0]
  if (!volume || !isLegacyFallbackVolume(project, volume) || sources.some(source => source !== volume)
    || !Object.hasOwn(compose.volumes ?? {}, volume)) return
  const definition = compose.volumes?.[volume] ?? {}
  if (Object.hasOwn(definition, 'name') || definition.external) return
  return { image_id: imageId, volume }
}

export interface WebLaunchOptions {
  patches: string[]
  port: number
  host?: string
  trustedHosts?: string[]
  publicUrl?: string
  environmentLoader?: string
}

/** 宿主模式只提供输入，原生 DSH 参数顺序由同一处维护。 */
export function webLaunch({ patches, port, host, trustedHosts = [], publicUrl, environmentLoader }: WebLaunchOptions) {
  return {
    entrypoint: ['node', ...(environmentLoader ? [environmentLoader] : []), '--expose-internals', dshCliPath],
    command: ['--profile', 'web', ...patches.flatMap(path => ['--patch', path]), '--no-open',
      ...(host ? ['--host', host] : []), '--port', String(port),
      ...(publicUrl ? ['--public-url', publicUrl] : []),
      ...(trustedHosts.length ? ['--trusted-host', ...trustedHosts] : [])],
  }
}

export function sdkLaunch(adapter: string, optionsFile: string, inputFile: string) {
  return {
    entrypoint: ['node', adapter + '/runtime-environment.mts', adapter + '/sdk-runner.mts'],
    command: [optionsFile, inputFile],
  }
}

export function sdkComposeArgs({ standalone = false } = {}) {
  return ['up', '--no-build', ...(standalone ? ['--no-deps', '--force-recreate'] : []),
    '--abort-on-container-exit', '--exit-code-from', 'dsh', '--no-log-prefix', '--no-color', 'dsh']
}

export function webComposeArgs({ replace = false, wait = false, recreateDependencies = replace, standalone = false }: {
  replace?: boolean; wait?: boolean; recreateDependencies?: boolean; standalone?: boolean
} = {}) {
  return ['up', '-d', '--no-build',
    ...(replace ? ['--force-recreate'] : []), ...(standalone ? ['--no-deps'] : recreateDependencies ? ['--always-recreate-deps'] : []),
    ...(wait ? ['--wait'] : []), 'dsh']
}

export function runtimeComposeService<T extends Record<string, unknown>>(overrides: T) {
  return { ...structuredClone(template.service), ...overrides }
}

export function runtimeComposeHealthcheck(port: string | number, path: string,
  timing: Partial<Omit<typeof template.httpHealthcheck, 'test'>> = {}, { host = '127.0.0.1' } = {}) {
  return { ...template.httpHealthcheck, ...timing, test: [...template.httpHealthcheck.test, String(port), path, host] }
}
