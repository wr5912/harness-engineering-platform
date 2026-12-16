import { activeWorkspaceExtension } from './workspace-extension-artifact.mts'

export const securityOperationsExtension = 'security-operations-compositions'
const digestPattern = /^[a-f0-9]{64}$/

type LoadedExtension = { id: string; sourceDigest: string }
type RegisteredProvider = Partial<LoadedExtension> & {
  namespace?: string; ownerId?: string; scope?: string; version?: string; contractVersion?: number
}
type ExtensionView = {
  workspace_id?: string; providers?: unknown
  extension?: { id?: string } | null; implementation?: { businessExtension?: Partial<LoadedExtension> }
}

function observedDigest(digest: unknown): digest is string { return typeof digest === 'string' && digestPattern.test(digest) }

function providerDigest(value: unknown, workspaceId: string) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('在线安全运营扩展提供方清单无效')
  const targets = (value as Array<RegisteredProvider | null>).filter(row => row?.ownerId === securityOperationsExtension
    || row?.namespace === 'security-operations' && row.id === securityOperationsExtension)
  if (!targets.length) return undefined
  const [provider] = targets
  if (!provider || targets.length !== 1 || provider.id !== securityOperationsExtension || provider.ownerId !== securityOperationsExtension
    || provider.namespace !== 'security-operations' || provider.scope !== workspaceId || provider.contractVersion !== 1
    || !observedDigest(provider.sourceDigest) || provider.version !== `sha256:${provider.sourceDigest}`) {
    throw new Error('在线安全运营扩展提供方登记不唯一或身份不符')
  }
  return provider.sourceDigest
}

function legacyDigest(view: ExtensionView) {
  const implementation = view.implementation?.businessExtension
  if (view.extension == null && implementation === undefined) return undefined
  if (view.extension?.id !== securityOperationsExtension || implementation?.id !== securityOperationsExtension
    || !observedDigest(implementation.sourceDigest)) throw new Error('在线安全运营扩展历史登记不完整')
  return implementation.sourceDigest
}

export function activeSecurityOperationsExtension(value: unknown, rows: unknown, workspaceId: string, dataRoot: string, output?: string): LoadedExtension {
  const view = value as ExtensionView | null
  if (view?.workspace_id !== workspaceId) throw new Error('在线安全运营扩展工作区身份不符')
  const provider = providerDigest(view.providers, workspaceId), legacy = legacyDigest(view)
  const sourceDigest = provider ?? legacy
  if (!sourceDigest || provider && legacy && provider !== legacy) throw new Error('在线安全运营扩展身份未核验')
  try {
    const loaded = activeWorkspaceExtension(value, rows, workspaceId, dataRoot, securityOperationsExtension, output)
    if (loaded.sourceDigest === sourceDigest) return loaded
  } catch (error) {
    throw new Error('在线安全运营扩展原生入口未核验', { cause: error })
  }
  throw new Error('在线安全运营扩展原生入口与登记摘要不符')
}
