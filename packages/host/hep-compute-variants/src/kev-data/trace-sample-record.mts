import type { JsonRecord } from './native-input.mts'
import type { Snapshot } from './trace-audit-records.mts'
import { traceAdapterVersion, traceDigest } from './trace-evidence.mts'

export type TraceSnapshot = Snapshot & { trace_sha256?: string }
export type SampleQuestion = { type: 'choice'; instructions: string; criteria: Record<string, unknown> }
export type Projection = { site: string; implementation: string; state: JsonRecord; question: SampleQuestion;
  bindings: JsonRecord; stateRefs: unknown[]; candidateRefs: unknown[]; suggestion: JsonRecord | null; observed: unknown }
export type SampleRefusal = { reason: string; decision_line?: number; disposition?: string } & JsonRecord

function sampleIdentity(snapshot: TraceSnapshot, site: string, contractVersion?: string) {
  return 'dsh-' + traceDigest({ session: snapshot.session_id, turn: snapshot.turn, step: snapshot.step,
    seq: snapshot.decision_seq, site, ...(contractVersion ? { contract_version: contractVersion } : {}) }).slice(0, 24)
}

export function sampleProvenance(snapshot: TraceSnapshot) {
  return { trace_sha256: snapshot.trace_sha256 ?? null, session_id: snapshot.session_id, session_log: snapshot.session_log,
    source_group_id: snapshot.session_id, turn: snapshot.turn, step: snapshot.step, decision_seq: snapshot.decision_seq,
    decision_line: snapshot.decision_line, visible_event_seqs: snapshot.visible_event_seqs }
}

export function makeTraceSample(snapshot: TraceSnapshot, profile: string, projection: Projection, routing?: {
  contractVersion: string; stateVersion: string; excludedRefs: unknown[]; review: JsonRecord
}) {
  const { site, implementation, state, question, bindings, observed, stateRefs, candidateRefs, suggestion } = projection
  const contract_version = routing?.contractVersion ?? (profile === 'inspection-v1' ? 'inspection-reference/v1' : 'next-operation/v1')
  const version = traceAdapterVersion + '/' + profile
  return { schema_version: 'kev-decision-ir/v1', sample_id: sampleIdentity(snapshot, site, routing?.contractVersion), decision_site_id: site,
    contract_version, implementation, state, question, candidate_bindings: bindings, observed_action: snapshot.observed_action,
    observed_candidate: observed, label: { status: 'unlabeled', value: null, source: '', evidence_refs: [] },
    provenance: { ...sampleProvenance(snapshot), state_evidence_refs: stateRefs,
      ...(routing ? { excluded_context_evidence_refs: routing.excludedRefs } : {}), candidate_evidence_refs: candidateRefs.filter(ref => ref != null),
      state_builder_version: routing?.stateVersion ?? version, candidate_builder_version: routing ? contract_version + '/static' : version,
      prefix_digest: snapshot.prefix_digest, visibility: snapshot.visibility,
      ...(routing ? { routing_boundary_evidence: snapshot.prefix_context } : {}) },
    review: routing?.review ?? { rule_suggestion: suggestion, observed_candidate_in_options: observed == null ? null : Object.hasOwn(question.criteria, String(observed)),
      parameter_generation_replaced: false, needs_runtime_contract_validation: true } }
}

export type TraceSample = ReturnType<typeof makeTraceSample>
export type SampleResult = [TraceSample, null] | [null, SampleRefusal]
