const dockerEnvironmentKeys = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG'] as const

/** Compose 插值只接收 Docker 连接参数与调用方声明的变量。 */
export function composeProcessEnvironment(explicitValues: NodeJS.ProcessEnv = {}, environment = process.env): NodeJS.ProcessEnv {
  const docker: NodeJS.ProcessEnv = {}
  for (const key of dockerEnvironmentKeys) {
    if (environment[key] !== undefined) docker[key] = environment[key]
  }
  return { ...docker, ...explicitValues }
}
