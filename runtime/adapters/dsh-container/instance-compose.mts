import template from './instance.compose.json' with { type: 'json' }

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
