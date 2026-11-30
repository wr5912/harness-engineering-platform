import { readBusinessIdentity } from '../business-identity.ts'

export type FrozenRunIdentity = { agent_id: string; experiment_id: string; run_id: string }
type MapValue = Record<string, any>
type Failure = (message: string, kind: 'invalid' | 'conflict') => never

/** 历史身份由冻结清单声明，当前业务文件及客户端参数不能补齐或覆盖。 */
export function frozenBusinessRunIdentity(runId: string, manifest: MapValue, fail: Failure): FrozenRunIdentity {
  if (manifest.run_id !== runId) fail('Run 清单与所选 Run 身份不一致', 'conflict')
  if (typeof manifest.source_id !== 'string' || !manifest.source_id.startsWith('business:') || typeof manifest.agent_id !== 'string') {
    fail('Run 清单缺少有效的业务来源身份', 'invalid')
  }
  const source = readBusinessIdentity(manifest.source_id)
  if (!source) fail('Run 清单的业务来源身份无效', 'invalid')
  if (source.variantId && manifest.source_ref !== undefined && manifest.source_ref !== `git:${source.tag}`) {
    fail('Run 清单的算力变体与固定 Git 提交不一致', 'conflict')
  }
  const identity = { agent_id: source.id, experiment_id: manifest.source_id, run_id: runId }
  assertFrozenSourceIdentity(manifest, identity, fail)
  return identity
}

export function assertFrozenSourceIdentity(value: MapValue, identity: FrozenRunIdentity, fail: Failure): void {
  if (value.source_id !== undefined && value.source_id !== identity.experiment_id) fail('来源 Agent、版本或 Run 身份与实际 Run 不一致', 'conflict')
  for (const key of ['agent_id', 'experiment_id', 'run_id'] as const) {
    if (value[key] !== undefined && value[key] !== identity[key]) fail('来源 Agent、版本或 Run 身份与实际 Run 不一致', 'conflict')
  }
}
