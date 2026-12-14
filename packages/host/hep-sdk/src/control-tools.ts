import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sdkPublishedToolRevision } from '@harness-engineering-platform/hep-business-control/authorization-binding'
import { isSdkToolDefinition, sdkToolCatalogueMaxBytes, sdkToolResultMaxBytes, type DispatchSdkPublishedRead,
  type BusinessOperation, type SdkMachineEvidence, type SdkPublishedCompositionAccess, type SdkPublishedTool, type SdkToolAuthorization,
  type SdkToolDefinition, type SdkToolRequest } from '@harness-engineering-platform/hep-business-control/contract'

type ToolPermit = {
  expiresAt: number
  dispatch(signal: AbortSignal, recheck: () => Promise<void>): Promise<unknown>
}
export type AuthorizeSdkTool = (evidence: SdkMachineEvidence, request: SdkToolRequest, signal: AbortSignal, revision?: string) => Promise<ToolPermit>
export type ReadSdkToolCatalogue = (evidence: SdkMachineEvidence, sessionId: string, signal: AbortSignal) => Promise<SdkPublishedTool[]>
type SdkActionControl = {
  authorizeSdkTool(evidence: SdkMachineEvidence, request: SdkToolRequest, signal: AbortSignal): Promise<SdkToolAuthorization>
  recheckSdkToolAuthorization(evidence: SdkMachineEvidence, request: SdkToolRequest, authorization: SdkToolAuthorization, signal: AbortSignal): Promise<void>
  authorizeSdkToolResult(evidence: SdkMachineEvidence, request: SdkToolRequest, authorization: SdkToolAuthorization,
    result: unknown, signal: AbortSignal): Promise<void>
  authorizeSdkCompositionLeaf?(evidence: SdkMachineEvidence, request: SdkToolRequest, authorization: SdkToolAuthorization,
    operation: BusinessOperation, proofDigest: string, signal: AbortSignal): Promise<void>
}

const actionFormat = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const maxToolActions = 64
const denied = { ok: false, error: 'sdk_control_denied' }

function signedCompositionAccess(service: SdkActionControl, evidence: SdkMachineEvidence, request: SdkToolRequest,
  authorization: SdkToolAuthorization, expectedProof: string, recheck: () => Promise<void>): SdkPublishedCompositionAccess {
  const authorizeLeaf = service.authorizeSdkCompositionLeaf
  if (!authorizeLeaf) throw new Error('SDK 签发组合逐叶授权服务不可用')
  const { agentId, instanceId } = evidence.scope
  return { scope: { agentId, instanceId }, async authorizeLeaf(operation, proofDigest, signal) {
    if (proofDigest !== expectedProof) throw new Error('SDK 签发组合的逐叶证明已变化')
    signal.throwIfAborted()
    await authorizeLeaf.call(service, evidence, request, authorization, operation, proofDigest, signal)
    await recheck()
    signal.throwIfAborted()
  } }
}

export function sdkToolAuthority(readPublication: () => { dispatch?: DispatchSdkPublishedRead } | undefined,
  control: () => SdkActionControl): AuthorizeSdkTool {
  return async (evidence, request, signal, revision) => {
    const service = control()
    const publication = readPublication()
    if (!publication?.dispatch) throw new Error('SDK 工具发布执行服务不可用')
    const dispatch = publication.dispatch
    const assertServices = () => {
      if (readPublication() !== publication || control() !== service) throw new Error('SDK 工具授权服务已变化')
    }
    const authorization = await service.authorizeSdkTool(evidence, request, signal)
    const approved = authorization.publication
    if (revision !== undefined && sdkPublishedToolRevision({ ...approved, schemaDigest: approved.operation.schemaDigest }) !== revision) {
      throw new Error('SDK 工具目录与当前发布版本不一致')
    }
    assertServices()
    return {
      expiresAt: authorization.expiresAt,
      async dispatch(active, recheck) {
        assertServices()
        const assertActive = async () => {
          await recheck()
          assertServices()
        }
        const composition = approved.readProofDigest
          ? signedCompositionAccess(service, evidence, request, authorization, approved.readProofDigest, assertActive) : undefined
        const result = structuredClone(await dispatch(approved, active, async () => {
          await assertActive()
          await service.recheckSdkToolAuthorization(evidence, request, authorization, active)
          await assertActive()
        }, composition))
        assertServices()
        await service.authorizeSdkToolResult(evidence, request, authorization, result, active)
        assertServices()
        return result
      },
    }
  }
}

function parseToolRequest(request: Record<string, unknown>, sessionId: string): SdkToolRequest | undefined {
  const { groupId, toolName, arguments: args } = request
  if (typeof groupId !== 'string' || typeof toolName !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,128}$/u.test(toolName)
    || !args || typeof args !== 'object' || Array.isArray(args)) return
  return { sessionId, groupId, toolName, arguments: args as Record<string, unknown> }
}

function verifiedResult(value: unknown, maxBytes = sdkToolResultMaxBytes) {
  const encoded = JSON.stringify(value)
  if (encoded === undefined || Buffer.byteLength(encoded) > maxBytes) throw new Error('SDK 工具数据超出私有通道范围')
  const result: unknown = JSON.parse(encoded)
  if (!isDeepStrictEqual(value, result)) throw new Error('SDK 工具结果不能无损传输')
  return result
}

function wireCatalogue(tools: SdkPublishedTool[], groupIds: readonly string[]) {
  const revisions = new Map<string, string>()
  const definitions = tools.map(({ groupId, toolName, revision, description, inputSchema, outputSchema }): SdkToolDefinition => {
    const definition = { groupId, toolName, revision, description, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }) }
    const key = `${groupId}/${toolName}`
    if (!groupIds.includes(groupId) || revisions.has(key) || !isSdkToolDefinition(definition)) throw new Error('SDK 发布目录无效或越界')
    revisions.set(key, revision)
    return definition
  })
  return { tools: verifiedResult(definitions, sdkToolCatalogueMaxBytes), revisions }
}

export function controlledTools(authorize: AuthorizeSdkTool | undefined, groupIds: string[] | undefined, list?: ReadSdkToolCatalogue) {
  const actions = new Map<string, { permit: string; authorization: ToolPermit } | null>()
  let advertised: Map<string, string> | undefined

  async function catalogue(evidence: SdkMachineEvidence, sessionId: string, signal: AbortSignal, recheck: () => Promise<void>) {
    if (!list || !groupIds?.length || advertised) return denied
    const { tools, revisions } = wireCatalogue(await list(evidence, sessionId, signal), groupIds)
    await recheck()
    if (advertised) return denied
    advertised = revisions
    return { ok: true, sessionId, tools }
  }

  async function prepare(actionId: string, request: Record<string, unknown>, evidence: SdkMachineEvidence, sessionId: string,
    signal: AbortSignal, recheck: () => Promise<void>) {
    const tool = parseToolRequest(request, sessionId)
    if (!tool || !groupIds?.includes(tool.groupId) || !authorize || actions.has(actionId) || actions.size >= maxToolActions) return denied
    const revision = advertised?.get(`${tool.groupId}/${tool.toolName}`)
    if (list && (!revision || request.revision !== revision) || !list && request.revision !== undefined) return denied
    actions.set(actionId, null)
    const authorization = await authorize(evidence, tool, signal, revision)
    await recheck()
    if (!Number.isSafeInteger(authorization.expiresAt) || authorization.expiresAt <= Date.now()) return denied
    const permit = randomBytes(24).toString('base64url')
    actions.set(actionId, { permit, authorization })
    return { ok: true, sessionId, permit }
  }

  async function dispatch(actionId: string, permit: unknown, sessionId: string, signal: AbortSignal, recheck: () => Promise<void>) {
    const entry = actions.get(actionId)
    if (!entry || entry.permit !== permit) return denied
    actions.set(actionId, null)
    const { authorization } = entry
    const assertCurrent = async () => {
      await recheck()
      if (authorization.expiresAt <= Date.now()) throw new Error('SDK 工具许可已到期')
    }
    await assertCurrent()
    const result = await authorization.dispatch(signal, assertCurrent)
    await assertCurrent()
    return { ok: true, sessionId, result: verifiedResult(result) }
  }

  return (request: Record<string, unknown>, evidence: SdkMachineEvidence, sessionId: string,
    signal: AbortSignal, recheck: () => Promise<void>) => {
    if (request.type === 'list-tools') return catalogue(evidence, sessionId, signal, recheck)
    const { actionId, permit } = request
    if (typeof actionId !== 'string' || !actionFormat.test(actionId)) return denied
    if (request.type === 'authorize-tool') return prepare(actionId, request, evidence, sessionId, signal, recheck)
    return dispatch(actionId, permit, sessionId, signal, recheck)
  }
}
