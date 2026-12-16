import type { ToolDefinition, ToolExecution, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { digest } from '../contracts/binding.ts'

export const ptcRootName = 'run_code'

export type PtcRootExecution = Readonly<Pick<ToolExecution,
  'token' | 'name' | 'arguments' | 'signal' | 'agent' | 'toolStep' | 'parent' | 'callId' | 'rootCallId' | 'definition'>>

type RootCall = { execution: PtcRootExecution; argumentsDigest: string }
const allowedArguments = new Set(['code', 'description', 'timeoutMs'])

export function bindPtcRootRegistry(registry: Pick<ToolRegistry, 'get'>, admitsModelCall: (exec: PtcRootExecution) => boolean, lifetime: AbortSignal) {
  const claimed = new WeakMap<NonNullable<PtcRootExecution['agent']>, Map<string, RootCall>>()

  function witness(exec: PtcRootExecution): object | undefined {
    const { agent, toolStep, definition, callId, arguments: args } = exec
    if (lifetime.aborted || exec.signal.aborted || exec.name !== ptcRootName || exec.parent !== undefined
      || typeof exec.token !== 'symbol' || !callId || exec.rootCallId !== callId
      || !agent || toolStep?.agent !== agent || !definition || registry.get(ptcRootName, agent) !== definition
      || !toolStep.declares(definition) || !admitsModelCall(exec)) return
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !allowedArguments.has(key))) return
    const argumentsDigest = digest(args)
    const previous = claimed.get(agent) ?? new Map<string, RootCall>()
    const existing = previous.get(callId)
    if (existing) return existing.execution === exec && existing.argumentsDigest === argumentsDigest ? existing : undefined
    const call = { execution: exec, argumentsDigest }
    previous.set(callId, call)
    claimed.set(agent, previous)
    return call
  }

  return { witness }
}
