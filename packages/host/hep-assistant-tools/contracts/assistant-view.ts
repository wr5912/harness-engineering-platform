import { z } from 'zod'

export const assistantViewSchema = z.object({
  session_id: z.string(), workspace_id: z.string().optional(),
  notice_subject: z.string().optional(), notice_owner: z.string().optional(), notice_count: z.number().int().positive().optional(),
  notice_context_id: z.string().optional(),
  pending_proposals: z.number().int().nonnegative(), unknown_proposals: z.number().int().nonnegative(),
  running_proposals: z.number().int().nonnegative(), pending_submissions: z.number().int().nonnegative(),
})
export type AssistantView = z.infer<typeof assistantViewSchema>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap { harnessPlatformAssistant: AssistantView }
}

// Subject routes an update to its task. A revision identifies the facts the user saw.
export type AssistantNotice = {
  id: string
  subject: string
  revision: string
  at: string
  attention: boolean
  title: string
  message: string
  target: import('@harness-engineering-platform/hep-context/platform-rpc').PlatformNavigation
  details?: { label: string; target: AssistantNotice['target'] }
  continuation?: { label: string; prompt: string; question?: string }
}
