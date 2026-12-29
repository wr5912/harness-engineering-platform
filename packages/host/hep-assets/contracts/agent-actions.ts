export const researchTopics = [
  'controlled-improvement', 'evaluation-and-evidence', 'inheritance-and-fusion',
  'compute-variants', 'decision-samples', 'agent-review',
] as const

export function retiredResearchAction(action: string): boolean {
  if (['compute-variants/list', 'compute-variants/resolve', 'compute-variants/status', 'compute-variants/finalize',
    'compute-variants/register', 'compute-variants/rename'].includes(action)) return false
  return /^(?:versions\/|features\/|fusion\/|compute-variants\/|migrations\/|research\/validate$|decision\/(?:preview|update)$)/.test(action)
    || ['create', 'new', 'assets/diff', 'assets/read-fixed'].includes(action)
}
