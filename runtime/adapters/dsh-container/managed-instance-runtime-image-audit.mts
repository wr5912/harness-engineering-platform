import { execFile } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { verifyImageInfo } from '@harness-engineering-platform/hep-deploy/image'
import { readRuntimeImage } from './runtime-image-inspection.mts'
import { instanceStateRoot, platformServiceRoot } from '../../../packages/host/hep-context/contracts/paths.ts'
import { redactText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { listInstanceRegistrationEntries } from '../../../packages/host/hep-persistence-postgres/contracts/instance-registration.ts'
import { instanceBelongsToWorkspace, workspaceDescriptor } from './evaluation-workspace.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { acquireManagedInstanceLock } from './managed-instance-host-lock.mts'
import { managedProjectName, ownedComposeRows } from './managed-instance-target.mts'
import { runtimeRoleLabel } from './runtime-role.mts'

const execute = promisify(execFile)
const program = resolve(import.meta.dirname, '../../..')
const command = 'runtime-image-audit'
const help = '用法：hep instance [--repo 数据根] runtime-image-audit\n只读报告已有实例的 Runtime 镜像与登记差异。'
const imageId = /^sha256:[0-9a-f]{64}$/
const containerId = /^[0-9a-f]{12,64}$/
const format = '{"ID":{{json .ID}},"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'
type Registration = { name: string; payload: Record<string, unknown> }
type Entry = { name: string; status: 'available' | 'warning'; image_id?: string; warning?: string; error?: string }
type Context = { dataRoot: string; instances: string; workspace?: { id: string; legacyRoots?: string[] }; signal: AbortSignal }

function diagnostic(value: string): string {
  return redactText(value.replace(/\b(postgres(?:ql)?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')).slice(-1200)
}

async function docker(args: string[], signal: AbortSignal) {
  const { stdout } = await execute('docker', args, { encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024, signal })
  return stdout.trim()
}

async function observeContainerImage(name: string, recordedProject: unknown, context: Context) {
  const { dataRoot, instances, workspace, signal } = context
  const project = managedProjectName(name, recordedProject, workspace?.id)
  const listing = await docker(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project,
    '--filter', 'label=com.docker.compose.service=dsh', '--format', format], signal)
  if (!listing) return undefined
  const rows = listing.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as { ID?: string })
  const compose = join(instances, name, 'compose.yaml')
  if (rows.length !== 1 || !ownedComposeRows(rows, compose, dataRoot, workspace?.legacyRoots ?? [])) throw new Error('实例容器归属无法确认')
  const id = rows[0].ID
  if (typeof id !== 'string' || !containerId.test(id)) throw new Error('Docker 容器 ID 无效')
  const actual = await docker(['inspect', '--format', '{{.Image}}', id], signal)
  if (!imageId.test(actual)) throw new Error('Docker 镜像 ID 无效')
  return actual
}

async function compareImage(name: string, payload: Registration['payload'], actual: string, signal: AbortSignal): Promise<Entry> {
  const registered = typeof payload.image_id === 'string' && payload.image_id || undefined
  const expected = registered ?? actual
  const fingerprint = typeof payload.image_build_fingerprint === 'string' ? payload.image_build_fingerprint : undefined
  const warnings = registered ? [] : ['实例未登记镜像 ID，按实际容器读取。']
  try {
    const metadata = await readRuntimeImage(expected, signal)
    const role = metadata.labels?.[runtimeRoleLabel]
    if (payload.native_mcp && role != null && role !== 'standalone') throw new Error('原生 MCP 分组需要 standalone Runtime；请选择支持独立启动的镜像。')
    warnings.push(...verifyImageInfo(metadata, { id: expected, fingerprint }))
    const platform = [metadata.os ?? '未知', metadata.arch ?? '未知'].join('/')
    if (payload.image_platform && payload.image_platform !== platform) warnings.push('镜像平台记录不同（期望 ' + payload.image_platform + '，实际 ' + platform + '）。')
    if (registered && actual !== registered) warnings.push('实例 ' + name + ' 实际镜像 ' + actual + ' 与登记 ' + registered + ' 不同。')
  } catch (error) {
    signal.throwIfAborted()
    const failure = error as { stderr?: string; message?: string }
    const detail = failure.stderr?.trim() || failure.message || 'Docker 未返回具体原因'
    return { name, status: 'warning', error: diagnostic('无法核对登记的 Runtime 镜像：' + detail) }
  }
  const observed = { name, image_id: actual }
  return warnings.length ? { ...observed, status: 'warning', warning: diagnostic(warnings.join('\n')) } : { ...observed, status: 'available' }
}

async function auditRegistration({ name, payload }: Registration, context: Context): Promise<Entry | undefined> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return { name: '[无效实例名]', status: 'warning', error: '实例登记名称无效' }
  if (!instanceBelongsToWorkspace(context.dataRoot, payload)) return undefined
  let actual: string | undefined
  try { actual = await observeContainerImage(name, payload.project, context) }
  catch {
    context.signal.throwIfAborted()
    return { name, status: 'warning', error: '未能查询当前容器镜像，或无法确认容器归属' }
  }
  return actual ? compareImage(name, payload, actual, context.signal) : undefined
}

export async function auditRuntimeImages(programRoot: string, dataRoot: string, signal: AbortSignal) {
  const release = await acquireManagedInstanceLock(120_000, signal)
  try {
    const instances: Entry[] = []
    const registrations = await listInstanceRegistrationEntries(platformServiceRoot(programRoot), dataRoot, {
      unreadableFile: path => instances.push({ name: basename(dirname(path)), status: 'warning', error: '实例登记无法读取' }),
    })
    const inspected = instanceStateRoot(dataRoot)
    const descriptor = workspaceDescriptor(dataRoot)
    const workspace = descriptor ? { id: descriptor.id, legacyRoots: descriptor.legacyRoots } : undefined
    for (const registration of registrations) {
      signal.throwIfAborted()
      const row = await auditRegistration(registration, { dataRoot, instances: inspected, workspace, signal })
      if (row) instances.push(row)
    }
    return { instances: instances.sort((left, right) => left.name.localeCompare(right.name, 'en')) }
  } catch (error) {
    signal.throwIfAborted()
    throw new Error(diagnostic(error instanceof Error ? error.message : String(error)))
  } finally { release() }
}

function auditArguments(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, command, help)
  if (args.includes('-h') || args.includes('--help')) return null
  if (args.length) throw new Error(help)
  return { repo }
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: auditArguments,
  execute: async (dataRoot, _options, signal) => JSON.stringify(await auditRuntimeImages(program, dataRoot, signal)),
})
