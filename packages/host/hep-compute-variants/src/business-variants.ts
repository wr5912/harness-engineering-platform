import { closeSync, existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { load } from 'js-yaml'
import { BUSINESS_AGENT_ID, BUSINESS_VARIANT_ID, businessIdentity, businessIdentityPath, businessSelector } from '@harness-engineering-platform/hep-assets/business-identity'
import { businessDetail, harnessSource } from '@harness-engineering-platform/hep-assets/source'
import { atomicWrite, dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { readBusinessAssetContract, validateAuthoredBusinessHarness, validateBusinessAsset } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { openConfigLock, tryConfigLock } from '@harness-engineering-platform/hep-context/config-lock'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { isCodeOnlyModelBinding } from '@harness-engineering-platform/hep-evaluation/workflow-model-route'
import { activeAgents, businessVariantDeclarations, commit, recordPath, recordRelative, variantDeclarationReader, view,
  type BusinessVariant, type Declaration } from '@harness-engineering-platform/hep-compute-variants/declarations'

type Fields = Record<string, unknown>

export type { BusinessVariant } from '@harness-engineering-platform/hep-compute-variants/declarations'

const { invalid, onlyFields, name, tier, variantGit, readDeclaration } = variantDeclarationReader(AssetOperationError)
export { variantGit }

const revision = /^[a-f0-9]{64}$/

function identity(agent: unknown, id: unknown) {
  if (typeof agent !== 'string' || agent.length > 120 || !BUSINESS_AGENT_ID.test(agent)) return invalid('智能体 ID 无效')
  if (typeof id !== 'string' || !BUSINESS_VARIANT_ID.test(id)) return invalid('变体 ID 必须以 VAR- 开头')
  return { agent, id }
}

function fixedCommit(value: unknown, agent: string, variantId?: string) {
  if (typeof value !== 'string' || !value.startsWith('business:')) return invalid('请选择所选资产的固定 Git 提交')
  try {
    const selected = businessIdentity(value)
    if (selected.id === agent && selected.variantId === variantId && selected.tag && commit.test(selected.tag)) return selected.tag
  } catch {}
  return invalid('请选择所选资产的固定 Git 提交')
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
  validateAuthoredBusinessHarness(repository, harness, path, fixed)
  return harnessSource(agent, base, harness, read, text)
}

export function businessVariantRuntime(root: string, variant: BusinessVariant) {
  const loaded = fixedHarness(businessAgentsRoot(root), variant.agent_id, variant.source_commit, variant.id)
  return { profile: loaded.profile as 'web' | 'sdk', model_binding: loaded.harness_runtime?.model_bindings?.main }
}

export function assertVariantMainBinding(computeTier: BusinessVariant['compute_tier'], binding: unknown) {
  if (computeTier === 'low' && !isCodeOnlyModelBinding(binding)) {
    throw new AssetOperationError('invalid_asset', '低算力变体须将 model_bindings.main 绑定为 harness-code-only/workflow-v1，并将 reasoningEffort 设为 off')
  }
}

export function businessVariantList(root: string, signal?: AbortSignal) {
  const repository = businessAgentsRoot(root)
  const { variants, errors } = businessVariantDeclarations(repository, signal)
  return { errors, variants: variants.filter(variant => {
    signal?.throwIfAborted()
    try {
      fixedHarness(repository, variant.agent_id, variant.source_commit, variant.id)
      return true
    } catch (error) {
      errors[`${variant.agent_id}/${variant.id}`] = (error as Error).message
      return false
    }
  }) }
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

function writeDeclaration(root: string, repository: string, value: Declaration) {
  const path = recordPath(repository, value.agent_id, value.id)
  validateBusinessAsset(readBusinessAssetContract(repository), 'variantRegistration', value, path)
  const raw = JSON.stringify(value, null, 2) + '\n'
  atomicWrite(root, path, raw)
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
  const target = fixedHarness(repository, agent, fixed, id)
  fixedHarness(repository, agent, parent)
  const recorded = readDeclaration(repository, agent, id)
  if (recorded) {
    if (recorded.source_commit === fixed && recorded.parent_commit === parent && recorded.compute_tier === computeTier
      && (recover || recorded.variant_name === variantName)) return recorded
    throw new AssetOperationError('conflict', '变体 ID 已被登记，请刷新目录或选择另一个 ID')
  }
  assertVariantMainBinding(computeTier, target.harness_runtime?.model_bindings?.main)
  if (variantGit(repository, ['merge-base', parent, fixed])?.trim() !== parent) invalid('父版不是变体 Git 提交的祖先')
  if (variantGit(repository, ['merge-base', fixed, 'HEAD'])?.trim() !== fixed) invalid('固定提交必须从当前业务分支读取')
  const fixedSource = businessSelector({ id: agent, variantId: id, tag: fixed })
  const parentSource = businessSelector({ id: agent, tag: parent })
  if (businessDetail(root, parentSource).digest === businessDetail(root, fixedSource).digest) invalid('父版和变体的业务资产内容相同')
}

function saveRegistration(root: string, repository: string, input: ReturnType<typeof registrationInput>) {
  const { agent, id, fixed, parent, variantName, computeTier } = input
  return writeDeclaration(root, repository, { schema_version: 1, id, agent_id: agent, variant_name: variantName, compute_tier: computeTier,
    source_commit: fixed, parent_commit: parent })
}

export async function registerBusinessVariant(root: string, request: Fields, verify: (source: string) => Promise<unknown>) {
  const input = registrationInput(request)
  const { agent, id, fixed } = input
  const existing = withVariantWrite(root, agent, repository => checkedRegistration(root, repository, input))
  if (!existing) await verify(businessSelector({ id: agent, variantId: id, tag: fixed }))
  return withVariantWrite(root, agent, repository => {
    const saved = checkedRegistration(root, repository, input) ?? saveRegistration(root, repository, input)
    commitBusinessVariantRegistration(repository, saved)
    return saved
  })
}

export function registerPreparedBusinessVariant(root: string, repository: string, request: Fields) {
  const input = registrationInput(request)
  return checkedRegistration(root, repository, input, true) ?? saveRegistration(root, repository, input)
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
    return writeDeclaration(root, repository, { schema_version: 1, id, agent_id: agent, variant_name: variantName, compute_tier: current.compute_tier,
      source_commit: current.source_commit, parent_commit: current.parent_commit })
  })
}
