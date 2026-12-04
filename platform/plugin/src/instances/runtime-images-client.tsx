import { useEffect, useRef, useState } from 'react'
import { background } from '../background.ts'
import { CHANNEL, type PlatformPageProps } from '../protocol.ts'
import { withUiRequestTimeout } from '../ui-request.ts'

/** 镜像列表与新建检查共用权限入口，各自合并读取。镜像发生变更后只采纳重新读取的结果。 */
export function useRuntimeImageRead<T>(rpc: PlatformPageProps['rpc'], active: boolean, action: 'list' | 'readiness') {
  const [value, setValue] = useState<T | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef<Promise<void> | null>(null)
  const scope = useRef({ rpc, active })
  scope.current = { rpc, active }

  useEffect(() => {
    setValue(null)
    setError('')
    setLoading(false)
    return () => { inFlight.current = null }
  }, [rpc, active])

  function reload({ afterMutation = false, reportFailure = false } = {}) {
    if (!active || !scope.current.active || scope.current.rpc !== rpc) return Promise.resolve()
    if (!afterMutation && inFlight.current) return inFlight.current
    if (afterMutation && action === 'readiness') setValue(null)
    setLoading(true)
    setError('')
    const read: Promise<void> = Promise.resolve().then(async () => {
      const isCurrent = () => inFlight.current === read && scope.current.active && scope.current.rpc === rpc
      try {
        const result = await withUiRequestTimeout(rpc.call(CHANNEL, `instances/runtime-images/${action}`, {}), 'Runtime 镜像读取')
        if (!result.ok) throw new Error(result.error.message)
        if (isCurrent()) setValue(result.value as T)
      } catch (failure) {
        if (isCurrent()) {
          if (action === 'readiness') setValue(null)
          setError((failure as Error).message)
          if (reportFailure) throw failure
        }
      } finally {
        if (isCurrent()) {
          inFlight.current = null
          setLoading(false)
        }
      }
    })
    inFlight.current = read
    return read
  }
  return { value, setValue, loading, error, reload }
}

export interface RuntimeImageMaintenanceImage {
  id: string
  tag?: string
  arch?: string
  fingerprint?: string
  role?: 'standalone' | 'managed'
  size?: number
  created?: string
  source?: { kind?: string; commit?: string; scope?: string }
  standard?: boolean
  registrable?: boolean
  warnings?: string[]
}

type Warnings = { warnings?: string[]; warning?: string; message?: string }
type ImportResult = Warnings & { imported: RuntimeImageMaintenanceImage }
type RegisterResult = { image: RuntimeImageMaintenanceImage; needs_evidence: boolean }
type UsageResult = Warnings & { image_id: string; instances: { name: string; image_id?: string; image_tag?: string }[]; current_workspace_reference?: boolean; other_workspace_reference_count?: number }
type PruneResult = Warnings & { dry_run: boolean; candidates: RuntimeImageMaintenanceImage[]; protected_image_ids: string[]; deleted?: string[]; failed?: { id: string; error: string }[]; skipped_image_ids?: string[] }
type Call = <T>(action: string, input: unknown) => Promise<T>
type Execute = <T>(label: string, action: string, input: unknown, receive: (value: T) => void | Promise<void>) => Promise<void>

function Notices({ value }: { value: Warnings }) {
  const notices = [...(value.warnings ?? []), ...(value.warning ? [value.warning] : []), ...(value.message ? [value.message] : [])]
  return notices.length ? <ul className="instance-muted">{notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul> : null
}

function ServerImageOptions({ images }: { images: readonly RuntimeImageMaintenanceImage[] }) {
  const groups = [
    { label: '待核验的 Runtime 镜像', items: images.filter(image => !image.standard) },
    { label: '已核验的标准 Runtime 镜像', items: images.filter(image => image.standard) },
  ]
  return <>{groups.filter(group => group.items.length).map(group => <optgroup key={group.label} label={group.label}>
    {group.items.map(image => <option key={image.id} value={image.id}>
      {image.tag || '无标签'} · {image.arch || '未知架构'}{image.role ? ` · ${image.role}` : ''} · {image.id.slice(0, 19)}
    </option>)}
  </optgroup>)}</>
}

function useRuntimeImageRegistration(execute: Execute, onImagesChanged: () => void | Promise<void>) {
  const [result, setResult] = useState<RegisterResult | null>(null)
  const [evidence, setEvidence] = useState('')
  function reset() { setResult(null); setEvidence('') }
  async function register(image: string) {
    const proof = evidence.trim()
    await execute<RegisterResult>('正在校验服务器镜像…', 'runtime-images/register', {
      image, ...(proof ? { evidence: proof } : {}),
    }, async value => {
      setResult(value)
      if (value.image.standard) {
        try { await onImagesChanged() }
        catch (failure) { throw new Error(`镜像已登记，列表刷新失败，请重新读取。${failure instanceof Error ? failure.message : failure}`) }
      }
    })
  }
  return { result, evidence, setEvidence, reset, register }
}

function RegisterServerImage({ image, disabled, registration }: {
  image: RuntimeImageMaintenanceImage
  disabled: boolean
  registration: ReturnType<typeof useRuntimeImageRegistration>
}) {
  const { result, evidence, setEvidence, register } = registration
  const proof = evidence.trim()
  const invalidPath = proof.length > 0 && !proof.startsWith('/')

  if (result?.image.standard) return <p role="status">已登记为标准 Runtime。可在上方列表设为默认。</p>
  if (image.standard) return <p className="instance-muted">已通过标准 Runtime 校验，可在上方列表直接选择。</p>
  return <>
    {result && <div role="status"><Notices value={result.image} /></div>}
    {result?.needs_evidence && <label className="instance-field">服务器构建证据绝对路径
      <span className="instance-muted">请提供这份镜像的构建证据（dsh-image-build.json）。</span>
      <input aria-label="服务器构建证据绝对路径" className="instance-field-input" placeholder="/srv/images/dsh-image-build.json" value={evidence} disabled={disabled} onChange={event => setEvidence(event.target.value)} />
      {invalidPath && <small className="instance-error">请输入服务器上的绝对路径。</small>}
    </label>}
    <button type="button" className="instance-button" disabled={disabled || invalidPath || Boolean(result && (!result.needs_evidence || !proof))} onClick={() => {
      background('instances/runtime-images-client/register', () => register(image.id))
    }}>校验并登记</button>
  </>
}

/** 与实例镜像选择共用同一接口；归档来自服务器，清理范围固定为已展示候选。 */
export function RuntimeImageMaintenance({ call, images, onImagesChanged, active = true, loading = false }: {
  call: Call
  images?: readonly RuntimeImageMaintenanceImage[]
  onImagesChanged(): void | Promise<void>
  active?: boolean
  loading?: boolean
}) {
  const [archive, setArchive] = useState('')
  const [evidence, setEvidence] = useState('')
  const [imageId, setImageId] = useState<string | null>('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [imported, setImported] = useState<ImportResult | null>(null)
  const [detail, setDetail] = useState<RuntimeImageMaintenanceImage | null>(null)
  const [usage, setUsage] = useState<UsageResult | null>(null)
  const [prune, setPrune] = useState<PruneResult | null>(null)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const candidates = images?.filter(image => image.standard || image.registrable) ?? []
  const selected = candidates.find(image => image.id === imageId)
  useEffect(() => { if (imageId && !selected) setImageId(null) }, [imageId, selected])
  const disabled = !active || Boolean(busy)
  const registration = useRuntimeImageRegistration(execute, onImagesChanged)

  async function execute<T>(label: string, action: string, input: unknown, receive: (value: T) => void | Promise<void>) {
    if (!active || inFlight.current) return
    inFlight.current = true
    setError(''); setBusy(label)
    try {
      const value = await call<T>(action, input)
      if (mounted.current) await receive(value)
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy('')
    }
  }

  async function importArchive() {
    if (!active || inFlight.current) return
    const file = archive.trim(), proof = evidence.trim()
    if (!file.startsWith('/') || proof && !proof.startsWith('/')) {
      setError('请填写服务器上的归档绝对路径；构建证据如有填写，也须使用服务器绝对路径。')
      return
    }
    setImported(null)
    await execute<ImportResult>('正在导入服务器镜像…', 'runtime-images/import', { archive: file, ...(proof ? { evidence: proof } : {}) }, async value => {
      setImported(value)
      try { await onImagesChanged() }
      catch (failure) { throw new Error(`镜像已导入，列表刷新失败：${failure instanceof Error ? failure.message : String(failure)}`) }
    })
  }

  return <section aria-label="Runtime 镜像维护" className="instance-runtime-image-maintenance">
    <details className="instance-create-advanced" open>
      <summary>从服务器选择镜像</summary>
      <div className="instance-create-advanced-body">
        <label className="instance-field">服务器镜像<select aria-label="服务器镜像" className="instance-field-input" value={selected?.id ?? ''} disabled={disabled || loading || !candidates.length} onChange={event => {
          setImageId(event.target.value)
          setDetail(null)
          setUsage(null)
          setError('')
          registration.reset()
        }}><option value="" disabled>选择 Runtime 镜像</option><ServerImageOptions images={candidates} /></select></label>
        {images && !loading && !candidates.length && <p className="instance-muted">服务器上没有可用的 Runtime 镜像候选，可导入镜像归档。</p>}
        {imageId === null && <p role="status">所选镜像已不在服务器列表中，请重新选择。</p>}
        {selected && <RegisterServerImage image={selected} disabled={disabled || loading} registration={registration} />}
        <details className="instance-create-advanced">
          <summary>镜像详情、校验与清理</summary>
          <div className="instance-create-advanced-body">
            <div className="instance-actions">
              {(['inspect', 'validate'] as const).map(action => <button key={action} type="button" className="instance-button" disabled={disabled || !selected} onClick={() => {
                if (selected) background('instances/runtime-images-client/execute', () => execute<{ image: RuntimeImageMaintenanceImage }>(action === 'inspect' ? '正在读取镜像详情…' : '正在校验镜像…', `runtime-images/${action}`, { image: selected.id }, result => setDetail(result.image)))
              }}>{action === 'inspect' ? '读取镜像详情' : '校验所选镜像'}</button>)}
            </div>
            {selected && detail && <div aria-label="镜像详情结果"><p><code>{detail.id}</code> · {detail.arch || '未知架构'} · {detail.standard ? '标准 Runtime 已验证' : '尚未验证为标准 Runtime'}</p>
              {detail.size !== undefined && <p>大小：{detail.size.toLocaleString()} 字节</p>}{detail.created && <p>创建时间：{detail.created}</p>}
              {detail.fingerprint && <p>构建指纹：<code>{detail.fingerprint}</code></p>}{detail.source && <p>来源：{detail.source.kind}{detail.source.commit && <> · <code>{detail.source.commit}</code></>}{detail.source.scope && <> · {detail.source.scope}</>}</p>}<Notices value={detail} /></div>}
            <button type="button" className="instance-button" disabled={disabled || !selected} onClick={() => {
              setUsage(null)
              if (selected) background('instances/runtime-images-client/execute', () => execute<UsageResult>('正在查询镜像使用情况…', 'runtime-images/usage', { image_id: selected.id }, setUsage))
            }}>查询使用情况</button>
            {selected && usage && <div aria-label="镜像使用情况结果"><p>镜像 <code>{usage.image_id}</code></p>{usage.instances.length ? <ul>{usage.instances.map(instance => <li key={instance.name}>{instance.name}{instance.image_tag && <> · <code>{instance.image_tag}</code></>}</li>)}</ul> : <p className="instance-muted">没有实例登记使用该镜像。</p>}<p>当前工作区引用：{usage.current_workspace_reference ? '有' : '无'}；其他工作区引用：{usage.other_workspace_reference_count ?? 0} 项。</p><Notices value={usage} /></div>}
            <p className="instance-muted">先预览无引用候选，再清理明确展示的候选。执行时重新核对默认、实例、回退、容器和其他工作区引用。</p>
            <button type="button" className="instance-button" disabled={disabled} onClick={() => {
              setPrune(null)
              background('instances/runtime-images-client/execute', () => execute<PruneResult>('正在读取镜像清理预览…', 'runtime-images/prune', { dry_run: true }, setPrune))
            }}>预览可清理镜像</button>
            {prune && <div aria-label="镜像清理预览结果"><p>可清理候选：{prune.candidates.length} 项</p>{prune.candidates.length ? <ul>{prune.candidates.map(image => <li key={image.id}><code>{image.id}</code>{image.tag && <> · {image.tag}</>} · {image.arch || '未知架构'}</li>)}</ul> : <p className="instance-muted">没有可清理候选镜像。</p>}<p>受保护镜像：{prune.protected_image_ids.length} 项</p>{prune.protected_image_ids.length > 0 && <ul>{prune.protected_image_ids.map(id => <li key={id}><code>{id}</code></li>)}</ul>}{prune.dry_run && prune.candidates.length > 0 && <button type="button" className="instance-button" disabled={disabled || Boolean(prune.warnings?.length)} onClick={() => {
              const ids = prune.candidates.map(image => image.id)
              background('instances/runtime-images-client/execute', () => execute<PruneResult>('正在清理上述候选镜像…', 'runtime-images/prune', { dry_run: false, image_ids: ids }, async value => {
                setPrune(value)
                try { await onImagesChanged() } catch (failure) { throw new Error(`清理结果已保存，列表刷新失败：${failure instanceof Error ? failure.message : String(failure)}`) }
              }))
            }}>清理上述候选</button>}
            {!prune.dry_run && <div role="status"><p>已清理：{prune.deleted?.length ?? 0} 项；因引用变化跳过：{prune.skipped_image_ids?.length ?? 0} 项；失败：{prune.failed?.length ?? 0} 项。</p>{prune.failed?.map(item => <p key={item.id}><code>{item.id}</code>：{item.error}</p>)}</div>}<Notices value={prune} /></div>}
          </div>
        </details>
      </div>
    </details>
    <details className="instance-create-advanced">
      <summary>从镜像归档导入</summary>
      <div className="instance-create-advanced-body">
        <p className="instance-muted">归档和构建证据路径位于运行平台的服务器。此入口读取服务器文件，不上传浏览器本地文件。</p>
        <label className="instance-field">服务器镜像归档绝对路径<input aria-label="服务器镜像归档绝对路径" className="instance-field-input" placeholder="/srv/images/dsh-runtime.tar" value={archive} disabled={disabled} onChange={event => setArchive(event.target.value)} /></label>
        <label className="instance-field">服务器构建证据绝对路径（可选）<input aria-label="服务器构建证据绝对路径（可选）" className="instance-field-input" placeholder="/srv/images/dsh-image-build.json" value={evidence} disabled={disabled} onChange={event => setEvidence(event.target.value)} /></label>
        <button type="button" className="instance-button" disabled={disabled || !archive.trim()} onClick={() => { background('instances/runtime-images-client/importArchive', importArchive) }}>导入镜像归档</button>
        {imported && <div role="status"><p>已导入镜像：<code>{imported.imported.id}</code> · 架构 {imported.imported.arch || '未返回'}</p>{imported.imported.tag && <p><code>{imported.imported.tag}</code></p>}<Notices value={imported} /></div>}
      </div>
    </details>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert" className="instance-error">{error}</p>}
  </section>
}
