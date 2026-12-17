import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { workspaceLocalPath } from './paths.ts'

export const appliedPlatformPath = (programRoot: string) => workspaceLocalPath(programRoot, 'applied-platform.json')

export interface AppliedPlatformBinding {
  schemaVersion: 1
  dataRoot: string
  managerWorkspaceRoot: string
  businessRoot: string
  platform: string
  assistant: string
  workspace: { id: string; schemaVersion: unknown; legacyRoots: unknown }
  assistantWorkspace: Record<string, unknown>
  extensions: { id: string; name: string; disabled: boolean }[]
  dataExtensionGeneration?: string
}

export function validAppliedWorkspaceId(id: unknown): id is string {
  return typeof id === 'string' && /^workspace-[a-zA-Z0-9-]+$/.test(id)
}

export function installedWorkspaceBinding(dataRoot: string, managerRoot: unknown, businessRoot: unknown) {
  const parent = dirname(dataRoot)
  return basename(parent) === 'manager-workspace' && managerRoot === parent && businessRoot === join(parent, 'business-agents')
}

export function readAppliedPlatform(programRoot: string, dataRoot: string): AppliedPlatformBinding | undefined {
  const path = appliedPlatformPath(programRoot)
  let binding: AppliedPlatformBinding
  try {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
    binding = JSON.parse(source) as AppliedPlatformBinding
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`无法读取已准备的平台启动记录：${path}`)
  }
  if (typeof binding?.dataRoot === 'string' && binding.dataRoot !== resolve(dataRoot)) return
  if (!binding || typeof binding.dataRoot !== 'string' || binding.schemaVersion !== 1
    || !validAppliedWorkspaceId(binding.workspace?.id)
    || !installedWorkspaceBinding(binding.dataRoot, binding.managerWorkspaceRoot, binding.businessRoot)) {
    throw new Error(`无法读取已准备的平台启动记录：${path}`)
  }
  return binding
}
