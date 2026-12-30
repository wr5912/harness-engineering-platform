import { reconcileEvaluation as reconcilePostgresEvaluation } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-maintenance'
import { saveSealedEvaluation as storeSealedEvaluation } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing'
import { parseEvaluationDecision, readEvaluationRun, readEvaluationRunFiles } from './evaluation-files.ts'

export function reconcileEvaluation(dataRoot: string, file: string) {
  return reconcilePostgresEvaluation({ readEvaluationRunFiles, parseEvaluationDecision }, dataRoot, file)
}

export function saveSealedEvaluation(dataRoot: string, file: string, directory: string, runId: string) {
  return storeSealedEvaluation(dataRoot, file, directory, runId, readEvaluationRun)
}
