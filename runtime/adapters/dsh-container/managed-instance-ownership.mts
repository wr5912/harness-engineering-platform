import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { platformServiceRoot } from '../../../packages/host/hep-context/contracts/paths.ts'
import { redactText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { managedInstanceContainers } from './managed-instance-stop.mts'
import { managedInstanceTargetFromRegistration, readManagedInstanceTarget, verifyManagedDockerRegistration,
  verifyUnusedManagedDockerName } from './managed-instance-target.mts'

type Request = { action: 'unused' | 'verify' | 'running'; dataRoot: string; name: string;
  manifest?: Record<string, unknown>; timeoutMs?: number }

export async function runningManagedService(program: string, dataRoot: string, name: string, signal: AbortSignal) {
  try {
    const target = readManagedInstanceTarget(program, dataRoot, name, signal)
    const containers = await managedInstanceContainers(target, signal)
    return containers?.find(item => item.state === 'running')?.service ?? null
  } catch {
    signal.throwIfAborted()
    return null
  }
}

async function observeOwnership(request: Request, signal: AbortSignal) {
  const { action, dataRoot, name, manifest, timeoutMs } = request
  if (action === 'unused') {
    await verifyUnusedManagedDockerName(dataRoot, name, signal)
    return null
  }
  if (action === 'verify' && manifest) {
    await verifyManagedDockerRegistration(managedInstanceTargetFromRegistration(dataRoot, name, manifest), signal, timeoutMs)
    return null
  }
  if (action !== 'running') throw new Error('未知的托管实例归属检查')
  return runningManagedService(platformServiceRoot(resolve(import.meta.dirname, '../../..')), dataRoot, name, signal)
}

if (import.meta.main) {
  const controller = new AbortController(), cancel = () => controller.abort()
  process.on('SIGTERM', cancel)
  process.on('SIGINT', cancel)
  try {
    console.log(JSON.stringify(await observeOwnership(JSON.parse(readFileSync(0, 'utf8')), controller.signal)))
  } catch (error) {
    console.error('DSH_DOCKER_OWNERSHIP_ERROR:' + redactText((error as Error).message))
    process.exitCode = 1
  } finally {
    process.off('SIGTERM', cancel)
    process.off('SIGINT', cancel)
  }
}
