import { join, resolve } from 'node:path'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import { platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { bindBusinessCommandAuthority } from './business.ts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { InstanceRegistry, sitesConfig, workspaceId } from './evaluation-workspace.mts'
import { harnessWorkspacePath, projectWorkspacePath } from './instance-compose.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { selectLaunchRuntimeImage, validateLaunchRuntimeImage } from './managed-instance-launch-image.mts'
import { buildManagedLaunchPlan } from './managed-instance-launch-report.mts'
import { acquireManagedInstanceLifecycleLock, withManagedLaunchLocks } from './managed-instance-host-lock.mts'
import { managedContainerName, managedInstanceDirectory, managedProjectName, scopedManagedProject } from './managed-instance-target.mts'
import { assertManagedReloadCas, confirmManagedUpImage, executeManagedUp } from './managed-instance-up-execution.mts'
import startupPolicy from './instance-startup.json' with { type: 'json' }
import { readSavedInstanceEnvironment, resolveLaunchEnvironment, retainedLaunchEnvironment } from './managed-launch-environment.mts'
import { prepareManagedInstanceLaunch, type ManagedLaunchPrepareOptions } from './managed-launch-prepare.mts'
import { managedProjectOrigin, usesManagedProjectWorkspace } from './managed-project-projection.mts'
import { managedReleaseConfirmation, selectManagedPublishedRelease } from './managed-published-profile.mts'
import type { JsonMap } from './run-record-files.mts'
import { modelPolicySummary, requiredEnvNames } from './run-record-policy.mts'

export type UpOptions = ManagedLaunchPrepareOptions & {
  repo?: string; expected_launch_digest?: string; expected_asset_digest?: string; expected_generation_digest?: string
  retain_runtime_env?: string[]; image_tag?: string; image_id?: string; image_fingerprint?: string; image_platform?: string
  allow_missing_env?: boolean; apply_source_mcp?: boolean; startup_progress?: boolean; evaluation_startup?: boolean
  skip_testing_notice?: boolean
  plugin_release?: string; expected_plugin_profile?: string
}
type PreparedLaunch = Awaited<ReturnType<typeof prepareManagedInstanceLaunch>>
const program = resolve(import.meta.dirname, '../../../..')
const help = '用法：hep instance [--repo 数据根] up --source business:<agent-id>[@<tag>] --mode eval [--name 实例] [--port 端口]\n'
  + '  [--dry-run | --expected-launch-digest SHA256] [--replace] [--source-ref git:COMMIT] [--mcp-fixture FILE]\n'
  + '  [--model-policy FILE] [--business-control FILE] [--workspace-mode read-only|workspace-write]\n'
  + '  [--business-access-mode anonymous|authenticated] [--business-access-protocol http|https-only] [--business-identity-mode development|published]\n'
  + '  [--business-provider-bindings JSON] [--expected-provider-config-sha256 SHA256] [--business-runtime-bundle SHA256|current]\n'
  + '  [--feedback-mode] [--retain-runtime-env NAME] [--expected-source-switch-from SOURCE] [--expected-native-mcp-home-digest SHA256]\n'
  + '  [--image-tag TAG] [--image-id ID] [--image-fingerprint SHA256] [--image-platform PLATFORM]\n'
  + '  [--plugin-release SHA256|none --expected-plugin-profile SHA256]\n'
  + '  [--migrate-home] [--lan-access] [--unsafe-no-auth] [--skip-testing-notice] [--trusted-host HOST] [--allow-missing-env]'
const stringOptions = [
  'source', 'mode', 'name', 'port', 'source-ref', 'mcp-fixture', 'expected-launch-digest', 'expected-source-switch-from',
  'expected-native-mcp-home-digest', 'image-tag', 'image-id', 'image-fingerprint', 'image-platform', 'trusted-host',
  'analysis-workspace', 'plugin-node-modules', 'model-policy', 'business-control', 'business-access-mode', 'business-access-protocol', 'business-identity-mode',
  'business-provider-bindings', 'expected-provider-config-sha256', 'business-runtime-bundle', 'workspace-mode',
  'plugin-release', 'expected-plugin-profile',
] as const
const booleanOptions = [
  'dry-run', 'replace', 'migrate-home', 'allow-missing-env', 'lan-access', 'unsafe-no-auth', 'skip-testing-notice',
  'startup-progress', 'evaluation-startup', 'feedback-mode',
] as const
const choices = {
  'business-access-mode': ['anonymous', 'authenticated'],
  'business-access-protocol': ['http', 'https-only'],
  'business-identity-mode': ['development', 'published'],
  'workspace-mode': ['read-only', 'workspace-write'],
}

function requireUpSelection(source: unknown, mode: unknown) {
  if (source && mode) {
    if (mode !== 'eval' && mode !== 'verification') throw new Error('mode 只能是 eval')
    return
  }
  const missing = [source ? null : '--source', mode ? null : '--mode'].filter(Boolean)
  throw new Error('up 缺少必填参数：' + missing.join('、')
    + (!source ? '\n可用 --source：business:<agent-id> 或 business:<agent-id>@<tag>（以 business-agents/agents/<agent-id>/harness.yaml 为准）' : '')
    + (!mode ? '\n可用 --mode：eval' : ''))
}

function parseUp(argv: string[]): UpOptions | null {
  const { repo, args } = managedInstanceCommandArgs(argv, 'up', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const optionsMap: ParseArgsConfig['options'] = {
    ...Object.fromEntries(stringOptions.map(name => [name, { type: 'string' }] as const)),
    ...Object.fromEntries(booleanOptions.map(name => [name, { type: 'boolean' }] as const)),
    'retain-runtime-env': { type: 'string', multiple: true },
  }
  const input = args.map((arg, index) => (arg === '--source' || arg === '--mode')
    && (args[index + 1] === undefined || args[index + 1]!.startsWith('--')) ? arg + '=' : arg)
  const { values } = parseArgs({ args: input, options: optionsMap })
  const { source, mode, port } = values
  requireUpSelection(source, mode)
  if (typeof port === 'string' && !/^[+-]?\d+$/.test(port.trim())) throw new Error('--port 必须是合法 TCP 端口')
  for (const [field, allowed] of Object.entries(choices)) {
    if (values[field] && !allowed.includes(String(values[field]))) throw new Error(`--${field} 必须是 ${allowed.join(' 或 ')}`)
  }
  const options = Object.fromEntries(Object.entries(values).map(([name, value]) => [name.replaceAll('-', '_'), value]))
  return { ...options, repo, source: String(source), mode: 'verification', port: port === undefined ? undefined : Number(port) }
}

function resolveInstanceEnvironment(dataRoot: string, contract: JsonMap, current: PreparedLaunch['current'], options: UpOptions & { name: string }) {
  const analysis = options.analysis_workspace
  const applied = current?.manifest.runtime_environment_secret === 'runtime-environment.secret.json'
    ? retainedLaunchEnvironment(contract, analysis, readSavedInstanceEnvironment(current.directory, options.name)) : null
  const previous = current && Object.hasOwn(current.manifest, 'runtime_environment_sources')
    ? current.manifest.runtime_environment_sources : {}
  const { values, sources, changes } = resolveLaunchEnvironment({ repository: dataRoot, contract, analysis,
    applied, previous, retained: options.retain_runtime_env })
  Object.assign(contract, { runtime_environment_values: values, runtime_environment_sources: sources, runtime_environment_changes: changes })
}

function prepareManagedPluginSelection(program: string, data: string, options: UpOptions & { name: string }, contract: JsonMap,
  current: PreparedLaunch['current']) {
  const requested = options.plugin_release
  if (options.analysis_workspace || contract.source_kind !== 'business') {
    if (requested !== undefined || options.expected_plugin_profile !== undefined) throw new Error('只有业务 Web 实例可选装发布插件')
    return
  }
  const previous = current?.manifest.plugin_release
  const selected = selectManagedPublishedRelease(program, data, contract.agent_id, requested, previous, Boolean(current))
  if (selected && !contract.native_home) throw new Error('托管发布插件需要使用目录合同中的原生 Web Profile')
  const expected = managedReleaseConfirmation(options.name, contract.agent_id, contract.source_id, previous, selected)
  const needsConfirmation = options.expected_plugin_profile !== undefined || !options.dry_run && requested !== undefined
  if (needsConfirmation && options.expected_plugin_profile !== expected) {
    throw new Error('发布插件选择与预览不符，请重新预览；本次未执行')
  }
  if (selected) contract.published_plugin_selection = selected
  if (current || selected || requested !== undefined) contract.plugin_release = selected?.release ?? null
  if (selected || requested !== undefined || previous) contract.plugin_profile_preview = { expected,
    previous: previous ?? null, release: selected?.release ?? null, packages: selected?.media.packages ?? [] }
}

async function prepareUp(programRoot: string, dataRoot: string, input: UpOptions) {
  bindBusinessCommandAuthority()
  const authority = platformServiceRoot(programRoot)
  const { contract, current, args } = await prepareManagedInstanceLaunch(authority, dataRoot, input)
  const options = { ...input, ...args, requested_port: input.port }
  const saved = input.reload_manifest
  if (saved) {
    Object.assign(options, Object.fromEntries(['lan_access', 'unsafe_no_auth', 'skip_testing_notice', 'trusted_host'].map(key => [key, saved[key]])))
    contract.reload_manifest = saved
    if (saved.mcp_fixture) contract.mcp_fixture = saved.mcp_fixture
  }
  resolveInstanceEnvironment(dataRoot, contract, current, options)
  prepareManagedPluginSelection(authority, dataRoot, options, contract, current)
  const { name, analysis_workspace: analysis, port } = options
  const directory = managedInstanceDirectory(dataRoot, name)
  const registry = new InstanceRegistry(authority, dataRoot)
  const scope = workspaceId(dataRoot) ?? undefined
  const project = current ? managedProjectName(name, current.manifest.project, scope) : scopedManagedProject(name, scope)
  const origin = analysis ? null : managedProjectOrigin(registry, directory, contract)
  const persistent = !analysis && usesManagedProjectWorkspace(contract)
  const writable = persistent && contract.workspace_mode !== 'read-only'
  const business = contract.business_control
  const basePath = business ? `/agents/${contract.agent_id}/instances/${name}/` : readStrictJson(sitesConfig(dataRoot)).assistant
  const workspacePath = analysis ? '/work/evaluation-run' : persistent ? projectWorkspacePath : harnessWorkspacePath
  const required = requiredEnvNames(contract, analysis)
  const values = contract.runtime_environment_values as Record<string, string>
  const runtimeEnvironmentNames = [...new Set([...required, ...(!analysis ? Object.keys(values) : [])])]
  const missing = required.filter(name => !values[name])
  const imageValues = { local_image_tag: options.image_tag, image_id: options.image_id,
    build_fingerprint: options.image_fingerprint, platform: options.image_platform }
  const explicit = Object.fromEntries(Object.entries(imageValues).filter(([, value]) => Boolean(value)))
  const registration = current ? { ...current.manifest, name } : undefined
  const override = selectLaunchRuntimeImage({ dataRoot, current: registration, contract: { mcp_fixture: Boolean(input.mcp_fixture) }, explicit })
  return { authority, options, contract, current, registration, override, registry, name, port, directory, project,
    origin, writable, basePath, workspacePath, required, runtimeEnvironmentNames, missing }
}

export type PreparedManagedUp = Awaited<ReturnType<typeof prepareUp>>
type Up = PreparedManagedUp

async function previewUp(programRoot: string, dataRoot: string, launch: Up) {
  const { options, contract, override, directory, name, port, project, origin, writable, basePath,
    workspacePath, required, runtimeEnvironmentNames, missing } = launch
  const identity = process.env.HEP_INSTANCE_PREVIEW_KEY
    ? await validateLaunchRuntimeImage(programRoot, { action: 'verify', dataRoot, contract, override, replace: true }) : undefined
  confirmManagedUpImage(launch, identity)
  const targetPreset = contract.preset_id
  if (!targetPreset) throw new Error('所选来源未声明可解析的 preset ID，无法确定待评估目标')
  if (!basePath && !contract.business_control) throw new Error('Web 基址未配置')
  const plan = buildManagedLaunchPlan({ stateDir: directory, workspacePath, projectPath: origin?.project_path, workspaceMode: contract.workspace_mode,
    business: contract.business_control, name, port, project, containerName: managedContainerName(name, project),
    mode: options.mode, purpose: 'eval', basePath, webAdapter: join(programRoot, 'apps/web/dsh-adapter'),
    targetPreset, sessionPreset: options.analysis_workspace ? 'scenario-analysis' : targetPreset,
    source: contract, image: contract.image, launchDigest: contract.launch_digest, nativeMcpHome: options.native_mcp_home_edit?.receipt,
    lanAccess: Boolean(options.lan_access), publicAccess: Boolean(options.unsafe_no_auth), skipNotice: Boolean(options.skip_testing_notice),
    trustedHost: options.trusted_host ?? undefined, analysis: Boolean(options.analysis_workspace), nativeMcp: Boolean(contract.native_mcp),
    harnessRuntime: Boolean(contract.harness_runtime), writable, mountDependencies: Boolean(options.plugin_node_modules),
    environment: { required, optional: runtimeEnvironmentNames.filter(name => !required.includes(name)), missing,
      sources: contract.runtime_environment_sources, changes: contract.runtime_environment_changes },
    modelPolicy: modelPolicySummary(contract.model_policy) })
  return { ...plan, ...(contract.plugin_profile_preview ? { plugin_profile: contract.plugin_profile_preview } : {}) }
}

export async function runManagedInstanceUp(programRoot: string, dataRoot: string, input: UpOptions, signal: AbortSignal) {
  const stage = (name: string) => {
    if (input.startup_progress) console.error(startupPolicy.stagePrefix + name)
  }
  const run = async (descriptor?: number) => {
    signal.throwIfAborted()
    stage('prepare')
    if (input.reload_manifest) await assertManagedReloadCas(platformServiceRoot(programRoot), dataRoot, input, signal)
    const launch = await prepareUp(programRoot, dataRoot, input)
    if (input.dry_run) return previewUp(programRoot, dataRoot, launch)
    // 持有宿主端口分配锁时只尝试目标实例锁，避免等待前台 Compose 时阻塞其他实例。
    const release = await acquireManagedInstanceLifecycleLock(dataRoot, launch.directory, 0, signal)
    try { return await executeManagedUp(programRoot, dataRoot, launch, descriptor!, signal, stage) }
    finally { release() }
  }
  if (input.dry_run) return run()
  return withManagedLaunchLocks(dataRoot, { signal, policyWait: input.analysis_workspace ? undefined : 120_000,
    hostWait: 120_000, queueWait: input.evaluation_startup ? startupPolicy.evaluationQueueSeconds * 1000 : undefined, stage }, run)
}

if (import.meta.main) await runManagedInstanceCli({ help, parse: parseUp, execute: async (dataRoot, options, signal) =>
  JSON.stringify(await runManagedInstanceUp(program, dataRoot, options, signal), null, 2) })
