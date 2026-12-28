export const CODE_ONLY_PROVIDER = 'harness-code-only'
export const CODE_ONLY_MODEL = 'workflow-v1'
export const HYBRID_WORKFLOW_PROVIDER = 'harness-workflow'
export const HYBRID_WORKFLOW_MODEL = 'hybrid-v1'

export function isCodeOnlyModelRoute(route: any): boolean {
  return route?.provider === CODE_ONLY_PROVIDER && route?.model === CODE_ONLY_MODEL
}

export function isCodeOnlyModelBinding(route: unknown): boolean {
  return isCodeOnlyModelRoute(route) && (route as { reasoningEffort?: unknown }).reasoningEffort === 'off'
}

export function isHybridWorkflowRoute(route: any): boolean {
  return route?.provider === HYBRID_WORKFLOW_PROVIDER && route?.model === HYBRID_WORKFLOW_MODEL
}
