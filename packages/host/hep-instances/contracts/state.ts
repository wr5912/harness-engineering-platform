export const INSTANCE_STATES = ['running', 'stopped', 'completed', 'failed', 'absent', 'unknown'] as const
export type InstanceState = typeof INSTANCE_STATES[number]

export function instanceState(value: unknown): InstanceState {
  return typeof value === 'string' && (INSTANCE_STATES as readonly string[]).includes(value) ? value as InstanceState : 'unknown'
}
