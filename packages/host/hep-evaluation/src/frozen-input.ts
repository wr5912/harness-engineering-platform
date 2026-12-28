import { createHash } from 'node:crypto'
import type { parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { evaluationExecution, selectEvaluationCaseIds } from './selection.ts'

type Evaluation = ReturnType<typeof parseEvaluationDocument>
type SelectionMode = 'fast' | 'full' | 'explicit'

export function selectEvaluationCases(evaluation: Evaluation, mode: SelectionMode, { patterns = [], caseIds }: {
  patterns?: readonly string[]
  caseIds?: readonly string[] | null
} = {}) {
  const selectedIds = caseIds ?? selectEvaluationCaseIds(evaluation, { mode: mode === 'full' ? 'full' : 'fast', patterns })
  const cases = evaluationExecution(evaluation, selectedIds)
  if (caseIds != null && mode !== 'explicit') {
    const expected = selectEvaluationCaseIds(evaluation, { mode })
    if (expected.length !== cases.length || !cases.every((item, index) => item.case_id === expected[index])) {
      throw new Error('selection_mode 与所选 Case 不一致')
    }
  }
  return cases
}

export function casesDigest(cases: readonly unknown[]) {
  const json = JSON.stringify(cases, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(json).digest('hex')
}
