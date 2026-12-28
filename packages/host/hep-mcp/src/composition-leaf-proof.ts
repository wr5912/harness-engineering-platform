import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { BusinessOperation } from '@harness-engineering-platform/hep-business-control/contract'
import { matchesOperationTarget } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { buildApiRequest } from '@harness-engineering-platform/hep-mcp/openapi-client'
import { contractDigest, openApiContract, type ContractTool } from '../contracts/contract-catalog.ts'
import { compositionReadProofDigest, type CompositionReadLeaf, type CompositionReadProof } from '../contracts/composition-contract.ts'
import type { SdkSignedReadDispatch } from '@harness-engineering-platform/hep-mcp/signed-read'

export const leafContractDigest = ({ route, fixed, fields }: ContractTool) => contractDigest({ route, fixed, fields })

export function assertProvenReadLeaf(leaf: CompositionReadLeaf | undefined, source: any, operationId: string,
  args?: Record<string, any>): asserts leaf is CompositionReadLeaf {
  const operation = source.operations.get(operationId)
  if (!leaf || leaf.serverId !== source.connection.id || leaf.operationId !== operationId || leaf.method !== 'GET'
    || operation?.method !== 'get' || operation.body !== undefined || operation.httpOperation?.urlTemplate !== leaf.target
    || leafContractDigest(openApiContract([operation], source.version).tools[0]!) !== leaf.contractDigest) {
    throw new Error('只读组合的实际叶子合同已变化')
  }
  if (args) {
    const { url, init } = buildApiRequest(source, operation, args)
    if (init.method !== 'GET' || init.body || !matchesOperationTarget(leaf.target, url.href, leaf.queryParameters)) throw new Error('只读组合的实际请求超出冻结范围')
  }
}

export function authorizeSdkReadLeaf(proof: CompositionReadProof, leaf: CompositionReadLeaf | undefined, source: any, operationId: string,
  args: Record<string, any>, signal: AbortSignal, machine: SdkSignedReadDispatch) {
  const proofDigest = compositionReadProofDigest(proof)
  if (proofDigest !== machine.binding.readProofDigest) throw new Error('SDK 只读组合证明与授权范围不符')
  let consumed = false
  const assertActual = (actual: BusinessOperation) => {
    assertProvenReadLeaf(leaf, source, operationId, args)
    const operation = source.operations.get(operationId)
    const { url } = buildApiRequest(source, operation, args)
    const schemaDigest = createHash('sha256').update(JSON.stringify(operation.raw)).digest('hex')
    if (actual.serverId !== leaf.serverId || actual.operationId !== leaf.operationId || actual.kind !== 'read' || actual.method !== 'GET'
      || actual.target !== url.href || actual.schemaDigest !== schemaDigest || !isDeepStrictEqual(actual.args, args)) {
      throw new Error('SDK 只读组合的实际叶请求与证明不一致')
    }
  }
  return async (actual: BusinessOperation & { kind: 'read' }) => {
    if (consumed) throw new Error('SDK 只读组合的叶许可已经消费')
    consumed = true
    signal.throwIfAborted()
    assertActual(actual)
    await machine.recheck()
    await machine.authorizeLeaf(structuredClone(actual), proofDigest, signal)
    signal.throwIfAborted()
    assertActual(actual)
  }
}
