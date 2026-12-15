export type RuntimeRole = 'managed' | 'standalone'

export const runtimeRoleLabel = 'io.hep.runtime-role'
export const standaloneNativeHomeVersion = 2
export const standaloneRuntimeManifest = '/opt/dsh-standalone/package.json'
export const standaloneAdapterFiles = ['standalone-bootstrap.js', 'standalone-plugin.js', 'standalone-bridge.js',
  'standalone-connection.js', 'standalone-knowledge.js', 'model-binding-runtime.js'] as const

// 只约束平台附加依赖。锁定 DSH 的原生安装树由上游构建提供。
export const managedExcludedDependencies = [
  '@langchain/langgraph', '@modelcontextprotocol/node', '@modelcontextprotocol/server', 'esbuild', 'typescript',
] as const

export function readRuntimeRole(value?: string): RuntimeRole {
  if (!value || value === 'standalone') return 'standalone'
  if (value === 'managed') return value
  throw new Error(`无效的 Runtime 用途：${value}，应为 managed 或 standalone`)
}

export function runtimeDependenciesForRole(dependencies: Record<string, string>, role: RuntimeRole = 'standalone') {
  if (role === 'standalone') return dependencies
  const projected = { ...dependencies }
  for (const name of managedExcludedDependencies) delete projected[name]
  return projected
}
