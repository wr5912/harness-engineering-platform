import { readFileSync } from 'node:fs'
import { object, readJson, sha, type JsonRecord } from './native-input.mts'
import { traceInteger } from './trace-evidence.mts'
import { makeTraceSample, type SampleQuestion, type SampleRefusal, type SampleResult, type TraceSnapshot } from './trace-sample-record.mts'

export const routingProfile = 'cybersecurity-routing-v1'
export const routingStateVersion = 'security-routing-input/v1'
export const routingContractPath = new URL('../../assets/kev-data/security-routing-contract.json', import.meta.url)
const bytes = readFileSync(routingContractPath)
const contract = readJson(bytes)
export const routingContractVersion: string = contract.contract_version
export const routingContractSha256 = sha(bytes)
export const routingSite: string = contract.decision_site_id
export const routingContractDefinition = () => structuredClone(contract)

type RoutingProjection = { state: JsonRecord; question: SampleQuestion; state_evidence_refs: unknown[];
  excluded_context_evidence_refs: unknown[]; candidate_evidence_refs: unknown[]; review: JsonRecord }
type ProjectionResult = [RoutingProjection, null] | [null, SampleRefusal]
type Source = { line: number; seq: number | bigint; event_type: string; message: JsonRecord }

const refusal = (reason: string, details: JsonRecord = {}): SampleRefusal => ({ reason, disposition: 'requires_review', ...details })
const skipped = () => refusal('not_initial_routing_boundary', { disposition: 'skip' })
const eventRef = (node: Source) => ({ kind: 'event', line: node.line, seq: node.seq,
  pointer: node.event_type === 'user/message' ? '/data/content' : '/data/message/content' })
const initialPrefixCounts = ['prior_model_response_count', 'prior_assistant_message_count', 'prior_tool_activity_count']

function prefixIssue(value: unknown) {
  if (!object(value)) return refusal('missing_routing_boundary_evidence')
  const counts = initialPrefixCounts.map(key => traceInteger(value, key))
  if (counts.some(count => count === undefined || count < 0)) return refusal('invalid_routing_boundary_evidence')
  if (value.session_has_inherited_context !== false) return refusal('inherited_context_not_verified')
  if (counts.some(Boolean)) return skipped()
}

function userText(message: JsonRecord) {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.some(block => !object(block) || block.type !== 'text' || typeof block.text !== 'string')) return null
  return content.map(block => block.text).join('\n')
}

function routingNode(value: unknown, decision: bigint, seen: Set<bigint>): SampleRefusal | Source {
  if (!object(value) || !object(value.message)) return refusal('invalid_routing_surface_node')
  const seq = traceInteger(value, 'seq'), line = traceInteger(value, 'line')
  if (seq === undefined || seq < 0 || BigInt(seq) >= decision || seen.has(BigInt(seq)) || line === undefined) {
    return refusal('invalid_routing_prefix_evidence')
  }
  seen.add(BigInt(seq))
  if (['assistant/message', 'tool/result'].includes(value.event_type)) return skipped()
  if (!['system/message', 'developer/message', 'user/message'].includes(value.event_type)) return refusal('unsupported_routing_message_type')
  if (Object.hasOwn(value.message, 'source') && !object(value.message.source)) return refusal('unsupported_routing_context')
  return { line: value.line, seq, event_type: value.event_type, message: value.message }
}

function collectUsers(surface: unknown[], decision: bigint) {
  const users: { node: Source; text: string }[] = [], excluded: unknown[] = [], seen = new Set<bigint>()
  for (const value of surface) {
    const node = routingNode(value, decision, seen)
    if ('reason' in node) return { problem: node }
    if (node.event_type !== 'user/message' || node.message.source?.kind !== 'user') {
      excluded.push(eventRef(node))
      continue
    }
    const text = userText(node.message)
    if (text === null) return { problem: refusal('unsupported_routing_context') }
    users.push({ node, text })
  }
  return { users, excluded }
}

function scopeIssue(users: NonNullable<ReturnType<typeof collectUsers>['users']>) {
  const limits = contract.input_projection
  const chars = users.reduce((count, user) => count + [...user.text].length, 0)
  const observations = { max_business_messages: users.length, max_total_text_characters: chars }
  for (const [limit, observed] of Object.entries(observations)) {
    if (observed > limits[limit]) return refusal('routing_projection_scope_exceeded', { limit, observed, maximum: limits[limit] })
  }
}

export function buildRoutingInput(surface: unknown, requestHeader: unknown, options: { decisionSeq: unknown; prefixContext: unknown }): ProjectionResult {
  const { decisionSeq, prefixContext } = options
  const issue = prefixIssue(prefixContext)
  if (issue !== undefined) return [null, issue]
  const seq = traceInteger({ decisionSeq }, 'decisionSeq')
  if (seq === undefined || seq < 0) return [null, refusal('invalid_routing_decision_seq')]
  if (!object(requestHeader) || !Array.isArray(requestHeader.tools)) return [null, refusal('missing_routing_request_header')]
  if (!Array.isArray(surface)) return [null, refusal('invalid_routing_surface')]
  const { users, excluded, problem } = collectUsers(surface, BigInt(seq))
  if (problem !== undefined) return [null, problem]
  const excess = scopeIssue(users)
  if (excess) return [null, excess]
  if (!users.length) return [null, refusal('missing_actual_user_message')]
  const latest = users.reduce((a, b) => a.node.seq > b.node.seq ? a : b)
  const latestSeq = traceInteger(prefixContext as JsonRecord, 'latest_actual_user_seq')
  if (latestSeq === undefined || latestSeq !== latest.node.seq) return [null, refusal('latest_actual_user_not_visible')]
  if (!latest.text.trim()) return [null, refusal('empty_user_request')]
  const prior = users.filter(user => user !== latest), background = prior.map(user => user.text)
  return [{ state: { 用户输入指令: latest.text, 背景信息: background }, question: structuredClone(contract.question),
    state_evidence_refs: [eventRef(latest.node), ...prior.map(user => eventRef(user.node))],
    excluded_context_evidence_refs: excluded, candidate_evidence_refs: [{ kind: 'contract', contract_version: routingContractVersion,
      path: 'assets/security-routing-contract.json', contract_sha256: routingContractSha256 }],
    review: { status: 'requires_review', routing_boundary: 'initial_first_model_response', task_scope: 'offline_business_intent_classification',
      context_sufficiency: 'requires_review', visible_background_count: background.length, excluded_framework_message_count: excluded.length,
      business_context_sources: 'actual_user_messages_only', missing_context_is_other: false,
      multi_task_priority: 'explicit_user_priority_only; otherwise review', rule_suggestion: null, observed_candidate_in_options: null,
      parameter_generation_replaced: false, candidate_bindings_status: 'unconfigured', needs_runtime_contract_validation: true,
      deployment_ready: false, token_budget_status: 'requires_actual_encoding_preflight' } }, null]
}

export function routingSample(snapshot: TraceSnapshot): SampleResult {
  const decision_line = snapshot.decision_line
  if (snapshot.blocking_issues.length) return [null, { decision_line, ...refusal('trace_integrity', { issues: snapshot.blocking_issues }) }]
  const [projection, problem] = buildRoutingInput(snapshot.surface, snapshot.request_header,
    { decisionSeq: snapshot.decision_seq, prefixContext: snapshot.prefix_context })
  if (problem) return [null, { decision_line, ...problem }]
  const { state, question, state_evidence_refs, candidate_evidence_refs, excluded_context_evidence_refs, review } = projection
  return [makeTraceSample(snapshot, routingProfile, { site: routingSite, implementation: 'model', state, question, bindings: {}, observed: null,
    stateRefs: state_evidence_refs, candidateRefs: candidate_evidence_refs, suggestion: null }, { contractVersion: routingContractVersion,
    stateVersion: routingStateVersion, excludedRefs: excluded_context_evidence_refs, review }), null]
}
