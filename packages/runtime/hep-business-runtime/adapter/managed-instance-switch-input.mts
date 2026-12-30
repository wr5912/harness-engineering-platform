import { businessSourceIdentity } from './evaluation-workspace.mts'
import { launchAssetDependencies } from './managed-launch-dependencies.mts'
import { requiredEnvNames } from './run-record-policy.mts'
import { readSavedInstanceEnvironment, resolveLaunchEnvironment, retainedLaunchEnvironment } from './managed-launch-environment.mts'
import { resolveSource } from './source-contract.mts'
export { verifySelectedLegacyMcp as verifySwitchedLegacyMcp } from './evaluation-execution-plugins.mts'

type Json = Record<string, any>

export function switchedEnvironment(dataRoot: string, directory: string, manifest: Json) {
  const analysis = manifest.mounts?.analysis_workspace
  const contract = { ...manifest, model_policy: { ...manifest.model_policy, credential_refs: manifest.model_policy?.credential_env_names ?? [] } }
  const required = requiredEnvNames(contract, analysis)
  const applied = manifest.runtime_environment_secret === 'runtime-environment.secret.json'
    ? retainedLaunchEnvironment(contract, analysis, readSavedInstanceEnvironment(directory, manifest.name)) : undefined
  const { values, sources } = resolveLaunchEnvironment({ repository: dataRoot, contract, analysis, applied,
    previous: Object.hasOwn(manifest, 'runtime_environment_sources') ? manifest.runtime_environment_sources : {}, preserveApplied: true })
  const missing = required.filter(name => !Object.hasOwn(values, name) || !values[name])
  if (missing.length) throw new Error('以下运行时环境变量未注入，按 fail-closed 拒绝启动：' + missing.join('、') + '（配置部署环境，或在首次启动时按声明注入）')
  return { values, sources }
}

export function registeredInstanceSource(dataRoot: string, manifest: Json): Json {
  const source = manifest.source_id
  if (typeof source !== 'string' || !source.startsWith('business:')) {
    throw new Error('incompatible legacy source: experiment/Candidate 来源已停用，请使用 business:<agent-id>')
  }
  const [, variant] = businessSourceIdentity(source)
  const sourceRef = manifest.source_ref
  const selector = sourceRef && !variant ? source.split('@', 1)[0] + '@' + sourceRef.replace(/^git:/, '') : source
  const contract = resolveSource(selector, { repo: dataRoot, sourceRef })
  return { ...contract, source_id: source, ...(contract.source_id !== source ? { dependency_source_id: contract.source_id } : {}) }
}

export function switchedSource(dataRoot: string, manifest: Json) {
  const contract = registeredInstanceSource(dataRoot, manifest)
  const dependencies = launchAssetDependencies(dataRoot, contract)
  if (dependencies) contract.asset_dependencies = dependencies
  return contract
}
