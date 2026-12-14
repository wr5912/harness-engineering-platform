export type RuntimeRole = 'managed' | 'standalone'

export const runtimeRoleLabel = 'io.hep.runtime-role'

export function readRuntimeRole(value?: string): RuntimeRole {
  if (!value || value === 'standalone') return 'standalone'
  if (value === 'managed') return value
  throw new Error(`无效的 Runtime 用途：${value}，应为 managed 或 standalone`)
}
