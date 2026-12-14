import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { redactInstanceText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { workspaceDescriptor } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../packages/host/hep-context/contracts/docker-process-environment.ts'
import { observedInstanceState } from './managed-instance-ps-entry.mts'
import { managedInstanceContainers, managedInstanceHome } from './managed-instance-stop.mts'
import { scopedManagedProject, verifyManagedDockerRegistration, type managedInstanceTargetFromRegistration } from './managed-instance-target.mts'
import { removeManagedComposeContainers, UnconfirmedManagedUnload as DeleteResourcesError, unloadRegisteredManagedInstance,
  unloadedTargetMetadata } from './managed-instance-unload.mts'
export { DeleteResourcesError }

type Target = ReturnType<typeof managedInstanceTargetFromRegistration>
type Context = { target: Target; signal: AbortSignal }
type Report = Record<string, any>
type Container = NonNullable<Awaited<ReturnType<typeof managedInstanceContainers>>>[number]
const execute = promisify(execFile)
const probeTimeout = 10_000
const deleteTiming = { probeMs: probeTimeout, composeSeconds: 45, kind: 'delete' as const }
const immutableId = /^[a-f0-9]{64}$/

function refuse(context: Context, resource: string) {
  return new Error(`无法核对实例 ${context.target.name} 的${resource}；保留实例登记以便重试`)
}

async function docker(context: Context, args: string[], resource: string) {
  const { signal } = context
  try {
    return (await execute('docker', args, { signal, env: composeProcessEnvironment(), encoding: 'utf8',
      timeout: probeTimeout, maxBuffer: 8 * 1024 * 1024 })).stdout
  } catch (error) {
    signal.throwIfAborted()
    const failed = error as NodeJS.ErrnoException & { killed?: boolean }
    if (failed.killed || failed.code === 'ETIMEDOUT') {
      throw new Error(`实例 ${context.target.name} 在核对${resource}时等待 10 秒超时，无法确认删除结果。请刷新实例状态，核对后可重试删除。`)
    }
    throw refuse(context, resource)
  }
}

function parseObject(context: Context, text: string, resource: string) {
  try {
    const result = JSON.parse(text)
    if (result && typeof result === 'object' && !Array.isArray(result)) return result
  } catch { /* 保留无法确认的资源和当前登记。 */ }
  throw refuse(context, resource)
}

function ownsLabels(labels: unknown, expected: Record<string, string>) {
  return labels != null && Object.entries(expected).every(([key, value]) => (labels as Record<string, unknown>)[key] === value)
}

function scopeOf(context: Context) {
  const { target } = context
  const workspace = workspaceDescriptor(target.dataRoot)?.id
  if (!workspace || target.manifest.project !== scopedManagedProject(target.name, workspace)) return undefined
  return { 'com.docker.compose.project': target.project, 'io.hep.workspace': workspace, 'io.hep.instance': target.name }
}

async function removeNetworks(context: Context) {
  const expected = scopeOf(context)
  if (!expected) return []
  const listing = ['network', 'ls', '--no-trunc', '--quiet', '--filter', 'label=com.docker.compose.project=' + context.target.project]
  const names = (await docker(context, listing, 'Docker 网络')).trim().split(/\s+/).filter(Boolean)
  for (const id of names) {
    if (!immutableId.test(id)) throw refuse(context, 'Docker 网络标识')
    const output = await docker(context, ['network', 'inspect', '--format', '{{json .}}', id], 'Docker 网络')
    const network = parseObject(context, output, 'Docker 网络')
    if (network.Id !== id || !ownsLabels(network.Labels, expected) || JSON.stringify(network.Containers) !== '{}') {
      throw refuse(context, 'Docker 网络归属或连接状态')
    }
  }
  for (const id of names) await docker(context, ['network', 'rm', id], 'Docker 网络删除结果')
  if (names.length && (await docker(context, listing, 'Docker 网络删除结果')).trim()) throw refuse(context, 'Docker 网络删除结果')
  return names
}

function evaluationVolume(context: Context) {
  const { manifest, project } = context.target
  const scope = scopeOf(context)
  const image = manifest.image_id
  if (!scope || manifest.workspace_id !== scope['io.hep.workspace'] || typeof image !== 'string'
    || !image.startsWith('sha256:') || !immutableId.test(image.slice(7))) throw refuse(context, '镜像派生卷归属')
  return { name: `${project}-fallback-${image.slice(7)}`, expected: { ...scope, 'com.docker.compose.volume': project + '-fallback' } }
}

async function removeEvaluationVolume(context: Context) {
  const { name, expected } = evaluationVolume(context)
  const listed = ['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}']
  const named = (text: string) => text.trim().split('\n').includes(name)
  if (!named(await docker(context, listed, '镜像派生卷'))) return null
  const details = parseObject(context, await docker(context, ['volume', 'inspect', '--format', '{{json .}}', name], '镜像派生卷'), '镜像派生卷')
  if (details.Name !== name || details.Driver !== 'local' || details.Scope !== 'local'
    || details.Options !== null && JSON.stringify(details.Options) !== '{}' || !ownsLabels(details.Labels, expected)) {
    throw refuse(context, '镜像派生卷归属')
  }
  const attached = await docker(context, ['ps', '--all', '--filter', `volume=${name}`, '--format', '{{.ID}}'], '镜像派生卷引用')
  if (attached.trim()) throw refuse(context, '镜像派生卷引用')
  await docker(context, ['volume', 'rm', name], '镜像派生卷删除结果')
  if (named(await docker(context, listed, '镜像派生卷删除结果'))) throw refuse(context, '镜像派生卷删除结果')
  return name
}

function containerState(containers: Container[] | null) {
  return containers ? observedInstanceState(containers.map(item => ({ Service: item.service, State: item.state, Status: item.status,
    ...(item.exit_code !== null ? { ExitCode: item.exit_code } : {}) }))) : 'unknown'
}

async function removeContainers(program: string, context: Context, report: Report) {
  const { target, signal } = context
  report.stop = await unloadRegisteredManagedInstance(program, target, deleteTiming, signal)
  if (!report.stop.containers.length) return
  await removeManagedComposeContainers(program, target, 'rm', deleteTiming, signal)
  const remaining = await managedInstanceContainers(target, signal, probeTimeout)
  if (!remaining) throw new DeleteResourcesError({ ...report, deleted: 'unknown', detail: '容器删除后无法复查；拒绝删除登记' })
  if (remaining.length) throw new DeleteResourcesError({ ...report, deleted: false, containers_after: remaining },
    `实例 ${target.name} 仍有容器记录，拒绝删除登记`)
}

export async function deleteInstanceResources(program: string, target: Target, { evaluation }: { evaluation: boolean }, signal: AbortSignal) {
  const context = { target, signal }
  await verifyManagedDockerRegistration(target, signal, probeTimeout)
  const containers = await managedInstanceContainers(target, signal, probeTimeout)
  const state = containerState(containers)
  if (state === 'unknown') throw new Error(`实例 ${target.name} 的 Docker 状态无法确认，请重试删除`)
  const before = await managedInstanceHome(target, signal, probeTimeout)
  if (before.home_preserved === null) throw new Error(`实例 ${target.name} 的 HOME 卷归属无法确认，请重试删除`)
  const report: Report = { ...unloadedTargetMetadata(target), registration_dir: target.directory, containers_before: containers, home_volume: before.home_volume, state }
  if (containers?.length) await removeContainers(program, context, report)
  report.removed_networks = await removeNetworks(context)
  const after = await managedInstanceHome(target, signal, probeTimeout)
  Object.assign(report, after)
  if (after.home_preserved === null) throw new DeleteResourcesError({ ...report, deleted: 'unknown', detail: '删除后无法复查 HOME 卷；拒绝删除登记' })
  if (before.home_preserved === true && after.home_preserved !== true) {
    throw new DeleteResourcesError({ ...report, deleted: false, detail: '删除后 HOME 卷未保留；拒绝删除登记' })
  }
  if (evaluation) report.removed_fallback_volume = await removeEvaluationVolume(context)
  return report
}
