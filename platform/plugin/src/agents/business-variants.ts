import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { load } from 'js-yaml'
import { openConfigLock, tryConfigLock } from '../../../env/file-lock.mts'
import { BUSINESS_AGENT_ID, BUSINESS_VARIANT_ID, businessIdentity, businessIdentityPath, businessSelector } from '../business-identity.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'
import { atomicWrite, dataPath, sha256 } from '../tasks/files.ts'
import { businessAgentsRoot } from '../workspace.ts'
import { readBusinessAssetContract, readBusinessManifest, validateBusinessAsset } from './business-asset-contract.ts'
import { businessDetail } from './business-source.ts'
import { harnessSource } from './version-source.ts'

type Fields = Record<string, unknown>
type Tier = 'medium' | 'low'
type Declaration = { schema_version: 1; id: string; agent_id: string; variant_name: string; compute_tier: Tier; source_commit: string; parent_commit: string }

export type BusinessVariant = Omit<Declaration, 'schema_version'> & { source_id: string; parent_source_id: string; source_path: string; revision: string }

const commit = /^[a-f0-9]{40}$/
const revision = /^[a-f0-9]{64}$/
const declarationFields = ['schema_version', 'id', 'agent_id', 'variant_name', 'compute_tier', 'source_commit', 'parent_commit']

function invalid(message: string): never {
  throw new AssetOperationError('invalid_request', message)
}

function onlyFields(body: Fields, fields: string[]) {
  if (Object.keys(body).some(key => !fields.includes(key))) invalid('变体请求包含未支持的参数')
}

function identity(agent: unknown, id: unknown) {
  if (typeof agent !== 'string' || agent.length > 120 || !BUSINESS_AGENT_ID.test(agent)) invalid('智能体 ID 无效')
  if (typeof id !== 'string' || !BUSINESS_VARIANT_ID.test(id)) invalid('变体 ID 必须以 VAR- 开头')
  return { agent, id }
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 120 || /[\u0000-\u001f\u007f]/.test(value)) invalid('变体名称须为 1 至 120 个可显示字符')
  return value.trim()
}

function tier(value: unknown): Tier {
  if (value !== 'medium' && value !== 'low') invalid('请选择中算力或低算力')
  return value
}

function fixedCommit(value: unknown, agent: string, variantId?: string) {
  if (typeof value !== 'string' || !value.startsWith('business:')) invalid('请选择所选资产的固定 Git 提交')
  try {
    const selected = businessIdentity(value)
    if (selected.id === agent && selected.variantId === variantId && selected.tag && commit.test(selected.tag)) return selected.tag
  } catch { /* 将来源解析错误转换成登记请求的统一提示。 */ }
  return invalid('请选择所选资产的固定 Git 提交')
}

export function variantGit(repository: string, args: string[], optional = false) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], { cwd: repository, encoding: 'utf8', timeout: 8_000, maxBuffer: 2 * 1024 * 1024 })
  if (result.status === 0) return result.stdout
  if (optional && result.status === 128) return undefined
  throw new AssetOperationError('invalid_source', '无法核对业务仓的固定 Git 来源')
}

function fixedHarness(repository: string, agent: string, fixed: string, variantId?: string) {
  if (!commit.test(fixed)) invalid('固定 Git 提交格式无效')
  const base = businessIdentityPath({ id: agent, variantId }), path = `${base}/harness.yaml`
  if (variantGit(repository, ['cat-file', '-t', fixed])?.trim() !== 'commit' || !/^100(?:644|755) blob /.test(variantGit(repository, ['ls-tree', fixed, '--', path]) ?? '')) {
    throw new AssetOperationError('invalid_source', '固定提交缺少该智能体的 Harness')
  }
  const read = (file: string, optional = false) => variantGit(repository, ['show', `${fixed}:${file}`], optional)
  const text = read(path)!
  const harness = load(text) as Record<string, any>
  if (!harness || harness.agent?.id !== agent) throw new AssetOperationError('invalid_source', '固定 Harness 的智能体身份不一致')
  validateBusinessAsset(readBusinessAssetContract(repository, fixed), 'harness', harness, path)
  return harnessSource(agent, base, harness, read, text)
}

/** 源菜单从变体固定提交读取运行声明，无须展开完整业务资产。 */
export function businessVariantRuntime(root: string, variant: BusinessVariant) {
  const loaded = fixedHarness(businessAgentsRoot(root), variant.agent_id, variant.source_commit, variant.id)
  return { profile: loaded.profile as 'web' | 'sdk', model_binding: loaded.harness_runtime?.model_bindings?.main }
}

function activeAgents(repository: string) {
  return (readBusinessManifest(repository)?.agents ?? []).filter(entry => entry.status === 'active'
    && BUSINESS_AGENT_ID.test(entry.agent_id) && entry.path === `agents/${entry.agent_id}`)
}

function recordPath(repository: string, agent: string, id: string) {
  return dataPath(repository, recordRelative(agent, id))
}

function recordRelative(agent: string, id: string) {
  return `${businessIdentityPath({ id: agent, variantId: id })}/variant.json`
}

function view(value: Declaration, raw: string | Buffer): BusinessVariant {
  const { id, agent_id, variant_name, compute_tier, source_commit, parent_commit } = value
  return { id, agent_id, variant_name, compute_tier, source_commit, parent_commit,
    source_id: businessSelector({ id: agent_id, variantId: id, tag: source_commit }),
    parent_source_id: businessSelector({ id: agent_id, tag: parent_commit }),
    source_path: businessIdentityPath({ id: agent_id, variantId: id }), revision: sha256(raw) }
}

function readDeclaration(repository: string, agent: string, id: string) {
  const path = recordPath(repository, agent, id)
  let descriptor: number
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  let raw: Buffer
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.size > 16 * 1024) throw new AssetOperationError('invalid_asset', '变体声明须为普通 JSON 文件')
    raw = readFileSync(descriptor)
  } finally { closeSync(descriptor) }
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as Declaration
  if (!value || value.schema_version !== 1 || value.id !== id || value.agent_id !== agent
    || typeof value.source_commit !== 'string' || !commit.test(value.source_commit)
    || typeof value.parent_commit !== 'string' || !commit.test(value.parent_commit) || value.source_commit === value.parent_commit) {
    throw new AssetOperationError('invalid_asset', '变体源声明格式或身份无效')
  }
  validateBusinessAsset(readBusinessAssetContract(repository), 'variantRegistration', value, path)
  onlyFields(value, declarationFields)
  if (name(value.variant_name) !== value.variant_name) throw new AssetOperationError('invalid_asset', '变体名称未规范化')
  tier(value.compute_tier)
  return view(value, raw)
}

function collectAgent(repository: string, agent: string, signal?: AbortSignal) {
  const variants: BusinessVariant[] = []
  const errors: Record<string, string> = Object.create(null)
  const directory = dataPath(repository, `agents/${agent}/variants`)
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return { variants, errors }
  if (!stat.isDirectory()) throw new AssetOperationError('invalid_asset', '变体目录格式无效')
  for (const id of readdirSync(directory).sort()) {
    signal?.throwIfAborted()
    if (!BUSINESS_VARIANT_ID.test(id)) continue
    try {
      const item = readDeclaration(repository, agent, id)
      if (!item) continue
      if (existsSync(join(repository, '.git'))) {
        const locked = variantGit(repository, ['show', `HEAD:${recordRelative(agent, id)}`], true)
        if (!locked) continue
        const tracked = JSON.parse(locked) as Declaration
        if (item.agent_id !== tracked.agent_id || item.id !== tracked.id || item.source_commit !== tracked.source_commit
          || item.parent_commit !== tracked.parent_commit || item.compute_tier !== tracked.compute_tier) {
          throw new AssetOperationError('conflict', '变体固定来源存在未提交的变更')
        }
      }
      variants.push(item)
    } catch { errors[`${agent}/${id}`] = '变体声明无效，请核对业务仓记录。' }
  }
  return { variants, errors }
}

export function businessVariantList(root: string, signal?: AbortSignal) {
  return businessVariantDeclarations(businessAgentsRoot(root), signal)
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

export function withVariantWrite<T>(root: string, agent: string, write: (repository: string) => T): T {
  const repository = businessAgentsRoot(root)
  if (realpathSync(repository) !== realpathSync(variantGit(repository, ['rev-parse', '--show-toplevel'])!.trim())
    || !activeAgents(repository).some(entry => entry.agent_id === agent)) invalid('所选智能体未登记在当前业务 Git 仓')
  const gitDirectory = resolve(repository, variantGit(repository, ['rev-parse', '--git-common-dir'])!.trim())
  const descriptor = openConfigLock(join(gitDirectory, 'hep-business-variants.lock'))
  try {
    if (!tryConfigLock(descriptor)) throw new AssetOperationError('conflict', '变体目录正在修改，请刷新后重试')
    return write(repository)
  } finally { closeSync(descriptor) }
}

function writeDeclaration(repository: string, value: Declaration) {
  const path = recordPath(repository, value.agent_id, value.id)
  validateBusinessAsset(readBusinessAssetContract(repository), 'variantRegistration', value, path)
  const raw = JSON.stringify(value, null, 2) + '\n'
  atomicWrite(path, raw)
  return view(value, raw)
}

export function commitVariantPath(repository: string, path: string, subject: string, files?: string[]) {
  const selected = files ? files.map(file => `${path}/${file}`) : [path]
  if (files) {
    const tracked = variantGit(repository, ['ls-files', '-z', '--', path])!.split('\0').filter(Boolean)
    for (const file of tracked) {
      if (!selected.includes(file) && !existsSync(dataPath(repository, file))) selected.push(file)
    }
  }
  if (variantGit(repository, ['status', '--porcelain', '--', ...selected])?.trim()) {
    variantGit(repository, ['add', '-N', '--', ...selected])
    variantGit(repository, ['commit', '--only', '-m', subject, '--', ...selected])
  }
  const sha = variantGit(repository, ['log', '-1', '--format=%H', '--', path])?.trim()
  if (!sha || !commit.test(sha)) throw new AssetOperationError('invalid_source', '未找到变体资产提交')
  return sha
}

export function commitBusinessVariantRegistration(repository: string, item: BusinessVariant) {
  const path = recordRelative(item.agent_id, item.id)
  const previous = variantGit(repository, ['show', `HEAD:${path}`], true)
  if (previous) {
    const declared = JSON.parse(previous) as Declaration
    if (declared.id !== item.id || declared.agent_id !== item.agent_id || declared.source_commit !== item.source_commit
      || declared.parent_commit !== item.parent_commit || declared.compute_tier !== item.compute_tier) {
      throw new AssetOperationError('conflict', '已提交的登记来源与当前请求不一致')
    }
    return
  }
  commitVariantPath(repository, path, `登记已核验算力变体 ${item.id}`)
}

function registrationInput(request: Fields) {
  onlyFields(request, ['agent_id', 'variant_id', 'variant_name', 'compute_tier', 'parent_source_id', 'source_id', 'confirmed'])
  if (request.confirmed !== true) throw new AssetOperationError('confirmation_required', '请确认变体及其父版的固定 Git 提交')
  const { agent, id } = identity(request.agent_id, request.variant_id)
  const fixed = fixedCommit(request.source_id, agent, id), parent = fixedCommit(request.parent_source_id, agent)
  if (fixed === parent) invalid('变体和父版须为两个不同的固定 Git 提交')
  return { agent, id, fixed, parent, variantName: name(request.variant_name), computeTier: tier(request.compute_tier) }
}

function checkedRegistration(root: string, repository: string, input: ReturnType<typeof registrationInput>, recover = false) {
  const { agent, id, fixed, parent, variantName, computeTier } = input
  const recorded = readDeclaration(repository, agent, id)
  if (recorded) {
    if (recorded.source_commit === fixed && recorded.parent_commit === parent && recorded.compute_tier === computeTier
      && (recover || recorded.variant_name === variantName)) return recorded
    throw new AssetOperationError('conflict', '变体 ID 已被登记，请刷新目录或选择另一个 ID')
  }
  fixedHarness(repository, agent, parent)
  fixedHarness(repository, agent, fixed, id)
  if (variantGit(repository, ['merge-base', parent, fixed])?.trim() !== parent) invalid('父版不是变体 Git 提交的祖先')
  if (variantGit(repository, ['merge-base', fixed, 'HEAD'])?.trim() !== fixed) invalid('固定提交必须从当前业务分支读取')
  const fixedSource = businessSelector({ id: agent, variantId: id, tag: fixed })
  const parentSource = businessSelector({ id: agent, tag: parent })
  if (businessDetail(root, parentSource).digest === businessDetail(root, fixedSource).digest) invalid('父版和变体的业务资产内容相同')
}

function saveRegistration(repository: string, input: ReturnType<typeof registrationInput>) {
  const { agent, id, fixed, parent, variantName, computeTier } = input
  return writeDeclaration(repository, { schema_version: 1, id, agent_id: agent, variant_name: variantName, compute_tier: computeTier,
    source_commit: fixed, parent_commit: parent })
}

export async function registerBusinessVariant(root: string, request: Fields, verify: (source: string) => Promise<unknown>) {
  const input = registrationInput(request)
  const { agent, id, fixed } = input
  const existing = withVariantWrite(root, agent, repository => checkedRegistration(root, repository, input))
  if (!existing) await verify(businessSelector({ id: agent, variantId: id, tag: fixed }))
  return withVariantWrite(root, agent, repository => {
    const saved = checkedRegistration(root, repository, input) ?? saveRegistration(repository, input)
    commitBusinessVariantRegistration(repository, saved)
    return saved
  })
}

export function registerPreparedBusinessVariant(root: string, repository: string, request: Fields) {
  const input = registrationInput(request)
  return checkedRegistration(root, repository, input, true) ?? saveRegistration(repository, input)
}

export function renameBusinessVariant(root: string, request: Fields) {
  onlyFields(request, ['agent_id', 'variant_id', 'variant_name', 'expected_revision'])
  const { agent, id } = identity(request.agent_id, request.variant_id)
  const variantName = name(request.variant_name)
  if (typeof request.expected_revision !== 'string' || !revision.test(request.expected_revision)) invalid('缺少当前变体的有效版本摘要')
  return withVariantWrite(root, agent, repository => {
    const current = readDeclaration(repository, agent, id)
    if (!current) throw new AssetOperationError('not_found', '变体不存在，请刷新列表')
    if (current.revision !== request.expected_revision) throw new AssetOperationError('conflict', '变体记录已变化，请重新核对')
    if (current.variant_name === variantName) return current
    return writeDeclaration(repository, { schema_version: 1, id, agent_id: agent, variant_name: variantName, compute_tier: current.compute_tier,
      source_commit: current.source_commit, parent_commit: current.parent_commit })
  })
}
