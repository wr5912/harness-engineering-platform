import { useState } from 'react'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { background } from '@harness-engineering-platform/hep-context/background'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { withUiRequestTimeout } from '../ui-request.ts'
import { SdkEnrollmentProviders, SdkProviderChangeActions, sameSdkBindings, sdkProviderKinds, sdkProviderLabels, sdkRequiredProviderKinds,
  useSdkProviderChange, type SdkProviderBindings } from './sdk-provider-fields.tsx'

type EnrollmentRequest = { name: string; source: string; subject_id: string; provider_bindings: SdkProviderBindings }
type EnrollmentGroups = { native_mcp_group_ids?: string[] }
type EnrollmentPreview = EnrollmentRequest & EnrollmentGroups & { source_ref: string; source_digest: string; provider_binding_revision: string; preview_token: string }
type EnrollmentReceipt = EnrollmentGroups & { name: string; source_id: string; agent_id: string; profile: 'sdk'; status: 'stopped' }
type Rpc = PlatformPageProps['rpc']
const sha256 = /^sha256:[a-f0-9]{64}$/

function enrollmentGroupIds(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 64) return
  const ids = Array.from(new Set(value))
  if (ids.length !== value.length || ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id))) return
  return ids
}

function verifyPreview(value: EnrollmentPreview, request: EnrollmentRequest) {
  if (value?.name !== request.name || value.source !== request.source || value.subject_id !== request.subject_id
    || value.source_ref !== `git:${request.source.slice(-40)}` || !sha256.test(value.source_digest)
    || !sha256.test(value.provider_binding_revision) || typeof value.preview_token !== 'string' || !value.preview_token
    || !sameSdkBindings(value.provider_bindings, request.provider_bindings) || enrollmentGroupIds(value.native_mcp_group_ids) === undefined) {
    throw new Error('登记预览与当前选择不一致，请重新核对。')
  }
}

async function previewEnrollment(rpc: Rpc, request: EnrollmentRequest) {
  const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'instances/sdk-enrollment/preview', request), '受控 SDK 登记预览')
  if (!result.ok) throw new Error(result.error.message)
  const value = result.value as EnrollmentPreview
  verifyPreview(value, request)
  return value
}

async function registerEnrollment(rpc: Rpc, request: EnrollmentRequest, preview: EnrollmentPreview, agentId: string) {
  const result = await rpc.call(CHANNEL, 'instances/sdk-enrollment/register', { ...request, preview_token: preview.preview_token }).catch(() => null)
  if (!result) return
  if (!result.ok) throw new Error(result.error.message)
  const value = result.value as EnrollmentReceipt
  const expectedGroups = preview.native_mcp_group_ids ?? []
  const registeredGroups = enrollmentGroupIds(value?.native_mcp_group_ids)
  if (value?.name === request.name && value.source_id === request.source && value.agent_id === agentId
    && value.profile === 'sdk' && value.status === 'stopped' && registeredGroups?.length === expectedGroups.length
    && expectedGroups.every(id => registeredGroups.includes(id))) return value.name
}

function SdkEnrollmentDetails({ preview }: { preview: EnrollmentPreview }) {
  const groups = preview.native_mcp_group_ids
  return <section aria-label="登记预览"><dl className="harness-fields">
    <div><dt>来源提交</dt><dd><code>{preview.source_ref}</code></dd></div>
    <div><dt>来源摘要</dt><dd><code>{preview.source_digest}</code></dd></div>
    <div><dt>机器主体 ID</dt><dd>{preview.subject_id}</dd></div>
    {!!groups?.length && <div><dt>冻结来源声明的 MCP 发布组</dt><dd><code>{groups.join('、')}</code></dd></div>}
    {sdkProviderKinds.map(kind => <div key={kind}><dt>{sdkProviderLabels[kind]}</dt><dd>{preview.provider_bindings[kind] ?? '未绑定'}</dd></div>)}
  </dl></section>
}

export function SdkEnrollmentForm({ rpc, name, source, agentId, onRegistered, onCancel }: Pick<PlatformPageProps, 'rpc'> & {
  name: string; source: string; agentId: string; onRegistered(name: string): void; onCancel(): void
}) {
  const [subject, setSubject] = useState('')
  const request = (bindings: SdkProviderBindings) => ({ name, source, subject_id: subject.trim(), provider_bindings: bindings })
  const { bindings, providers, preview, busy, locked, ready, error, submit, updateBindings, invalidatePreview } = useSdkProviderChange({
    rpc, name, source, initialBindings: { authentication: '', identityTrust: '' }, readyForPreview: Boolean(subject.trim()),
    previewChange: bindings => previewEnrollment(rpc, request(bindings)),
    applyChange: (bindings, preview) => registerEnrollment(rpc, request(bindings), preview, agentId),
    onApplied: onRegistered, unknownMessage: '登记结果待核对，请先到实例列表查看该名称。',
  })

  return <form aria-label="登记受控 SDK 实例" onSubmit={event => { event.preventDefault(); background('agents/sdk-enrollment', submit) }}>
    <h3>登记受控 SDK 实例</h3>
    <p>实例 <code>{name}</code>。登记完成后仍需派发授权。</p>
    <p>选定的防护策略用于检查输入和最终输出。仅登记身份可以完成握手。工具授权尚待接入。</p>
    {providers === undefined && <LoadingIndicator label="读取控制提供方目录" />}
    {providers && !error && sdkRequiredProviderKinds.some(kind => !providers.some(item => item.kind === kind))
      && <p role="status">请先在业务控制中登记可用于 SDK 的身份认证和身份信任服务。</p>}
    <label className="agent-field">机器主体 ID<input required maxLength={128} value={subject} disabled={locked}
      onChange={event => { setSubject(event.target.value); invalidatePreview() }} /></label>
    <SdkEnrollmentProviders bindings={bindings} providers={providers} locked={locked}
      onChange={updateBindings} />
    {preview && <SdkEnrollmentDetails preview={preview} />}
    <SdkProviderChangeActions busy={busy} disabled={locked || !ready} error={error} onCancel={onCancel}
      progress={preview ? '正在登记实例' : '正在核对登记预览'} action={preview ? '确认登记' : '查看登记预览'} />
  </form>
}
