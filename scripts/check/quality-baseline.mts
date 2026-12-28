import type { Finding } from './types.mts'

type Counts = Record<string, number>
export const qualityFingerprintKey = 'C-REV-01.fingerprints'
const path = '.hep/ratchet.json'

export function fingerprintChanges(current: Counts = {}, previous?: Counts) {
  const failures: Finding[] = []
  for (const [key, count] of Object.entries(current)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(count) || count < 1 || previous && count > (previous[key] ?? 0)) {
      failures.push({ path, message: '质量基线含无效或新增问题指纹 ' + key })
    }
  }
  return failures
}

export function compareQualityFindings(findings: readonly Finding[], current: Counts = {}, previous?: Counts) {
  const failures = fingerprintChanges(current, previous)
  const counts: Counts = {}
  for (const finding of findings) {
    const key = finding.fingerprint
    if (!key) continue
    counts[key] = (counts[key] ?? 0) + 1
    if (counts[key] > (current[key] ?? 0)) failures.push({ ...finding, message: '新增质量问题，' + finding.message })
  }
  return { failures, counts: Object.fromEntries(Object.keys(counts).sort().map(key => [key, counts[key]])) }
}
