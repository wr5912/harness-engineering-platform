import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  decodeAnalysisText as decode, hasAnalysisEvidence as materialRef, normalizeAnalysisPath as analysisRelative,
  readAnalysisJson as safeJson, readAnalysisLines, readAnalysisText as readText, validateAnalysis as validateScenario,
} from '@harness-engineering-platform/hep-evaluation/scenario-analysis'
import { hasPositiveTokenUsage } from '../../../host/hep-evaluation/contracts/model-attempts.ts'
import { digest as sha256, isObject as object, objectKeysAre as exact, pathInfo as stat, textValue as nonempty,
  type JsonMap as Fields } from './run-record-files.mts'
import { analysisModelPolicy, modelPolicy } from './run-record-policy.mts'
import { assetRoot } from './evaluation-workspace.mts'
import { resolveSource } from './source-contract.mts'

const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const digestPattern = /^[0-9a-f]{64}$/
const routeFields = new Set(['provider', 'model', 'maxTokens', 'reasoningEffort'])
function routeKey(route: Fields) { return JSON.stringify([route.provider, route.model]) }
function checkedRoute(route: unknown) {
  if (!object(route) || Object.keys(route).some(key => !routeFields.has(key)) || !nonempty(route.provider) ||
    !nonempty(route.model) || ('maxTokens' in route && (!Number.isInteger(route.maxTokens) || route.maxTokens < 1)) ||
    ('reasoningEffort' in route && typeof route.reasoningEffort !== 'string')) throw new Error('target-route-invalid')
  return route
}

export function reviewRoute(runDir: string, inputs: Fields) {
  const contract = inputs.review_contract
  if (!exact(contract, ['schema_version', 'effect_scope', 'source_scope', 'model_route',
    'model_policy_sha256', 'model_policy_snapshot']) || contract.schema_version !== 1 ||
    contract.effect_scope !== 'business-evidence' || contract.source_scope !== 'frozen-harness') {
    throw new Error('review-contract-invalid')
  }
  const snapshot = contract.model_policy_snapshot
  if (!exact(snapshot, ['path', 'sha256']) || snapshot.path !== 'evidence/analysis/model-policy.json' ||
    typeof snapshot.sha256 !== 'string' || !digestPattern.test(snapshot.sha256)) throw new Error('review-policy-snapshot-invalid')
  if (!materialRef(runDir, snapshot.path)) throw new Error('review-policy-snapshot-missing')
  const bytes = readFileSync(join(runDir, snapshot.path))
  if (sha256(bytes) !== snapshot.sha256) throw new Error('review-policy-snapshot-mismatch')
  let policy: Fields
  try {
    const raw = JSON.parse(decode(bytes))
    if (!object(raw)) throw new Error('review-policy-snapshot-invalid')
    policy = analysisModelPolicy(raw.agent_id, modelPolicy(raw, raw.agent_id, 'platform', raw.manifest_sha256))
  } catch (error) { throw new Error('review-policy-snapshot-invalid', { cause: error }) }
  if (policy.sha256 !== contract.model_policy_sha256 || !equal(policy.default, contract.model_route) || !policy.default) {
    throw new Error('review-policy-identity-mismatch')
  }
  return policy.default as Fields
}

function readFrozenRoleMatrix(runDir: string, inputs: Fields, declared: Fields): unknown {
  if (Object.hasOwn(inputs, 'managed_role_snapshot')) {
    const path = inputs.managed_role_snapshot
    if (path !== 'evidence/managed/role-tool-matrix.yaml') throw new Error('target-local-routes-invalid')
    if (!materialRef(runDir, path)) throw new Error('target-local-routes-missing')
    return readText(join(runDir, path))
  }
  const harness = safeJson(join(runDir, 'evidence/analysis/harness.json'))
  if (!object(harness) || !Array.isArray(harness.files) || !harness.files.every(object)) throw new Error('target-local-routes-invalid')
  const candidates = harness.files.filter(item => item.tree === 'managed' && item.path === 'role-tool-matrix.yaml')
  if (candidates.length !== 1) throw new Error('target-local-routes-missing')
  if (candidates[0].sha256 !== declared.sha256) throw new Error('target-local-routes-digest-mismatch')
  return candidates[0].content
}

function roleMatrixRoutes(content: unknown, declared: Fields) {
  if (typeof content !== 'string' || Buffer.byteLength(content) !== declared.size || sha256(content) !== declared.sha256) {
    throw new Error('target-local-routes-digest-mismatch')
  }
  let matrix: any
  try { matrix = yaml.load(content) } catch (error) { throw new Error('target-local-routes-invalid', { cause: error }) }
  if (!object(matrix)) throw new Error('target-local-routes-invalid')
  if (!Object.hasOwn(matrix, 'runtime_capabilities')) return new Set<string>()
  if (!object(matrix.runtime_capabilities) || !Array.isArray(matrix.runtime_capabilities.local_model_routes)) {
    throw new Error('target-local-routes-invalid')
  }
  return new Set<string>(matrix.runtime_capabilities.local_model_routes.map((route: unknown) => {
    if (!exact(route, ['provider', 'model'])) throw new Error('target-local-routes-invalid')
    return routeKey(checkedRoute(route))
  }))
}

function targetSessionEvents(path: string, sessionId: unknown) {
  if (!stat(path)?.isFile()) throw new Error('target-trace-invalid')
  const rows = readAnalysisLines(path).filter(line => line.trim()).map(line => JSON.parse(line))
  if (rows.some(row => !object(row) || typeof row.session_log !== 'string' || !object(row.event))) {
    throw new Error('target-trace-invalid')
  }
  const sessions = rows.filter(row => row.event.type === 'session')
  const roots = sessions.filter(row => !row.event.parentSession)
  const root = roots[0]
  if (roots.length !== 1 || !nonempty(root?.event.id) || (root.event.delegationDepth ?? 0) !== 0 ||
    (sessionId != null && root.event.id !== sessionId) || sessions.filter(row => row.session_log === root.session_log).length !== 1) {
    throw new Error('target-session-invalid')
  }
  const events = rows.filter(row => row.session_log === root.session_log && row.event.type !== 'session').map(row => row.event)
  if (events.some(event => !Number.isSafeInteger(event.seq) || event.seq < 0) || new Set(events.map(event => event.seq)).size !== events.length) {
    throw new Error('target-trace-invalid')
  }
  return events.sort((a, b) => a.seq - b.seq)
}

function nativeModelRoutes(path: string, sessionId: unknown, local: Set<string>) {
  const events = targetSessionEvents(path, sessionId)
  const routes: Fields[] = []
  const select = (route: Fields, positive = false, negative = false) => {
    if (positive && negative) throw new Error('target-route-evidence-conflict')
    if (!negative && (positive || !local.has(routeKey(route)))) routes.push(route)
  }
  let header: Fields | null = null, settled = false
  for (const event of events) {
    if (event.type === 'request/header') {
      if (header && !settled) select(header)
      header = checkedRoute(event.data?.header?.config)
      settled = false
      continue
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const data = event.data ?? {}
    if (!object(data)) throw new Error('target-trace-invalid')
    const source = data.message?.source
    let route = header
    if (source?.kind === 'model') {
      const identity = checkedRoute({ provider: source.provider, model: source.model })
      if (!header || routeKey(header) !== routeKey(identity)) route = identity
    }
    if (!route) throw new Error('target-route-missing')
    const samples = Array.isArray(data.stream) ? data.stream.filter(item => item?.chunk?.type === 'usage').map(item => item.chunk.usage) : []
    const positive = data.model_invocation === true || [data.usage, ...samples].some(hasPositiveTokenUsage)
    select(route, positive, data.model_invocation === false)
    settled = true
  }
  if (header && !settled) select(header)
  return routes
}

function frozenLocalRoutes(runDir: string) {
  const lock = join(runDir, 'inputs.lock.json')
  if (!stat(lock)) return new Set<string>()
  const inputs = safeJson(lock)
  if (!object(inputs) || !object(inputs.harness_trees ?? {})) throw new Error('target-local-routes-invalid')
  const managed = inputs.harness_trees?.managed ?? {}
  const files = managed.files ?? []
  if (!object(managed) || !Array.isArray(files) || !files.every(object)) throw new Error('target-local-routes-invalid')
  const declared = files.filter(item => item.path === 'role-tool-matrix.yaml')
  if (!declared.length && !Object.hasOwn(inputs, 'managed_role_snapshot')) return new Set<string>()
  if (declared.length !== 1) throw new Error('target-local-routes-missing')
  return roleMatrixRoutes(readFrozenRoleMatrix(runDir, inputs, declared[0]), declared[0])
}

function caseRoutes(runDir: string, item: Fields, local: Set<string>) {
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(item.case_id)) throw new Error('target-route-missing')
  const dir = join(runDir, 'evidence', item.case_id)
  const value = safeJson(join(dir, 'response.json'))
  if (!object(value)) throw new Error('target-route-missing')
  const response = Object.hasOwn(value, 'response') ? value.response : value
  if (response !== null && !object(response)) throw new Error('target-route-missing')
  const trace = join(dir, 'trace.jsonl')
  if (stat(trace)) return nativeModelRoutes(trace, response?.session_id, local)
  if (response === null) return []
  if (!Array.isArray(response.turns)) throw new Error('target-route-missing')
  const routes: Fields[] = []
  for (const turn of response.turns) {
    if (!object(turn) || turn.route == null) continue
    const route = checkedRoute(turn.route)
    if (!local.has(routeKey(route))) routes.push(route)
  }
  return routes
}

export function targetRoute(runDir: string, cases: Fields[]) {
  const local = frozenLocalRoutes(runDir)
  const routes = cases.flatMap(item => caseRoutes(runDir, item, local))
  if (!routes.length) throw new Error('target-route-missing')
  if (!routes.every(route => equal(route, routes[0]))) throw new Error('target-route-mixed')
  return routes[0]
}

const protectedPath = (path: string) => path.split('/').some(part =>
  part === '.env' || part.startsWith('.env.') || part.endsWith('.llm-api-key'))

function frozenReview(inputs: Fields) {
  const review = inputs.harness_review
  const generated = new Map<string, Fields>(), identities = new Map<string, string>()
  if (review == null) return { generated, identities, sources: [] as Fields[] }
  if (!object(review) || review.schema_version !== 1 || !Array.isArray(review.generated) || !Array.isArray(review.sources)) {
    throw new Error('invalid-harness-review-contract')
  }
  if (review.generated.length && review.candidate_sha256 !== inputs.candidate_sha256) throw new Error('harness-review-candidate-mismatch')
  for (const item of review.generated) {
    const path = analysisRelative(item?.path)
    if (generated.has(path) || item.build?.source_inputs_version !== 1 || item.sha256 !== item.build?.esm_sha256) {
      throw new Error('invalid-generated-build-identity')
    }
    generated.set(path, item)
  }
  const sources: Fields[] = review.sources
  for (const source of sources) {
    if (!['candidate', 'platform'].includes(source?.origin) || typeof source.content !== 'string' || sha256(source.content) !== source.sha256) {
      throw new Error('harness-review-source-mismatch')
    }
    if (protectedPath(analysisRelative(source.path))) throw new Error('harness-review-protected-source')
    const key = JSON.stringify([source.origin, source.path])
    if (identities.has(key)) throw new Error('harness-review-source-duplicate')
    identities.set(key, source.sha256)
  }
  for (const item of generated.values()) {
    for (const [key, origin] of [['source_files', 'candidate'], ['platform_sources', 'platform']]) {
      const files = item.build[key]
      if (!Array.isArray(files) || !files.length || files.some(file => identities.get(JSON.stringify([origin, file.path])) !== file.sha256)) {
        throw new Error('harness-review-source-incomplete')
      }
    }
  }
  return { generated, identities, sources }
}

export function lockedHarness(inputs: Fields, options: { repo?: string } = {}) {
  const contract = resolveSource(inputs.source_id, { repo: options.repo ?? assetRoot(), sourceRef: inputs.source_ref })
  const reviewing = inputs.harness_review != null
  const { generated, identities, sources } = frozenReview(inputs)
  const candidate = reviewing ? dirname(contract.candidate_root) : null
  const result: Fields[] = [], seen = new Set<string>()
  for (const tree of ['workspace', 'presets', 'managed']) {
    const root = contract[tree]
    for (const item of inputs.harness_trees[tree].files) {
      const entry = readLockedEntry(tree, root, item)
      if (!entry) continue
      if (reviewing) entry.classification = 'source'
      if (candidate) applyBuildIdentity(entry, candidate, join(root, item.path), { seen, identities, generated })
      result.push(entry)
    }
  }
  if (generated.size) throw new Error('generated-build-artifact-not-loaded')
  for (const source of sources) {
    if (source.origin === 'candidate' && seen.has(source.path)) continue
    result.push({ tree: source.origin, path: source.path, sha256: source.sha256, content: source.content, classification: 'source' })
  }
  return result
}

export function validateAnalysis(value: unknown, runDir: string, rows: Fields[], inputs: Fields, options: { repo?: string } = {}) {
  return validateScenario(value, runDir, rows, inputs, {
    reviewRoute,
    targetRoute,
    lockedHarness: frozen => lockedHarness(frozen, options),
  })
}

function readLockedEntry(tree: string, root: string, item: Fields): Fields | undefined {
  if (typeof item.path !== 'string' || item.path !== analysisRelative(item.path)) throw new Error('invalid-harness-lock-path')
  if (!materialRef(root, item.path)) throw new Error('harness-lock-file-missing')
  const bytes = readFileSync(join(root, item.path))
  if (bytes.length !== item.size || sha256(bytes) !== item.sha256) throw new Error('harness-lock-digest-mismatch')
  if (protectedPath(item.path)) return undefined
  const entry: Fields = { tree, path: item.path, sha256: item.sha256 }
  try { entry.content = decode(bytes) } catch { Object.assign(entry, { content: null, binary: true }) }
  return entry
}

function applyBuildIdentity(entry: Fields, candidate: string, path: string,
  { seen, identities, generated }: Pick<ReturnType<typeof frozenReview>, 'identities' | 'generated'> & { seen: Set<string> }) {
  const ref = relative(candidate, path).split(sep).join('/')
  if (ref === '..' || ref.startsWith('../')) throw new Error('invalid-harness-lock-path')
  seen.add(ref)
  const identity = identities.get(JSON.stringify(['candidate', ref]))
  if (identity && identity !== entry.sha256) throw new Error('harness-review-source-mismatch')
  const built = generated.get(ref)
  if (!built) return
  generated.delete(ref)
  if (built.sha256 !== entry.sha256) throw new Error('generated-build-artifact-mismatch')
  Object.assign(entry, { classification: 'generated', content: null, build: built.build,
    representation: '受控构建制品；已核验实际字节与构建身份，审读全部对应源码及此构建记录。' })
}
