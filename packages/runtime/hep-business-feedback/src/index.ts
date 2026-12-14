import type { Context } from '@deepseek-ai/cordis'
import { FeedbackCaptureError, feedbackSelectionRequest } from '@harness-engineering-platform/hep-business-feedback/evidence'
import { readNativeFeedback, type NativeFeedbackServices } from './evidence.ts'

export const name = 'hep-business-feedback'
export const inject = ['businessRuntime']
export interface BusinessFeedbackService {
  capture(body: string, signal: AbortSignal): Promise<Response>
}
interface FeedbackHost {
  redactEvidence(text: string): string
  withReadableSession<T>(sessionId: string, read: () => T): T
}

export function apply(ctx: Context): void {
  const host = ctx.get('businessRuntime') as FeedbackHost
  const service: BusinessFeedbackService = {
    async capture(body, signal) {
      if (typeof host.redactEvidence !== 'function') return Response.json({ error: '宿主缺少证据脱敏能力' }, { status: 503 })
      let input: unknown
      try { input = JSON.parse(body) }
      catch { return Response.json({ error: '反馈请求须使用有效 JSON' }, { status: 400 }) }
      try {
        const request = feedbackSelectionRequest(input)
        const evidence = await host.withReadableSession(request.session_id, () => readNativeFeedback(host.redactEvidence, {
          persistence: ctx.get('sessionPersistence') as NativeFeedbackServices['persistence'],
          feedback: ctx.get('messageFeedback') as NativeFeedbackServices['feedback'],
        }, request, signal))
        return Response.json(evidence, { headers: { 'cache-control': 'no-store' } })
      } catch (error) {
        if (error instanceof FeedbackCaptureError) return Response.json({ error: error.message }, { status: error.status })
        throw error
      }
    },
  }
  ctx.provide('businessFeedback', service)
}
