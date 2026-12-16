import { readText, splitLines } from './scenario-analysis-facts.ts'

export {
  ANALYSIS_ROOT, CASE_REVIEW_OUTPUT, EFFECT_REVIEW_RUNNING, SOURCE_DIAGNOSIS_MODES,
  SOURCE_DIAGNOSIS_SKIPPED, SOURCE_DIAGNOSIS_SKIPPED_FORMAT,
  analysisRelative as normalizeAnalysisPath, analyze, baseAnalysis, decode as decodeAnalysisText, diagnostic,
  effectReviewPassed, emptySourceDiagnosis, frozenDiagnosisMode, materialRef as hasAnalysisEvidence,
  missingToolReceipt, readText as readAnalysisText, rowsByCase, safeJson as readAnalysisJson,
  sourceDiagnosisMode, summarizeReview, summarizeSourceDiagnosis, writeJson as writeAnalysisEvidence, type RowsByCase,
} from './scenario-analysis-facts.ts'
export {
  businessArtifacts, caseEvidence, effectInputs, effectSources, evidenceAccessScope,
  onlyEffectReviewFieldFailures, parseFindings, parseJsonOutput, parseReview, reviewBlockedBeforeInput,
  sourceBatchReceipts, sourceBatches, sourceResponse, validateEvidenceAccess, writeReadableViews,
} from './scenario-analysis-evidence.ts'
export { validateAnalysis } from './scenario-analysis-validation.ts'

export function readAnalysisLines(path: string) {
  return splitLines(readText(path))
}
