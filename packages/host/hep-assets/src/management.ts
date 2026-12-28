import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import { businessCatalogAsync, businessDetailAsync, businessIdentity, businessListAsync, businessAgentIdentities } from '@harness-engineering-platform/hep-assets/source'
import { readFixedAsset } from './fixed-asset.ts'
import type { AssetOperations } from './assets.ts'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { businessIdentityPath } from '@harness-engineering-platform/hep-assets/business-identity'
import { candidateFiles } from '@harness-engineering-platform/hep-assets/candidate-files'
import { RpcError, agentIdField, failure, ok, optionalString, redact,
  repoRelative, stringField, type JsonMap } from '@harness-engineering-platform/hep-assets/asset-rpc'

type Variant = { source_id: string; agent_id: string; source_commit: string; variant_name: string }
export type AssetViews = {
  listVariants(root: string, signal?: AbortSignal): { variants: Variant[] }
  loadEvaluation(root: string, id: string, signal: AbortSignal | undefined, selector: string): Promise<unknown>
  onChange?: () => void
}

function readYamlMap(root: string, file: string, content?: string): JsonMap {
  if (content === undefined) {
    try { content = readFileSync(file, 'utf8') }
    catch (error) {
      const filesystemCode = (error as NodeJS.ErrnoException).code ?? 'unknown'
      throw new RpcError('asset_read_failed', filesystemCode === 'ENOENT' ? 'YAML 文件不存在' : 'YAML 文件读取失败',
        { path: repoRelative(root, file), filesystem_code: filesystemCode })
    }
  }
  try {
    const value = loadYaml(content) ?? {}
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('YAML 顶层必须是 object')
    return value as JsonMap
  } catch {
    throw new RpcError('asset_read_failed', 'YAML 解析失败', { path: repoRelative(root, file) })
  }
}

function listDirs(file: string): string[] {
  try {
    return readdirSync(file, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function agentDescription(root: string, payload: JsonMap, signal?: AbortSignal) {
  const agentId = agentIdField(payload)
  const selector = optionalString(payload, 'source_id') ?? `business:${agentId}`
  const detail = await businessDetailAsync(root, selector, signal)
  if (detail.id !== agentId) throw new RpcError('invalid_source', '来源不属于该智能体')
  const experimentId = detail.source_id, base = detail.path
  const source = { candidate: base }
  const harness = detail.harness
  const asset = harness.agent && typeof harness.agent === 'object' && !Array.isArray(harness.agent) ? harness.agent as JsonMap : {}
  const loadable = harness.loadable_assets && typeof harness.loadable_assets === 'object' && !Array.isArray(harness.loadable_assets) ? harness.loadable_assets as JsonMap : {}
  const presetRoot = typeof loadable.preset_root === 'string' ? loadable.preset_root : 'dsh/presets'
  const presetId = typeof loadable.preset_id === 'string' ? loadable.preset_id : agentId
  const presetFile = dataPath(base, `${presetRoot}/${presetId}/preset.yml`)
  const preset = existsSync(presetFile) ? readYamlMap(detail.repository, presetFile) : {}
  const workspace = typeof loadable.workspace === 'string' ? loadable.workspace : 'dsh/workspace'
  const prefix = `${workspace}/.agents/skills/`
  const skills = candidateFiles(source.candidate).filter(path => path.startsWith(prefix) && path.endsWith('/SKILL.md')).map(path => {
    const skillId = path.slice(prefix.length, -'/SKILL.md'.length)
    const content = readFileSync(dataPath(base, path), 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
    let fields: JsonMap = {}
    if (frontmatter) {
      try { const value = loadYaml(frontmatter[1]); if (value && typeof value === 'object' && !Array.isArray(value)) fields = value as JsonMap }
      catch {   }
    }
    return { skillId, skillName: typeof fields.name === 'string' ? fields.name : null,
      skillDescription: typeof fields.description === 'string' ? fields.description : null, verification: 'discovered' as const }
  })
  return ok({ agentId, source: { experimentId, basis: 'business-agents' },
    name: typeof asset.name === 'string' ? asset.name : null,
    notes: typeof asset.notes === 'string' ? asset.notes : null,
    description: typeof preset.description === 'string' ? preset.description : null, skills })
}

async function list(root: string, businessVariantList: AssetViews['listVariants'], signal: AbortSignal, catalog: boolean) {
  const source = await (catalog ? businessCatalogAsync(root, signal) : businessListAsync(root, signal))
  const variants = businessVariantList(root, signal).variants
  const agents = source.agents.map(agent => ({ ...agent, source_id: agent.source_id, active_experiment: agent.source_id,
    version_count: agent.versions.length, manifest: { name: agent.name, description: agent.notes, active_experiment: agent.source_id } }))
  const experiments = source.agents.flatMap(agent => {
    const declared = variants.filter(variant => variant.agent_id === agent.id)
    return [
      { id: agent.source_id, agent_id: agent.id, source_id: agent.source_id, label: '当前工作树', is_current: true, change: {} },
      ...agent.versions.filter(version => !declared.some(variant => variant.source_id === version.source_id))
        .map(version => ({ id: version.source_id, agent_id: agent.id, ...version, label: version.tag, is_current: true, change: {} })),
      ...declared.map(variantVersion),
    ]
  })
  return ok({
    schema_version: '1.0',
    root,
    observed_at: new Date().toISOString(),
    agents,
    experiments,
    historical_experiments: [],
    releases: listDirs(join(root, 'releases')).map(id => ({ id, path: `releases/${id}` })),
    source_catalog: { path: `${source.repository}/agents/*/harness.yaml`, schema_version: '2.0', count: agents.length, errors: source.errors },
  })
}

function variantVersion(variant: Variant) {
  return { id: variant.source_id, agent_id: variant.agent_id, source_id: variant.source_id, commit: variant.source_commit,
    label: variant.variant_name, variant_name: variant.variant_name, is_variant: true, is_current: true, change: {} }
}

async function businessManagementDetail(root: string, payload: JsonMap, { listVariants: businessVariantList, loadEvaluation }: AssetViews, signal?: AbortSignal) {
  const id = agentIdField(payload), selector = optionalString(payload, 'source_id') ?? optionalString(payload, 'experiment_id') ?? `business:${id}`
  if (!selector.startsWith('business:') || businessIdentity(selector).id !== id) throw new RpcError('invalid_request', '请选择该业务智能体的当前工作树或 Git tag')
  const value = await businessDetailAsync(root, selector, signal)
  const variants = businessVariantList(root, signal).variants.filter(variant => variant.agent_id === id)
  const variant = variants.find(item => value.source_id === item.source_id)
  const evaluation = await loadEvaluation(root, id, signal, selector).catch(error => ({ path: `agents/${id}/evaluation.md`, cases: [], error: redact((error as Error).message) }))
  return ok({ ...value, source_id: value.source_id, agent: { id, name: value.name, manifest: { description: value.notes } },
    experiment: variant ? variantVersion(variant) : { id: value.source_id, agent_id: id, change: {} }, evaluation,
    editable_files: value.files.map(path => `${businessIdentityPath(businessIdentity(value.source_id))}/${path}`), candidate_sha256: value.digest.slice(7),
    versions: [...value.versions.filter(version => !variants.some(item => item.source_id === version.source_id))
      .map(version => ({ id: version.source_id, agent_id: id, ...version })), ...variants.map(variantVersion)],
    baseline: { ref: value.commit ? `git:${value.commit}` : null }, verification: { runs: [] } })
}

async function editBusinessAsset(action: string, body: JsonMap, assets: () => AssetOperations, onChange?: () => void) {
  const selector = optionalString(body, 'source_id') ?? optionalString(body, 'experiment_id') ?? ''
  if (!selector.startsWith('business:')) throw new RpcError('retired', '请选择 business-agents 中的 Harness 资产')
  if (action === 'edit/read') return ok(assets().inspectFile(selector, stringField(body, 'path')))
  if (action !== 'edit/preview' && action !== 'edit/apply') return
  const operations = assets()
  const result = await (action === 'edit/preview' ? operations.previewChanges : operations.applyChanges)(selector, body.edits as JsonMap[])
  if (action === 'edit/apply') onChange?.()
  return ok(result)
}

export function createAssetRequest(root: string, views: AssetViews) {
  return async (endpoint: string, body: JsonMap, signal: AbortSignal, assets: () => AssetOperations) => {
    try {
      if (endpoint.startsWith('edit/')) return await editBusinessAsset(endpoint, body, assets, views.onChange)
      if (endpoint.startsWith('documents/') && endpoint !== 'documents/read') {
        return ok(assets().documentOperation(endpoint.slice('documents/'.length), body))
      }
      switch (endpoint) {
        case 'business/list': return ok(await assets().listAgents(body.view === 'catalog'))
        case 'business/detail': return ok(await assets().readAgent(optionalString(body, 'source') ?? agentIdField(body)))
        case 'business/read': return ok(assets().readFile(optionalString(body, 'source') ?? agentIdField(body), stringField(body, 'path')))
        case 'business/quality': {
          const offset = body.offset ?? 0
          const expectedWorktree = optionalString(body, 'expected_worktree_sha256')
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
            || (expectedWorktree !== undefined && !/^[a-f0-9]{64}$/u.test(expectedWorktree)) || (offset > 0 && !expectedWorktree)) {
            throw new RpcError('invalid_request', '续读须使用回执的下一页偏移和工作树摘要')
          }
          return ok(await assets().checkAgentQuality(agentIdField(body), { path: optionalString(body, 'path'), offset, expectedWorktree }))
        }
        case 'research/read-reference': return ok(assets().describeKnowledge(body.topic))
        case 'list': return await list(root, views.listVariants, signal, body.view === 'catalog')
        case 'identity':
          if (Object.keys(body).length) throw new RpcError('invalid_request', '智能体身份目录不接受查询参数')
          return ok(businessAgentIdentities(root, signal))
        case 'description': return await agentDescription(root, body, signal)
        case 'detail': return await businessManagementDetail(root, body, views, signal)
        case 'assets/read-fixed': return await readFixedAsset(root, body, signal)
        default: return undefined
      }
    } catch (error) {
      if (error instanceof RpcError || error instanceof AssetOperationError) return failure(error)
      throw error
    }
  }
}
