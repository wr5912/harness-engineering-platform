import { constants } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { SdkMachineScope } from '../../../packages/host/hep-business-control/contracts/contract.ts'
import { readSdkControlReceipt, readSdkReleasedText } from '../../../packages/host/hep-instances/contracts/sdk-control-receipt.ts'
import { sdkComposeArgs } from './instance-compose.mts'
import { captureCompose, spawnCompose, type ComposeTarget } from './instance-execution.mts'
import { releaseSdkText, sdkControlStatus, type SdkControlConnection } from './sdk-control-client.mts'
import { standaloneSdkContainerName } from './standalone-compose.mts'

function signalExitCode(signal: NodeJS.Signals | null) {
  return signal === null ? 1 : 128 + constants.signals[signal]
}

async function executeCompose(target: ComposeTarget, signal: AbortSignal, stoppingSignal: () => NodeJS.Signals) {
  signal.throwIfAborted()
  const child = spawnCompose(target, sdkComposeArgs({ standalone: true }), { stdio: 'ignore' })
  let deadline: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    child.kill(stoppingSignal())
    deadline = setTimeout(() => child.kill('SIGKILL'), 5000).unref()
  }
  const exited = new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, bySignal) => resolve(code ?? signalExitCode(bySignal)))
  })
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try { return await exited }
  finally {
    signal.removeEventListener('abort', stop)
    clearTimeout(deadline)
  }
}

async function confirmedStopped(target: ComposeTarget, operationId: string, signal: AbortSignal) {
  const { stdout } = await captureCompose(target, ['ps', '--all', '--format', 'json', 'dsh'], { timeout: 12_000, signal })
  const text = stdout.trim()
  const rows: unknown[] = text.startsWith('[') ? JSON.parse(text) : text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  if (!Array.isArray(rows) || rows.length !== 1) return false
  const row = rows[0] as Record<string, unknown> | null
  return row?.Project === target.project && row.Service === 'dsh' && typeof row.ID === 'string' && /^[a-f0-9]{12,64}$/.test(row.ID)
    && row.Name === standaloneSdkContainerName(operationId) && row.State === 'exited' && row.ExitCode === 0
}

export async function runStandaloneSdkExecution(target: ComposeTarget, expected: SdkMachineScope,
  connection: SdkControlConnection, signal?: AbortSignal): Promise<number> {
  if (expected.runtimeKind !== 'standalone-dsh' || expected.operationId !== connection.operationId
    || expected.runtimeGeneration !== expected.operationId || basename(connection.capabilityFile) !== 'capability'
    || basename(connection.socketPath) !== 'control.sock' || dirname(connection.capabilityFile) !== dirname(connection.socketPath)) return 1

  const execution = new AbortController()
  const active = execution.signal
  let interrupted: NodeJS.Signals | null = null
  const stop = (bySignal: NodeJS.Signals) => {
    if (active.aborted) return
    interrupted = bySignal
    execution.abort()
  }
  const interrupt = () => stop('SIGINT')
  const terminate = () => stop('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  signal?.addEventListener('abort', interrupt, { once: true })
  if (signal?.aborted) interrupt()
  try {
    const code = await executeCompose(target, active, () => interrupted ?? 'SIGINT')
    active.throwIfAborted()
    if (code !== 0) return code
    if (!await confirmedStopped(target, expected.operationId, active)) return 1
    const directory = dirname(target.file)
    const receipt = readSdkControlReceipt(directory, expected.workspaceId, expected.instanceId, expected.operationId)
    if (!receipt || !isDeepStrictEqual(receipt.scope, expected)) return 1
    const status = await sdkControlStatus(connection, active)
    if (!isDeepStrictEqual(status.scope, expected) || status.bindingDigest !== receipt.bindingDigest || !status.textSessionId) return 1
    const release = { ...connection, capabilityFile: join(dirname(connection.capabilityFile), 'release') }
    await releaseSdkText(release, receipt.bindingDigest, active)
    active.throwIfAborted()
    const result = readSdkReleasedText(directory, expected, receipt.bindingDigest)
    if (!result || result.session_id !== status.textSessionId) return 1
    process.stdout.write(JSON.stringify({ type: 'result', ...result }) + '\n')
    return 0
  } catch {
    return signalExitCode(interrupted)
  } finally {
    signal?.removeEventListener('abort', interrupt)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}
