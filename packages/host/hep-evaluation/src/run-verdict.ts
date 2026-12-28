import { readRunEvidenceFile } from './run-files.ts'

const RUN = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export async function readRunVerdict(root: string, experimentId: string, runId: string, status: string | null | undefined): Promise<string | null> {
  if (status !== 'completed' || !experimentId.startsWith('business:') || !RUN.test(runId)) return null
  try {
    const summary = JSON.parse((await readRunEvidenceFile(root, runId, 'summary.json')).data.toString('utf8'))
    const verdict = summary.effective_verdict ?? summary.machine_overall_verdict ?? summary.overall_verdict
    return ['passed', 'failed', 'inconclusive'].includes(verdict) ? verdict : null
  } catch { return null }
}
