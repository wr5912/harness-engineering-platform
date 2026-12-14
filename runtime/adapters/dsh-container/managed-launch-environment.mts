import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deploymentRuntimeEnvironment } from '../../../packages/tooling/hep-deploy/deployment-environment.mts'
import { withoutPlatformInjectedModelCredential } from '../../../packages/host/hep-context/contracts/model-credential.ts'
import { requiredEnvNames, sourceOptionalEnvNames } from './run-record-policy.mts'

type Environment = Record<string, string>
type LaunchContract = {
  required_env_names?: string[]
  optional_env_names?: string[]
  environment_defaults?: Environment
  asset_dependencies?: { environment?: Environment }
  model_policy?: { source?: string; credential_refs?: string[] }
}
type LaunchInput = {
  repository: string
  contract: LaunchContract
  analysis?: string | null
  applied?: Environment | null
  previous?: unknown
  retained?: string[]
  preserveApplied?: boolean
}

const secretFile = 'runtime-environment.secret.json'

function mapping(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function strings(value: unknown): value is Environment {
  return mapping(value) && Object.values(value).every(item => typeof item === 'string' && !item.includes('\0'))
}

function readPrivateEnvironment(file: number): Environment | undefined {
  const status = fstatSync(file)
  if (!status.isFile() || status.nlink !== 1 || status.mode & 0o077) return
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (strings(value)) return value
}

export function readSavedInstanceEnvironment(directory: string, name: string): Environment {
  try {
    const file = openSync(join(directory, secretFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const result = readPrivateEnvironment(file)
      if (result) return result
    } finally { closeSync(file) }
  } catch {}
  throw new Error(`实例 ${name} 的运行环境 secret 缺失或不可读取，原实例未停止`)
}

function launchNames(contract: LaunchContract, analysis?: string | null) {
  return [...new Set([...requiredEnvNames(contract, analysis), ...(analysis ? [] : sourceOptionalEnvNames(contract))])]
}

function launchAssets(contract: LaunchContract, analysis?: string | null) {
  return analysis ? {} : contract.asset_dependencies?.environment ?? {}
}

function processEnvironment() {
  const result = withoutPlatformInjectedModelCredential()
  delete result.HEP_INSTANCE_PREVIEW_KEY
  return result
}

export function declaredLaunchEnvironment({ repository, contract, analysis }: LaunchInput, source?: Environment) {
  const configured = source === undefined ? deploymentRuntimeEnvironment(repository) : {}
  const ambient = source ?? processEnvironment()
  const defaults = contract.environment_defaults ?? {}
  const values = Object.fromEntries(launchNames(contract, analysis).flatMap(name => {
    const value = [configured, ambient, defaults].find(env => Object.hasOwn(env, name))?.[name]
    return value === undefined ? [] : [[name, value]]
  }))
  return { ...values, ...launchAssets(contract, analysis) }
}

export function retainedLaunchEnvironment(contract: LaunchContract, analysis: string | null | undefined, saved: Environment): Environment {
  const names = [...new Set([...launchNames(contract, analysis), ...Object.keys(launchAssets(contract, analysis))])]
  return Object.fromEntries(names.filter(name => Object.hasOwn(saved, name)).map(name => [name, saved[name]]))
}

export function resolveLaunchEnvironment(input: LaunchInput) {
  const { repository, contract, analysis, applied, previous = {}, retained = [], preserveApplied } = input
  if (!mapping(previous)) throw new Error('已登记的实例环境来源无效，请核对实例登记')
  if (preserveApplied && applied) return { values: applied, sources: Object.fromEntries(Object.keys(applied)
    .map(name => [name, Object.hasOwn(previous, name) ? previous[name] : 'instance-legacy'])), changes: [] }
  const saved = applied ?? {}, overrides = new Set(retained), assets = launchAssets(contract, analysis)
  if (retained.some(name => !Object.hasOwn(saved, name))) throw new Error('仅可保留已有实例已保存且仍由来源声明的环境变量')
  const configured = deploymentRuntimeEnvironment(repository), ambient = processEnvironment(), defaults = contract.environment_defaults ?? {}
  if (retained.some(name => Object.hasOwn(assets, name))) throw new Error('资产装载路径由运行计划生成，不能保留为实例环境覆盖')
  const entries = launchNames(contract, analysis).flatMap(name => {
    const previousOrigin = Object.hasOwn(previous, name) ? previous[name] : undefined
    const candidates = [
      ['instance-override', saved, overrides.has(name) || previousOrigin === 'instance-override'],
      ['deployment', configured, true],
      ['instance-legacy', saved, (previousOrigin == null || previousOrigin === 'instance-legacy') && !Object.hasOwn(defaults, name)],
      ['process', ambient, true],
      ['harness-default', defaults, true],
    ] as const
    const active = candidates.find(([, env, allowed]) => allowed && Object.hasOwn(env, name))
    return active ? [[name, active[1][name]!, active[0]] as const] : []
  })
  const values = { ...Object.fromEntries(entries.map(([name, value]) => [name, value])), ...assets }
  const sources = { ...Object.fromEntries(entries.map(([name, , source]) => [name, source])),
    ...Object.fromEntries(Object.keys(assets).map(name => [name, 'asset'])) }
  const changes = [...new Set([...Object.keys(values), ...Object.keys(saved)])].sort().filter(name =>
    (Object.hasOwn(values, name) ? values[name] : undefined) !== (Object.hasOwn(saved, name) ? saved[name] : undefined))
  return { values, sources, changes }
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as LaunchInput & { source?: Environment; directory?: string; name?: string }
    const action = process.argv[2]
    if (action === 'deployment') console.log(JSON.stringify(deploymentRuntimeEnvironment(input.repository)))
    else if (action === 'declared') console.log(JSON.stringify(declaredLaunchEnvironment(input, input.source)))
    else if (action === 'retained') console.log(JSON.stringify(retainedLaunchEnvironment(input.contract, input.analysis,
      readSavedInstanceEnvironment(input.directory!, input.name!))))
    else if (action === 'resolve') console.log(JSON.stringify(resolveLaunchEnvironment(input)))
    else throw new Error('实例启动环境操作无效')
  } catch (error) {
    console.error(error instanceof Error ? error.message : '无法准备实例启动环境')
    process.exitCode = 1
  }
}
