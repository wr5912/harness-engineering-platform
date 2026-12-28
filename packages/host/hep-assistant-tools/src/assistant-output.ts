import { createHash } from 'node:crypto'
import { assetText } from '@harness-engineering-platform/hep-assets/assets'
import { compactMcpActions, type AssistantDomain } from './tool-contracts.ts'

export function redactAssistant(value: any): any {
  if (Array.isArray(value)) return value.map(redactAssistant)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /password|authorization|cookie|token$|api.?key|secret|credential(?!_configured|_ref)/i.test(key) ? '[已隐藏]' : redactAssistant(item)]))
  if (typeof value === 'string') return value.replace(/^(?:https?|wss?):\/\//i.test(value)
    ? /^[\s\S]*$/ : /\b(?:https?|wss?):\/\/[^\s<>"'`]+/gi, raw => {
    try {
      const url = new URL(raw)
      let changed = Boolean(url.username || url.password)
      url.username = ''; url.password = ''
      for (const key of [...url.searchParams.keys()]) if (/password|authorization|cookie|token|api.?key|secret|credential|signature/i.test(key)) {
        url.searchParams.set(key, '[已隐藏]')
        changed = true
      }
      return changed ? url.href : raw
    } catch { return raw }
  }).replace(/\b(Bearer\s+)[^\s"']+/gi, '$1[已隐藏]').replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[已隐藏]')
  return value
}
export function wireValue(value: any) {
  const document = value?.domain === 'agents' && value.action === 'documents/read'
  const source = document || value?.domain === 'agents' && ['edit/read', 'edit/preview', 'assets/read-fixed', 'features/read-source'].includes(value.action)
  const decisionFragment = value?.domain === 'agents' && value.action === 'datasets/source' && value.result?.value?.kind === 'decision_fragment'
  const view = (item: any, key = ''): any => {
    if (document && item && typeof item === 'object' && ['page', 'paragraph'].includes(item.kind) && typeof item.text === 'string') {
      const text = assetText('document', item.text)
      return { ...item, text: text.content, redacted: item.redacted === true || text.redacted,
        ...(item.redacted === true || text.redacted ? { note: '此片段含凭据常量，已脱敏；偏移对应原始正文，请勿将此片段作为原文副本。' } : {}) }
    }
    if (decisionFragment && key === 'fragment' && typeof item === 'string') return item
    if (typeof item === 'string') return source && ['content', 'diff', 'before', 'after'].includes(key) ? assetText('source', item).content : redactAssistant(item)
    if (Array.isArray(item)) return item.map(entry => view(entry))
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, view(entry, name)]))
    return item
  }
  return JSON.parse(JSON.stringify(source || decisionFragment ? view(value) : redactAssistant(value)))
}
const pickFields = (item: any, keys: string[]) => Object.fromEntries(keys.filter(key => item?.[key] !== undefined).map(key => [key, item[key]]))

function instanceModelReceipt(item: any) {
  const command = item?.value
  if (!item?.ok || !Array.isArray(command?.json_objects)) return item
  const actual = command.value?.name === item.name ? command.value
    : command.json_objects.findLast((entry: any) => entry?.name === item.name) ?? command.value
  const status = actual?.asset_status
  const verification = pickFields(actual, ['name', 'agent_id', 'operation', 'source_id', 'source_ref', 'port', 'base_url', 'profile', 'target_preset', 'session_preset',
    'dsh_running', 'listener_verified', 'image_verified', 'replaced', 'stopped', 'containers_removed', 'deleted', 'registration_deleted',
    'home_deleted', 'home_volume', 'home_preserved', 'retention_verified', 'plan_digest'])
  if (actual?.stop) verification.stop = pickFields(actual.stop, ['stopped', 'containers_removed', 'home_preserved'])
  if (actual?.model_policy) verification.model_policy = {
    ...pickFields(actual.model_policy, ['source', 'sha256', 'enforced']),
    default: actual.model_policy.default == null ? actual.model_policy.default
      : pickFields(actual.model_policy.default, ['provider', 'model', 'reasoningEffort']),
  }
  if (status) verification.asset_status = {
    ...pickFields(status, ['status', 'current_digest', 'generation_digest']),
    ...(status.loaded ? { loaded: pickFields(status.loaded, ['digest', 'verification', 'verified_at']) } : {}),
  }
  return { ...item, value: {
    value: verification,
    ...pickFields(command, ['workspace_capability']),
    model_projection: '原始命令输出保留在平台操作记录。按 name 用 detail 核对状态和实际资产，必要时用 logs；业务入口用 url。缺失字段表示未在本回执核验。',
  } }
}

function mapReceipt(item: any, project: (entry: any) => Record<string, unknown> | undefined): any {
  if (!item || typeof item !== 'object') return item
  const projected = project(item)
  if (projected) return projected
  return { ...item, ...(item.value ? { value: mapReceipt(item.value, project) } : {}),
    ...(item.result ? { result: mapReceipt(item.result, project) } : {}) }
}

function compositionDescription(item: any) {
  return pickFields(item, ['toolName', 'title', 'description', 'connectionId', 'kind', 'engine', 'workflow', 'publishedAt'])
}

function mcpModelReceipt(item: any, action: string) {
  if (!Array.isArray(item.connections)) return
  const overview = {
    ...pickFields(item, ['workspace_id', 'revision']),
    connectionCount: item.connections.length,
    compositionCount: item.compositions?.length ?? 0,
    model_projection: '用 compositionRun 回读原 Run。按已知 ID 用 compositionGet 或 connectionGet 核对当前对象，盘点使用 list 分节分页。',
  }
  if (action !== 'list' || item.connections.length + (item.compositions?.length ?? 0) > 20) return overview
  const projection = {
    ...pickFields(item, ['workspace_id', 'revision', 'connections', 'draftBindingError']),
    compositions: (item.compositions ?? []).map((entry: any) => ({
      ...pickFields(entry, ['id', 'publishedVersionId', 'binding']),
      ...(entry.draft ? { draft: compositionDescription(entry.draft) } : {}),
      ...(entry.published ? { published: compositionDescription(entry.published) } : {}),
    })),
    draftTools: (item.draftTools ?? []).map(compositionDescription),
    publishedService: item.publishedService ? pickFields(item.publishedService, ['id', 'serverName', 'description', 'enabled', 'platformComposition', 'tools']) : item.publishedService,
    extension: item.extension ? { ...pickFields(item.extension, ['id', 'seed', 'flow', 'stages']),
      workflows: (item.extension.workflows ?? []).map((workflow: any) => pickFields(workflow, ['id'])) } : item.extension,
    implementation: item.implementation ? pickFields(item.implementation, ['gitCommit', 'gitDirty', 'programCommit', 'programDirty', 'sourceDigest', 'businessExtension', 'digest', 'implementationDigest']) : item.implementation,
    model_projection: '此目录保留连接实际状态、编排身份与版本绑定，省略流程图、版本配置和输入 schema。用 compositionGraph 读取所选流程、compositionSource 读取实际源码；用 test(serverId) 发现工具及 inputSchema。编辑编排前先读所选源码，不用此摘要替换完整配置。目录登记不代表已发现或已成功调用。',
  }
  return Buffer.byteLength(JSON.stringify(projection)) <= 7800 ? projection : overview
}

function datasetModelReceipt(item: any) {
  if (!Array.isArray(item.dataset?.records)) return
  const dataset = item.dataset
  return { ...item, dataset: { ...dataset, records: dataset.records.map((entry: any) => {
    const { state, ...record } = entry
    return { ...record, ...(state === undefined ? {} : { state_sha256: createHash('sha256').update(JSON.stringify(state)).digest('hex') }),
      state_omitted: true, read_input: { run_id: dataset.run_id, path: dataset.path, decision_id: entry._meta?.decision_id, cursor: 0, limit: 4000 } }
  }) }, model_projection: '仅省略决策前 state 正文，题目、目标、身份和资格检查保留。复核前必须用每条 read_input 调 datasets/source，按返回的身份摘要和 next_cursor 读完全部分片；此回执不代表已经读取或核对完整输入。' }
}

function savedDatasetModelReceipt(value: any) {
  const saved = value.result.value, dataset = saved.dataset
  return { ...value, result: { ...value.result, value: { ...saved,
    dataset: { schema_version: dataset.schema_version, id: dataset.id, agent_id: dataset.agent_id, experiment_id: dataset.experiment_id,
      run_id: dataset.run_id, path: dataset.path, source_sha256: dataset.source_sha256, source_version: dataset.source_version,
      records: dataset.records.map((entry: any) => ({ _meta: { id: entry._meta?.id, decision_id: entry._meta?.decision_id }, question_count: Object.keys(entry.questions ?? {}).length })) },
    ...(saved.eligibility ? { eligibility: { counts: saved.eligibility.counts } } : {}),
    model_projection: `${value.auto_saved === true ? '完整样本已保存并按完整内容回读核对。' : '样本保存接口返回成功；此回执不代表另行全文回读核对。'}这里只返回批次、样本和决策身份。state及题目正文在样本页面查看，决策前材料可由datasets/source按path/decision_id分片完整读取。`,
  } } }
}

function omitVariantDiffs(item: any): any {
  if (Array.isArray(item)) return item.map(omitVariantDiffs)
  if (!item || typeof item !== 'object') return item
  const projected = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'diff').map(([key, entry]) => [key, omitVariantDiffs(entry)]))
  return typeof item.diff === 'string' ? { ...projected, diff_omitted: true,
    diff_sha256: createHash('sha256').update(item.diff).digest('hex'), diff_bytes: Buffer.byteLength(item.diff) } : projected
}

function agentModelValue(action: string, value: any) {
  if (['datasets/read', 'datasets/review'].includes(action) && JSON.stringify(value).length > 12000) {
    return mapReceipt(value, datasetModelReceipt)
  }
  if (['datasets/preview', 'datasets/apply'].includes(action) && value?.action === 'datasets/apply'
    && value.state === 'completed' && value.result?.ok && Array.isArray(value.result.value?.dataset?.records) && JSON.stringify(value).length > 12000) {
    return savedDatasetModelReceipt(value)
  }
  if (['compute-variants/freeze-preview', 'compute-variants/freeze'].includes(action)) {
    return { ...omitVariantDiffs(value), model_note: '模型回执省略完整 diff，仅保留真实文件清单与摘要；完整实际差异保留在操作记录中，可在界面展开核对。' }
  }
  return value
}

export function modelToolValue(domain: AssistantDomain, action: string, value: any) {
  if (domain === 'agents') return agentModelValue(action, value)
  if (domain === 'mcp' && (action === 'list' || compactMcpActions.has(action))) return mapReceipt(value, item => mcpModelReceipt(item, action))
  if (domain !== 'instances' || !['run', 'batch'].includes(action) || !value?.result?.ok) return value
  const result = value.result
  const projected = action === 'batch' && Array.isArray(result.value?.receipts)
    ? { ...result.value, receipts: result.value.receipts.map(instanceModelReceipt) }
    : instanceModelReceipt(result.value)
  return { ...value, result: { ...result, value: projected } }
}

export function receiptFailed(receipt: any) {
  return receipt.ok === false || receipt.value?.ok === false || receipt.value?.isError === true
    || (receipt.value?.results ?? receipt.value?.receipts ?? []).some((item: any) => item.ok === false || item.isError === true)
}
