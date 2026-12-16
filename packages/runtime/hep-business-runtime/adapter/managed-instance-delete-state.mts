import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { resolveWorkspaceLocation } from '../../../host/hep-context/contracts/paths.ts'
import { pendingInstanceDelete } from '../../../host/hep-instances/contracts/business-instance.ts'
import { InstanceRegistry, instanceFileText } from './evaluation-workspace.mts'
import { managedInstanceDirectory, managedInstanceTargetFromRegistration } from './managed-instance-target.mts'

type Json = Record<string, any>
type Registration = { manifest: Json; identity: string; raw?: Buffer }
type DeleteState = Registration & { pending: string; wasPending: boolean; registered: boolean; target: ReturnType<typeof managedInstanceTargetFromRegistration>; registry: InstanceRegistry }
const legacyId = /^legacy:[a-f0-9]{64}$/
const instanceId = /^[a-f0-9]{32}$/
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function plainObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function registrationIdentity(manifest: Json, raw: Buffer) {
  if (typeof manifest.instance_id === 'string' && manifest.instance_id) return manifest.instance_id
  return 'legacy:' + createHash('sha256').update(raw).digest('hex')
}

function readRegistration(registry: InstanceRegistry, directory: string): Registration | undefined {
  if (!registry.postgres) {
    const existing = stat(join(directory, 'instance.json'))
    if (existing && !existing.isFile()) throw new Error('实例登记必须是普通文件')
  }
  try {
    const raw = registry.readPayload(directory)
    const manifest: unknown = JSON.parse(raw.toString('utf8'))
    if (!plainObject(manifest)) throw new Error('实例登记不是 JSON 对象')
    return { manifest, identity: registrationIdentity(manifest, raw), raw }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function requireEvaluationIdentity(name: string, manifest: Json, expected: string | undefined) {
  if (!expected || !instanceId.test(expected) || manifest.instance_id !== expected || manifest.name !== name || manifest.mode !== 'verification') {
    throw new Error(`实例 ${name} 的评测删除缺少匹配的实例身份`)
  }
}

function pendingRegistration(path: string, name: string, evaluation: boolean, current?: Registration): Registration {
  const pending: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!plainObject(pending) || !plainObject(pending.manifest)
    || typeof pending.instance_id !== 'string' || !/^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/.test(pending.instance_id)) {
    throw new Error('实例待删除登记无效')
  }
  if (pending.evaluation_cleanup && !evaluation) throw new Error(`实例 ${name} 有未完成的评测删除，请使用原评测身份重试`)
  const recoveredLegacy = current && legacyId.test(pending.instance_id) && isDeepStrictEqual(current.manifest, pending.manifest)
  if (current && current.identity !== pending.instance_id && !recoveredLegacy) throw new Error('实例已变化，请重新预览后删除')
  return { manifest: pending.manifest, identity: pending.instance_id, raw: current?.raw }
}

export function loadDeleteState(program: string, dataRoot: string, name: string, expected: string | undefined, evaluation: boolean) {
  const directory = managedInstanceDirectory(dataRoot, name)
  const pending = pendingInstanceDelete(dataRoot, name)
  const marker = stat(pending)
  if (marker && !marker.isFile()) throw new Error('实例待删除登记必须是普通文件')
  const registry = new InstanceRegistry(program, dataRoot)
  const current = readRegistration(registry, directory)
  const registration = marker ? pendingRegistration(pending, name, evaluation, current) : current
  if (!registration) throw new Error(`未找到实例 ${name} 的登记，请先使用 hep instance up 创建实例`)
  const target = managedInstanceTargetFromRegistration(dataRoot, name, registration.manifest)
  if (expected && expected !== registration.identity) throw new Error('实例已变化，请重新预览后删除')
  if (evaluation) requireEvaluationIdentity(name, registration.manifest, expected)
  return { ...registration, pending, wasPending: Boolean(marker), registered: Boolean(current), target, registry }
}

export function validateDeleteDirectory({ target, manifest }: DeleteState) {
  const directory = target.directory
  const recorded = stat(directory)
  if (resolveWorkspaceLocation(directory) !== directory || recorded && !recorded.isDirectory()) {
    throw new Error('实例目录或其父级不是登记的实体路径')
  }
  for (const [field, name] of [['home_directory', 'dsh-home'], ['project_workspace_host', 'project-workspace']]) {
    if (!manifest[field!]) continue
    const path = join(directory, name!), status = stat(path)
    if (manifest[field!] !== path || status && !status.isDirectory()) throw new Error(`实例 ${field} 超出实例目录或归属无法确认`)
  }
  for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
    const mount = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    if (mount === directory || mount?.startsWith(directory + sep)) throw new Error(`实例目录仍包含宿主挂载点 ${mount}，请解除挂载后重试`)
  }
}

export function persistDeleteState(state: DeleteState, evaluation: boolean) {
  const record = { instance_id: state.identity, manifest: state.manifest, evaluation_cleanup: evaluation }
  mkdirSync(dirname(state.pending), { recursive: true, mode: 0o700 })
  writeMigrationFile(state.target.dataRoot, state.pending, JSON.stringify(record), 0o600, true)
}

export function removeDeletedRegistration(state: DeleteState) {
  const { target: { directory }, manifest, registry } = state
  validateDeleteDirectory(state)
  const persistent = manifest.home_directory || manifest.project_workspace_host
  if (persistent) {
    for (const name of ['compose.yaml', 'model.patch.yml', 'business.patch.yml', 'runtime-environment.secret.json', 'mcp.fixture.patch.yml']) {
      rmSync(join(directory, name), { force: true })
    }
    rmSync(join(directory, 'profile-seed'), { recursive: true, force: true })
    const sdk = join(directory, 'sdk-runtime')
    if (stat(sdk)?.isDirectory()) rmSync(join(sdk, 'runtime-environment.secret.json'), { force: true })
  } else rmSync(directory, { recursive: true, force: true })
  if (registry.postgres || persistent && stat(join(directory, 'instance.json'))) registry.delete(directory)
}

export function recoverDeletedRegistration(state: DeleteState) {
  const { target: { directory }, manifest, registry } = state
  if (registry.postgres) registry.write(directory, manifest)
  else {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeMigrationFile(state.target.dataRoot, join(directory, 'instance.json'), state.raw ?? instanceFileText(manifest), 0o600, true)
  }
}

export function finishDeleteState(state: DeleteState) {
  unlinkSync(state.pending)
}
