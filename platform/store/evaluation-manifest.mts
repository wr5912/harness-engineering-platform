import { createHash } from 'node:crypto'

export const runIdPattern = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const emptyDigest = createHash('sha256').digest('hex')

export function absentEvaluationResultsDigest(status: unknown): string | undefined {
  return status === 'failed' || status === 'cancelled' ? emptyDigest : undefined
}
