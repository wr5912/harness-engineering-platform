import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { reloadReadOnlyPlan, reloadSnapshot } from './managed-instance-reload-snapshot.mts'
import { readManagedInstanceTarget } from './managed-instance-target.mts'
import { runManagedInstanceUp, type UpOptions } from './managed-instance-up.mts'
import { UncertainManagedReplacement } from './managed-instance-up-execution.mts'

type Json = Record<string, any>
type ReloadOptions = { repo?: string; names: string[]; dryRun?: boolean; applySourceMcp?: boolean; modelPolicy?: string;
  assetDigests: string[]; generationDigests: string[]; launchDigests: string[]; retainedSource?: string; retainedPlanDigest?: string;
  pluginRelease?: string; pluginProfileDigests?: string[] }
type ReloadReceipt = { name: string; ok: boolean; value?: Json; status?: 'unknown' | 'not_executed'; error?: string }

const program = resolve(import.meta.dirname, '../../../..')
const digest = /^sha256:[a-f0-9]{64}$/
const help = '用法：hep instance [--repo 数据根] reload <实例>... [--dry-run | --expected-asset-digest SHA256 --expected-generation-digest SHA256]\n'
  + '  [--expected-launch-digest SHA256] [--apply-source-mcp] [--model-policy FILE]\n'
  + '  [--plugin-release SHA256|none --expected-plugin-profile SHA256]\n'
  + '  [--retain-loaded-managed DIRECTORY@COMMIT --expected-retained-plan-digest SHA256]'

function argumentsForReload(argv: string[]): ReloadOptions | null {
  const { repo, args } = managedInstanceCommandArgs(argv, 'reload', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    'dry-run': { type: 'boolean' }, 'apply-source-mcp': { type: 'boolean' }, 'model-policy': { type: 'string' },
    'expected-asset-digest': { type: 'string', multiple: true }, 'expected-generation-digest': { type: 'string', multiple: true },
    'expected-launch-digest': { type: 'string', multiple: true }, 'retain-loaded-managed': { type: 'string' },
    'expected-retained-plan-digest': { type: 'string' },
    'plugin-release': { type: 'string' }, 'expected-plugin-profile': { type: 'string', multiple: true },
  } })
  if (!positionals.length) throw new Error(help)
  return { repo, names: positionals, dryRun: values['dry-run'], applySourceMcp: values['apply-source-mcp'], modelPolicy: values['model-policy'],
    assetDigests: values['expected-asset-digest'] ?? [], generationDigests: values['expected-generation-digest'] ?? [],
    launchDigests: values['expected-launch-digest'] ?? [], retainedSource: values['retain-loaded-managed'],
    retainedPlanDigest: values['expected-retained-plan-digest'], pluginRelease: values['plugin-release'],
    pluginProfileDigests: values['expected-plugin-profile'] ?? [] }
}

function checkOrdinaryReload(options: ReloadOptions) {
  if (options.retainedPlanDigest !== undefined) throw new Error('保留目录计划摘要只能用于按已装载目录复启')
  if (new Set(options.names).size !== options.names.length) throw new Error('批量重载不能包含重复目标')
  if ([options.assetDigests, options.generationDigests, options.launchDigests, options.pluginProfileDigests ?? []]
    .some(values => values.length && values.length !== options.names.length)) {
    throw new Error('批量重载的预览摘要数量必须与目标数量相同')
  }
}

class ReloadExecutionError extends Error {
  readonly uncertain: boolean

  constructor(message: string, uncertain = false) {
    super(message)
    this.uncertain = uncertain
  }
}

const defaultReloadError = '重载未完成；请核对实例状态与最后加载回执后重新预览'
const uncertainReloadError = '实际加载尚未核验，请先查询状态'
const pausedReloadError = '前一目标重载结果尚未核验，已暂停后续派发；请先查询状态'

async function applyReloadProjection(programRoot: string, dataRoot: string, manifest: Json,
  expected: ReturnType<typeof launchDigests>, preview: boolean, options: ReloadOptions, signal: AbortSignal) {
  const { name, mode, port, mounts, business_control: business, mcp_fixture: fixture } = manifest
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('实例缺少原端口，不能精确重载')
  const launch: UpOptions = { source: manifest.source_id, source_ref: manifest.source_ref, mode, name, port, replace: true,
    analysis_workspace: mounts?.analysis_workspace, plugin_node_modules: mounts?.plugin_node_modules,
    business_control: business?.launch_config_file || business?.config_file, model_policy: options.modelPolicy, dry_run: preview,
    apply_source_mcp: options.applySourceMcp, reload_manifest: manifest, expected_launch_digest: expected.launch,
    expected_asset_digest: expected.asset, expected_generation_digest: expected.generation,
    plugin_release: options.pluginRelease, expected_plugin_profile: expected.pluginProfile,
    trusted_host: manifest.trusted_host, lan_access: manifest.lan_access, unsafe_no_auth: manifest.unsafe_no_auth,
    skip_testing_notice: manifest.skip_testing_notice }
  const deadline = AbortSignal.timeout(1_800_000)
  const launchSignal = AbortSignal.any([signal, deadline])
  let scratch: ReturnType<typeof allocatePublicationScratch> | undefined
  try {
    if (fixture) {
      scratch = allocatePublicationScratch(dataRoot)
      launch.mcp_fixture = join(scratch.path, 'fixture.json')
      const connections = fixture.connections.map(({ field: _field, ...connection }: Json) => connection)
      writeFileSync(launch.mcp_fixture, JSON.stringify({ schema_version: 1, mode: 'mock', connections }), { mode: 0o600 })
    }
    return await runManagedInstanceUp(programRoot, dataRoot, launch, launchSignal)
  } catch (error) {
    signal.throwIfAborted()
    throw new ReloadExecutionError(redactInstanceText((error as Error).message || defaultReloadError),
      deadline.aborted || error instanceof UncertainManagedReplacement)
  } finally {
    scratch?.close()
  }
}

function launchDigests(snapshot: Awaited<ReturnType<typeof reloadSnapshot>>, options: ReloadOptions, index: number, managedPreview: boolean) {
  const asset = managedPreview ? snapshot.status.current_digest : options.assetDigests[index]
  const generation = managedPreview ? snapshot.status.generation_digest : options.generationDigests[index]
  if (!asset || !generation) throw new Error('重载必须提供预览的 --expected-asset-digest 与 --expected-generation-digest')
  if (!digest.test(asset) || !digest.test(generation)) throw new Error('重载预览摘要无效')
  if (snapshot.status.current_digest !== asset || snapshot.status.generation_digest !== generation) {
    throw new Error('资产来源或运行代次已变化，请重新预览重载；本次未执行')
  }
  return { asset, generation, launch: options.launchDigests[index], pluginProfile: options.pluginProfileDigests?.[index] }
}

async function reloadOne(programRoot: string, dataRoot: string, options: ReloadOptions, index: number, signal: AbortSignal): Promise<Json> {
  const snapshot = await reloadSnapshot(programRoot, dataRoot, options.names[index]!, signal)
  const preview = Boolean(options.dryRun && (process.env.HEP_INSTANCE_PREVIEW_KEY || options.pluginRelease !== undefined))
  const plan = reloadReadOnlyPlan(snapshot, Boolean(options.applySourceMcp))
  if (options.dryRun && !preview) return plan
  const expected = launchDigests(snapshot, options, index, preview)
  const value: Json = await applyReloadProjection(programRoot, dataRoot, snapshot.target.manifest, expected, preview, options, signal)
  if (!preview) return value
  const keys = ['launch_digest', 'image_id', 'runtime_environment_sources', 'runtime_environment_changes', 'missing_env_names', 'plugin_profile']
  return { ...plan, ...Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])) }
}

function uncertainAfterReload(programRoot: string, dataRoot: string, name: string, error: unknown, signal: AbortSignal) {
  if (error instanceof ReloadExecutionError && error.uncertain) return true
  try {
    const record = readManagedInstanceTarget(programRoot, dataRoot, name, signal).manifest as Json
    return ['running', 'unknown'].includes(record.asset_reload_attempt?.status)
  } catch {
    signal.throwIfAborted()
    return true
  }
}

export async function runOrdinaryReload(programRoot: string, dataRoot: string, options: ReloadOptions, signal: AbortSignal) {
  checkOrdinaryReload(options)
  const items: ReloadReceipt[] = []
  for (const [index, name] of options.names.entries()) {
    signal.throwIfAborted()
    let uncertain
    try {
      const value = await reloadOne(programRoot, dataRoot, options, index, signal)
      uncertain = !options.dryRun && value.asset_status?.status !== 'current'
      items.push(uncertain ? { name, ok: false, value, status: 'unknown', error: uncertainReloadError } : { name, ok: true, value })
    } catch (error) {
      signal.throwIfAborted()
      const message = redactInstanceText((error as Error).message || defaultReloadError)
      items.push({ name, ok: false, error: message })
      console.error(message.startsWith('dsh-dev failed: ') ? message : 'dsh-dev failed: ' + message)
      uncertain = uncertainAfterReload(programRoot, dataRoot, name, error, signal)
    }
    if (uncertain) {
      items.push(...options.names.slice(index + 1).map(name => ({ name, ok: false as const, status: 'not_executed' as const, error: pausedReloadError })))
      break
    }
  }
  const ok = items.every(item => item.ok)
  return { ok, value: items.length === 1 && ok ? items[0]!.value : { items, partial_success: items.some(item => item.ok) && !ok } }
}

async function runReload(dataRoot: string, options: ReloadOptions, signal: AbortSignal) {
  if (options.retainedSource !== undefined) {
    if (options.pluginRelease !== undefined || options.pluginProfileDigests?.length) throw new Error('保留已装载目录复启时必须沿用当前插件 Profile')
    const { runRetainedReload } = await import('./managed-instance-retained-reload.mts')
    return JSON.stringify(await runRetainedReload(program, dataRoot, { ...options, retainedSource: options.retainedSource }, signal))
  }
  const result = await runOrdinaryReload(program, dataRoot, options, signal)
  if (result.ok) return JSON.stringify(result.value)
  console.log(JSON.stringify(result.value))
  return 1
}

if (import.meta.main) await runManagedInstanceCli({ help, parse: argumentsForReload, execute: runReload })
