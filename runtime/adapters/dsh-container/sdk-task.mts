import { randomBytes, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Subject } from '../../../packages/host/hep-business-control/contracts/contract.ts'

export const sdkDirectoryOperation = 'read-working-directory'
const nativeMethod = 'session/working-directory/get'
const lifetimeMs = 60_000
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/
const taskId = /^sdk-task-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/
const taskSessionPrefix = 'session-sdk-task-'
const fixedSource = /^git:[a-f0-9]{40}$/
const consumedNonces = new Map<string, number>()

export type SdkInput = { input: string; session_id?: string } | { operation: typeof sdkDirectoryOperation }
type LaunchBinding = { workspaceId: string; agentId: string; instanceId: string; operationId: string; sourceRef: string }
export type SdkDirectoryTask = LaunchBinding & {
  subject: Subject; sessionId: string; method: typeof nativeMethod; cwd: string; nonce: string; issuedAt: number; expiresAt: number
}

export function isSdkDirectoryRead(input: SdkInput): input is { operation: typeof sdkDirectoryOperation } {
  return 'operation' in input && input.operation === sdkDirectoryOperation
}

export function assertSdkPromptSession(sessionId: string | undefined): void {
  if (sessionId?.startsWith(taskSessionPrefix)) throw new Error('只读 Task Session 不能通过 SDK 提示词入口恢复')
}

export function issueSdkDirectoryTask(binding: LaunchBinding, cwd: string, now = Date.now()): SdkDirectoryTask {
  const uuid = randomUUID()
  const task: SdkDirectoryTask = { ...binding, subject: { id: `sdk-task-${uuid}`, kind: 'service', identitySource: 'sdk-task' },
    sessionId: taskSessionPrefix + uuid, method: nativeMethod, cwd, nonce: randomBytes(24).toString('base64url'), issuedAt: now, expiresAt: now + lifetimeMs }
  assertSdkDirectoryTask(task, cwd, now)
  return task
}

export function assertSdkDirectoryTask(task: SdkDirectoryTask | undefined, cwd: string, now = Date.now()): asserts task is SdkDirectoryTask {
  const uuid = typeof task?.subject?.id === 'string' && taskId.exec(task.subject.id)?.[1]
  if (!task || !uuid || task.subject.kind !== 'service' || task.subject.identitySource !== 'sdk-task' || task.sessionId !== taskSessionPrefix + uuid
    || task.method !== nativeMethod || !isAbsolute(cwd) || task.cwd !== cwd || typeof task.sourceRef !== 'string' || !fixedSource.test(task.sourceRef)
    || ![task.workspaceId, task.agentId, task.instanceId, task.operationId].every(value => typeof value === 'string' && id.test(value))) {
    throw new Error('SDK 只读 Task 与本次固定来源、操作或 Session 不一致')
  }
  if (typeof task.nonce !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(task.nonce) || !Number.isSafeInteger(task.issuedAt)
    || !Number.isSafeInteger(task.expiresAt) || task.issuedAt > now || task.expiresAt <= now || task.expiresAt - task.issuedAt !== lifetimeMs) {
    throw new Error('SDK 只读 Task 已失效')
  }
}

/** 启动器装载的私有 Task 只在本 SDK 应用进程内消费一次。 */
export function consumeSdkDirectoryTask(task: SdkDirectoryTask | undefined, cwd: string, now = Date.now()): SdkDirectoryTask {
  assertSdkDirectoryTask(task, cwd, now)
  for (const [nonce, expiry] of consumedNonces) if (expiry <= now) consumedNonces.delete(nonce)
  if (consumedNonces.has(task.nonce)) throw new Error('SDK 只读 Task 已使用')
  consumedNonces.set(task.nonce, task.expiresAt)
  return task
}

export function sdkTaskIdentity({ nonce, issuedAt, expiresAt, ...identity }: SdkDirectoryTask) {
  return identity
}
