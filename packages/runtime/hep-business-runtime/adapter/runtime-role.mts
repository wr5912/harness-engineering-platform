export type RuntimeRole = 'managed' | 'standalone'

export const runtimeRoleLabel = 'io.hep.runtime-role'
export const standaloneNativeHomeVersion = 2
export const standaloneRuntimeManifest = '/opt/dsh-standalone/package.json'
export const standaloneAdapterFiles = ['standalone-bootstrap.js', 'standalone-plugin.js', 'standalone-bridge.js',
  'standalone-connection.js', 'standalone-knowledge.js', 'model-binding-runtime.js'] as const

export function readRuntimeRole(value?: string): RuntimeRole {
  if (!value || value === 'standalone') return 'standalone'
  if (value === 'managed') return value
  throw new Error(`无效的 Runtime 用途：${value}，应为 managed 或 standalone`)
}
