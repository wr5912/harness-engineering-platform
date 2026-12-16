import { nativeJson, object, type JsonRecord } from './native-input.mts'
import type { SurfaceNode } from './trace-audit-records.mts'
import { messageText, strictTraceJson } from './trace-evidence.mts'
import type { Projection, TraceSnapshot } from './trace-sample-record.mts'

const listTool = 'mcp__inspection__list_executable_inspections'
const startTool = 'mcp__inspection__start_inspection'
const resultTool = 'mcp__inspection__get_inspection_result'
const contract = { kind: 'contract', contract_version: 'inspection-reference/v1' }
const templateFields = ['name', 'description', 'inspectionItems', 'matchPhrases', 'defaultForChat', 'runtimeInputSchema']
export const surfaceRef = (node: SurfaceNode) => ({ kind: 'event', line: node.line, seq: node.seq })

function historicalJson(text: string) {
  try { return strictTraceJson(text) } catch { return null }
}

function lastToolEvent(surface: SurfaceNode[]) {
  const calls = new Map<string, JsonRecord>()
  let last: { node: SurfaceNode; name: string | undefined; payload: unknown } | undefined
  for (const node of surface) {
    if (node.event_type === 'assistant/message' && Array.isArray(node.message.content)) {
      const selections = node.message.content.filter((block: unknown) => object(block) && block.type === 'tool-call')
      for (const block of selections) calls.set(block.id, block)
    }
    if (node.event_type === 'tool/result') last = { node, name: calls.get(node.message.toolCallId)?.name,
      payload: historicalJson(messageText(node.message)) }
  }
  return last
}

function skillCatalog(ctx: InspectionContext, draft: Projection) {
  if (!ctx.tools.has('skill')) return 'skill_tool_unavailable'
  const catalog = ctx.snapshot.surface.findLast(node => node.message.source?.kind === 'skill-catalog')
  if (!catalog) return 'missing_skill_catalog'
  const skills = Object.fromEntries([...messageText(catalog.message).matchAll(/^-\s+`([^`]+)`:\s*(.+)$/gm)].map(match => [match[1], match[2]]))
  if (!Object.keys(skills).length) return 'unparsed_skill_catalog'
  if (Object.hasOwn(skills, 'clarify') || Object.hasOwn(skills, 'no_match')) return 'reserved_skill_collision'
  draft.site = 'skill-route.v1'
  draft.implementation = 'model'
  draft.question.instructions = '根据本次用户需求和可用技能职责，选择最适用的一个技能；信息不足选 clarify，无适用技能选 no_match。'
  draft.question.criteria = { ...skills, clarify: '需要补充信息才能路由', no_match: '没有适用的技能' }
  draft.candidateRefs = [surfaceRef(catalog), contract]
}

type HistoricalEvent = NonNullable<ReturnType<typeof lastToolEvent>>
type InspectionContext = { snapshot: TraceSnapshot; request: string; tools: Set<string>; redact: (value: unknown) => unknown }

function loadedSkill(ctx: InspectionContext, draft: Projection, event: HistoricalEvent) {
  if (!ctx.tools.has(listTool)) return 'inspection_catalog_tool_unavailable'
  draft.site = 'inspection-discovery.v1'
  draft.implementation = 'code'
  draft.state = { request: ctx.request, inspection_skill_loaded: true, catalog_available: false }
  draft.question.instructions = '在已进入巡检流程的前提下，决定下一步：执行前先取得当前可执行目录；仅凭历史名称不能猜测任务标识。'
  draft.question.criteria = { list_catalog: '查询当前可执行巡检目录', clarify: '用户需求需要澄清', respond: '当前无需执行，仅向用户说明' }
  draft.stateRefs.push(surfaceRef(event.node))
  draft.candidateRefs = [ctx.snapshot.request_header_ref, contract]
  draft.suggestion = { value: 'list_catalog', basis: 'Loaded skill requires discovery first; inspect user intent before confirming.' }
}

function templateCatalog(ctx: InspectionContext, draft: Projection, event: HistoricalEvent) {
  if (!ctx.tools.has(startTool)) return 'inspection_start_tool_unavailable'
  const catalog = event.payload
  if (event.node.message.isError === true || !Array.isArray(catalog)) return 'invalid_catalog_response'
  draft.site = 'inspection-template.v1'
  draft.question.instructions = '选择符合用户需求的本轮可执行模板。唯一匹配后仍需检查必填运行参数；无唯一匹配选 clarify；空目录选 unavailable。不使用后续运行结果选择模板。'
  const matches: string[] = [], identities = new Set<string>(), normalized = ctx.request.replace(/[。！？!?\s]+$/u, '')
  for (const [index, template] of catalog.entries()) {
    if (!object(template) || !['taskId', 'definitionVersion', 'name'].every(key => typeof template[key] === 'string' && template[key])) {
      return 'invalid_template_record'
    }
    const key = 'template_' + (index + 1), identity = nativeJson([template.taskId, template.definitionVersion])
    if (identities.has(identity)) return 'duplicate_template_binding'
    identities.add(identity)
    draft.question.criteria[key] = nativeJson(ctx.redact(Object.fromEntries(templateFields.map(field => [field, template[field] ?? null]))), true)
    draft.bindings[key] = { tool: startTool, taskId: template.taskId, definitionVersion: template.definitionVersion }
    if (template.matchPhrases?.includes?.(normalized)) matches.push(key)
  }
  Object.assign(draft.question.criteria, { clarify: '没有唯一匹配或需求需要澄清', unavailable: '目录为空，没有可执行模板' })
  draft.candidateRefs = [surfaceRef(event.node), contract]
  if (matches.length === 1) {
    draft.implementation = 'code'
    draft.suggestion = { value: matches[0], basis: 'Unique exact phrase match; reference matching contract, not an inferred hidden policy.' }
  } else if (!catalog.length) draft.suggestion = { value: 'unavailable', basis: 'Observed empty catalog.' }
}

function startedInspection(ctx: InspectionContext, draft: Projection, event: HistoricalEvent) {
  if (!ctx.tools.has(resultTool)) return 'inspection_query_tool_unavailable'
  const receipt = event.payload
  if (event.node.message.isError === true || !object(receipt)) return 'invalid_start_response'
  draft.site = 'inspection-followup.v1'
  draft.implementation = 'code'
  draft.state = { request: ctx.request, run_status: receipt.status ?? null, run_id_available: Boolean(receipt.runId),
    report_available: Boolean(receipt.reportMarkdown), download_available: Boolean(receipt.reportDownloadUrl), poll_budget: 'not_recorded' }
  draft.question.instructions = '继续跟踪已创建的同一个运行。运行中可按预算查询或告知待完成；不得因未知状态重新发起。没有运行标识时说明需要恢复关联信息。'
  draft.question.criteria = { query_existing: '使用已有 runId 查询当前运行', report_pending: '告知当前运行中，保留 runId 供续查',
    recover_reference: '缺少 runId，先恢复关联信息', present_result: '结果已就绪，转入结果表达' }
  if (receipt.runId) draft.bindings.query_existing = { tool: resultTool, runId: receipt.runId }
  else delete draft.question.criteria.query_existing
  draft.stateRefs.push(surfaceRef(event.node))
  draft.candidateRefs = [surfaceRef(event.node), contract]
}

function inspectionResult(ctx: InspectionContext, draft: Projection, event: HistoricalEvent) {
  const receipt = event.payload
  if (event.node.message.isError === true || !object(receipt)) return 'invalid_result_response'
  draft.site = 'inspection-disposition.v1'
  draft.state = { request: ctx.request, run_status: receipt.status ?? null, result_status: receipt.resultStatus ?? null,
    conclusion_status: receipt.conclusionStatus ?? null, error_message: receipt.errorMessage ?? null,
    report_available: Boolean(receipt.reportMarkdown), download_available: Boolean(receipt.reportDownloadUrl) }
  draft.question.instructions = '只选择结果表达方式，不生成报告。区分运行结束、证据完整与是否异常；PARTIAL 不能被当作全部正常。正文数字和链接由证据绑定与模板另行处理。'
  draft.question.criteria = { present_with_gaps: '报告已有结论并明确证据缺口', present_complete: '报告完整检查结论，仍保留正常或异常状态',
    continue_wait: '继续等待或查询运行状态', report_failure: '说明实际失败及可行下一步', need_review: '字段矛盾或不足，需复核' }
  draft.stateRefs.push(surfaceRef(event.node))
  draft.candidateRefs = [surfaceRef(event.node), contract]
  if (receipt.status === 'PARTIAL') draft.suggestion = { value: 'present_with_gaps',
    basis: 'Observed PARTIAL under the reference result contract; business truth remains upstream evidence.' }
}

export function inspectHistoricalPrefix(ctx: InspectionContext, draft: Projection) {
  const last = lastToolEvent(ctx.snapshot.surface)
  if (!last) return skillCatalog(ctx, draft)
  if (last.name === 'skill' && messageText(last.node.message).includes('<skill_content name="security-inspection">')) return loadedSkill(ctx, draft, last)
  if (last.name === listTool) return templateCatalog(ctx, draft, last)
  if (last.name === startTool) return startedInspection(ctx, draft, last)
  if (last.name === resultTool) return inspectionResult(ctx, draft, last)
  return 'profile_not_applicable_to_prefix'
}

function matchRecordedTemplate(bindings: JsonRecord, args: JsonRecord) {
  const matches = Object.entries(bindings).filter(([, binding]) => args.taskId === binding.taskId && args.definitionVersion === binding.definitionVersion)
  return matches.length === 1 ? matches[0][0] : null
}

export function historicalChoice(snapshot: TraceSnapshot, profile: string, draft: Projection): unknown {
  const calls = snapshot.observed_action.tool_calls
  const call = calls.length === 1 ? calls[0] : undefined
  if (profile === 'next-operation') return call?.name || (calls.length ? null : 'respond')
  const raw = typeof call?.arguments === 'string' ? historicalJson(call.arguments) : call?.arguments
  const args = object(raw) ? raw : {}
  if (draft.site === 'skill-route.v1' && call?.name === 'skill') return args.name ?? null
  if (draft.site === 'inspection-discovery.v1' && call?.name === listTool) return 'list_catalog'
  if (draft.site === 'inspection-template.v1' && call?.name === startTool) return matchRecordedTemplate(draft.bindings, args)
  if (draft.site === 'inspection-followup.v1' && call?.name === resultTool &&
      draft.bindings.query_existing && args.runId === draft.bindings.query_existing.runId) return 'query_existing'
  return null
}
