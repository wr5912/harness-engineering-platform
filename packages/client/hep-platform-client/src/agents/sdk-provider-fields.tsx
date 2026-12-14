import { useEffect, useRef, useState } from 'react'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { withUiRequestTimeout } from '../ui-request.ts'

export const sdkProviderLabels = { authentication: '身份认证服务', identityTrust: '身份信任服务',
  riskAssessment: '动态风险评估服务', accessAuthorization: '动态防护策略服务' } as const
export type SdkProviderKind = keyof typeof sdkProviderLabels
export const sdkProviderKinds = Object.keys(sdkProviderLabels) as SdkProviderKind[]
export const sdkRequiredProviderKinds: SdkProviderKind[] = ['authentication', 'identityTrust']
export type SdkProviderBindings = { authentication: string; identityTrust: string; riskAssessment?: string; accessAuthorization?: string }
type Provider = { id: string; kind: string; name?: string; available?: boolean; modes?: string[] }

export function selectedSdkBindings({ authentication, identityTrust, riskAssessment, accessAuthorization }: SdkProviderBindings): SdkProviderBindings {
  return { authentication, identityTrust, ...(riskAssessment ? { riskAssessment } : {}),
    ...(accessAuthorization ? { accessAuthorization } : {}) }
}

export function sameSdkBindings(value: unknown, expected: SdkProviderBindings) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== Object.keys(expected).length) return false
  return sdkProviderKinds.every(kind => (value as Record<string, unknown>)[kind] === expected[kind])
}

function useSdkProviders(rpc: PlatformPageProps['rpc'], source: string, name: string) {
  const [providers, setProviders] = useState<Provider[] | undefined>(undefined)
  const [providerError, setProviderError] = useState('')
  useEffect(() => {
    let current = true
    setProviders(undefined)
    setProviderError('')
    void withUiRequestTimeout(rpc.call(CHANNEL, 'instances/sources', {}), '控制提供方目录读取').then(result => {
      if (!result.ok) throw new Error(result.error.message)
      const rows = (result.value as { provider_registrations?: Provider[] }).provider_registrations ?? []
      if (current) setProviders(rows.filter(row => row.available !== false && row.modes?.includes('sdk') !== false))
    }).catch(cause => {
      if (current) { setProviderError((cause as Error).message); setProviders([]) }
    })
    return () => { current = false }
  }, [rpc, source, name])
  return { providers, providerError }
}

export function useSdkProviderChange<Preview, Receipt>({
  rpc, name, source, initialBindings, readyForPreview = true, previewChange, applyChange, onApplied, unknownMessage,
}: {
  rpc: PlatformPageProps['rpc']; name: string; source: string; initialBindings: SdkProviderBindings; readyForPreview?: boolean
  previewChange(bindings: SdkProviderBindings): Promise<Preview>
  applyChange(bindings: SdkProviderBindings, preview: Preview): Promise<Receipt | undefined>
  onApplied(receipt: Receipt): void
  unknownMessage: string
}) {
  const scope = useRef(0)
  const [bindings, setBindings] = useState(initialBindings)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false), [unconfirmed, setUnconfirmed] = useState(false)
  const [error, setError] = useState('')
  const { providers, providerError } = useSdkProviders(rpc, source, name)
  useEffect(() => {
    scope.current++
    return () => { scope.current++ }
  }, [rpc, source, name])
  const locked = busy || unconfirmed
  const ready = readyForPreview && !!providers && !providerError && sdkRequiredProviderKinds.every(kind => Boolean(bindings[kind]))

  async function submit() {
    if (locked || !ready) return
    const token = scope.current
    const selection = selectedSdkBindings(bindings)
    setBusy(true); setError('')
    try {
      if (preview === null) {
        const value = await previewChange(selection)
        if (scope.current === token) setPreview(value)
        return
      }
      const receipt = await applyChange(selection, preview)
      if (scope.current !== token) return
      if (receipt !== undefined) { onApplied(receipt); return }
      setPreview(null); setUnconfirmed(true); setError(unknownMessage)
    } catch (cause) {
      if (scope.current === token) { setPreview(null); setError((cause as Error).message) }
    } finally {
      if (scope.current === token) setBusy(false)
    }
  }

  return { bindings, preview, busy, locked, ready, providers, error: error || providerError, submit,
    updateBindings: (value: SdkProviderBindings) => { setBindings(value); setPreview(null) },
    invalidatePreview: () => setPreview(null) }
}

export function SdkProviderChangeActions({ busy, disabled, error, progress, action, onCancel }: {
  busy: boolean; disabled: boolean; error: string; progress: string; action: string; onCancel(): void
}) {
  return <>
    {error && <p role="alert">{error}</p>}
    {busy && <LoadingIndicator label={progress} />}
    <div className="agent-actions">
      <button type="button" onClick={onCancel} disabled={busy}>返回调试</button>
      <button type="submit" className="agent-primary" disabled={disabled}>{action}</button>
    </div>
  </>
}

export function SdkEnrollmentProviders({ bindings, providers, locked, onChange }: {
  bindings: SdkProviderBindings; providers?: Provider[]; locked: boolean; onChange(value: SdkProviderBindings): void
}) {
  return <>{sdkProviderKinds.map(kind => {
    const required = sdkRequiredProviderKinds.includes(kind)
    const options = providers?.filter(item => item.kind === kind)
    const selected = bindings[kind]
    return <label className="agent-field" key={kind}>{sdkProviderLabels[kind]}
      <select aria-label={sdkProviderLabels[kind]} required={required} value={selected ?? ''} disabled={locked || providers === undefined}
        onChange={event => onChange({ ...bindings, [kind]: event.target.value })}>
        <option value="">{required ? '请选择' : '不绑定'}</option>
        {selected && options && !options.some(item => item.id === selected) && <option value={selected} disabled>{selected}（不可用）</option>}
        {options?.map(item => <option key={item.id} value={item.id}>{item.name ? `${item.name}（${item.id}）` : item.id}</option>)}
      </select>
    </label>
  })}</>
}
