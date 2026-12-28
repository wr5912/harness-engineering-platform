import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { background } from '@harness-engineering-platform/hep-context/background'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { withUiRequestTimeout } from '../ui-request.ts'
import { SdkEnrollmentProviders, SdkProviderChangeActions, sameSdkBindings, sdkProviderKinds, sdkProviderLabels,
  useSdkProviderChange, type SdkProviderBindings } from './sdk-provider-fields.tsx'

export type SdkBinding = {
  bindings: SdkProviderBindings
  configuration_revision: string | null
  status: 'pending' | 'acknowledged'
  operation_id?: string
}

export type SdkInstanceRegistration = {
  name: string
  source_id: string
  profile: 'sdk'
  sdk_provider_binding?: SdkBinding
  provider_rebind_available?: boolean
}

type RebindReceipt = {
  name: string
  profile: 'sdk'
  previousBindings: Partial<SdkProviderBindings>
  bindings: SdkProviderBindings
  digest: string
  changed: boolean
  providerConfigSha256: string
  verification: SdkBinding['status']
  status: 'preview' | 'pending' | 'unchanged'
}
type Rpc = PlatformPageProps['rpc']
const sha256 = /^sha256:[a-f0-9]{64}$/

export function SdkBindingStatus({ binding, canRebind, busy, onEdit, onRefresh }: { binding: SdkBinding; canRebind: boolean; busy: boolean; onEdit(): void; onRefresh(): void }) {
  const acknowledged = binding.status === 'acknowledged' && !!binding.operation_id
    && typeof binding.configuration_revision === 'string' && sha256.test(binding.configuration_revision)
  return <section aria-label="SDK 提供方绑定">
    <p role="status">{acknowledged ? '已核验提供方绑定' : '提供方绑定待下次运行核验'}
      {acknowledged && <small> · 执行代次 <code>{binding.operation_id}</code></small>}</p>
    <div className="agent-actions">
      {canRebind && <button type="button" onClick={onEdit}>修改 SDK 提供方绑定</button>}
      <button type="button" disabled={busy} onClick={onRefresh}>刷新 SDK 绑定状态</button>
    </div>
  </section>
}

function verifyReceipt(value: unknown, name: string, bindings: SdkProviderBindings): RebindReceipt | undefined {
  const receipt = value as RebindReceipt | null
  if (receipt?.name !== name || receipt.profile !== 'sdk' || !sameSdkBindings(receipt.bindings, bindings)
    || !sha256.test(receipt.digest) || !sha256.test(receipt.providerConfigSha256) || typeof receipt.changed !== 'boolean'
    || !['pending', 'acknowledged'].includes(receipt.verification)) return
  return receipt
}

async function previewRebind(rpc: Rpc, name: string, providerBindings: SdkProviderBindings) {
  const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'instances/provider-rebind/preview', { name, providerBindings }), 'SDK 提供方改绑预览')
  if (!result.ok) throw new Error(result.error.message)
  const receipt = verifyReceipt(result.value, name, providerBindings)
  if (!receipt || receipt.status !== 'preview' && (receipt.status !== 'unchanged' || receipt.changed)) {
    throw new Error('改绑预览与当前实例或选择不一致，请重新核对。')
  }
  return receipt
}

async function applyRebind(rpc: Rpc, name: string, providerBindings: SdkProviderBindings, preview: RebindReceipt): Promise<SdkBinding | undefined> {
  const result = await rpc.call(CHANNEL, 'instances/provider-rebind/apply', { name, providerBindings, digest: preview.digest }).catch(() => null)
  if (!result) return
  if (!result.ok) throw new Error(result.error.message)
  const receipt = verifyReceipt(result.value, name, providerBindings)
  if (receipt?.status === 'pending' && receipt.verification === 'pending'
    && receipt.changed && receipt.digest === preview.digest && receipt.providerConfigSha256 === preview.providerConfigSha256) {
    return { bindings: receipt.bindings, configuration_revision: receipt.providerConfigSha256, status: 'pending' }
  }
}

function SdkRebindPreview({ preview }: { preview: RebindReceipt }) {
  return <section aria-label="SDK 改绑预览">
    <p>{preview.changed ? '保存后待下次 SDK 运行核验，实例保持停止。' : '绑定没有变化。'}</p>
    <dl className="harness-fields">
      {sdkProviderKinds.map(kind => <div key={kind}><dt>{sdkProviderLabels[kind]}</dt>
        <dd>{preview.previousBindings?.[kind] ?? '未绑定'} → {preview.bindings[kind] ?? '未绑定'}</dd></div>)}
    </dl>
  </section>
}

export function SdkRebindForm({ rpc, name, source, binding, onSaved, onCancel }: Pick<PlatformPageProps, 'rpc'> & {
  name: string; source: string; binding: SdkBinding; onSaved(value: SdkBinding): void; onCancel(): void
}) {
  const { bindings, providers, preview, busy, locked, ready, error, submit, updateBindings } = useSdkProviderChange({
    rpc, source, name, initialBindings: binding.bindings, previewChange: selection => previewRebind(rpc, name, selection),
    applyChange: (selection, preview) => applyRebind(rpc, name, selection, preview), onApplied: onSaved,
    unknownMessage: '改绑结果待核对。返回调试并刷新绑定状态后再操作。',
  })
  const unchanged = preview?.changed === false

  return <form aria-label="修改 SDK 提供方绑定" onSubmit={event => { event.preventDefault(); if (!unchanged) background('agents/sdk-rebind', submit) }}>
    <h3>修改 SDK 提供方绑定</h3>
    <p>实例 <code>{name}</code></p>
    {providers === undefined && <LoadingIndicator label="读取控制提供方目录" />}
    <SdkEnrollmentProviders bindings={bindings} providers={providers} locked={locked}
      onChange={updateBindings} />
    {preview && <SdkRebindPreview preview={preview} />}
    <SdkProviderChangeActions busy={busy} disabled={locked || !ready || unchanged} error={error} onCancel={onCancel}
      progress={preview ? '正在保存 SDK 绑定' : '正在核对改绑预览'} action={preview ? '确认改绑' : '预览绑定变更'} />
  </form>
}
