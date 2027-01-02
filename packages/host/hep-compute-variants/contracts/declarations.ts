import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { BUSINESS_AGENT_ID, BUSINESS_VARIANT_ID, businessIdentityPath, businessSelector } from '../../hep-assets/contracts/business-identity.ts'
import { readBusinessAssetContract, readBusinessManifest, validateAuthoredBusinessHarness, validateBusinessAsset } from '../../hep-assets/contracts/business-asset-contract.ts'
import { AssetOperationError } from '../../hep-assets/contracts/asset-error.ts'
import { dataPath, sha256 } from '../../hep-assets/contracts/asset-files.ts'
import { readHarnessDeclaration } from '../../hep-assets/contracts/harness-runtime-config.ts'

type Fields = Record<string, unknown>
type Tier = 'medium' | 'low'
export type Declaration = { schema_version: 1; id: string; agent_id: string; variant_name: string; compute_tier: Tier; source_commit: string; parent_commit: string }

export type BusinessVariant = Omit<Declaration, 'schema_version'> & { source_id: string; parent_source_id: string; source_path: string; revision: string }

export const commit = /^[a-f0-9]{40}$/
const declarationFields = ['schema_version', 'id', 'agent_id', 'variant_name', 'compute_tier', 'source_commit', 'parent_commit']

export function activeAgents(repository: string) {
  return (readBusinessManifest(repository)?.agents ?? []).filter(entry => entry.status === 'active'
    && BUSINESS_AGENT_ID.test(entry.agent_id) && entry.path === `agents/${entry.agent_id}`)
}

export function recordPath(repository: string, agent: string, id: string) {
  return dataPath(repository, recordRelative(agent, id))
}

export function recordRelative(agent: string, id: string) {
  return `${businessIdentityPath({ id: agent, variantId: id })}/variant.json`
}

export function view(value: Declaration, raw: string | Buffer): BusinessVariant {
  const { id, agent_id, variant_name, compute_tier, source_commit, parent_commit } = value
  return { id, agent_id, variant_name, compute_tier, source_commit, parent_commit,
    source_id: businessSelector({ id: agent_id, variantId: id, tag: source_commit }),
    parent_source_id: businessSelector({ id: agent_id, tag: parent_commit }),
    source_path: businessIdentityPath({ id: agent_id, variantId: id }), revision: sha256(raw) }
}

export function variantDeclarationReader(ErrorType: typeof AssetOperationError) {
  function invalid(message: string): never {
    throw new ErrorType('invalid_request', message)
  }

  function onlyFields(body: Fields, fields: string[]) {
    if (Object.keys(body).some(key => !fields.includes(key))) invalid('变体请求包含未支持的参数')
  }

  function name(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 120 || /[\u0000-\u001f\u007f]/.test(value)) invalid('变体名称须为 1 至 120 个可显示字符')
    return value.trim()
  }

  function tier(value: unknown): Tier {
    if (value !== 'medium' && value !== 'low') invalid('请选择中算力或低算力')
    return value
  }

  function variantGit(repository: string, args: string[], optional = false) {
    const result = spawnSync('git', ['--no-replace-objects', ...args], { cwd: repository, encoding: 'utf8', timeout: 8_000, maxBuffer: 2 * 1024 * 1024 })
    if (result.status === 0) return result.stdout
    if (optional && result.status === 128) return undefined
    throw new ErrorType('invalid_source', '无法核对业务仓的固定 Git 来源')
  }

  function parseDeclaration(repository: string, agent: string, id: string, raw: string | Buffer, revision?: string) {
    const path = recordPath(repository, agent, id)
    if (Buffer.byteLength(raw) > 16 * 1024) throw new ErrorType('invalid_asset', '变体声明须为不超过 16 KiB 的 JSON 文件')
    const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw)
    const value = JSON.parse(text) as Declaration
    if (!value || value.schema_version !== 1 || value.id !== id || value.agent_id !== agent
      || typeof value.source_commit !== 'string' || !commit.test(value.source_commit)
      || typeof value.parent_commit !== 'string' || !commit.test(value.parent_commit) || value.source_commit === value.parent_commit) {
      throw new ErrorType('invalid_asset', '变体源声明格式或身份无效')
    }
    validateBusinessAsset(readBusinessAssetContract(repository, revision), 'variantRegistration', value, path)
    onlyFields(value, declarationFields)
    if (name(value.variant_name) !== value.variant_name) throw new ErrorType('invalid_asset', '变体名称未规范化')
    tier(value.compute_tier)
    return view(value, raw)
  }

  function readDeclaration(repository: string, agent: string, id: string) {
    const path = recordPath(repository, agent, id)
    let descriptor: number
    try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      const stat = fstatSync(descriptor)
      if (!stat.isFile() || stat.size > 16 * 1024) throw new ErrorType('invalid_asset', '变体声明须为普通 JSON 文件')
      return parseDeclaration(repository, agent, id, readFileSync(descriptor))
    } finally { closeSync(descriptor) }
  }

  function readCommittedDeclaration(repository: string, agent: string, id: string, revision?: string) {
    if (!BUSINESS_AGENT_ID.test(agent) || !BUSINESS_VARIANT_ID.test(id)) invalid('变体登记身份无效')
    if (revision !== undefined && !commit.test(revision)) invalid('变体登记需指定完整 Git 提交')
    const entry = variantGit(repository, ['ls-tree', revision ?? 'HEAD', '--', recordRelative(agent, id)])!
    if (!entry.trim()) return
    const object = /^100(?:644|755) blob ([0-9a-f]{40})\t/u.exec(entry)?.[1]
    if (!object) throw new ErrorType('invalid_asset', '已提交变体声明须为普通 JSON 文件')
    return parseDeclaration(repository, agent, id, variantGit(repository, ['cat-file', 'blob', object])!, revision)
  }

  return { invalid, onlyFields, name, tier, variantGit, readDeclaration, readCommittedDeclaration }
}

const { readDeclaration, readCommittedDeclaration, variantGit } = variantDeclarationReader(AssetOperationError)

export function readFixedBusinessHarness(repository: string, agent: string, fixed: string, variantId?: string) {
  if (!commit.test(fixed)) throw new AssetOperationError('invalid_request', '固定 Git 提交格式无效')
  const base = businessIdentityPath({ id: agent, variantId }), path = `${base}/harness.yaml`
  if (variantGit(repository, ['cat-file', '-t', fixed])?.trim() !== 'commit' || !/^100(?:644|755) blob /.test(variantGit(repository, ['ls-tree', fixed, '--', path]) ?? '')) {
    throw new AssetOperationError('invalid_source', '固定提交缺少该智能体的 Harness')
  }
  const read = (file: string, optional = false) => variantGit(repository, ['show', `${fixed}:${file}`], optional)
  const text = read(path)!
  const harness = readHarnessDeclaration(text)
  if (harness.agent?.id !== agent) throw new AssetOperationError('invalid_source', '固定 Harness 的智能体身份不一致')
  validateAuthoredBusinessHarness(repository, harness, path, fixed)
  return { base, harness, read, text }
}

export function readFixedVariantHarness(repository: string, variant: Pick<Declaration, 'agent_id' | 'id' | 'source_commit' | 'parent_commit'>) {
  const target = readFixedBusinessHarness(repository, variant.agent_id, variant.source_commit, variant.id)
  readFixedBusinessHarness(repository, variant.agent_id, variant.parent_commit)
  return target
}

export function readCommittedBusinessVariant(repository: string, agent: string, id: string, revision?: string) {
  const variant = readCommittedDeclaration(repository, agent, id, revision)
  if (variant) readFixedVariantHarness(repository, variant)
  return variant
}

function listedVariant(repository: string, agent: string, id: string, requireCommit: boolean) {
  const item = readDeclaration(repository, agent, id)
  if (!item || !requireCommit) return item
  const tracked = readCommittedDeclaration(repository, agent, id)
  if (!tracked) return
  if (item.source_commit !== tracked.source_commit || item.parent_commit !== tracked.parent_commit || item.compute_tier !== tracked.compute_tier) {
    throw new AssetOperationError('conflict', '变体固定来源存在未提交的变更')
  }
  return item
}

function collectAgent(repository: string, agent: string, signal?: AbortSignal) {
  const variants: BusinessVariant[] = []
  const errors: Record<string, string> = Object.create(null)
  const directory = dataPath(repository, `agents/${agent}/variants`)
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return { variants, errors }
  if (!stat.isDirectory()) throw new AssetOperationError('invalid_asset', '变体目录格式无效')
  const requireCommit = existsSync(join(repository, '.git'))
  for (const id of readdirSync(directory).sort()) {
    signal?.throwIfAborted()
    if (!BUSINESS_VARIANT_ID.test(id)) continue
    try {
      const item = listedVariant(repository, agent, id, requireCommit)
      if (item) variants.push(item)
    } catch { errors[`${agent}/${id}`] = '变体声明无效，请核对业务仓记录。' }
  }
  return { variants, errors }
}

export function businessVariantDeclarations(repository: string, signal?: AbortSignal) {
  const variants: BusinessVariant[] = []
  const errors: Record<string, string> = Object.create(null)
  for (const entry of activeAgents(repository)) {
    signal?.throwIfAborted()
    try {
      const collected = collectAgent(repository, entry.agent_id, signal)
      variants.push(...collected.variants)
      Object.assign(errors, collected.errors)
    } catch (error) {
      if (signal?.aborted) throw error
      errors[entry.agent_id] = '无法读取该智能体的变体目录。'
    }
  }
  return { variants, errors: { ...errors } }
}
