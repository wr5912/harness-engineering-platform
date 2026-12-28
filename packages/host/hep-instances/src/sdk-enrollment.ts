import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { nativeMcpGroupIds } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { runDsh } from './commands.ts'
import { assertName, assertSource, payloadObject } from './request.ts'
import type { ProviderDirectorySource } from './sources.ts'

const previewKey = randomBytes(32)
const providerId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const subjectIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/
const digest = /^sha256:[a-f0-9]{64}$/
const tokenPattern = /^[a-f0-9]{64}$/
const providerKinds = new Set(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'])

export function sdkProviderSelection(value: unknown) {
  const bindings = payloadObject(value)
  const { authentication, identityTrust, riskAssessment, accessAuthorization } = bindings
  if (typeof authentication !== 'string' || typeof identityTrust !== 'string') {
    throw new Error('须显式选择 SDK 认证与身份信任提供方')
  }
  if (Object.entries(bindings).some(([kind, id]) => !providerKinds.has(kind) || typeof id !== 'string' || !providerId.test(id))) {
    throw new Error('受控 SDK 提供方绑定无效')
  }
  return { authentication, identityTrust,
    ...(typeof riskAssessment === 'string' ? { riskAssessment } : {}),
    ...(typeof accessAuthorization === 'string' ? { accessAuthorization } : {}) }
}

function selection(payload: unknown, apply: boolean) {
  const value = payloadObject(payload)
  const { subject_id: subjectId, preview_token: token } = value
  const name = assertName(value.name)
  const source = assertSource(value.source), identity = readBusinessIdentity(source)
  if (!identity?.tag || !/^[a-f0-9]{40}$/.test(identity.tag)) throw new Error('受控 SDK 登记需要固定 Git 提交')
  const allowed = ['name', 'source', 'subject_id', 'provider_bindings', ...(apply ? ['preview_token'] : [])]
  if (name.length > 100 || Object.keys(value).some(key => !allowed.includes(key))
    || typeof subjectId !== 'string' || !subjectIdPattern.test(subjectId)
    || apply && (typeof token !== 'string' || !tokenPattern.test(token))) throw new Error('受控 SDK 登记参数无效')
  return { name, source, subjectId, providers: sdkProviderSelection(value.provider_bindings), identity, token: token as string | undefined }
}

export function sdkEnrollmentHandler(assetRoot: string, directory?: ProviderDirectorySource) {
  return async (endpoint: 'preview' | 'register', payload: unknown, signal: AbortSignal) => {
    const apply = endpoint === 'register'
    const { name, source, subjectId, providers, identity, token } = selection(payload, apply)
    if (await readInstanceRegistration(programRoot(), assetRoot, name)) throw new Error(`实例 ${name} 已有登记；请使用其他实例名`)
    const service = directory?.()
    if (!service?.prepareSdkMachineBinding) throw new Error('受控 SDK 登记服务未装载')
    const revision = await service.prepareSdkMachineBinding({ agentId: identity.id, instanceId: name, subjectId, providers })
    const args = ['sdk-register', '--instance', name, '--source', source]
    const resolved = await runDsh(assetRoot, args, signal)
    const receipt = payloadObject(JSON.parse(resolved.stdout))
    const { source_digest: sourceDigest, source_ref: sourceRef, native_mcp_group_ids: rawGroups } = receipt
    const groups = rawGroups === undefined ? [] : nativeMcpGroupIds(rawGroups)
    if (receipt.source_id !== source || receipt.agent_id !== identity.id || sourceRef !== `git:${identity.tag}`
      || typeof sourceDigest !== 'string' || !digest.test(sourceDigest) || !groups) throw new Error('SDK 来源解析回执不一致')
    if (groups.length && !providers.accessAuthorization) throw new Error('SDK 发布组需要绑定防护策略提供方')
    const preview = { name, source, source_ref: sourceRef, source_digest: sourceDigest, subject_id: subjectId,
      provider_bindings: providers, provider_binding_revision: revision, ...(groups.length ? { native_mcp_group_ids: groups } : {}) }
    const current = createHmac('sha256', previewKey).update(assetRoot).update('\0').update(JSON.stringify(preview)).digest('hex')
    if (!apply) return { ...preview, preview_token: current }
    if (!timingSafeEqual(Buffer.from(token!, 'hex'), Buffer.from(current, 'hex'))) throw new Error('SDK 来源、发布组或提供方绑定已变化，请重新预览')
    if (revision !== await service.prepareSdkMachineBinding({ agentId: identity.id, instanceId: name, subjectId, providers })) {
      throw new Error('SDK 提供方绑定已变化，请重新预览')
    }
    signal.throwIfAborted()
    const registration = JSON.stringify({ sourceDigest, subjectId, providerBindingRevision: revision, ...providers,
      ...(groups.length ? { nativeMcpGroupIds: groups } : {}) })
    const result = await runDsh(assetRoot, [...args, '--registration', registration], signal)
    return payloadObject(JSON.parse(result.stdout))
  }
}
