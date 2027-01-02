import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { retireManagedLaunchTemporary } from './managed-launch-workspace.mts'
import { platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { DeleteResourcesError, deleteInstanceResources } from './managed-instance-delete-resources.mts'
import { finishDeleteState, loadDeleteState, persistDeleteState, recoverDeletedRegistration,
  removeDeletedRegistration, validateDeleteDirectory } from './managed-instance-delete-state.mts'
import { acquireExistingManagedSdkLock, acquireManagedInstanceMutationLock } from './managed-instance-host-lock.mts'
import { managedInstanceContainers, managedInstanceHome } from './managed-instance-stop.mts'
import { requireRecoveredBinding, managedInstanceDirectory, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import startupPolicy from './instance-startup.json' with { type: 'json' }

type Options = { repo?: string; name: string; evaluation: boolean; expected?: string }
type State = ReturnType<typeof loadDeleteState>
const program = resolve(import.meta.dirname, '../../../..')
const help = '用法：hep instance [--repo 数据根] delete <实例> [--expected-instance-id ID]\n删除已登记实例的容器与登记，保留原生 HOME 与业务工作副本。'

function deleteOptions(argv: string[]): Options | null {
  const { repo, args } = managedInstanceCommandArgs(argv, 'delete', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    'expected-instance-id': { type: 'string' }, 'evaluation-cleanup': { type: 'boolean' },
  } })
  if (positionals.length !== 1) throw new Error(help)
  return { repo, name: positionals[0]!, expected: values['expected-instance-id'], evaluation: Boolean(values['evaluation-cleanup']) }
}

function gatewayIdentity(state: State) {
  const { agent_id: agentId, source_id: sourceId, business_control: control } = state.manifest
  const sourceDigest = control?.source_digest
  if ([agentId, sourceId, sourceDigest].some(value => typeof value !== 'string' || !value)) {
    throw new Error('受控实例来源登记不完整，拒绝删除；请先核对实例与网关配置')
  }
  return { agentId, instanceId: state.target.name, sourceId, sourceDigest, accessMode: control.access_mode,
    identityMode: control.identity_mode, accessProtocol: control.access_protocol }
}

function setupStage(evaluation: boolean, phase: string) {
  if (evaluation) console.error(startupPolicy.stagePrefix + phase)
}

async function finishCommittedDelete({ target, registry }: State, signal: AbortSignal) {
  const containers = await managedInstanceContainers(target, signal, 10_000)
  if (!containers || containers.length) throw new Error('无法核对已提交删除的容器状态，保留待删除回执')
  const home = await managedInstanceHome(target, signal, 10_000)
  if (home.home_preserved === null) throw new Error('无法核对已提交删除的 HOME 状态，保留待删除回执')
  signal.throwIfAborted()
  registry.finishCommittedDeletion(target.directory)
  return { name: target.name, project: target.project, registration_dir: target.directory, containers_before: containers,
    ...home, state: 'absent', removed_networks: [], recovered: true, deleted: true, registration_deleted: true }
}

async function deleteLocked(programRoot: string, state: State, evaluation: boolean, signal: AbortSignal) {
  const { target, manifest } = state
  if (state.wasPending && state.registry.postgres && !state.registered) {
    const result = await finishCommittedDelete(state, signal)
    finishDeleteState(state)
    return result
  }
  const gateway = manifest.profile !== 'sdk' && manifest.business_control
    ? await import('@harness-engineering-platform/hep-instances/gateway-registration')
    : undefined
  const identity = gateway && gatewayIdentity(state)
  if (!state.wasPending) {
    await verifyManagedDockerRegistration(target, signal, 10_000)
    if (identity) await gateway!.preflightGatewayRegistration(target.dataRoot, identity, true)
    signal.throwIfAborted()
    persistDeleteState(state, evaluation)
  }
  const apply = async () => {
    const report = await deleteInstanceResources(programRoot, target, { evaluation }, signal)
    signal.throwIfAborted()
    removeDeletedRegistration(state)
    return { ...report, deleted: true, registration_deleted: true }
  }
  const result = identity
    ? await gateway!.deleteBusinessInstance(target.dataRoot, identity, { apply, restore: () => recoverDeletedRegistration(state), signal })
    : await apply()
  finishDeleteState(state)
  return result
}

export async function deleteManagedInstance(programRoot: string, dataRoot: string, options: Options, signal: AbortSignal) {
  const { name, expected, evaluation } = options
  const directory = managedInstanceDirectory(dataRoot, name)
  setupStage(evaluation, 'host-startup-lock')
  const release = await acquireManagedInstanceMutationLock(dataRoot, directory,
    evaluation ? startupPolicy.evaluationQueueSeconds * 1_000 : 120_000, signal)
    .catch(error => {
      if ((error as Error).message.startsWith('等待其它实例完成启动超时')) {
        throw new Error('等待宿主机上的实例操作完成超时，本项删除尚未开始，请稍后重试')
      }
      throw error
    })
  try {
    setupStage(evaluation, 'prepare')
    requireRecoveredBinding(directory, name)
    const state = loadDeleteState(programRoot, dataRoot, name, expected, evaluation)
    validateDeleteDirectory(state)
    const releaseSdk = acquireExistingManagedSdkLock(directory)
    try {
      const result = await deleteLocked(programRoot, state, evaluation, signal)
      try { retireManagedLaunchTemporary(programRoot, dataRoot, directory, state.manifest.runtime_temporary_directory) }
      catch (error) { console.error('实例暂存仍保留：' + redactInstanceText((error as Error).message)) }
      return result
    }
    finally { releaseSdk() }
  } finally { release() }
}

if (import.meta.main) {
  const authority = platformServiceRoot(program)
  if (process.env.HARNESS_PLATFORM_SERVICE_ROOT) {
    Object.assign(process.env, { HEP_ROOT: authority, HARNESS_PROGRAM_ROOT: authority })
  }
  await runManagedInstanceCli({
    help,
    parse: deleteOptions,
    execute: async (dataRoot, options, signal) => JSON.stringify(await deleteManagedInstance(authority, dataRoot, options, signal)),
    failureReport: error => error instanceof DeleteResourcesError ? JSON.stringify(error.report) : undefined,
  })
}
