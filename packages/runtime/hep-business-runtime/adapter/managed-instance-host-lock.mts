import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { businessPolicyLockFile } from '../../../host/hep-context/contracts/business-default.ts'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'

const instanceStartupLock = '/run/lock/harness-engineering-platform-dsh-dev-startup.lock'
const readOnlyLock = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function openLock(path: string): number {
  for (;;) {
    try { return openSync(path, readOnlyLock) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    let descriptor: number
    try { descriptor = openSync(path, readOnlyLock | constants.O_CREAT | constants.O_EXCL, 0o644) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try { fchmodSync(descriptor, 0o644); return descriptor }
    catch (error) { closeSync(descriptor); throw error }
  }
}

async function waitForLock(descriptor: number, wait: number, signal: AbortSignal, message: string, interval = 100) {
  try {
    const file = fstatSync(descriptor)
    if (!file.isFile() || file.nlink !== 1) throw new Error('实例锁文件归属无法确认')
    const deadline = performance.now() + wait
    while (!tryConfigLock(descriptor)) {
      if (performance.now() >= deadline) throw new Error(message)
      await delay(interval, undefined, { signal })
    }
    return Object.assign(() => closeSync(descriptor), { descriptor })
  } catch (error) {
    closeSync(descriptor)
    throw error
  }
}

export function acquireManagedInstanceLock(wait: number, signal: AbortSignal, path = instanceStartupLock) {
  signal.throwIfAborted()
  return waitForLock(openLock(path), wait, signal, '等待其它实例完成启动超时；未分配端口或更改实例，请稍后重试')
}

export function acquireManagedInstanceLifecycleLock(dataRoot: string, instanceDirectory: string, wait: number, signal: AbortSignal) {
  signal.throwIfAborted()
  // 实例目录重建时继续使用工作区中的同一锁文件。
  const directory = workspaceLocalPath(dataRoot, 'config-locks', 'instance-lifecycle')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const name = basename(instanceDirectory)
  return waitForLock(openConfigLock(join(directory, name + '.lock')), wait, signal,
    `实例 ${name} 正在启动或执行 Compose 生命周期操作，请稍后重试`)
}

export async function acquireManagedInstanceMutationLock(dataRoot: string, instanceDirectory: string, wait: number, signal: AbortSignal,
  hostPath = instanceStartupLock) {
  const releaseHost = await acquireManagedInstanceLock(wait, signal, hostPath)
  try {
    const releaseInstance = await acquireManagedInstanceLifecycleLock(dataRoot, instanceDirectory, 0, signal)
    return () => {
      try { releaseInstance() }
      finally { releaseHost() }
    }
  } catch (error) {
    releaseHost()
    throw error
  }
}

export function acquireExistingManagedSdkLock(directory: string) {
  const path = join(directory, 'sdk.lock')
  const marker = lstatSync(path, { throwIfNoEntry: false })
  if (!marker) return () => {}
  if (!marker.isFile()) throw new Error('实例 SDK 锁必须是普通文件')
  const fd = openSync(path, readOnlyLock)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1) throw new Error('实例 SDK 锁必须是普通文件')
    if (!tryConfigLock(fd)) throw new Error('此 SDK 实例仍有执行，请停止执行后重试')
    return () => closeSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function acquireManagedModelPolicyLock(repository: string, wait: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return waitForLock(openConfigLock(businessPolicyLockFile(repository)), wait, signal,
    '业务模型设置正在保存或实例正在启动，请稍后重试', 50)
}

export async function withManagedLaunchLocks<T>(repository: string, options: {
  signal: AbortSignal; policyWait?: number; hostWait: number; queueWait?: number; instanceDirectory?: string;
  stage?: (stage: 'model-policy-lock' | 'host-startup-lock') => void;
}, run: (descriptor: number) => Promise<T>) {
  const { signal, policyWait, hostWait, queueWait, stage } = options
  const deadline = queueWait === undefined ? undefined : performance.now() + queueWait
  const remaining = (wait: number) => deadline === undefined ? wait : Math.max(0, deadline - performance.now())
  let releasePolicy: Awaited<ReturnType<typeof acquireManagedModelPolicyLock>> | undefined
  if (policyWait !== undefined) {
    stage?.('model-policy-lock')
    releasePolicy = await acquireManagedModelPolicyLock(repository, remaining(policyWait), signal)
  }
  try {
    stage?.('host-startup-lock')
    const releaseHost = await acquireManagedInstanceLock(remaining(hostWait), signal)
    try {
      const releaseInstance = options.instanceDirectory
        ? await acquireManagedInstanceLifecycleLock(repository, options.instanceDirectory, 0, signal)
        : undefined
      try { return await run(releaseHost.descriptor) }
      finally { releaseInstance?.() }
    }
    finally { releaseHost() }
  } finally { releasePolicy?.() }
}

export function confirmInheritedManagedInstanceLock(descriptor: number) {
  if (!Number.isSafeInteger(descriptor) || descriptor < 3) throw new Error('未继承实例启动锁文件描述符')
  const held = fstatSync(descriptor), known = lstatSync(instanceStartupLock, { throwIfNoEntry: false })
  if (!held.isFile() || !known?.isFile() || held.nlink !== 1 || held.dev !== known.dev || held.ino !== known.ino
    || !tryConfigLock(descriptor)) throw new Error('继承的实例启动锁归属无法确认')
}
