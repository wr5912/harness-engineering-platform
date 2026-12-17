import { isDeepStrictEqual } from 'node:util'

type Fields = Record<string, any>
const records = ['assets', 'facts', 'receipts']
const counters = ['request_count', 'evidence_sequence']
const resolvedSelectors = ['asset', 'observer', 'source', 'target']
export const unresolvedDiagnosticReason = '原执行或提议未知；已核原运行，禁止自动重发，等待可核响应'

function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function ordered(previous: unknown, next: unknown) {
  return typeof previous === 'number' && typeof next === 'number' && Number.isSafeInteger(next) && next >= previous
}

function extendEntries(previous: Fields, next: Fields) {
  return Object.entries(next).every(([key, value]) => !Object.hasOwn(previous, key) || isDeepStrictEqual(value, previous[key]))
}

function sameSelector(previous: unknown, next: Fields) {
  if (!object(previous)) return true
  return ['ip', 'assetId'].every(key => previous[key] == null || String(previous[key]) === String(next[key]))
}

function updateScope(previous: Fields, next: Fields) {
  for (const [key, value] of Object.entries(next)) {
    if (isDeepStrictEqual(value, previous[key])) continue
    const requested = previous.requested?.[key]
    if (!resolvedSelectors.includes(key)
      || !object(value) && !(key === 'observer' && value === null && requested == null)
      || object(value) && (!object(requested) || !sameSelector(requested, value) || !sameSelector(previous[key], value))) {
      throw new Error(`诊断检查点不能修改冻结范围或对象身份：${key}`)
    }
  }
  return { ...previous, ...next }
}

function stableAttempt(previous: unknown, next: unknown, continuedUnknown: boolean) {
  if (!object(previous) || !object(next)) return false
  const { status, ...identity } = previous
  if (status !== next.status && (status !== 'unknown' || continuedUnknown)) return false
  return ['node_id', 'round', 'id', 'key', 'sequence'].every(key => isDeepStrictEqual(identity[key], next[key]))
}

function checkLoop(previous: Fields, next: Fields) {
  if (!ordered(previous.round, next.round) || next.round_limit !== previous.round_limit
    || typeof next.round_limit === 'number' && next.round > next.round_limit || !object(next.attempts)) return false
  const continuedUnknown = previous.stop_reason === unresolvedDiagnosticReason
  if (continuedUnknown && next.stop_reason !== unresolvedDiagnosticReason) return false
  if (!Object.entries(previous.attempts ?? {}).every(([key, attempt]) => Object.hasOwn(next.attempts, key)
    && stableAttempt(attempt, next.attempts[key], continuedUnknown))) return false
  const proposals = previous.proposals ?? []
  return !proposals.length || Array.isArray(next.proposals) && proposals.every((attempt: unknown, index: number) =>
    stableAttempt(attempt, next.proposals[index], continuedUnknown))
}

function checkedField(key: string, previous: any, next: unknown): unknown {
  if (key === 'scope' && object(previous) && object(next)) return updateScope(previous, next)
  if (records.includes(key) && object(previous) && object(next) && extendEntries(previous, next)) return { ...previous, ...next }
  if (counters.includes(key) && ordered(previous, next)) return next
  if (key === 'rounds' && Array.isArray(previous) && Array.isArray(next)
    && next.length >= previous.length && previous.every((round, index) => next[index]?.id === round.id)) return next
  if (key === 'causes' && Array.isArray(previous) && Array.isArray(next)) return next
  if (key === 'authentication_blocker' && (next === null || object(next))) return next
  if (key === 'diagnostic_loop' && object(next) && checkLoop(previous, next)) return next
  throw new Error(`诊断检查点字段无效、超出准备范围或覆盖已有证据：${key}`)
}

export function diagnosticCheckpoint(snapshot: unknown, values: unknown): Fields {
  if (!object(snapshot) || !Object.hasOwn(snapshot, 'diagnostic_loop') || !object(snapshot.diagnostic_loop) || !object(values)) {
    throw new Error('当前 Run 尚未准备诊断检查点')
  }
  return Object.fromEntries(Object.entries(values).map(([key, value]) => {
    if (!Object.hasOwn(snapshot, key)) throw new Error(`诊断检查点字段未经准备：${key}`)
    return [key, checkedField(key, snapshot[key], value)]
  }))
}
