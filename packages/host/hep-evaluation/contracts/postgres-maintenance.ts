import { createEvaluationMigration } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-migration'
import { saveSealedEvaluation as storeSealedEvaluation } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing'
import { evaluationSource, parseEvaluationDecision, readEvaluationRun, readEvaluationRunFiles } from './legacy-evaluation.ts'

export const { importEvaluation, activateEvaluation, reconcileEvaluation } =
  createEvaluationMigration({ evaluationSource, readEvaluationRunFiles, parseEvaluationDecision })

export function saveSealedEvaluation(dataRoot: string, file: string, directory: string, runId: string) {
  return storeSealedEvaluation(dataRoot, file, directory, runId, readEvaluationRun)
}
