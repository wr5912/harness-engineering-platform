import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { createHash } from 'node:crypto'
import type {} from '@harness-engineering-platform/hep-context'
import type { PlatformModules } from '@harness-engineering-platform/hep-context/platform-web'
import type {} from '@harness-engineering-platform/hep-persistence-postgres'
import type {} from '@harness-engineering-platform/hep-feedback'
import type { AssetOperations } from '@harness-engineering-platform/hep-assets'
import { createAssetOperations } from '@harness-engineering-platform/hep-assets/assets'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { createAgentRpc, failure, ok, rootOf, RpcError, stringField, type JsonMap } from '@harness-engineering-platform/hep-assets/asset-rpc'
import { readBusinessIdentity, businessSelector } from '@harness-engineering-platform/hep-assets/business-identity'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { standardDependencies } from '@harness-engineering-platform/hep-deploy/standard-dependencies'
import { createAssetBuildHandler } from '@harness-engineering-platform/hep-engineering/asset-build'
import { createAssetDependenciesHandler } from '@harness-engineering-platform/hep-engineering/asset-dependencies'
import type { EngineeringRecord, EngineeringRepository } from '@harness-engineering-platform/hep-persistence-postgres/engineering-operations'
import {
  canonical,
  inspectLegacy,
  inspectMigrationSource,
  loadMigrationSource,
  migrationSourceBytes,
  readMigrationSource,
} from '@harness-engineering-platform/hep-engineering/migration-source'

export const name = 'hep-engineering'
export const inject = ['platformContext', 'platformAssets']
type Fields = Record<string, any>
type Peer = Parameters<ConnectionRpcHandler>[3]
type Change = { donor_path: string; path: string; before: string | null; after: string }
type Integration = 'fusion' | 'migration'
type Plan = { kind: Integration; source_fingerprint?: string; target: string; parent_commit: string; donor: string; changes: Change[] } |
  { kind: 'improvement'; target: string; parent_commit: string; feedback_id: string; feedback_source: string; feedback_digest: string; goal: string }
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
function fail(code: string, text: string): never { throw new AssetOperationError(code, text) }
function requireId(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/.test(value)) fail('invalid_request', '请提供稳定的工程操作编号')
  return value
}
function view(row: EngineeringRecord) {
  if (sha(row.plan_text) !== row.plan_sha256) fail('conflict', '工程计划与持久摘要不一致')
  const plan: Plan = JSON.parse(row.plan_text)
  return { operation_id: row.operation_id, plan_sha256: row.plan_sha256, plan,
    state: row.applied_at ? 'applied' : row.applying_at ? 'applying' : 'prepared' }
}
type Repository = () => EngineeringRepository | Promise<EngineeringRepository>

function engineeringFiles(root: string, assets: () => AssetOperations) {
  async function targetOf(selector: string) {
    const identity = readBusinessIdentity(selector, true)
    if (!identity || identity.tag) fail('invalid_request', '工程修改需要当前业务工作树')
    const target = await assets().readAgent(selector)
    if (!target.commit || !/^[a-f0-9]{40}$/.test(target.commit)) fail('conflict', '目标业务缺少可核对的 Git 父提交')
    return target
  }
  function donorFile(selector: string, path: string) {
    const file = assets().inspectFile(selector, path)
    if (!('content' in file) || typeof file.content !== 'string' || ('redacted' in file && file.redacted) || !file.sha256 || sha(file.content) !== file.sha256)
      fail('invalid_request', '融合来源须是可完整读取且摘要匹配的文本资产')
    return { content: file.content, sha256: file.sha256 }
  }
  function currentDigest(target: string, path: string) {
    const file = assets().inspectFile(target, path)
    if ('exists' in file && file.exists === false) return null
    if (!('sha256' in file) || !file.sha256) fail('conflict', '目标文件无法固定字节摘要')
    return file.sha256
  }
  function integrationFile(kind: Integration, donor: string, fingerprint: string | undefined, path: string) {
    if (kind === 'fusion') return donorFile(donor, path)
    const snapshot = loadMigrationSource(root, donor, fingerprint)
    const entry = snapshot.entries.find(item => item.path === path)
    if (!entry?.sha256 || entry.binary || entry.excluded) fail('invalid_request', '请选择已固定且可完整读取的文本来源')
    const bytes = migrationSourceBytes(root, snapshot, path, entry.sha256)
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (sha(content) !== entry.sha256) fail('conflict', '来源字节与实际 UTF-8 文本不一致')
    return { content, sha256: entry.sha256 }
  }
  return { targetOf, currentDigest, integrationFile }
}

function fixedDonor(root: string, assets: () => AssetOperations, body: Fields, kind: Integration) {
  if (kind === 'migration') {
    if (typeof body.fingerprint !== 'string') fail('invalid_request', '迁入需要原来源指纹')
    const source = loadMigrationSource(root, body.donor, body.fingerprint)
    return { fixed: source.source_id, fingerprint: source.fingerprint }
  }
  const donor = readBusinessIdentity(body.donor)
  if (!donor?.tag) fail('invalid_request', '融合需要固定的 Git 来源')
  const source = assets().resolveSource(body.donor)
  if (!source.source_commit) fail('invalid_request', '来源无法解析到 Git 提交')
  return { fixed: businessSelector({ ...donor, tag: source.source_commit }), fingerprint: undefined }
}

function integrationOperations(root: string, assets: () => AssetOperations, files: ReturnType<typeof engineeringFiles>,
  repository: Repository, read: (id: unknown) => Promise<ReturnType<typeof view>>) {
  const { targetOf, currentDigest, integrationFile } = files
  async function prepareIntegration(body: Fields, kind: Integration) {
    const id = requireId(body.operation_id), target = await targetOf(body.target)
    if (!Array.isArray(body.files) || !body.files.length) fail('invalid_request', '需要明确选择迁入或融合文件')
    const { fixed, fingerprint } = fixedDonor(root, assets, body, kind)
    const existing = await (await repository()).read(id)
    if (existing) {
      const previous = view(existing), plan = previous.plan
      const paths = body.files.map((item: Fields) => [item?.donor_path, item?.path])
      if (plan.kind !== kind || plan.source_fingerprint !== fingerprint || plan.target !== body.target || plan.donor !== fixed || canonical(paths) !== canonical(plan.changes.map(item => [item.donor_path, item.path])))
        fail('conflict', '同一工程编号的融合目标、来源或选定文件发生变化')
      return previous
    }
    const changes: Change[] = [], edits: Fields[] = []
    for (const item of body.files) {
      if (!item || typeof item.donor_path !== 'string' || typeof item.path !== 'string') fail('invalid_request', '融合文件必须明确来源路径和目标路径')
      const donor = integrationFile(kind, fixed, fingerprint, item.donor_path), before = currentDigest(body.target, item.path)
      changes.push({ donor_path: item.donor_path, path: item.path, before, after: donor.sha256 })
      edits.push({ path: item.path, content: donor.content, expected_sha256: before })
    }
    await assets().previewChanges(body.target, edits)
    const plan: Plan = { kind, ...(fingerprint ? { source_fingerprint: fingerprint } : {}), target: body.target, parent_commit: target.commit!, donor: fixed, changes }
    return view(await (await repository()).prepare(id, canonical(plan)))
  }
  async function writeChanges(saved: ReturnType<typeof view>, target: string,
    edits: Parameters<AssetOperations['applyChanges']>[1], matches: () => boolean, store: EngineeringRepository) {
    if (saved.state === 'prepared') {
      try { await assets().previewChanges(target, edits) }
      catch (error) {
        const latest = await read(saved.operation_id)
        if (latest.state === 'prepared' || !matches()) throw error
      }
      await store.mark(saved.operation_id, saved.plan_sha256, 'applying')
    }
    if (!matches()) {
      try { await assets().applyChanges(target, edits) }
      catch (error) { if (!matches()) throw error }
    }
  }
  async function applyIntegration(body: Fields, kind: Integration) {
    const saved = await read(body.operation_id), plan = saved.plan
    if (plan.kind !== kind || saved.plan_sha256 !== body.expected_plan_sha256) fail('conflict', '原融合计划与期望摘要不一致')
    const target = await targetOf(plan.target)
    if (target.commit !== plan.parent_commit) fail('conflict', '融合目标父提交已变化')
    const matches = () => plan.changes.every(item => currentDigest(plan.target, item.path) === item.after)
    const store = await repository()
    if (saved.state === 'applied') {
      if (!matches()) fail('conflict', '已应用融合的目标字节发生变化')
      return saved
    }
    const edits = plan.changes.map(item => {
      const donor = integrationFile(kind, plan.donor, plan.source_fingerprint, item.donor_path)
      if (donor.sha256 !== item.after) fail('conflict', '固定的融合来源发生变化')
      return { path: item.path, content: donor.content, expected_sha256: item.before }
    })
    await writeChanges(saved, plan.target, edits, matches, store)
    if (!matches()) fail('conflict', '融合写入后回读摘要不一致')
    await store.mark(saved.operation_id, saved.plan_sha256, 'applied')
    return read(saved.operation_id)
  }
  return {
    prepareFusion: (body: Fields) => prepareIntegration(body, 'fusion'),
    applyFusion: (body: Fields) => applyIntegration(body, 'fusion'),
    prepareMigration: (body: Fields) => prepareIntegration(body, 'migration'),
    applyMigration: (body: Fields) => applyIntegration(body, 'migration'),
  }
}

export function createEngineeringOperations(root: string, access: () => AssetOperations, signal: AbortSignal, options: {
  build?: ReturnType<typeof createAssetBuildHandler>; repository?: Repository
  feedback?: (id: string) => Promise<Fields>
} = {}) {
  const repository = options.repository ?? (async () => {
    const { openEngineeringRepository } = await import('@harness-engineering-platform/hep-persistence-postgres/engineering-operations')
    return openEngineeringRepository(programRoot(), root)
  })
  const build = options.build ?? createAssetBuildHandler(root, standardDependencies)
  function assets() { signal.throwIfAborted(); return access() }
  async function read(id: unknown) {
    assets()
    const row = await (await repository()).read(requireId(id))
    if (!row) fail('not_found', '原工程操作不存在')
    return view(row)
  }
  async function assetBuild(method: 'preview' | 'build', body: Fields) {
    assets().resolveSource(body.experiment_id)
    const result = await build(method, body, signal)
    if (!result.ok) fail(result.error.code, result.error.message)
    return result.value
  }
  const files = engineeringFiles(root, assets)
  return {
    inspectMigration(body: Fields) { assets(); return inspectMigrationSource(root, body, signal) },
    readMigration(body: Fields) { assets(); return readMigrationSource(root, body) },
    previewBuild: (body: Fields) => assetBuild('preview', body),
    applyBuild: (body: Fields) => assetBuild('build', body),
    ...integrationOperations(root, assets, files, repository, read),
    async prepareImprovement(body: Fields) {
      const id = requireId(body.operation_id), target = await files.targetOf(body.target)
      if (!options.feedback) fail('unavailable', '反馈服务当前不可用')
      if (typeof body.goal !== 'string' || !body.goal.trim() || typeof body.feedback_id !== 'string') fail('invalid_request', '改进需要具体反馈和改进目标')
      const evidence = await options.feedback(body.feedback_id), source = readBusinessIdentity(evidence.source_id)
      const targetIdentity = readBusinessIdentity(body.target, true)!
      if (!source || evidence.agent_id !== targetIdentity.id || source.id !== targetIdentity.id || source.variantId !== targetIdentity.variantId || !/^sha256:[a-f0-9]{64}$/.test(evidence.source_digest))
        fail('conflict', '反馈来源未绑定同一业务或变体')
      const plan: Plan = { kind: 'improvement', target: body.target, parent_commit: target.commit!, feedback_id: body.feedback_id,
        feedback_source: evidence.source_id, feedback_digest: evidence.source_digest, goal: body.goal.trim() }
      return view(await (await repository()).prepare(id, canonical(plan)))
    },
    readEngineeringOperation: read,
  }
}
export type EngineeringOperations = ReturnType<typeof createEngineeringOperations>
export interface PlatformEngineering { forManagement(peer: Peer, signal: AbortSignal): EngineeringOperations }
declare module '@deepseek-ai/cordis' { interface Context { platformEngineering: PlatformEngineering } }

async function dispatchEngineeringOperation(service: EngineeringOperations, action: string, body: JsonMap) {
  switch (action) {
    case 'inspect-migration': return ok(await service.inspectMigration(body))
    case 'read-migration': return ok(service.readMigration(body))
    case 'prepare-migration': return ok(await service.prepareMigration(body))
    case 'apply-migration': return ok(await service.applyMigration(body))
    case 'prepare-fusion': return ok(await service.prepareFusion(body))
    case 'apply-fusion': return ok(await service.applyFusion(body))
    case 'prepare-improvement': return ok(await service.prepareImprovement(body))
    case 'status': return ok(await service.readEngineeringOperation(body.operation_id))
    default: throw new RpcError('not_found', '未知工程操作')
  }
}

export function createEngineeringRequest(assetRoot: string, operations?: (peer: Peer, signal: AbortSignal) => EngineeringOperations,
  assets?: (peer: Peer, signal: AbortSignal) => AssetOperations,
): ConnectionRpcHandler {
  const root = rootOf(assetRoot)
  const build = operations ? undefined : createAssetBuildHandler(root, standardDependencies)
  const assetDependencies = createAssetDependenciesHandler(root)
  const access = assets ?? ((_peer, signal) => createAssetOperations(() => root, signal))
  const service = operations ?? ((peer, signal) => createEngineeringOperations(root, () => access(peer, signal), signal, { build }))
  return createAgentRpc(async (endpoint, body, signal, peer) => {
    if (endpoint.startsWith('engineering/')) return dispatchEngineeringOperation(service(peer, signal), endpoint.slice('engineering/'.length), body)
    switch (endpoint) {
      case 'assets/build':
        runtimeSource(root, stringField(body, 'experiment_id'))
        return ok(await service(peer, signal).applyBuild(body))
      case 'assets/build-preview': return ok(await service(peer, signal).previewBuild(body))
      case 'assets/dependencies/prepare': {
        const result = await assetDependencies(body, signal)
        return result.ok ? ok(result.value) : failure(new RpcError(result.error.code, result.error.message))
      }
      case 'legacy/inspect': return ok(await inspectLegacy(root, body.path, signal))
      default: return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
    }
  })
}

export function apply(ctx: Context) {
  const { dataRoot } = ctx.platformContext
  const build = createAssetBuildHandler(dataRoot, standardDependencies)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(new AssetOperationError('unavailable', '工程服务已卸载')))
  let store: Context['platformPersistence'] | undefined, feedback: Context['platformFeedback'] | undefined
  ctx.inject(['platformPersistence'], child => child.effect(() => { store = child.platformPersistence; return () => { store = undefined } }))
  ctx.inject(['platformFeedback'], child => child.effect(() => { feedback = child.platformFeedback; return () => { feedback = undefined } }))
  ctx.provide('platformEngineering', {
    forManagement(peer, caller) {
      const signal = AbortSignal.any([caller, lifetime.signal])
      const access = () => {
        signal.throwIfAborted()
        return ctx.platformAssets.forManagement(peer, signal)
      }
      access()
      return createEngineeringOperations(ctx.platformContext.dataRoot, access, signal, {
        build,
        repository() { if (!store) fail('unavailable', '工程持久化未装载'); return store.engineeringOperations() },
        async feedback(id) {
          if (!feedback) fail('unavailable', '反馈服务未装载')
          const result = await feedback.management('feedback/candidate-preview', { feedback_id: id }, signal, peer)
          if (!result.ok) fail(result.error.code, result.error.message)
          const value = result.value as Fields
          if (value.feedback_id !== id || !value.candidate) fail('conflict', '反馈服务未返回原记录')
          return value.candidate
        },
      })
    },
  })
  const request = createEngineeringRequest(dataRoot, (peer, signal) => {
    const service = ctx.get('platformEngineering')
    if (!service) fail('unavailable', '工程服务 hep-engineering 尚未装载')
    return service.forManagement(peer, signal)
  })
  const notify: PlatformModules['notify'] = (...domains) => ctx.get('platformWeb')?.notify(...domains)
  const secured = managedRpc(dataRoot, notify, 'agents', (endpoint, payload, signal, peer) =>
    request(endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer))
  ctx.inject(['platformWeb'], child => child.platformWeb.register(child, 'engineering', secured))
}
