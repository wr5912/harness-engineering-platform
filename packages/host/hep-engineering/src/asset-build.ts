import { businessPluginDirectory } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { isBuiltin } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { dump, load } from 'js-yaml'
import { atomicWrite, dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { candidateDigest } from '@harness-engineering-platform/hep-assets/candidate-files'
import { businessSource } from '@harness-engineering-platform/hep-assets/source'
import { businessAssetRootExclusions } from '@harness-engineering-platform/hep-assets/business-identity'
import { readBusinessAssetContract, validateBusinessAsset } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { businessArtifacts } from '@harness-engineering-platform/hep-deploy/agent-artifacts'
import { assetCompiler, AssetCompileError, compileManagedAsset, protectedBuildSource, recordedBuildSource } from '@harness-engineering-platform/hep-engineering/asset-compiler'
import historicalWorkflowSources from '../resources/historical-workflow-sources.json' with { type: 'json' }

type Body = Record<string, any>
type Result = { ok: true; value: Body } | { ok: false; error: { code: string; message: string } }
type ResolveDependencies = (assetRoot: string, source: string) => {
  status: 'ready' | 'pending'
  receipt?: { declarations_sha256?: string }
}
type StandardDependencies = (program: string) => {
  node(manifest: Record<string, unknown>, names: string[]): string[]
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const buildInputKeys = ['schema_version', 'entry_path', 'output_path', 'compiler', 'dependencies_sha256', 'source_files', 'source_sha256', 'platform_sources', 'platform_sources_sha256'] as const
class BuildError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
function buildFailure(error: unknown, signal?: AbortSignal): Result {
  if (signal?.aborted) return { ok: false, error: { code: 'aborted', message: '构建已取消' } }
  if (error instanceof BuildError || error instanceof AssetCompileError || error instanceof AssetOperationError) {
    return { ok: false, error: { code: error.code, message: error.message } }
  }
  return { ok: false, error: { code: 'build_failed', message: '资产构建失败，请核对 Managed 入口和已准备依赖' } }
}
function sourceInfo(root: string, selector: string) {
  if (typeof selector !== 'string' || !selector.startsWith('business:')) throw new BuildError('invalid_request', '请选择 business-agents 中的 Harness 资产')
  const source = businessSource(root, selector), candidate = resolve(source.repository_root, source.candidate_root, '..')
  return { pluginDirectory: businessPluginDirectory(candidate), id: source.source_id as string, candidate, manifest: dataPath(candidate, 'harness.yaml'),
    repository: source.business_repository as string, commit: source.source_commit as string | undefined, readonly: source.tag !== undefined,
    rootExclusions: businessAssetRootExclusions(source.variant_id), readCandidateInput: candidateBuildInput(root, candidate) }
}
const sourceDigest = (source: ReturnType<typeof sourceInfo>) => candidateDigest(source.candidate, source.rootExclusions)

const readCurrentBuildInput = (program: string, path: string) => readFileSync(dataPath(program, path))

function candidateBuildInput(assetRoot: string, candidate: string) {
  let artifacts: ReturnType<typeof businessArtifacts> | undefined
  return (path: string, sha256: string) => {
    const file = dataPath(candidate, path)
    const inline = lstatSync(file, { throwIfNoEntry: false })
    if (inline?.isFile()) return readFileSync(file)
    if (!inline) {
      const artifact = (artifacts ??= businessArtifacts(candidate, assetRoot)).get(path)
      if (artifact?.sha256 === sha256) return readFileSync(artifact.sourcePath)
    }
    throw new Error('缺少构建输入普通文件：' + path)
  }
}

function readRecordedBuildInput(program: string, path: string, sha256: string) {
  const frozen = historicalWorkflowSources.files.find(file => file.path === path && file.sha256 === sha256)
  return frozen ? Buffer.from(frozen.content, 'utf8') : readCurrentBuildInput(program, path)
}

export function inspectAssetBuild(assetRoot: string, experimentId: string, resolveDependencies: ResolveDependencies, entryPath?: string) {
  return inspectAssetBuildReceipts(assetRoot, experimentId, resolveDependencies, entryPath)
}

function inspectAssetBuildReceipts(assetRoot: string, experimentId: string, resolveDependencies: ResolveDependencies, entryPath: string | undefined,
  reviewSource?: ReturnType<typeof sourceInfo>) {
  try {
    const source = reviewSource ?? sourceInfo(assetRoot, experimentId)
    const change = load(readFileSync(source.manifest, 'utf8')) as Body
    const receipts = Object.values(change.asset_builds ?? {}) as Body[]
    const selected = entryPath ? receipts.filter(item => item.entry_path === entryPath) : receipts
    if (!selected.length) return { verified: false, reasons: ['尚未构建该 Managed TypeScript 入口'], receipts: [] }
    const program = programRoot()
    const reasons: string[] = [], compilers = [assetCompiler(program).receipt]
    if (reviewSource) compilers.push(historicalWorkflowSources.compiler)
    const readPlatformInput = reviewSource ? readRecordedBuildInput : readCurrentBuildInput
    for (const receipt of selected) {
      const identityKeys = [...buildInputKeys, 'source_inputs_version']
      if (receipt.source_inputs_version !== 1) reasons.push('构建回执未完整记录实际输入，需要重新受控构建')
      if (typeof receipt.entry_path !== 'string' || !receipt.entry_path.startsWith(source.pluginDirectory + '/') || !receipt.entry_path.endsWith('.ts')
        || receipt.output_path !== receipt.entry_path.replace(/\.ts$/, '.mjs')
        || !Array.isArray(receipt.source_files) || !receipt.source_files.length || !receipt.source_files.some((item: Body) => item.path === receipt.entry_path)
        || receipt.source_inputs_version !== undefined && receipt.source_inputs_version !== 1
        || hash(JSON.stringify(Object.fromEntries(identityKeys.map(key => [key, receipt[key]])))) !== receipt.build_digest) reasons.push('受控构建输入身份不匹配')
      if (receipt.schema_version !== 1 || hash(JSON.stringify(receipt.source_files)) !== receipt.source_sha256) reasons.push('构建回执格式或源码清单摘要不匹配')
      if (!compilers.some(compiler => isDeepStrictEqual(receipt.compiler, compiler))) reasons.push('编译器或平台依赖锁已变化')
      if (!Array.isArray(receipt.source_files) || receipt.source_files.some((item: Body) => hash(source.readCandidateInput(item.path, item.sha256)) !== item.sha256)) reasons.push('Managed 源码已变化')
      if (!Array.isArray(receipt.platform_sources) || !receipt.platform_sources.length || receipt.platform_sources.some((item: Body) => !recordedBuildSource(item.path))
        || hash(JSON.stringify(receipt.platform_sources)) !== receipt.platform_sources_sha256
        || receipt.platform_sources.some((item: Body) => hash(readPlatformInput(program, item.path, item.sha256)) !== item.sha256)) reasons.push('共享运行器已变化')
      if (hash(readFileSync(dataPath(source.candidate, receipt.output_path))) !== receipt.esm_sha256) reasons.push('ESM 制品已变化')
      if (receipt.dependencies_sha256 !== null || !Array.isArray(receipt.runtime_imports) || receipt.runtime_imports.some((name: string) => !isBuiltin(name))) {
        const deps = resolveDependencies(assetRoot, source.id)
        if (deps.status !== 'ready' || !receipt.dependencies_sha256 || deps.receipt?.declarations_sha256 !== receipt.dependencies_sha256) reasons.push('业务依赖尚未准备或声明已变化')
      }
    }
    return { verified: !reasons.length, reasons: [...new Set(reasons)], receipts: selected }
  } catch { return { verified: false, reasons: ['构建来源、回执或制品无法完整读取'], receipts: [] } }
}

function readReviewSources(origin: 'candidate' | 'platform', files: Body[], read: (file: Body) => Buffer) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  return files.map(file => {
    if (protectedBuildSource(file.path)) throw new Error('凭据文件不进入审读材料')
    const bytes = read(file)
    if (hash(bytes) !== file.sha256) throw new Error('审读来源已变化')
    return { origin, path: file.path, sha256: file.sha256, content: decoder.decode(bytes) }
  })
}

export function assetBuildReviewEvidence(assetRoot: string, experimentId: string, resolveDependencies: ResolveDependencies) {
  const empty = { schema_version: 1, generated: [] as Body[], sources: [] as Body[] }
  try {
    const source = sourceInfo(assetRoot, experimentId), before = sourceDigest(source)
    const changePath = source.manifest, changeText = readFileSync(changePath, 'utf8')
    const change = load(changeText) as Body, generated: Body[] = [], sources = new Map<string, Body>()
    for (const candidate of Object.values(change.asset_builds ?? {}) as Body[]) {
      if (typeof candidate?.entry_path !== 'string') continue
      const checked = inspectAssetBuildReceipts(assetRoot, experimentId, resolveDependencies, candidate.entry_path, source)
      if (!checked.verified || checked.receipts.length !== 1) continue
      const receipt = checked.receipts[0]
      if (receipt.source_inputs_version !== 1) continue
      const dependencies = resolveDependencies(assetRoot, experimentId)
      if (receipt.dependencies_sha256 !== null && dependencies.status !== 'ready') continue
      const program = programRoot()
      const material = [
        ...readReviewSources('candidate', receipt.source_files, file => source.readCandidateInput(file.path, file.sha256)),
        ...readReviewSources('platform', receipt.platform_sources, file => readRecordedBuildInput(program, file.path, file.sha256)),
      ]
      generated.push({ path: receipt.output_path, sha256: receipt.esm_sha256,
        build: { ...Object.fromEntries([...buildInputKeys, 'source_inputs_version', 'build_digest', 'runtime_imports', 'esm_sha256'].map(key => [key, receipt[key]])),
          prepared_dependencies_sha256: hash(JSON.stringify(receipt.dependencies_sha256 === null ? null : dependencies.receipt ?? null)) } })
      for (const item of material) sources.set(`${item.origin}:${item.path}`, item)
    }
    if (sourceDigest(source) !== before || readFileSync(changePath, 'utf8') !== changeText) throw new Error('审读来源已变化')
    const evidence = { schema_version: 1, generated, sources: [...sources.values()] }
    return { ...evidence, candidate_sha256: before }
  } catch { return empty }
}
export function createAssetBuildHandler(assetRoot: string, standardDependencies: StandardDependencies) {
  const root = resolve(assetRoot), busy = new Set<string>()
  async function prepare(body: Body, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const source = sourceInfo(root, body.experiment_id)
    const before = sourceDigest(source)
    if (body.expected_candidate_sha256 && before !== body.expected_candidate_sha256) throw new BuildError('conflict', 'Harness 已变化，请重新预览构建')
    const entryPath = body.entry_path
    if (typeof entryPath !== 'string' || !entryPath.startsWith(source.pluginDirectory + '/') || !entryPath.endsWith('.ts') || entryPath.endsWith('.d.ts')) throw new BuildError('invalid_request', '入口必须是 Harness Managed 中的 TypeScript 文件')
    const entry = dataPath(source.candidate, entryPath), outputPath = entryPath.replace(/\.ts$/, '.mjs'), output = dataPath(source.candidate, outputPath)
    const changeFile = source.manifest, changeText = readFileSync(changeFile, 'utf8'), change = load(changeText) as Body
    const contract = readBusinessAssetContract(source.repository, source.commit, 3)
    if (!contract) throw new BuildError('invalid_request', '缺少当前 Harness v3 业务资产合同，请重新预览')
    const program = programRoot(), compilerReceipt = assetCompiler(program).receipt
    let receipts!: Body, buildDigest!: string
    const built = await compileManagedAsset({ program, candidate: source.candidate, entry, output,
      standardDependencyIssues: (manifest, name) => standardDependencies(program).node(manifest, [name]),
      beforeBundle(sources, _compiler, platformSources) {
        receipts = { schema_version: 1, entry_path: entryPath, output_path: outputPath, compiler: compilerReceipt,
          dependencies_sha256: null, source_files: sources, source_sha256: hash(JSON.stringify(sources)),
          platform_sources: platformSources, platform_sources_sha256: hash(JSON.stringify(platformSources)), source_inputs_version: 1 }
        buildDigest = hash(JSON.stringify(receipts))
        return { __WORKFLOW_BUILD_DIGEST__: JSON.stringify(buildDigest), __WORKFLOW_SOURCE_DIGEST__: JSON.stringify(receipts.source_sha256) }
      } }, signal)
    const receipt: Body = { ...receipts, runtime_imports: built.runtime_imports, build_digest: buildDigest, esm_sha256: hash(built.artifact) }
    if (sourceDigest(source) !== before || readFileSync(changeFile, 'utf8') !== changeText) throw new BuildError('conflict', '编译期间 Harness 已变化，请重新预览')
    const updated = { ...change, asset_builds: { ...change.asset_builds, [entryPath]: receipt } }
    if (!source.readonly) {
      try { validateBusinessAsset(contract, 'harness', updated, 'harness.yaml') }
      catch (error) { throw new BuildError('invalid_request', (error as Error).message) }
    }
    const value = { experiment_id: source.id, candidate_sha256: before, ...receipt, asset_contract_sha256: contract.sha256,
      notes: ['仅完成固定编译和类型检查；未装载插件、启动实例或验证业务行为。'] }
    return { source, before, updated, changeFile, changeText, output, artifact: built.artifact, receipt,
      value: { ...value, preview_sha256: hash(JSON.stringify(value)) } }
  }
  function publish(prepared: Awaited<ReturnType<typeof prepare>>) {
    const { output, artifact, changeFile, changeText, updated, receipt } = prepared
    const previous = existsSync(output) ? readFileSync(output) : null
    atomicWrite(root, output, artifact)
    try {
      if (readFileSync(changeFile, 'utf8') !== changeText) throw new BuildError('conflict', '保存构建回执前 Harness 已变化')
      atomicWrite(root, changeFile, dump(updated, { lineWidth: -1, noRefs: true }))
    } catch (error) {
      if (!existsSync(output) || hash(readFileSync(output)) !== receipt.esm_sha256) throw error
      if (previous) atomicWrite(root, output, previous)
      else rmSync(output)
      throw error
    }
  }
  function assertPublishable(prepared: Awaited<ReturnType<typeof prepare>>, body: Body) {
    const { source, before, changeFile, changeText, value } = prepared
    if (source.readonly) throw new BuildError('invalid_request', 'Git tag 或固定提交的 Harness 只读；请在当前工作树构建后再创建版本')
    if (!body.expected_candidate_sha256 || body.expected_preview_sha256 !== value.preview_sha256) throw new BuildError('conflict', '请先预览并构建同一份资产')
    if (sourceDigest(source) !== before || readFileSync(changeFile, 'utf8') !== changeText) throw new BuildError('conflict', '保存前 Harness 已变化')
    const contractSha256 = readBusinessAssetContract(source.repository, undefined, 3)?.sha256
    if (contractSha256 !== value.asset_contract_sha256) throw new BuildError('conflict', '保存前业务资产合同已变化，请重新预览')
  }
  return async (method: string, body: Body, signal?: AbortSignal): Promise<Result> => {
    if (!['preview', 'build'].includes(method)) return { ok: false, error: { code: 'method_not_found', message: '未知资产构建操作' } }
    const key = String(body.experiment_id), lock = method === 'build'
    if (lock && busy.has(key)) return { ok: false, error: { code: 'conflict', message: '该版本正在构建资产' } }
    if (lock) busy.add(key)
    try {
      const prepared = await prepare(body, signal)
      if (!lock) return { ok: true, value: prepared.value }
      assertPublishable(prepared, body)
      publish(prepared)
      return { ok: true, value: { experiment_id: prepared.source.id, ...prepared.receipt, candidate_sha256: sourceDigest(prepared.source) } }
    } catch (error) { return buildFailure(error, signal) }
    finally { if (lock) busy.delete(key) }
  }
}
