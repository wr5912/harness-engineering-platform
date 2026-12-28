import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import type { SdkMachineEvidence } from '@harness-engineering-platform/hep-business-control/contract'

type Message = { phase: 'input' | 'output'; sessionId: string; text: string }
export type SdkMessageAuthorization = (evidence: SdkMachineEvidence, message: Message, signal: AbortSignal) => Promise<void>
export const maxOutputBytes = 32 * 1024
const denied = { ok: false, error: 'sdk_control_denied' }

export function controlledText(input: string, directory: string, authorize: SdkMessageAuthorization,
  write: (path: string, value: unknown) => void) {
  const sessionId = `session-${randomUUID()}`
  const inputDigest = 'sha256:' + createHash('sha256').update(input).digest('hex')
  let state: 'waiting' | 'admitting' | 'active' | 'pending-release' | 'releasing' | 'complete' = 'waiting'
  let candidate: string
  return {
    status: () => ({ textSessionId: sessionId, inputAuthorized: state === 'active', ...(state === 'active' ? { inputDigest } : {}) }),
    async request(request: Record<string, unknown>, bindingDigest: string, evidence: SdkMachineEvidence, signal: AbortSignal) {
      if (request.bindingDigest !== bindingDigest) return denied
      if (request.type === 'release-output') {
        if (state !== 'pending-release') return denied
        state = 'releasing'
        await authorize(evidence, { phase: 'output', sessionId, text: candidate }, signal)
        signal.throwIfAborted()
        write(join(directory, 'control-result.json'), { version: 1, scope: evidence.scope, bindingDigest,
          sessionId, finalResponse: redactText(candidate) })
        candidate = ''
        state = 'complete'
        return { ok: true }
      }
      if (request.sessionId !== sessionId) return denied
      if (request.type === 'authorize-input') {
        if (state !== 'waiting' || request.inputDigest !== inputDigest) return denied
        state = 'admitting'
        await authorize(evidence, { phase: 'input', sessionId, text: input }, signal)
        signal.throwIfAborted()
        state = 'active'
        return { ok: true, sessionId }
      }
      const { text } = request
      if (request.type !== 'stage-output' || state !== 'active' || typeof text !== 'string'
        || !text.trim() || Buffer.byteLength(text) > maxOutputBytes) return denied
      candidate = text
      state = 'pending-release'
      return { ok: true, sessionId }
    },
  }
}
