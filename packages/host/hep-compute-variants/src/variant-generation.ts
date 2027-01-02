import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { atomicWrite, dataPath, sha256 } from '@harness-engineering-platform/hep-assets/asset-files'
import { validateAuthoredBusinessHarness } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { ensurePublicationParent, withPublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { workspaceLocalRelativePath } from '@harness-engineering-platform/hep-context/paths'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { resolvePreparedAssetDependencies } from '@harness-engineering-platform/hep-engineering/asset-dependencies'
import { inspectAssetBuild } from '@harness-engineering-platform/hep-engineering/asset-build'
import { businessIdentity, businessIdentityPath, businessSelector } from '@harness-engineering-platform/hep-assets/business-identity'
import { businessDetail } from '@harness-engineering-platform/hep-assets/source'
import { prepareSelectedBusinessBuilds } from '@harness-engineering-platform/hep-deploy/business-build'
import { assertVariantMainBinding, commitBusinessVariantRegistration, commitVariantPath, registerPreparedBusinessVariant,
  variantGit, withVariantWrite, type BusinessVariant } from './business-variants.ts'
import { nativeHarnessBundle, nativeHarnessHome } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { readFixedBusinessHarness } from '@harness-engineering-platform/hep-compute-variants/declarations'

type Fields = Record<string, unknown>
type Generation = {
  request_id: string
  session_id: string
  agent_id: string
  variant_id: string
  variant_name: string
  compute_tier: 'low' | 'medium'
  parent_source_id: string
  parent_sha256: string
  source_run_ids: string[]
  asset_commit?: string
  built_sha256?: string
  variant?: BusinessVariant
}

const hex = /^[a-f0-9]{64}$/
const fixed = /^[a-f0-9]{40}$/
const runId = /^run-[a-f0-9-]{36}$/

function fail(code: string, message: string): never { throw new AssetOperationError(code, message) }

function requestPath(root: string, id: unknown) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(id)) fail('invalid_request', '生成请求编号无效')
  return dataPath(root, workspaceLocalRelativePath('artifacts', 'variant-generations', id + '.json'))
}

function stored(root: string, id: unknown): Generation | undefined {
  const file = requestPath(root, id)
  if (!existsSync(file)) return
  return JSON.parse(readFileSync(file, 'utf8')) as Generation
}

function save(root: string, generation: Generation) {
  atomicWrite(root, requestPath(root, generation.request_id), JSON.stringify(generation) + '\n', 0o600)
}

function targetOf(value: Generation) { return { id: value.agent_id, variantId: value.variant_id } }

function output(value: Generation) {
  const { session_id: _session, ...view } = value
  const target = targetOf(value)
  return {
    ...view,
    status: value.variant ? 'registered' : value.asset_commit ? 'asset_committed' : 'draft',
    source_path: businessIdentityPath(target),
    working_source_id: businessSelector(target),
    ...(value.asset_commit ? { fixed_source_id: businessSelector({ ...target, tag: value.asset_commit }) } : {}),
  }
}

function own(root: string, request: unknown, session: string) {
  const value = stored(root, request)
  if (!value || value.session_id !== session) fail('not_found', '生成请求不存在或不属于当前管理会话')
  return value
}

function recoveryRecord(root: string, request: unknown, agentId: unknown) {
  const value = stored(root, request)
  if (!value || value.request_id !== request || value.agent_id !== agentId) fail('not_found', '当前工作区没有该智能体的变体生成请求')
  return value
}

function seedDraft(root: string, target: string, parent: ReturnType<typeof businessDetail>) {
  if (existsSync(target)) {
    if (!lstatSync(target).isDirectory() || !existsSync(dataPath(target, 'harness.yaml'))) fail('conflict', '目标目录已有其他内容')
    return
  }
  ensurePublicationParent(target, root)
  withPublicationScratch(root, scratch => {
    const staging = dataPath(scratch, 'draft')
    mkdirSync(staging, { mode: 0o700 })
    for (const part of parent.files) {
      const from = dataPath(parent.path, part), to = dataPath(staging, part)
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
      chmodSync(to, lstatSync(from).mode & 0o777)
    }
    renameSync(staging, target)
  })
}

export function variantGenerationInput(context: Fields, requestId: string) {
  const parentId = context.agent_id, parentCommit = context.source_commit, digest = context.candidate_sha256
  const name = typeof context.variant_name === 'string' ? context.variant_name.trim() : ''
  const tier = context.compute_tier
  const ids = Array.isArray(context.source_run_ids) ? context.source_run_ids : []
  if (typeof parentId !== 'string' || typeof parentCommit !== 'string' || !fixed.test(parentCommit)
    || typeof digest !== 'string' || !hex.test(digest) || context.source_dirty === true) fail('invalid_source', '生成变体前请先固定父版，并核对资产摘要')
  const parent = businessIdentity(String(context.source_id ?? ''))
  if (parent.id !== parentId || parent.variantId) fail('invalid_source', '请选择当前智能体的固定主线作为父版')
  if (!name || name.length > 120 || /[\x00-\x1f\x7f]/.test(name) || tier !== 'low' && tier !== 'medium') fail('invalid_request', '请填写有效的变体名称和算力类型')
  if (!ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string' || !runId.test(id))) fail('invalid_request', '生成前请选择代表 Run')
  return {
    request_id: requestId, agent_id: parent.id, variant_id: 'VAR-' + sha256(parent.id + '\0' + requestId).slice(0, 20),
    variant_name: name, compute_tier: tier as Generation['compute_tier'], parent_source_id: businessSelector({ id: parent.id, tag: parentCommit }),
    parent_sha256: digest, source_run_ids: [...new Set(ids)] as string[],
  }
}

export function prepareVariantGeneration(root: string, input: ReturnType<typeof variantGenerationInput>, session: string) {
  const path = requestPath(root, input.request_id)
  return withVariantWrite(root, input.agent_id, repository => {
    const previous = existsSync(path) ? own(root, input.request_id, session) : undefined
    if (previous && Object.entries(input).some(([key, value]) => JSON.stringify(previous[key as keyof Generation]) !== JSON.stringify(value)))
      fail('conflict', '同一变体请求的父版、代表 Run 或目标发生变化')
    readFixedBusinessHarness(repository, input.agent_id, businessIdentity(input.parent_source_id).tag!)
    if (previous?.variant || previous?.asset_commit) return output(previous)
    const parent = businessDetail(root, input.parent_source_id)
    if (parent.digest !== 'sha256:' + input.parent_sha256) fail('conflict', '父版资产与所选 Run 不一致')
    const head = variantGit(repository, ['rev-parse', 'HEAD'])!.trim()
    if (variantGit(repository, ['merge-base', parent.commit!, head])?.trim() !== parent.commit)
      fail('invalid_source', '固定父版不在当前业务分支历史中')
    const value: Generation = previous ?? { ...input, session_id: session }
    const sourcePath = businessIdentityPath(targetOf(value))
    const target = dataPath(repository, sourcePath)
    const existing = existsSync(target)
    if (!previous && existing) fail('conflict', '目标变体目录已存在')
    if (!existing) validateAuthoredBusinessHarness(repository, parent.harness, `${sourcePath}/harness.yaml`)
    save(root, value)
    seedDraft(root, target, parent)
    return output(value)
  })
}

export function variantGenerationStatus(root: string, request: unknown, session: string) {
  return output(own(root, request, session))
}

function verifyVariantLoadPaths(detail: ReturnType<typeof businessDetail>) {
  const assets = detail.harness.loadable_assets
  if (!assets) fail('invalid_asset', '变体缺少 Harness 装载声明')
  const preset = assets.preset_file ?? assets.preset_id + '/agent.cordis.yml'
  const home = nativeHarnessHome(detail.harness.schema_version)
  let entrypoints: string[]
  if (home) {
    const bundle = nativeHarnessBundle(assets.profile, home)
    entrypoints = [`${home}/profiles/${assets.profile}/package.json`, `${bundle}/cordis.patch.yml`, `${bundle}/presets/${preset}`]
  } else {
    if (!['workspace', 'preset_root', 'managed_root'].every(key => lstatSync(dataPath(detail.path, assets[key]), { throwIfNoEntry: false })?.isDirectory())) {
      fail('invalid_asset', '变体缺少 Workspace、Preset 或 Managed 目录')
    }
    entrypoints = [assets.profile_patch, assets.preset_root + '/' + preset]
  }
  for (const path of entrypoints) {
    if (!detail.files.includes(path)) fail('invalid_asset', `变体缺少装载文件：${path}`)
  }
}

export type AuthorizeRecoverySession = (sessionId: string, writable: boolean) => Promise<void>

export async function variantRecoveryStatus(root: string, input: Fields, authorize: AuthorizeRecoverySession, signal?: AbortSignal) {
  const value = recoveryRecord(root, input.request_id, input.agent_id)
  await authorize(value.session_id, false)
  signal?.throwIfAborted()
  return output(value)
}

export async function recoverVariantRegistration(root: string, input: Fields, authorize: AuthorizeRecoverySession, signal?: AbortSignal) {
  const value = recoveryRecord(root, input.request_id, input.agent_id)
  await authorize(value.session_id, true)
  signal?.throwIfAborted()
  if (!value.asset_commit || !fixed.test(value.asset_commit) || !value.built_sha256 || !hex.test(value.built_sha256)) {
    fail('conflict', '生成请求的资产尚未固定，请回到原生成任务')
  }
  return finalizeVariantGeneration(root, input, value.session_id, signal)
}

export async function verifyVariantAssets(root: string, sourceId: string, signal?: AbortSignal,
  verifySource?: (detail: ReturnType<typeof businessDetail>) => void) {
  let detail
  try { detail = businessDetail(root, sourceId) }
  catch (reason) {
    if (reason instanceof AssetOperationError) throw reason
    fail('invalid_source', '无法读取该变体的 Harness，请核对目录、提交和资产合同')
  }
  verifyVariantLoadPaths(detail)
  verifySource?.(detail)
  const deps = resolvePreparedAssetDependencies(root, sourceId)
  if (deps.status !== 'ready') fail('dependencies_pending', deps.reasons.join('；'))
  if (Object.keys(detail.harness.asset_builds ?? {}).length) {
    const build = inspectAssetBuild(root, sourceId, resolvePreparedAssetDependencies)
    if (!build.verified) fail('build_pending', build.reasons.join('；'))
  }
  signal?.throwIfAborted()
  await prepareSelectedBusinessBuilds(root, sourceId, { signal })
  signal?.throwIfAborted()
  return detail
}

function verifyGenerationAssets(root: string, sourceId: string, generation: Generation, digest: string, signal?: AbortSignal) {
  return verifyVariantAssets(root, sourceId, signal, detail => {
    if (detail.digest !== 'sha256:' + digest) {
      if (generation.asset_commit) fail('invalid_asset', '固定变体资产与生成回执不一致')
      fail('conflict', '变体资产在确认期间发生变化，请重新核对')
    }
    if (!generation.asset_commit) {
      validateAuthoredBusinessHarness(businessAgentsRoot(root), detail.harness, `${businessIdentityPath(targetOf(generation))}/harness.yaml`)
    }
    assertVariantMainBinding(generation.compute_tier, detail.harness.model_bindings?.main)
  })
}

export async function finalizeVariantGeneration(root: string, body: Fields, session: string, signal?: AbortSignal) {
  const initial = own(root, body.request_id, session)
  const digest = body.expected_candidate_sha256
  if (typeof digest !== 'string' || !hex.test(digest)) fail('invalid_request', '请提供已核对的变体资产摘要')
  if (initial.built_sha256 && initial.built_sha256 !== digest) fail('conflict', '固定变体摘要与生成回执不一致')
  if (initial.variant) return output(initial)
  if (digest === initial.parent_sha256) fail('invalid_asset', '变体当前资产与父版相同，请完成变体实现')
  const target = targetOf(initial), path = businessIdentityPath(target)
  const draftSource = businessSelector(target)
  if (!initial.asset_commit) await verifyGenerationAssets(root, draftSource, initial, digest, signal)
  const frozen = withVariantWrite(root, initial.agent_id, repository => {
    const value = own(root, body.request_id, session)
    if (value.variant || value.asset_commit) return value
    const gitAssetPath = dataPath(repository, path)
    const current = businessDetail(root, draftSource)
    if (current.digest !== 'sha256:' + digest) fail('conflict', '变体资产已变化，请重新构建和核对')
    validateAuthoredBusinessHarness(repository, current.harness, `${path}/harness.yaml`)
    assertVariantMainBinding(value.compute_tier, current.harness.model_bindings?.main)
    if (existsSync(dataPath(gitAssetPath, 'variant.json'))) fail('conflict', '已有变体登记，请从原请求恢复')
    const commit = commitVariantPath(repository, path, `固定算力变体资产 ${value.variant_id}`, current.files)
    const fixedSource = businessSelector({ ...target, tag: commit })
    if (businessDetail(root, fixedSource).digest !== 'sha256:' + digest) fail('invalid_asset', 'Git 提交未包含全部已核对的变体资产')
    value.asset_commit = commit
    value.built_sha256 = digest
    save(root, value)
    return value
  })
  if (frozen.built_sha256 !== digest) fail('conflict', '固定变体摘要与生成回执不一致')
  if (frozen.variant) return output(frozen)
  const fixedSource = businessSelector({ ...target, tag: frozen.asset_commit! })
  await verifyGenerationAssets(root, fixedSource, frozen, digest, signal)
  return withVariantWrite(root, initial.agent_id, repository => {
    const value = own(root, body.request_id, session)
    if (value.variant) return output(value)
    const registration = registerPreparedBusinessVariant(root, repository, {
      agent_id: value.agent_id, variant_id: value.variant_id, variant_name: value.variant_name, compute_tier: value.compute_tier,
      parent_source_id: value.parent_source_id, source_id: fixedSource, confirmed: true,
    })
    commitBusinessVariantRegistration(repository, registration)
    value.variant = registration
    save(root, value)
    return output(value)
  })
}

export function businessVariantPath(root: string, input: Fields) {
  const id = input.source_id
  if (typeof id !== 'string' || !id.startsWith('business:')) fail('invalid_source', '请提供变体来源')
  const identity = businessIdentity(id)
  if (!identity.variantId) fail('invalid_source', '请选择明确的变体编号')
  const detail = businessDetail(root, id)
  return {
    source_id: detail.source_id, source_path: businessIdentityPath(identity), variant_id: identity.variantId,
    asset_sha256: detail.digest.slice('sha256:'.length), commit: detail.commit, read_only: Boolean(identity.tag),
  }
}
