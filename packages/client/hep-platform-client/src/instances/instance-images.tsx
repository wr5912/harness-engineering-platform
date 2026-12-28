import type { MouseEvent } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { type RuntimeImageRow } from './instance-contracts.ts'
import type { InstancePageState } from './page-state.ts'
import type { createInstanceCall, createListReader } from './instance-list.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { HelpTooltip } from '../components/help-tooltip.tsx'
import { RuntimeImageMaintenance } from './runtime-images-client.tsx'
import type { InstancePageModel } from './client.tsx'

function runtimeImageRoleLabel(image: RuntimeImageRow): string {
  return image.role || '未记录'
}

function runtimeImageVerifiedLabel(image: RuntimeImageRow): string {
  return image.compatibility ? '基础校验通过' : '基础校验待执行'
}

function runtimeImageLocalLabel(image: RuntimeImageRow): string {
  return image.local === false ? '本地：不可用' : '本地：可用'
}

function runtimeImageArchiveLabel(image: RuntimeImageRow): string {
  return image.exportable === true ? '归档：可导出' : '归档：不可导出'
}

type CreateImageActionsOptions = Pick<InstancePageState,
  'loadRuntimeImages' | 'loadRuntimeImageReadiness' | 'runtimeImageOpener' |
    'setRuntimeImageMessage' | 'setRuntimeImageOpen' | 'setRuntimeImages' | 'runtimeImages' |
    'runtimeImageTarget' | 'detail'
> &
  Pick<ReturnType<typeof createInstanceCall>, 'call'> &
  Pick<ReturnType<typeof createListReader>, 'refresh'>

export function createImageActions(input: CreateImageActionsOptions) {
  const {
    loadRuntimeImages, loadRuntimeImageReadiness, runtimeImageOpener, setRuntimeImageMessage,
    setRuntimeImageOpen, call, setRuntimeImages, runtimeImages, runtimeImageTarget, detail,
    refresh,
  } = input
  async function refreshRuntimeImages({ afterMutation = false, reportFailure = false } = {}) {
    await Promise.all([
      loadRuntimeImages({ afterMutation, reportFailure }),
      loadRuntimeImageReadiness({ afterMutation }),
    ])
  }

  function openRuntimeImagePicker(event: MouseEvent<HTMLButtonElement>) {
    runtimeImageOpener.current = event.currentTarget
    setRuntimeImageMessage('')
    setRuntimeImageOpen(true)
    background('instances/client/refreshRuntimeImages', refreshRuntimeImages)
  }

  async function selectRuntimeImage(image: RuntimeImageRow) {
    if (!image.registrable || image.role === 'managed') return
    setRuntimeImageMessage('正在校验镜像并设置默认值…')
    try {
      const value = await call<{ selected?: RuntimeImageRow | null; warnings?: string[] }>('runtime-images/select', { image: image.id })
      setRuntimeImages(current => current ? { ...current, selected: value.selected ?? current.selected } : current)
      setRuntimeImageMessage([`已将 ${image.tag || image.id} 设为默认镜像。`, ...new Set(value.warnings ?? [])].join(' '))
      await refreshRuntimeImages({ afterMutation: true })
    } catch (err) {
      setRuntimeImageMessage((err as Error).message)
    }
  }

  async function updateRuntimeImage() {
    const image = runtimeImages?.items.find(item => item.id === runtimeImageTarget)
    if (!image?.id || !image.registrable || !runtimeImageTarget) return
    const instance = detail?.instance
    if (!instance) return
    setRuntimeImageMessage(`正在切换实例 ${instance.name} 的 Runtime 镜像…`)
    try {
      await call('runtime-images/update-instance', { instance: instance.name, image_id: image.id, image_tag: image.tag, fingerprint: image.fingerprint, arch: image.arch })
      setRuntimeImageMessage(`实例 ${instance.name} 已提交镜像切换；请刷新列表核对实际加载回执。`)
      await refresh({ quiet: true, afterMutation: true })
    } catch (err) {
      setRuntimeImageMessage((err as Error).message)
    }
  }

  return {
    refreshRuntimeImages, openRuntimeImagePicker, selectRuntimeImage, updateRuntimeImage,
  }
}

type DescribeImageReadinessOptions = Pick<InstancePageState,
  'runtimeImages' | 'runtimeImageReadiness' | 'runtimeImageChecking' |
    'loadRuntimeImageReadiness' | 'runtimeImageMissing' | 'runtimeImageCheckError' |
    'runtimeImageQuery' | 'runtimeImageSort'
> &
  Pick<ReturnType<typeof createImageActions>, 'openRuntimeImagePicker'>

export function describeImageReadiness(input: DescribeImageReadinessOptions) {
  const {
    runtimeImages, runtimeImageReadiness, runtimeImageChecking, loadRuntimeImageReadiness,
    runtimeImageMissing, openRuntimeImagePicker, runtimeImageCheckError, runtimeImageQuery,
    runtimeImageSort,
  } = input
  const runtimeImageCandidates = runtimeImages?.items.filter(image => image.registrable && image.role !== 'managed') ?? []

  const runtimeImageReference = runtimeImageReadiness?.reference

  const checkRuntimeImageAgain = <button type="button" className="instance-button" disabled={runtimeImageChecking} onClick={() => { background('instances/client/loadRuntimeImageReadiness', loadRuntimeImageReadiness) }}>重新检查镜像{runtimeImageChecking ? <LoadingIndicator label="检查新建实例的 Runtime 镜像" /> : null}</button>

  const missingRuntimeImageNotice = runtimeImageMissing && <div role="alert" className="instance-error">
    <p>新建实例所需的 Runtime 镜像不在本机。{runtimeImageReference && <> 镜像 <code>{runtimeImageReference}</code>。</>}</p>
    <div className="instance-actions">
      <button type="button" className="instance-button" aria-haspopup="dialog" onClick={openRuntimeImagePicker}>打开标准 Runtime 镜像</button>
      {checkRuntimeImageAgain}
    </div>
  </div>

  const runtimeImageUnverified = runtimeImageCheckError || runtimeImageReadiness?.state === 'unavailable'

  const runtimeImageNotice = runtimeImageUnverified
    ? runtimeImageReadiness?.message || '暂时无法检查新建实例所需的镜像。创建预览会再次检查。'
    : runtimeImageReadiness?.state === 'warning' ? runtimeImageReadiness.message || runtimeImageReadiness.warnings?.[0] : ''

  const runtimeImageRows = runtimeImageCandidates
    .filter(image => `${image.tag} ${image.id} ${image.fingerprint || ''} ${image.arch}`.toLowerCase().includes(runtimeImageQuery.trim().toLowerCase()))
    .sort((left, right) => runtimeImageSort === 'arch' ? left.arch.localeCompare(right.arch) : runtimeImageSort === 'tag' ? (left.tag || left.id).localeCompare(right.tag || right.id) : Number(right.id === runtimeImages?.selected?.id) - Number(left.id === runtimeImages?.selected?.id))

  return {
    runtimeImageCandidates, runtimeImageReference, checkRuntimeImageAgain,
    missingRuntimeImageNotice, runtimeImageUnverified, runtimeImageNotice, runtimeImageRows,
  }
}

type RuntimeImagePickerProps = { view: Pick<InstancePageModel,
  'runtimeImageDialog' | 'setRuntimeImageOpen' | 'runtimeImageOpen' | 'active' |
    'runtimeImageCloseButton' | 'runtimeImageError' | 'runtimeImageMessage' |
    'runtimeImageLoading' | 'runtimeImages' | 'runtimeImageReference' |
    'runtimeImageCandidates' | 'runtimeImageMissing' | 'runtimeImageRows' |
    'runtimeImageQuery' | 'setRuntimeImageQuery' | 'runtimeImageSort' |
    'setRuntimeImageSort' | 'selectRuntimeImage' | 'setRuntimeImageMessage' | 'call' |
    'refreshRuntimeImages' | 'runtimeImageChecking'
> }

export function RuntimeImagePicker({ view }: RuntimeImagePickerProps) {
  const {
    runtimeImageDialog, setRuntimeImageOpen, runtimeImageOpen, active, runtimeImageCloseButton,
    runtimeImageError, runtimeImageMessage, runtimeImageLoading, runtimeImages,
    runtimeImageReference, runtimeImageCandidates, runtimeImageMissing, runtimeImageRows,
    runtimeImageQuery, setRuntimeImageQuery, runtimeImageSort, setRuntimeImageSort,
    selectRuntimeImage, setRuntimeImageMessage, call, refreshRuntimeImages,
    runtimeImageChecking,
  } = view
  return (
      <dialog ref={runtimeImageDialog} id="runtime-image-picker" aria-labelledby="runtime-image-picker-title" className="instance-dialog runtime-image-dialog" onCancel={event => { event.preventDefault(); setRuntimeImageOpen(false) }}>
        {runtimeImageOpen && <>
        <header className="instance-dialog-heading instance-create-heading"><div className="instance-heading-with-help"><h2 id="runtime-image-picker-title">选择标准 Runtime 镜像</h2><HelpTooltip label="标准 Runtime 镜像选择说明" active={active && runtimeImageOpen} text="设置时检查镜像架构和 Runtime 基础组件。选定业务后再检查其运行依赖。" /></div><button ref={runtimeImageCloseButton} type="button" onClick={() => setRuntimeImageOpen(false)} className="instance-dialog-close" aria-label="关闭标准 Runtime 镜像选择">×</button></header>
        <div className="instance-dialog-content">
          {runtimeImageError && <p role="alert" className="instance-error">Runtime 镜像读取失败：{runtimeImageError}</p>}
          {runtimeImageMessage && <p role="status" className="instance-muted">{runtimeImageMessage}</p>}
          {runtimeImageLoading && <LoadingIndicator label="读取标准 Runtime 镜像" block />}
          {runtimeImages && <>
            <div className="runtime-image-current-card"><span className="instance-muted">新建实例的默认镜像</span><strong>{runtimeImages.selected?.tag || runtimeImages.selected?.id || '未选择'}</strong>{runtimeImages.selected && <><small>{runtimeImages.selected.arch} · Image ID {runtimeImages.selected.id} · 指纹 {runtimeImages.selected.fingerprint || '未记录'}</small>{runtimeImages.selected.local === false && <small>{runtimeImageLocalLabel(runtimeImages.selected)} · {runtimeImageArchiveLabel(runtimeImages.selected)}</small>}</>}{runtimeImageReference && <code>新建实例使用：{runtimeImageReference}</code>}</div>
            {runtimeImageCandidates.length === 0
              ? <div className="instance-embed-empty">{runtimeImageMissing && runtimeImageReference
                  ? <>本机缺少新建实例所需的镜像 <code>{runtimeImageReference}</code>。可从服务器选择其他 Runtime 镜像，或导入所需归档。</>
                  : '没有符合默认用途的本机镜像。可以从镜像归档导入。'}</div>
              : <><div className="runtime-image-list-heading"><strong>标准 Runtime 候选 · {runtimeImageRows.length}</strong></div><div className="runtime-image-table-toolbar"><label className="instance-search-field">搜索镜像<input aria-label="搜索标准镜像" placeholder="标签 / Image ID / 指纹" value={runtimeImageQuery} onChange={event => setRuntimeImageQuery(event.target.value)} className="instance-field-input" /></label><label className="instance-filter-field">排序<select aria-label="标准镜像排序" value={runtimeImageSort} onChange={event => setRuntimeImageSort(event.target.value as 'status' | 'arch' | 'tag')} className="instance-field-input"><option value="status">当前默认优先</option><option value="arch">架构</option><option value="tag">镜像名称</option></select></label></div><div className="runtime-image-table-wrap"><table className="runtime-image-table"><thead><tr><th>状态与资格</th><th>镜像名称</th><th>架构</th><th>Image ID</th><th>构建指纹</th><th>操作</th></tr></thead><tbody>{runtimeImageRows.map(image => <tr key={image.id}><td><span className="instance-state-badge" data-state="running">{image.id === runtimeImages.selected?.id ? '当前默认' : '候选'}</span><small className="instance-muted">角色：{runtimeImageRoleLabel(image)}</small><small className="instance-muted">{runtimeImageLocalLabel(image)} · {runtimeImageArchiveLabel(image)}</small><small className="instance-muted">{runtimeImageVerifiedLabel(image)}</small></td><td><code title={image.tag}>{image.tag || image.id}</code></td><td>{image.arch}</td><td><code title={image.id}>{image.id.slice(0, 19)}…</code></td><td><code title={image.fingerprint}>{image.fingerprint?.slice(7, 19) || '未记录'}…</code></td><td><button type="button" className="instance-button" disabled={runtimeImageLoading || image.id === runtimeImages.selected?.id} onClick={() => { background('instances/client/selectRuntimeImage', () => selectRuntimeImage(image)) }}>{image.id === runtimeImages.selected?.id ? '当前默认' : '设为默认'}</button><button type="button" className="instance-button" onClick={() => setRuntimeImageMessage(`镜像详情：${image.tag || image.id}；架构 ${image.arch}；Image ID ${image.id}；角色 ${runtimeImageRoleLabel(image)}；${runtimeImageLocalLabel(image)}；${runtimeImageArchiveLabel(image)}；${runtimeImageVerifiedLabel(image)}；构建指纹 ${image.fingerprint || '未记录'}`)}>查看详情</button></td></tr>)}</tbody></table></div>{runtimeImageRows.length === 0 && <p className="instance-muted">没有符合搜索条件的标准镜像。</p>}</>}
          </>}
          <RuntimeImageMaintenance call={call} images={runtimeImages?.items} onImagesChanged={() => refreshRuntimeImages({ afterMutation: true, reportFailure: true })} active={active && runtimeImageOpen} loading={runtimeImageLoading} />
        </div>
        <footer className="instance-dialog-actions"><button type="button" className="instance-button" onClick={() => setRuntimeImageOpen(false)}>关闭</button><button type="button" className="instance-button" disabled={runtimeImageLoading || runtimeImageChecking} onClick={() => { background('instances/client/refreshRuntimeImages', refreshRuntimeImages) }}>重新读取{(runtimeImageLoading || runtimeImageChecking) && <LoadingIndicator label="读取标准 Runtime 镜像" />}</button></footer>
        </>}
      </dialog>
  )
}
