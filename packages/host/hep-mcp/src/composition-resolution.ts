import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { randomUUID } from 'node:crypto'
import { currentBusinessContext, getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { compositionExecutionDigest } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { compositionVersionId, currentCompositionVersion, type Catalog, type CompositionEntry } from '../contracts/composition-catalog.ts'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import { compositionReadProofDigest, type CompositionReadProof } from '../contracts/composition-contract.ts'
import type { CompositionExecutionContext } from '../contracts/composition-runtime.ts'
import { compositionVersion, compositionImplementationDigest, compositionContractCatalogs, type McpRegistry } from './executor.ts'
import { resolveComposition } from './composition-version.ts'
import { currentSdkSignedRead } from '@harness-engineering-platform/hep-mcp/signed-read'

export const digestPattern = /^[0-9a-f]{64}$/

export function failure(code: string, message: string, details = {}): Extract<ConnectionRpcResult<never>, { ok: false }> {
  return { ok: false, error: { code, message, details } }
}

export function success<T>(value: T): ConnectionRpcResult<T> {
  return { ok: true, value }
}

export async function resolveInRegistry(registry: McpRegistry, root: string, config: CompositionConfig, catalog: Catalog,
  options?: Parameters<typeof resolveComposition>[4]) {
  const snapshot = { ...registry, openapi: new Map(registry.openapi), mcp: new Map(registry.mcp) }
  const extension = registry.extension ?? (registry.threat ? { threat: registry.threat } : undefined)
  const resolved = await resolveComposition(root, config, catalog, extension, options)
  return { ...resolved, registry: { ...snapshot, extension: resolved.extension } }
}

export type ResolvedView = Awaited<ReturnType<typeof resolveInRegistry>>

export async function resolvedVersion(root: string, resolved: ResolvedView, catalog: Catalog) {
  return { ...await compositionVersion(root, resolved.config, resolved.extension, catalog, resolved.registry), contractDigest: resolved.contractDigest }
}

export function candidateDigest(resolved: ResolvedView) {
  const { config, sourceDigest, contractDigest } = resolved
  if (!config.provider && config.flowDigest) return config.flowDigest
  return compositionExecutionDigest({ config, sourceDigest, contractDigest })
}

export function versionDefinition(resolved: ResolvedView, catalog: Catalog, compositionId: string,
  contractCatalogs: Awaited<ReturnType<typeof compositionContractCatalogs>>, versionId = compositionVersionId(resolved.config)) {
  const { contract, contractDigest, config, registry } = resolved
  const readProof = currentCompositionVersion(catalog.compositions.find(entry => entry.id === compositionId), versionId)?.readProof
  return { inputSchema: contract.inputSchema, outputSchema: contract.outputSchema, responseMode: contract.responseMode,
    binding: { compositionId, versionId, contractDigest,
      expectedImplementationDigest: compositionImplementationDigest(config, registry.extension, catalog, registry, contractCatalogs),
      ...(readProof ? { readProofDigest: compositionReadProofDigest(readProof) } : {}) } }
}

export function executionContext(value: any): CompositionExecutionContext | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('图执行关联信息无效')
  const allowed = ['execution_id', 'parent_run_id', 'case_id', 'session_id', 'tool_call_id']
  if (Object.keys(value).some(key => !allowed.includes(key)) || Object.values(value).some(item => typeof item !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(item))) throw new Error('图执行关联信息无效')
  return { ...value, execution_id: value.execution_id ?? `graph-${randomUUID()}`, role: 'target' }
}

export type ReadProof = (config: CompositionConfig, registry: McpRegistry, scope?: Parameters<ReturnType<typeof getBusinessControl>['config']>[0]) => Promise<CompositionReadProof | undefined> | undefined

export async function checkedReadProof(control: ReturnType<typeof getBusinessControl>, readProof: ReadProof, request: { versionId: string; readProofDigest?: unknown }, entry: CompositionEntry,
  resolved: ResolvedView, implementationDigest: string, signal: AbortSignal) {
  const machine = currentSdkSignedRead()
  if (request.readProofDigest === undefined && !machine) return success(undefined)
  const context = currentBusinessContext()
  const publishedProof = currentCompositionVersion(entry, request.versionId)?.readProof
  if (!publishedProof || request.versionId !== entry.publishedVersionId
    || request.readProofDigest !== compositionReadProofDigest(publishedProof) || implementationDigest !== publishedProof.implementationDigest) {
    return failure('readonly_proof_unavailable', '组合缺少适用的逐叶只读证明')
  }
  const admitted = machine
    ? checkSdkSignedScope(machine, request, entry, implementationDigest)
    : context?.scope.sessionId && !control.isManagement(context) && context.scope
  if (!admitted) return failure('readonly_proof_unavailable', '组合缺少适用的逐叶只读证明')
  if (!machine && context) await control.revalidateIdentity(context, signal)
  signal.throwIfAborted()
  const current = await readProof(resolved.config, resolved.registry, admitted)
  signal.throwIfAborted()
  return current && compositionReadProofDigest(current) === request.readProofDigest ? success(current)
    : failure('readonly_proof_changed', '组合的逐叶只读范围已变化')
}

function checkSdkSignedScope(machine: NonNullable<ReturnType<typeof currentSdkSignedRead>>,
  request: { versionId: string; readProofDigest?: unknown }, entry: CompositionEntry, implementationDigest: string) {
  if (!machine.scope.agentId || !machine.scope.instanceId) return
  const binding = machine.dispatch?.binding
  if (binding && (binding.compositionId !== entry.id || binding.versionId !== request.versionId
    || binding.readProofDigest !== request.readProofDigest || binding.expectedImplementationDigest !== implementationDigest)) return
  return machine.scope
}
