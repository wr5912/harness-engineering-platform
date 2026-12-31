import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { platformEnvPath, requireInstalledPostgresConfiguration } from '../../../host/hep-context/contracts/environment.ts'
import { hasPlatformInstallation } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { defaultAssetRoot, defaultProgramRoot, instanceStateRoot, platformServiceRoot, resolveWorkspaceLocation } from '../../../host/hep-context/contracts/paths.ts'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { profileFileStat, readProfileFile, sameProfileFile } from '../../../host/hep-context/contracts/profile-files.ts'
import { programIoEntry } from '../../../host/hep-context/contracts/program-io.ts'
import { readBusinessIdentity } from '../../../host/hep-assets/contracts/business-identity.ts'
import { readWorkspaceDescriptor as workspaceDescriptor } from '../../../host/hep-context/contracts/workspace.ts'
import startupPolicy from './instance-startup.json' with { type: 'json' }

export { platformServiceRoot, workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
export { workspaceDescriptor }
export const PROGRAM_ROOT = resolveWorkspaceLocation(defaultProgramRoot())
export const EVALUATION_STARTUP_QUEUE_SECONDS = startupPolicy.evaluationQueueSeconds
export const EVALUATION_STARTUP_WORK_SECONDS = startupPolicy.evaluationWorkSeconds
export const EVALUATION_QUEUE_FLAGS = ['--evaluation-startup', '--evaluation-cleanup'] as const
const commitPattern = /^[0-9a-f]{40}$/

export const assetRoot = defaultAssetRoot
export const instancesRoot = instanceStateRoot

export const workspaceId = (root: string): string | null => workspaceDescriptor(root)?.id ?? null

function isRegularFile(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true }
  catch (error) {
    if (!['ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return false
  }
}

export function sitesConfig(root: string) {
  const current = join(root, 'config/sites.json')
  if (existsSync(current) || existsSync(join(root, 'workspace.json'))) return current
  const legacy = join(root, 'apps/web/dsh-adapter/sites.json')
  return isRegularFile(legacy) ? legacy : current
}

function runtimeBusinessIdentity(source: unknown) {
  if (typeof source !== 'string' || /[\p{White_Space}\\]/u.test(source)) return undefined
  return readBusinessIdentity(source, true)
}

export function businessSourceIdentity(source: string): [string, string | null, string | null] {
  const identity = runtimeBusinessIdentity(source)
  if (!identity) throw new Error('业务来源身份无效')
  return [identity.id, identity.variantId ?? null, identity.tag ?? null]
}

export function fixedBusinessSource(source: unknown): source is string {
  if (typeof source !== 'string') return false
  const tag = runtimeBusinessIdentity(source)?.tag
  return Boolean(tag && commitPattern.test(tag) && source.endsWith('@' + tag))
}

export function instanceBelongsToWorkspace(root: string, manifest: unknown) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false
  const { source_id: source, source_ref: reference, agent_id: agent, variant_id: variant, source_path: path,
    workspace_id: recordedId, asset_root: recordedRoot } = manifest as Record<string, unknown>
  const identity = runtimeBusinessIdentity(source)
  if (!identity || reference != null && (typeof reference !== 'string' || !/^git:[0-9a-f]{40}$/.test(reference))) return false
  if (identity.variantId) {
    if (!identity.tag || reference !== `git:${identity.tag}`) return false
    const expected = `agents/${identity.id}/variants/${identity.variantId}`
    if (agent != null && agent !== identity.id || variant != null && variant !== identity.variantId || path != null && path !== expected) return false
  } else if ((source as string).includes('/')) return false
  if (typeof recordedRoot !== 'string' || !isAbsolute(recordedRoot)) return false
  const descriptor = workspaceDescriptor(root)
  if (recordedId != null && recordedId !== descriptor?.id) return false
  return [root, ...(descriptor?.legacyRoots ?? [])].map(resolveWorkspaceLocation).includes(resolveWorkspaceLocation(recordedRoot))
}

export class InstancePortConflict extends Error {}

export function instanceFileText(value: Record<string, unknown>): string {
  const keys = new Set<string>()
  JSON.stringify(value, (key, entry) => { keys.add(key); return entry })
  const order = [...keys].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
  return JSON.stringify(value, order, 2) + '\n'
}

export class InstanceRegistry {
  readonly program: string
  readonly data: string
  readonly node: string
  private enabled?: boolean

  constructor(program: string, data: string, node = process.execPath) {
    this.program = platformServiceRoot(program)
    this.data = data
    this.node = node
  }

  private ioEntry() {
    const entry = programIoEntry(this.program, 'instance-io')
    if (!entry) throw new Error(`实例登记 CLI 入口缺失：${this.program}`)
    return entry
  }

  private call(operation: string, name?: string, payload?: unknown, generation?: string): Buffer {
    const entry = this.ioEntry()
    const args = [entry.file, operation, this.program, this.data,
      ...(name === undefined ? [] : [name]), ...(generation === undefined ? [] : [generation])]
    const environment = process.env.HARNESS_PLATFORM_SERVICE_ROOT ? { ...process.env, HEP_ROOT: this.program, HARNESS_PROGRAM_ROOT: this.program } : process.env
    const result = spawnSync(this.node, args, { input: payload === undefined ? undefined : JSON.stringify(payload),
      timeout: 40_000, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, env: environment })
    if (result.error) throw result.error
    if (result.status === 73) throw new InstancePortConflict(result.stderr.trim() || '实例端口已被其他登记占用')
    if (result.status !== 0) throw new Error(result.stderr.trim() || '无法访问 PostgreSQL 实例登记')
    return Buffer.from(result.stdout.replace(/\n$/, ''))
  }

  get postgres() {
    if (this.enabled !== undefined) return this.enabled
    if (process.env.HEP_TEST_INSTANCE_REGISTRY === 'file') return this.enabled = false
    if (!isRegularFile(platformEnvPath(this.program))) {
      if (hasPlatformInstallation(this.program)) throw new Error('当前安装缺少 PostgreSQL 平台配置文件')
      return this.enabled = false
    }
    if (this.ioEntry().descriptor) {
      return this.enabled = requireInstalledPostgresConfiguration(this.program).HEP_INSTANCE_PG_ENABLED.value === true
    }
    return this.enabled = JSON.parse(this.call('authority').toString()).enabled === true
  }

  readPayload(directory: string) {
    if (!this.postgres) return readFileSync(join(directory, 'instance.json'))
    const value = this.call('read', basename(directory))
    if (value.equals(Buffer.from('null'))) throw Object.assign(new Error(`实例不存在：${basename(directory)}`), { code: 'ENOENT' })
    return value
  }

  read(directory: string): Record<string, any> {
    return JSON.parse(this.readPayload(directory).toString())
  }

  write(directory: string, value: Record<string, any>, generation?: string) {
    if (!this.postgres) {
      writeFileSync(join(directory, 'instance.json'), instanceFileText(value))
      return
    }
    if (value.name !== basename(directory)) throw new Error('实例登记名与状态目录不一致')
    this.call('write', basename(directory), value, generation)
  }

  create(directory: string, value: Record<string, any>) {
    const name = basename(directory)
    if (value.name !== name) throw new Error('实例登记名与状态目录不一致')
    if (this.postgres) {
      this.call('create', name, value)
      return
    }
    writeMigrationFile(this.data, join(directory, 'instance.json'), instanceFileText(value), 0o600, true)
  }

  replaceSdk(directory: string, expected: Record<string, unknown>, replacement: Record<string, unknown>) {
    const name = basename(directory)
    if (replacement.name !== name || expected.name !== name) throw new Error('实例登记名与状态目录不一致')
    if (this.postgres) {
      this.call('replace-sdk', name, { expected, replacement })
      return
    }
    const path = join(directory, 'instance.json')
    const file = readProfileFile(path)
    if (!file || !isDeepStrictEqual(JSON.parse(file.bytes.toString('utf8')), expected)) throw new Error('SDK 实例登记已变化，请重新预览')
    writeMigrationFile(this.data, path, instanceFileText(replacement), Number(file.info.mode & 0o777n), false, () => {
      if (!sameProfileFile(profileFileStat(path), file.info)) throw new Error('SDK 实例登记已变化，请重新预览')
    }, { uid: Number(file.info.uid), gid: Number(file.info.gid) })
  }

  delete(directory: string) {
    if (this.postgres) this.call('delete', basename(directory))
    else unlinkSync(join(directory, 'instance.json'))
  }

  finishCommittedDeletion(directory: string) {
    if (!this.postgres) throw new Error('当前实例登记使用文件状态')
    this.call('finish-delete', basename(directory))
  }

  confirm(directory: string, status: string, generation?: string) {
    if (this.postgres) this.call('confirm', basename(directory), { status }, generation)
  }

  recordEvaluationAssetLoad(directory: string, instanceId: string, receipt: Record<string, unknown>, generation?: string) {
    if (this.postgres) {
      this.call('record-evaluation-asset-load', basename(directory), { instanceId, receipt }, generation)
      return
    }
    const current = this.read(directory)
    if (current.purpose !== 'eval' || current.status !== 'running' || current.instance_id !== instanceId
      || current.source_id !== receipt.source_id || current.business_control?.runtime_generation !== generation) {
      throw new Error('评测实例登记或运行代次已变化，未写入资产回执')
    }
    this.write(directory, { ...current, asset_load: receipt })
  }

  list(): Record<string, Record<string, any>> {
    if (!this.postgres) throw new Error('当前实例登记使用文件状态')
    const records: Array<Record<string, any>> = JSON.parse(this.call('list').toString())
    return Object.fromEntries(records.map(record => [record.name, record]))
  }
}
