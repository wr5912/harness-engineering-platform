import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { businessAgentsRoot } from '../../hep-context/contracts/workspace.ts'
import { BUSINESS_AGENT_ID, BUSINESS_VARIANT_ID } from './business-identity.ts'
import { assertCandidatePath } from './candidate-path.ts'
import { parseHarnessRuntime, readHarnessDeclaration, type HarnessRuntime } from './harness-runtime-config.ts'

export { parseHarnessRuntime, type HarnessModelSelection, type HarnessRuntime } from './harness-runtime-config.ts'

export function assertRuntimeCandidateOrigin(assetRoot: string, candidatePath: string): string {
  const candidate = resolve(candidatePath), root = resolve(assetRoot)
  const business = businessAgentsRoot(assetRoot), businessPath = relative(business, candidate)
  if (businessAssetPath(businessPath)) {
    assertCandidatePath(business, businessPath, true)
    return candidate
  }
  const cached = relative(root, candidate)
  if (/^\.hep\/state\/artifacts\/business-sources\/[a-f0-9]{40}\/([a-z0-9-]+)\/agents\/\1$/.test(cached)) {
    assertCandidatePath(root, cached, true)
    return candidate
  }
  const variant = /^\.hep\/state\/artifacts\/business-sources\/[a-f0-9]{40}\/_variants\/([^/]+)\/([^/]+)\/agents\/([^/]+)$/.exec(cached)
  if (variant && variant[1] === variant[3] && BUSINESS_AGENT_ID.test(variant[1]) && BUSINESS_VARIANT_ID.test(variant[2])) {
    assertCandidatePath(root, cached, true)
    return candidate
  }
  throw new Error('运行来源必须是所选工作区的业务 Harness 或其固定 Git 快照')
}

function businessAssetPath(path: string): boolean {
  const [scope, agent, variants, variant, ...more] = path.split('/')
  return scope === 'agents' && Boolean(agent) && BUSINESS_AGENT_ID.test(agent)
    && (variants === undefined || variants === 'variants' && Boolean(variant) && BUSINESS_VARIANT_ID.test(variant) && !more.length)
}

export function resolveHarnessRuntime(assetRoot: string, agentId: string, candidatePath?: string): HarnessRuntime | undefined {
  if (!candidatePath) return undefined
  const candidate = assertRuntimeCandidateOrigin(assetRoot, candidatePath)
  const text = readFileSync(assertCandidatePath(candidate, 'harness.yaml'), 'utf8')
  const harness = readHarnessDeclaration(text)
  if (harness.agent?.id !== agentId) throw new Error('运行绑定的来源 Agent 不一致')
  if (harness.schema_version !== '3.0' || harness.loadable_assets?.home !== 'dsh-home') {
    throw new Error('运行绑定须使用 Harness v3 和 dsh-home/')
  }
  const runtime = parseHarnessRuntime(text)
  if (!runtime) return undefined
  for (const file of Object.values(runtime.preset_files)) assertCandidatePath(candidate, file)
  for (const file of Object.values(runtime.role_instructions)) assertCandidatePath(candidate, file)
  if (runtime.project_workspace) assertCandidatePath(candidate, runtime.project_workspace.path, true)
  return runtime
}
