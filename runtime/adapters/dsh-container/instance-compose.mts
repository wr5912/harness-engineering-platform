import template from './instance.compose.json' with { type: 'json' }

export const dshCliPath = '/opt/dsh/apps/cli/lib/bin.js'
export const harnessWorkspacePath = '/work/harness/workspace'
export const projectWorkspacePath = '/work/project'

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

export function webComposeArgs({ replace = false, wait = false, recreateDependencies = replace } = {}) {
  return ['up', '-d', '--no-build',
    ...(replace ? ['--force-recreate'] : []), ...(recreateDependencies ? ['--always-recreate-deps'] : []),
    ...(wait ? ['--wait'] : []), 'dsh']
}

export function runtimeComposeService<T extends Record<string, unknown>>(overrides: T) {
  return { ...structuredClone(template.service), ...overrides }
}

export function runtimeComposeHealthcheck(port: string | number, path: string,
  timing: Partial<Omit<typeof template.httpHealthcheck, 'test'>> = {}, { host = '127.0.0.1' } = {}) {
  return { ...template.httpHealthcheck, ...timing, test: [...template.httpHealthcheck.test, String(port), path, host] }
}

/** Compose 插值只接收 Docker 连接参数与调用方声明的变量。 */
export function composeProcessEnvironment(explicitValues: NodeJS.ProcessEnv = {}, environment = process.env): NodeJS.ProcessEnv {
  const docker: NodeJS.ProcessEnv = {}
  for (const key of template.dockerEnvironmentKeys) {
    if (environment[key] !== undefined) docker[key] = environment[key]
  }
  return { ...docker, ...explicitValues }
}
