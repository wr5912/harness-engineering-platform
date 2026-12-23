import { type InstancePageProps, useInstancePageState } from './page-state.ts'
import { createInstanceCall, useCatalogLabels, createCatalogReads, useInstanceSelection, createSdkNavigation, createListReader, useListRefresh, InstanceListFilters, InstanceList } from './instance-list.tsx'
import { useCreationFormModel, createFormActions, useSourceRunEvidence, InstanceCreationDialog } from './instance-creation.tsx'
import { describeDetailModel, createDetailReader, createDetailNavigation, createWebAccess, useInstanceRunEvidence, useDetailRoute, InstanceDetailPanel } from './instance-details.tsx'
import { createImageActions, describeImageReadiness, RuntimeImagePicker } from './instance-images.tsx'
import { createOperationReceipts, createOperationPreview, createOperationExecution, createRegistrationReadback, describeOperationReceipts, useDialogFocus, useOperationRecovery, InstanceOperationDialog } from './instance-operations.tsx'
import { instanceTheme } from './style.ts'
import { externalInstanceTheme } from './external-style.ts'
import { SdkDebugDialog } from '../agents/sdk-client.tsx'
import { background } from '@harness-engineering-platform/hep-context/background'
import { ExternalInstancesPage } from './external-client.tsx'

function useInstancePage(props: InstancePageProps) {
  const inputs = { ...props, active: props.active ?? true }
  const state = { ...inputs, ...useInstancePageState(inputs), ...createInstanceCall(inputs) }
  const sources = { ...state, ...useCatalogLabels(state) }
  const catalog = createCatalogReads(state)
  const selection = useInstanceSelection(state)
  const sdk = createSdkNavigation(state)
  const form = useCreationFormModel(sources)
  const creationState = { ...sources, ...sdk, ...form }
  const creation = createFormActions(creationState)
  const detailModel = describeDetailModel(sources)
  const detailReader = createDetailReader(state)
  const detailNavigation = createDetailNavigation(state)
  const web = createWebAccess(state)
  const list = createListReader({ ...state, ...detailReader })
  const refresh = useListRefresh({ ...state, ...list, ...catalog, ...detailReader })
  const images = createImageActions({ ...state, ...list })
  const receipts = createOperationReceipts(state)
  const previews = createOperationPreview({ ...creationState, ...creation })
  const operations = { ...state, ...receipts, ...list }
  const execution = createOperationExecution(operations)
  const readback = createRegistrationReadback(operations)
  const summaries = describeOperationReceipts(state)
  useSourceRunEvidence(creationState)
  const instanceRun = useInstanceRunEvidence(sources)
  useDetailRoute({ ...sources, ...detailNavigation, ...detailReader })
  useDialogFocus(state)
  useOperationRecovery({ ...operations, ...previews })
  const imageStatus = describeImageReadiness({ ...state, ...images })
  return {
    ...creationState, ...catalog, ...selection, ...creation,
    ...detailModel, ...detailReader, ...detailNavigation, ...web, ...list, ...refresh,
    ...images, ...receipts, ...previews, ...execution, ...readback, ...summaries,
    ...instanceRun, ...imageStatus,
  }
}

export type InstancePageModel = ReturnType<typeof useInstancePage>

export type { ActionRequest, OperationPreview, Receipt } from './instance-contracts.ts'

export function InstancesPage(props: InstancePageProps) {
  const view = useInstancePage(props)
  const {
    runtimeImageOpen, busy, instanceView, openRuntimeImagePicker, setInstanceView, onNavigate,
    setExternalVisited, deleteInBackground, actionOpener, setActionDialog, queuedCount,
    runningCount, restoredReceipts, setPreviews, setPending, setReceipts, setDeleteInBackground,
    sdkTarget, rpc, active, sdkOpen, setSdkOpen, refreshChanged, externalVisited, updates,
    target, onContext,
  } = view

  return (
    <main className="harness-instances-page" aria-label="实例管理">
      <style>{instanceTheme}</style>
      <style>{externalInstanceTheme}</style>
      <header className="harness-page-heading instance-page-heading">
        <h1>实例管理</h1>
        <button type="button" className="instance-button" aria-haspopup="dialog" aria-expanded={runtimeImageOpen} aria-controls="runtime-image-picker" disabled={busy || instanceView !== 'managed'} onClick={openRuntimeImagePicker}>标准 Runtime 镜像</button>
      </header>

      <div className="instance-management-tabs" role="tablist" aria-label="实例管理方式">
        <button type="button" role="tab" aria-selected={instanceView === 'managed'} onClick={() => { setInstanceView('managed'); onNavigate?.({ page: 'instances' }) }}>平台托管</button>
        <button type="button" role="tab" aria-selected={instanceView === 'external'} onClick={() => { setExternalVisited(true); setInstanceView('external'); onNavigate?.({ page: 'instances', tab: 'external' }) }}>接入实例</button>
      </div>
      <div hidden={instanceView !== 'managed'} role="tabpanel" aria-label="平台托管">
      {deleteInBackground && <button type="button" className="instance-button" onClick={event => {
        actionOpener.current = event.currentTarget
        setActionDialog('delete')
      }}>查看删除回执{busy ? `（排队 ${queuedCount} 项，执行中 ${runningCount} 项）` : ''}</button>}
      {restoredReceipts.length > 0 && <section className="instance-muted" aria-label="历史操作提示" role="status">
        <p>已找回 {restoredReceipts.length} 项历史操作记录{restoredReceipts.some(item => item.status === 'unknown') ? '，其中有结果尚未确认的操作' : ''}。仅查询原回执，不会重新执行。</p>
        <button type="button" className="instance-button" disabled={busy} onClick={event => {
          actionOpener.current = event.currentTarget
          setPreviews([]); setPending(null); setReceipts(restoredReceipts); setActionDialog(restoredReceipts[0].operation); setDeleteInBackground(false)
        }}>查看历史操作回执</button>
      </section>}

      <InstanceCreationDialog view={view} />
      <RuntimeImagePicker view={view} />
      <InstanceListFilters view={view} />
      <InstanceList view={view} />
      <InstanceDetailPanel view={view} />
      <InstanceOperationDialog view={view} />
      {sdkTarget && <SdkDebugDialog key={`${sdkTarget.source}:${sdkTarget.initialInstance || ''}`} rpc={rpc} active={active && instanceView === 'managed' && sdkOpen} {...sdkTarget} initialTab={sdkTarget.tab} onClose={() => { setSdkOpen(false); background('instances/client/refreshChanged', refreshChanged) }} />}
      </div>
      {externalVisited && <ExternalInstancesPage rpc={rpc} active={active && instanceView === 'external'} updates={updates} target={target} onNavigate={onNavigate} onContext={onContext} />}
    </main>
  )
}
