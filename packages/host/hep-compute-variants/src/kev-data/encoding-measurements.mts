import { isDeepStrictEqual } from 'node:util'
import { EncodingFailure, requireEncoding } from './encoding-plan-identity.mts'
import { entries, nativeJson, object, type JsonRecord } from './native-input.mts'
import { trainingPartitions } from './training-plan-dataset.mts'
import { contextLimits, fileDigest } from './training-plan-files.mts'

export class InvalidEncodingReceipt extends EncodingFailure {}
export type NativeMeasure = (method: string, args: unknown[], fallback: string) => Promise<unknown>

function receipt(value: unknown): asserts value is JsonRecord {
  if (!object(value)) throw new InvalidEncodingReceipt('invalid_native_probe_receipt', '无有效的原生编码回执')
}

function integerField(value: JsonRecord, key: string): boolean {
  return Number.isSafeInteger(value[key]) && /^-?\d+$/.test(nativeJson(value[key], false, value, key))
}

function matchesWeights(actual: unknown, expected: number[]) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((item, index) =>
    Number.isFinite(item) && Math.abs(item - expected[index]) <= Math.max(1e-12, 1e-9 * Math.max(Math.abs(item), Math.abs(expected[index]))))
}

export function checkLabels(request: JsonRecord, materialized: JsonRecord) {
  const source = entries(request.questions), questions = materialized.questions
  requireEncoding(Array.isArray(questions) && source.length === questions.length, 'question_mapping_changed', 'Native materialization changed question count')
  for (const [index, [qid, publicQuestion]] of source.entries()) {
    const { type: kind, label, criteria, target } = publicQuestion, internal = questions[index]
    let keys: string[], expected: number
    if (kind === 'choice') {
      requireEncoding(object(criteria) && typeof label === 'string' && Object.hasOwn(criteria, label), 'invalid_hard_label', 'Choice label must name a current option')
      keys = entries(criteria).map(([key]) => key)
      expected = keys.indexOf(label)
    } else if (kind === 'noul') {
      requireEncoding(typeof label === 'boolean', 'invalid_hard_label', 'Noul label must be boolean')
      keys = ['false', 'true']
      expected = Number(label)
    } else if (kind === 'score') {
      requireEncoding(Array.isArray(criteria) && integerField(publicQuestion, 'label') && label >= 0 && label < criteria.length,
        'invalid_hard_label', 'Score label must be a zero-based level index')
      keys = criteria.map((_, item) => String(item))
      expected = label
    } else throw new EncodingFailure('invalid_question_type', 'Unsupported question type')
    requireEncoding(object(internal) && internal.qid === qid && internal.qtype === kind && isDeepStrictEqual(internal.keys, keys)
      && integerField(internal, 'label') && internal.label === expected && internal.options?.length === keys.length,
    'label_mapping_changed', 'Native materialization did not preserve the exact target mapping')
    if (target == null) {
      requireEncoding(internal.target == null, 'unexpected_soft_target', 'Native materialization added a supervision target absent from the input')
      continue
    }
    const weights = object(target) ? entries(target) : []
    const total = weights.reduce((sum, [, value]) => sum + Number(value), 0)
    requireEncoding(weights.length && weights.every(([key, value]) => keys.includes(key) && ['number', 'bigint'].includes(typeof value)
      && Number.isFinite(Number(value)) && value >= 0) && Number.isFinite(total) && total > 0,
    'invalid_soft_target', 'Soft targets need finite nonnegative weights on current keys')
    requireEncoding(matchesWeights(internal.target, keys.map(key => (Object.hasOwn(target, key) ? Number(target[key]) : 0) / total)),
      'soft_target_mapping_changed', 'Native normalized soft targets differ from their named weights')
  }
}

function distribution(values: number[]) {
  if (!values.length) return { count: 0, min: null, p50: null, p95: null, max: null }
  values.sort((a, b) => a - b)
  return { count: values.length, min: values[0], p50: values[Math.floor((values.length - 1) / 2)],
    p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) }
}

function recordFailure(report: JsonRecord, error: unknown, extra: JsonRecord, fallback: string) {
  if (error instanceof InvalidEncodingReceipt) throw error
  report.failures.push({ ...(error instanceof EncodingFailure ? error.failure : { code: fallback, detail: 'TypeError' }), ...extra })
}

export async function measureEncoding(plan: JsonRecord, kevRoot: string, report: JsonRecord, allowDownload: boolean, measure: NativeMeasure) {
  const limits = await measure('initialize', [kevRoot], 'native_import_failed')
  requireEncoding(isDeepStrictEqual(limits, contextLimits), 'native_context_limits_mismatch', 'Pinned native encoder limits differ from this recipe')
  report.checks.native_imports = 'passed'
  const { base, base_revision: revision, option_isolation: isolation } = plan.checkpoint
  const tokenizer = await measure('open_tokenizer', [base, revision, allowDownload], 'tokenizer_unavailable')
  receipt(tokenizer)
  const { tokens, ids, unknown_id: unknown } = tokenizer
  requireEncoding(Array.isArray(tokens) && tokens.length === 5 && tokens.every(token => typeof token === 'string')
    && Array.isArray(ids) && ids.length === 5 && ids.every((id, index) => integerField(ids, String(index)) && id >= 0 && id !== unknown)
    && new Set(ids).size === ids.length, 'missing_native_special_tokens', 'Tokenizer lacks the distinct delimiter tokens reused by the native trainer')
  const delimiters = await measure('delimiters', [tokens], 'preflight_failed')
  requireEncoding(isDeepStrictEqual(delimiters, ids.map(id => [id])), 'native_special_token_mismatch', 'Native delimiter token does not encode as its existing single token')
  report.checks.tokenizer = 'passed'
  report.tokenizer_special_tokens = Object.fromEntries(tokens.map((token, index) => [token, ids[index]]))
  for (const partition of trainingPartitions) {
    const file = plan.dataset.files[partition]
    let loaded: number
    try {
      const count = await measure('load_partition', [file.path], 'native_loader_failed')
      requireEncoding(count === file.records, 'native_record_count_mismatch', 'Native loader record count differs from the prepared plan')
      requireEncoding(fileDigest(file.path) === file.sha256, 'dataset_file_changed', 'Dataset changed during native loading')
      loaded = count as number
    } catch (error) {
      recordFailure(report, error, { partition }, 'native_loader_failed')
      continue
    }
    const states: number[] = [], branches: number[] = [], packed: number[] = []
    let originalChecked = 0
    for (let index = 0; index < loaded; index++) {
      report.checked_records++
      try {
        const original = await measure('materialize', [index], 'native_encoding_failed')
        receipt(original)
        checkLabels(original.request, original.materialized)
        const rows = [original.materialized]
        for (const seed of report.tokenstats.shuffle_seeds) {
          const shuffled = await measure('shuffle', [seed], 'native_encoding_failed')
          receipt(shuffled)
          const before = entries(original.request.questions), after = entries(shuffled.questions)
          requireEncoding(isDeepStrictEqual(shuffled.state, original.request.state) && isDeepStrictEqual(after.map(([key]) => key), before.map(([key]) => key)),
            'shuffle_changed_input', 'Shuffle changed the state or question identity')
          requireEncoding(isDeepStrictEqual(after, before), 'shuffle_changed_target', 'Shuffle must preserve every named candidate and target')
          const row = await measure('materialize_shuffle', [], 'native_encoding_failed')
          receipt(row)
          checkLabels(shuffled, row)
          rows.push(row)
        }
        for (const [variant, row] of rows.entries()) {
          const encoded = await measure('encode', [variant, contextLimits.max_state, contextLimits.max_branch, Boolean(isolation)], 'native_encoding_failed')
          receipt(encoded)
          requireEncoding(!encoded.state_truncated && isDeepStrictEqual(encoded.labels, row.questions.map((question: JsonRecord) => question.label))
            && encoded.option_isolation === Boolean(isolation), 'encoded_target_or_truncation', 'Strict encoding truncated input or changed labels')
          requireEncoding(await measure('fits', [variant, contextLimits], 'native_encoding_failed') === true
            && Number.isSafeInteger(encoded.packed_tokens) && encoded.packed_tokens >= 0 && encoded.packed_tokens <= contextLimits.max_packed,
          'native_fits_failed', 'Record does not fit the native training limits')
          const state = encoded.state_tokens, segments = encoded.seg
          requireEncoding(Number.isSafeInteger(state) && state >= 0 && Array.isArray(segments), 'invalid_native_probe_receipt', '无有效的原生编码回执')
          const lengths = row.questions.map((_: unknown, question: number) => state + segments.filter(value => value === question + 1).length)
          requireEncoding(state <= contextLimits.max_state && lengths.every((length: number) => length <= contextLimits.max_branch),
            'encoded_limits_exceeded', 'Actual strict encoding exceeds the fixed context limits')
          states.push(state)
          branches.push(...lengths)
          packed.push(encoded.packed_tokens)
        }
        originalChecked++
      } catch (error) { recordFailure(report, error, { partition, record_index: index }, 'native_encoding_failed') }
    }
    report.tokenstats.partitions[partition] = { checked_records: originalChecked, encoded_variants: packed.length,
      state_tokens: distribution(states), branch_tokens_including_state: distribution(branches), packed_tokens: distribution(packed) }
  }
  if (!report.failures.length) Object.assign(report.checks, { native_loader: 'passed', native_materialize: 'passed', strict_encoding: 'passed',
    native_fits: 'passed', target_mapping: 'passed', choice_shuffle: 'passed' })
  return report.failures.length ? 2 : 0
}
