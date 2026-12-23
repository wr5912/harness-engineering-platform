import { useState, useRef, useEffect } from 'react'
import type { PlatformNavigation, PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { type InstanceRow, type OperationPreview, type Operation, type ActionRequest, type Receipt, type ProviderKind, type SourceRun, type SourceOption, type AgentOption, type ProviderRegistrationOption, type ModelList, type RuntimeImageRow, type InstanceRunMatch, type Detail, detailTabs } from './instance-contracts.ts'
import type { AccessProtocol } from './access-protocol.tsx'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import { useRuntimeImageRead } from './runtime-images-client.tsx'
import type { RuntimeImageReadiness } from '@harness-engineering-platform/hep-instances/runtime-image-readiness'
import { background } from '@harness-engineering-platform/hep-context/background'
import type { PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'

type UsePageNavigationOptions = Pick<ResolvedInstancePageProps, 'target'>

function usePageNavigation(input: UsePageNavigationOptions) {
  const {
    target,
  } = input
  const [instanceView, setInstanceView] = useState<'managed' | 'external'>(target?.tab?.startsWith('external') ? 'external' : 'managed')

  const [externalVisited, setExternalVisited] = useState(Boolean(target?.tab?.startsWith('external')))

  const [error, setError] = useState('')

  const [sdkOpen, setSdkOpen] = useState(false)

  const [sdkTarget, setSdkTarget] = useState<{ source: string; agentId: string; label: string; initialInstance?: string; tab: 'debug' | 'guide'; initialEnrollment?: boolean } | null>(null)

  const lastPreselectedSource = useRef('')

  const lastTargetPage = useRef<PlatformNavigation['page'] | undefined>(undefined)

  return {
    instanceView, setInstanceView, externalVisited, setExternalVisited, error, setError,
    sdkOpen, setSdkOpen, sdkTarget, setSdkTarget, lastPreselectedSource, lastTargetPage,
  }
}

type UseListStateOptions = Pick<ResolvedInstancePageProps, 'target'>

function useListState(input: UseListStateOptions) {
  const {
    target,
  } = input
  const [instances, setInstances] = useState<InstanceRow[]>([])

  const [workspaceId, setWorkspaceId] = useState('')

  const [selected, setSelected] = useState<Set<string>>(new Set())

  const [filter, setFilter] = useState('existing')

  const [loading, setLoading] = useState(false)

  const [listLoaded, setListLoaded] = useState(false)

  const [lastListAt, setLastListAt] = useState('')

  const [query, setQuery] = useState('')

  const [sourceFilter, setSourceFilter] = useState('')

  const sourceFilterTarget = sourceFilter.replace(/^experiment:/, '') || undefined

  const [assetFilter, setAssetFilter] = useState('all')

  useEffect(() => {
    if (target?.page !== 'instances') return
    const id = target.experiment_id ?? ''
    setSourceFilter(!id || id.startsWith('business:') ? id : `experiment:${id}`)
  }, [target?.page, target?.experiment_id])

  const [refreshError, setRefreshError] = useState('')

  const listRequest = useRef(0)

  const currentListRead = useRef<{ request: number; promise: Promise<InstanceRow[] | undefined> } | null>(null)

  const instanceInvalidation = useRef(0)

  const foregroundListReads = useRef(0)

  const listSection = useRef<HTMLElement>(null)

  return {
    instances, setInstances, workspaceId, setWorkspaceId, selected, setSelected, filter,
    setFilter, loading, setLoading, listLoaded, setListLoaded, lastListAt, setLastListAt, query,
    setQuery, sourceFilter, setSourceFilter, sourceFilterTarget, assetFilter, setAssetFilter,
    refreshError, setRefreshError, listRequest, currentListRead, instanceInvalidation,
    foregroundListReads, listSection,
  }
}

function useOperationState() {
  const recoveredWorkspace = useRef('')

  const operationLifetime = useRef<AbortController | null>(null)

  const [actionPhase, setActionPhase] = useState<'preview' | 'execute' | 'readback' | null>(null)

  const executingAction = useRef(false)

  const busy = actionPhase !== null

  const actionDialogLocked = actionPhase === 'preview' || actionPhase === 'execute'

  const [previews, setPreviews] = useState<OperationPreview[]>([])

  const [previewRun, setPreviewRun] = useState<{ source: string; sourceRef?: string; heading: string; scope: string; cases: string; hasRun: boolean; error: string; checkedAt?: string; runAt?: string } | null>(null)

  const [pending, setPending] = useState<{ operation: Operation, items: ActionRequest[], selectedCount: number, skipped: Receipt[], modelChange?: boolean } | null>(null)

  const [receipts, setReceipts] = useState<Receipt[]>([])

  const [receiptHistory, setReceiptHistory] = useState<Receipt[]>([])

  const [restoredReceipts, setRestoredReceipts] = useState<Receipt[]>([])

  const [actionDialog, setActionDialog] = useState<Operation | null>(null)

  const [deleteInBackground, setDeleteInBackground] = useState(false)

  const canBackgroundDelete = actionDialog === 'delete' && (actionPhase === 'execute' || actionPhase === 'readback')

  const dialog = useRef<HTMLDialogElement>(null)

  const actionOpener = useRef<HTMLElement | null>(null)

  const actionPreviewRequest = useRef(0)

  return {
    recoveredWorkspace, operationLifetime, actionPhase, setActionPhase, executingAction, busy,
    actionDialogLocked, previews, setPreviews, previewRun, setPreviewRun, pending, setPending,
    receipts, setReceipts, receiptHistory, setReceiptHistory, restoredReceipts,
    setRestoredReceipts, actionDialog, setActionDialog, deleteInBackground,
    setDeleteInBackground, canBackgroundDelete, dialog, actionOpener, actionPreviewRequest,
  }
}

function useCreationState() {
  const [creationAccess, setCreationAccess] = useState<{ mode: 'anonymous' | 'authenticated'; protocol: AccessProtocol } | null>(null)

  const createDialog = useRef<HTMLDialogElement>(null)

  const createNameInput = useRef<HTMLInputElement>(null)

  const createOpener = useRef<HTMLElement | null>(null)

  const [form, setForm] = useState<{ name: string; source: string; port: string; identity_mode: 'development' | 'published'; feedback_mode: boolean; provider_bindings: Partial<Record<ProviderKind, string | null>> }>({ name: '', source: '', port: '', identity_mode: 'development', feedback_mode: false, provider_bindings: {} })

  const [createModelDraft, setCreateModelDraft] = useState<ModelSelection | null | undefined>(undefined)

  const [sourceRun, setSourceRun] = useState<{ source: string; sourceRef?: string; loading: boolean; error: string; latest: SourceRun | null; checkedAt?: string } | null>(null)

  const [sourceRunRefresh, setSourceRunRefresh] = useState(0)

  const suggestedName = useRef('')

  const [selectedAgent, setSelectedAgent] = useState('')

  const sourceRunRequest = useRef(0)

  return {
    creationAccess, setCreationAccess, createDialog, createNameInput, createOpener, form,
    setForm, createModelDraft, setCreateModelDraft, sourceRun, setSourceRun, sourceRunRefresh,
    setSourceRunRefresh, suggestedName, selectedAgent, setSelectedAgent, sourceRunRequest,
  }
}

function useCatalogState() {
  const [businessGatewayAvailable, setBusinessGatewayAvailable] = useState(false)

  const [businessHttpsAvailable, setBusinessHttpsAvailable] = useState(false)

  const [sources, setSources] = useState<SourceOption[]>([])

  const [agents, setAgents] = useState<AgentOption[]>([])

  const [providerRegistrations, setProviderRegistrations] = useState<ProviderRegistrationOption[]>([])

  const [models, setModels] = useState<ModelList | null>(null)

  const [modelLoading, setModelLoading] = useState(false)

  const [modelError, setModelError] = useState('')

  const [sourceLoading, setSourceLoading] = useState(false)

  const [sourcesLoaded, setSourcesLoaded] = useState(false)

  const [sourceError, setSourceError] = useState('')

  const sourceRequest = useRef(0)

  const sourceReadBusy = useRef(false)

  const modelReadBusy = useRef(false)

  const modelRequest = useRef(0)

  return {
    businessGatewayAvailable, setBusinessGatewayAvailable, businessHttpsAvailable,
    setBusinessHttpsAvailable, sources, setSources, agents, setAgents, providerRegistrations,
    setProviderRegistrations, models, setModels, modelLoading, setModelLoading, modelError,
    setModelError, sourceLoading, setSourceLoading, sourcesLoaded, setSourcesLoaded,
    sourceError, setSourceError, sourceRequest, sourceReadBusy, modelReadBusy, modelRequest,
  }
}

type UseImageStateOptions = Pick<ResolvedInstancePageProps, 'active' | 'rpc'> &
  Pick<ReturnType<typeof usePageNavigation>, 'instanceView'>

function useImageState(input: UseImageStateOptions) {
  const {
    active, instanceView, rpc,
  } = input
  const runtimeImageDialog = useRef<HTMLDialogElement>(null)

  const runtimeImageCloseButton = useRef<HTMLButtonElement>(null)

  const runtimeImageOpener = useRef<HTMLElement | null>(null)

  const managedImagesActive = active && instanceView === 'managed'

  const { value: runtimeImages, setValue: setRuntimeImages, loading: runtimeImageLoading,
    error: runtimeImageError, reload: loadRuntimeImages } = useRuntimeImageRead<{ selected?: RuntimeImageRow | null; items: RuntimeImageRow[] }>(rpc, managedImagesActive, 'list')

  const { value: runtimeImageReadiness, loading: runtimeImageChecking, error: runtimeImageCheckError,
    reload: loadRuntimeImageReadiness } = useRuntimeImageRead<RuntimeImageReadiness>(rpc, managedImagesActive, 'readiness')

  const runtimeImageMissing = runtimeImageReadiness?.state === 'missing'

  useEffect(() => {
    if (managedImagesActive) background('instances/client/loadRuntimeImageReadiness', loadRuntimeImageReadiness)
  }, [managedImagesActive, rpc])

  const [runtimeImageMessage, setRuntimeImageMessage] = useState('')

  const [runtimeImageTarget, setRuntimeImageTarget] = useState('')

  const [runtimeImageQuery, setRuntimeImageQuery] = useState('')

  const [runtimeImageSort, setRuntimeImageSort] = useState<'status' | 'arch' | 'tag'>('status')

  const [runtimeImageOpen, setRuntimeImageOpen] = useState(false)

  return {
    runtimeImageDialog, runtimeImageCloseButton, runtimeImageOpener, runtimeImages,
    setRuntimeImages, runtimeImageLoading, runtimeImageError, loadRuntimeImages,
    runtimeImageReadiness, runtimeImageChecking, runtimeImageCheckError,
    loadRuntimeImageReadiness, runtimeImageMissing, runtimeImageMessage, setRuntimeImageMessage,
    runtimeImageTarget, setRuntimeImageTarget, runtimeImageQuery, setRuntimeImageQuery,
    runtimeImageSort, setRuntimeImageSort, runtimeImageOpen, setRuntimeImageOpen,
  }
}

function useDetailState() {
  const [detailLoading, setDetailLoading] = useState(false)

  const [opening, setOpening] = useState<Set<string>>(new Set())

  const [instanceModelEdit, setInstanceModelEdit] = useState<{ name: string; base: ModelSelection | null; selection: ModelSelection | null } | null>(null)

  const [instanceRun, setInstanceRun] = useState<{ key: string; error?: string; incomplete?: boolean; match?: InstanceRunMatch } | null>(null)

  const [instanceRunRefresh, setInstanceRunRefresh] = useState(0)

  const [detail, setDetail] = useState<Detail | null>(null)

  const [detailTab, setDetailTab] = useState<typeof detailTabs[number]['id']>('overview')

  const [detailNotice, setDetailNotice] = useState('')

  const [sourceCopyNotice, setSourceCopyNotice] = useState('')

  const [logs, setLogs] = useState('')

  const [logsError, setLogsError] = useState('')

  const [embedUrl, setEmbedUrl] = useState('')

  const [embedMessage, setEmbedMessage] = useState('')

  const embedRequest = useRef(0)

  const detailRequest = useRef(0)

  const detailName = useRef<string | undefined>(undefined)

  const detailScope = useRef<Pick<PlatformNavigation, 'agent_id' | 'runtime_generation' | 'feedback_id'>>({})

  const detailSection = useRef<HTMLElement>(null)

  const detailNoticeSection = useRef<HTMLDivElement>(null)

  const detailOpener = useRef<HTMLElement | null>(null)

  const focusListOnReturn = useRef(false)

  const focusDetail = useRef(false)

  return {
    detailLoading, setDetailLoading, opening, setOpening, instanceModelEdit,
    setInstanceModelEdit, instanceRun, setInstanceRun, instanceRunRefresh,
    setInstanceRunRefresh, detail, setDetail, detailTab, setDetailTab, detailNotice,
    setDetailNotice, sourceCopyNotice, setSourceCopyNotice, logs, setLogs, logsError,
    setLogsError, embedUrl, setEmbedUrl, embedMessage, setEmbedMessage, embedRequest,
    detailRequest, detailName, detailScope, detailSection, detailNoticeSection, detailOpener,
    focusListOnReturn, focusDetail,
  }
}

export type InstancePageProps = PlatformPageProps & {
  active?: boolean
  updates?: PlatformUpdates
  target?: PlatformNavigation
  onNavigate?(target: PlatformNavigation): void
  onContext?(context: Record<string, unknown>): void
}
export type ResolvedInstancePageProps = InstancePageProps & { active: boolean }

export function useInstancePageState(props: ResolvedInstancePageProps) {
  const navigation = usePageNavigation(props)
  return {
    ...navigation,
    ...useListState(props),
    ...useOperationState(),
    ...useCreationState(),
    ...useCatalogState(),
    ...useImageState({ ...props, instanceView: navigation.instanceView }),
    ...useDetailState(),
  }
}

export type InstancePageState = ReturnType<typeof useInstancePageState>
