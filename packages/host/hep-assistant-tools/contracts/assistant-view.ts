import { z } from 'zod'

export const assistantViewSchema = z.object({
  session_id: z.string(), workspace_id: z.string().optional(),
  pending_proposals: z.number().int().nonnegative(), unknown_proposals: z.number().int().nonnegative(),
  running_proposals: z.number().int().nonnegative(), pending_submissions: z.number().int().nonnegative(),
})
export type AssistantView = z.infer<typeof assistantViewSchema>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap { harnessPlatformAssistant: AssistantView }
}
