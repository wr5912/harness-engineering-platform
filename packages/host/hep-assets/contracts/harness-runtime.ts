import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { load } from 'js-yaml'
import { businessAgentsRoot } from '../../hep-context/contracts/workspace.ts'
import { BUSINESS_AGENT_ID, BUSINESS_VARIANT_ID } from './business-identity.ts'
import { assertCandidatePath } from './candidate-path.ts'
import { parseHarnessRuntime, type HarnessRuntime } from './harness-runtime-config.ts'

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
  const fixed = /^\.hep\/state\/evaluation-sources\/([a-f0-9]{40})\/([^/]+)\/evolution\/experiments\/([^/]+)\/candidate$/.exec(cached)
  if (!fixed || fixed[2] !== fixed[3]) throw new Error('运行来源必须是所选工作区的业务 Harness 或固定历史 Candidate')
  const [, commit, id] = fixed
  const manifest = JSON.parse(readFileSync(assertCandidatePath(root, `.hep/state/evaluation-sources/${commit}/${id}/snapshot.json`), 'utf8'))
  if (manifest.commit !== commit || manifest.experiment_id !== id) throw new Error('固定评测来源身份不一致')
  assertCandidatePath(root, cached, true)
  return candidate
}

function businessAssetPath(path: string): boolean {
  const [scope, agent, variants, variant, ...more] = path.split('/')
  return scope === 'agents' && Boolean(agent) && BUSINESS_AGENT_ID.test(agent)
    && (variants === undefined || variants === 'variants' && Boolean(variant) && BUSINESS_VARIANT_ID.test(variant) && !more.length)
}

export function resolveHarnessRuntime(assetRoot: string, agentId: string, candidatePath?: string): HarnessRuntime | undefined {
  if (!candidatePath) return undefined
  const candidate = assertRuntimeCandidateOrigin(assetRoot, candidatePath)
  const business = businessAssetPath(relative(businessAgentsRoot(assetRoot), candidate))
    || /^\.hep\/state\/artifacts\/business-sources\/[a-f0-9]{40}\//.test(relative(resolve(assetRoot), candidate))
  const identity = load(readFileSync(assertCandidatePath(business ? candidate : dirname(candidate), business ? 'harness.yaml' : 'change.yaml'), 'utf8'))
  const agent = business && identity && typeof identity === 'object' && !Array.isArray(identity) ? Reflect.get(identity, 'agent') : identity
  if (!agent || typeof agent !== 'object' || Array.isArray(agent)) throw new Error('Harness 运行声明必须是对象')
  if (Reflect.get(agent, business ? 'id' : 'agent_id') !== agentId) throw new Error('运行绑定的来源 Agent 不一致')
  const runtime = parseHarnessRuntime(readFileSync(assertCandidatePath(candidate, 'harness.yaml'), 'utf8'))
  if (!runtime) return undefined
  for (const file of Object.values(runtime.preset_files)) assertCandidatePath(candidate, file)
  for (const file of Object.values(runtime.role_instructions)) assertCandidatePath(candidate, file)
  if (runtime.project_workspace) assertCandidatePath(candidate, runtime.project_workspace.path, true)
  return runtime
}
