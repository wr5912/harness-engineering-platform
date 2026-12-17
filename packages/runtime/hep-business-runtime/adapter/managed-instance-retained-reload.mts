import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { allocatePublicationScratch, ensurePublicationParent, withPublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { inspectAssets } from './instance-assets.mts'
import { digest, type AssetFile } from './instance-assets.ts'
import { captureCompose } from './instance-execution.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { acquireManagedInstanceLock } from './managed-instance-host-lock.mts'
import { waitForManagedInstanceListener } from './managed-instance-listener.mts'
import { reloadSnapshot } from './managed-instance-reload-snapshot.mts'
import { switchedEnvironment } from './managed-instance-switch-input.mts'
import { observeSwitchedContainer, readAssetReceipt, sameGeneration, switchHomeSnapshot, switchSessionActivity,
  verifySwitchHome, writeSwitchedRegistration } from './managed-instance-switch-runtime.mts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { retainedManaged } from './retained-managed.mts'
import { managedRetentionPrefix, retainedReloadPlan, verifyRetainedMount } from './retained-reload.mts'
import { requiredEnvNames } from './run-record-policy.mts'

type Json = Record<string, any>
type Snapshot = Awaited<ReturnType<typeof reloadSnapshot>>
type Generation = NonNullable<Awaited<ReturnType<typeof observeSwitchedContainer>>>
type Retained = { directory: string; commit: string; host: string; file_count: number }
type Expectation = { nonce: string; source_id: string; digest: string; preset_id: string; files: AssetFile[];
  source_files: AssetFile[]; configuration_digest: string }
type Options = { names: string[]; dryRun?: boolean; assetDigests: string[]; generationDigests: string[];
  retainedSource: string; retainedPlanDigest?: string; modelPolicy?: string; applySourceMcp?: boolean }

const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })
const scoped = (path: string) => realpathSync(path) === path
const environmentName = /^[A-Za-z_][A-Za-z0-9_]*$/
const reserved = /^(?:COMPOSE_|DOCKER_|DSH_|HARNESS_|PATH$|HOME$|LD_PRELOAD$)/

function requiredFile(path: string) {
  if (!stat(path)?.isFile() || !scoped(path)) throw new Error('原启动配置不是实例登记目录下的普通文件；未复启实例')
  return readFileSync(path)
}

function composeWithRetained(original: Buffer, retained: Retained, snapshot: Snapshot) {
  const { target } = snapshot
  const compose = yaml.load(original.toString('utf8'))
  const dsh = compose?.services?.dsh
  const volumes: Json[] = dsh?.volumes
  const destination = managedRetentionPrefix(retained.directory).slice(0, -1)
  const container = target.project === 'dsh-dev-' + target.name ? target.name : target.project + '-dsh'
  if (!Array.isArray(volumes) || dsh.container_name !== container || target.manifest.container_name && target.manifest.container_name !== container
    || volumes.some(entry => typeof entry?.target !== 'string' || entry.target === '/opt/harness-candidate'
      || entry.target === destination || entry.target.startsWith(destination + '/'))) {
    throw new Error('原 Compose 的 managed 挂载边界不适用于保留目录；未复启实例')
  }
  const parents = volumes.filter(entry => entry.target === '/opt/dsh-managed')
  if (parents.length !== 1 || parents[0].type !== 'bind' || parents[0].read_only !== true) {
    throw new Error('原 Compose 的 managed 挂载边界不适用于保留目录；未复启实例')
  }
  const env = dsh.environment ?? []
  if (!Array.isArray(env) || env.some(value => typeof value !== 'string')) throw new Error('原 Compose 的环境投影格式不适用；未复启实例')
  const names: string[] = env.filter(value => environmentName.test(value))
  if (names.some(name => reserved.test(name))) throw new Error('原 Compose 的继承环境含启动器保留变量；未复启实例')
  volumes.splice(volumes.indexOf(parents[0]) + 1, 0,
    { type: 'bind', source: retained.host.replaceAll('$', '$$'), target: destination, read_only: true })
  return { rendered: yaml.dump(compose, { noRefs: true, lineWidth: -1 }) as string, names }
}

function inspect(snapshot: Snapshot, operation: 'source'): { digest: string; files: AssetFile[]; configuration_digest: string }
function inspect(snapshot: Snapshot, operation: 'applied'): AssetFile[]
function inspect({ target, contract }: Snapshot, operation: 'source' | 'applied') {
  return inspectAssets({ directory: target.directory, manifest: target.manifest, contract: { ...contract } }, operation)
}

function verifyContext({ target, contract, status }: Snapshot, registry: InstanceRegistry) {
  const { manifest, directory } = target
  if (manifest.source_kind !== 'business' || !manifest.source_id?.startsWith('business:') || manifest.source_ref
    || manifest.profile !== 'web' || manifest.mcp_fixture || manifest.business_control?.access_mode !== 'anonymous'
    || manifest.retained_managed || manifest.mounts?.analysis_workspace || !scoped(directory)) {
    throw new Error('保留已装载目录复启只支持未做过此投影的实时来源托管免登录 Web 实例')
  }
  if (!['current', 'pending_reload'].includes(status.status) || ['running', 'unknown'].includes(manifest.asset_reload_attempt?.status)) {
    throw new Error('原运行代次没有可用的实际装载回执；未复启实例')
  }
  if (manifest.mount_modes?.managed !== 'ro' || realpathSync(manifest.mounts?.managed ?? '') !== realpathSync(contract.managed)) {
    throw new Error('原实例不是登记来源的只读 managed 挂载；未复启实例')
  }
  if (!registry.postgres) requiredFile(join(directory, 'instance.json'))
}

function stablePlanDigest(plan: object) {
  const canonical = JSON.stringify(plan, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  const ascii = canonical.replace(/[\u007f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
  return 'sha256:' + sha(Buffer.from(ascii))
}

async function makePlan(program: string, dataRoot: string, registry: InstanceRegistry,
  name: string, selected: { directory: string; commit: string }, signal: AbortSignal) {
  const snapshot = await reloadSnapshot(program, dataRoot, name, signal)
  const { target, status, contract } = snapshot, { manifest } = target
  if (stat(join(dirname(target.directory), '.deleting-' + name + '.json'))) throw new Error(`实例 ${name} 有未完成的删除，请重试删除`)
  verifyContext(snapshot, registry)
  const expectedPath = join(managedRuntimeFileRoot(target.directory, manifest.harness_schema_version), 'asset-load/expected.json')
  const expectation = requiredFile(expectedPath)
  const expected = JSON.parse(expectation.toString('utf8')) as Expectation
  const original = requiredFile(target.file)
  const files = retainedReloadPlan({ directory: selected.directory, receipt: manifest.asset_load, expected,
    source: inspect(snapshot, 'source'), applied: inspect(snapshot, 'applied') })
  const spec = { repository: contract.business_repository, agentId: manifest.agent_id, name: selected.directory,
    commit: selected.commit, files: expected.files }
  const verified = retainedManaged(spec)
  if (verified.fileCount !== files.retained_file_count) throw new Error('保留目录候选与原装载清单不一致；未复启实例')
  const retained = { directory: selected.directory, commit: selected.commit,
    host: join(managedRuntimeFileRoot(target.directory, manifest.harness_schema_version), 'retained-managed', selected.directory + '-' + selected.commit),
    file_count: verified.fileCount }
  const plan = { ...files, name, source_id: manifest.source_id, port: manifest.port, image_id: manifest.image_id,
    access_mode: manifest.business_control.access_mode, current_asset_digest: status.current_digest, generation_digest: status.generation_digest,
    effective_asset_digest: expected.digest, effective_files_digest: manifest.asset_load.files_digest, compose_sha256: sha(original),
    prior_observation: expected.nonce, retained_managed: retained, retention: ['HOME', 'sessions', 'model', 'port', 'gateway_identity', 'source'] }
  return { snapshot, expectedPath, expectation, expected, original, spec, plan: { ...plan, plan_digest: stablePlanDigest(plan) },
    ...composeWithRetained(original, retained, snapshot) }
}

type Plan = Awaited<ReturnType<typeof makePlan>>

function requireMounts(generation: Generation, mounts: Record<string, [string, boolean]>) {
  for (const [destination, [source, writable]] of Object.entries(mounts)) {
    const match = generation.mounts.filter(mount => mount.Destination === destination)
    if (match.length !== 1 || match[0].Type !== 'bind' || match[0].Source !== source || match[0].RW !== writable) {
      throw new Error(`未核对到实例 ${destination} 的既有绑定与读写模式`)
    }
  }
}

function existingEnvironment(program: string, setup: Plan) {
  const { target } = setup.snapshot, { manifest } = target
  if (manifest.runtime_environment_secret === 'runtime-environment.secret.json') {
    switchedEnvironment(target.dataRoot, target.directory, manifest)
  } else {
    const runtime = { ...manifest, model_policy: { ...manifest.model_policy, credential_refs: manifest.model_policy?.credential_env_names ?? [] } }
    if (setup.names.length || requiredEnvNames(runtime).length) {
      throw new Error('原实例未登记运行环境 secret；请先通过常规实例变更迁移环境配置，本次未复启')
    }
  }
  return { ...managedInstanceEnvironment(program, target), COMPOSE_REMOVE_ORPHANS: 'false', COMPOSE_IGNORE_ORPHANS: 'true' }
}

function stageMount(setup: Plan) {
  const retained = setup.plan.retained_managed, parent = dirname(retained.host)
  const { dataRoot } = setup.snapshot.target
  const info = stat(parent)
  if (info && (!info.isDirectory() || !scoped(parent))) throw new Error('保留资产目录不能为符号链接；未复启实例')
  if (stat(retained.host)) return
  ensurePublicationParent(retained.host, dataRoot)
  withPublicationScratch(dataRoot, stage => {
    if (statSync(stage).dev !== statSync(parent).dev) throw new Error('保留资产与暂存须位于同一文件系统')
    const candidate = join(stage, 'candidate')
    retainedManaged({ ...setup.spec, destination: candidate })
    if (!scoped(parent) || stat(retained.host)) throw new Error('保留目录在预检期间出现冲突；未复启实例')
    renameSync(candidate, retained.host)
  })
}

function verifyOverlay(setup: Plan, snapshot: Snapshot) {
  const retained = setup.plan.retained_managed
  const prefix = managedRetentionPrefix(retained.directory)
  const outside = (files: AssetFile[]) => Object.fromEntries(files.filter(file => !file.path.startsWith(prefix)).map(file => [file.path, file.sha256]))
  if (!isDeepStrictEqual(outside(inspect(snapshot, 'applied')), outside(setup.expected.files))) {
    throw new Error('保留目录之外的运行资产已变化，未记录重载成功')
  }
  if (verifyRetainedMount(retained.host, retained.directory, setup.expected.files).file_count !== retained.file_count) {
    throw new Error('保留目录实体摘要核对失败')
  }
}

async function compareCompose(setup: Plan, environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  const { target } = setup.snapshot
  const normalize = async (file: string) => {
    try {
      const result = await captureCompose({ ...target, file, environment }, ['config', '--format', 'json'], { signal, timeout: 120_000 })
      return JSON.parse(result.stdout)
    } catch {
      signal.throwIfAborted()
      throw new Error('无法展开原 Compose 或本次预览；未复启实例')
    }
  }
  const original = await normalize(target.file), stage = allocatePublicationScratch(target.dataRoot)
  try {
    const file = join(stage.path, 'retained-reload.compose.yaml')
    writeFileSync(file, setup.rendered, { flag: 'wx', mode: 0o600 })
    const prospective = await normalize(file)
    const volumes: Json[] = prospective.services?.dsh?.volumes
    const retained = setup.plan.retained_managed, destination = managedRetentionPrefix(retained.directory).slice(0, -1)
    const extra = volumes?.filter(mount => mount.target === destination) ?? []
    if (extra.length !== 1 || extra[0].source !== retained.host || extra[0].type !== 'bind' || extra[0].read_only !== true) {
      throw new Error('Compose 未核对到唯一原资产只读挂载；未复启实例')
    }
    prospective.services.dsh.volumes = volumes.filter(mount => mount.target !== destination)
    if (!isDeepStrictEqual(original, prospective)) throw new Error('展开的 Compose 还有其他变化；未复启实例')
  } finally { stage.close() }
}

function requireOwnedAttempt(registry: InstanceRegistry, setup: Plan, attempt: Json) {
  const { target } = setup.snapshot
  const current = registry.read(target.directory)
  if (current.instance_id !== target.manifest.instance_id || !isDeepStrictEqual(current.retained_managed, setup.plan.retained_managed)
    || !isDeepStrictEqual(current.asset_reload_attempt, attempt)) throw new Error('实例登记已变化，保留实际运行状态，未认定复启成功')
  return current
}

async function verifyResult(registry: InstanceRegistry, setup: Plan, prepared: Json, generation: Generation, expected: Expectation, signal: AbortSignal) {
  const { target } = setup.snapshot, retained = setup.plan.retained_managed
  const receipt = await readAssetReceipt(generation.id, expected, signal)
  if (receipt.files_digest !== digest(expected.files) || !receipt.loaded_at || !receipt.pid) throw new Error('目标实例加载回执不完整，尚未核验')
  await sameGeneration(target, generation, signal)
  const current = requireOwnedAttempt(registry, setup, prepared.asset_reload_attempt)
  const snapshot = { ...setup.snapshot, target: { ...target, manifest: current } }
  verifyOverlay(setup, snapshot)
  const source = inspect(snapshot, 'source'), applied = inspect(snapshot, 'applied')
  const fresh = source.digest === expected.digest && isDeepStrictEqual(applied, expected.files)
  const loaded = { ...receipt, source_files: expected.source_files, configuration_digest: expected.configuration_digest,
    verification: 'runtime-observer', container_id: generation.id, started_at: generation.startedAt }
  const message = fresh ? '实际加载已核验' : '实际加载快照已核验；当前来源已有后续变化，可按需重载'
  writeSwitchedRegistration(registry, target.directory, { ...current, retained_managed: retained, asset_load: loaded,
    asset_reload_attempt: { status: 'verified', at: receipt.loaded_at, message } })
  if (!fresh) console.error('dsh-dev warning: ' + message)
  return { status: fresh ? 'current' : 'pending_reload', current_digest: source.digest, loaded }
}

async function dispatchRetained(registry: InstanceRegistry, setup: Plan, previous: Generation, home: ReturnType<typeof switchHomeSnapshot>,
  environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  const { target } = setup.snapshot, { manifest } = target, retained = setup.plan.retained_managed
  const expected = { ...setup.expected, nonce: randomBytes(16).toString('hex') }
  const attempt = { status: 'running', at: new Date().toISOString(), message: '按上次核验的闭包复启；不会同步当前来源的目录改动' }
  const prepared = { ...manifest, retained_managed: retained, asset_reload_attempt: attempt }
  let dispatched = false
  try {
    writeSwitchedRegistration(registry, target.directory, prepared)
    atomicWrite(target.dataRoot, setup.expectedPath, JSON.stringify(expected))
    atomicWrite(target.dataRoot, target.file, setup.rendered)
    signal.throwIfAborted()
    dispatched = true
    await captureCompose({ ...target, environment }, ['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', 'dsh'],
      { signal, timeout: 360_000 }).catch(() => { throw new Error('复启未返回成功；请先核对当前实例状态和最后装载回执') })
    const generation = await waitForManagedInstanceListener(target, manifest.port, previous.id, signal)
    verifySwitchHome(manifest, home, generation)
    requireMounts(generation, { [managedRetentionPrefix(retained.directory).slice(0, -1)]: [retained.host, false], '/var/lib/dsh': [home.path, true] })
    const status = await verifyResult(registry, setup, prepared, generation, expected, signal)
    return { name: target.name, operation: 'reload', retention_verified: true, plan_digest: setup.plan.plan_digest,
      retained_managed: retained, deferred_paths: setup.plan.deferred_paths, asset_status: status }
  } catch (error) {
    if (!dispatched) {
      atomicWrite(target.dataRoot, setup.expectedPath, setup.expectation)
      atomicWrite(target.dataRoot, target.file, setup.original)
      if (!isDeepStrictEqual(registry.read(target.directory), manifest)) {
        requireOwnedAttempt(registry, setup, attempt)
        writeSwitchedRegistration(registry, target.directory, manifest)
      }
    } else {
      const current = requireOwnedAttempt(registry, setup, attempt)
      writeSwitchedRegistration(registry, target.directory, { ...current, asset_reload_attempt: { status: 'unknown', at: new Date().toISOString(),
        message: '复启结果未核验；保留只读挂载、HOME 与最后装载回执，先查状态，不自动重试' } })
    }
    throw error
  }
}

async function applyRetained(program: string, registry: InstanceRegistry, setup: Plan, signal: AbortSignal) {
  const { target, generation } = setup.snapshot, { manifest } = target
  const previous = await observeSwitchedContainer(target, signal)
  if (!previous?.running || previous.id !== generation.id || previous.startedAt !== generation.started_at || previous.image !== manifest.image_id) {
    throw new Error('无法核对原容器正在使用的标准镜像；未复启实例')
  }
  const home = switchHomeSnapshot(manifest, previous)
  if (home.path !== join(target.directory, 'dsh-home') || stat(join(target.directory, '.env'))) {
    throw new Error('无法在不重新投影环境的情况下保留原 HOME 与连接；未复启实例')
  }
  requireMounts(previous, { '/var/lib/dsh': [home.path, true], '/opt/dsh-managed': [manifest.mounts.managed, false] })
  const environment = existingEnvironment(program, setup)
  await requireIdle(target, signal)
  stageMount(setup)
  verifyOverlay(setup, setup.snapshot)
  await compareCompose(setup, environment, signal)
  const verified = await makePlan(program, target.dataRoot, registry, target.name, setup.plan.retained_managed, signal)
  if (verified.plan.plan_digest !== setup.plan.plan_digest || !isDeepStrictEqual(verified.snapshot.target.manifest, manifest)) {
    throw new Error('预检后实例资产、代次或活跃会话已变化；未复启实例')
  }
  await requireIdle(target, signal)
  return dispatchRetained(registry, setup, previous, home, environment, signal)
}

async function requireIdle(target: Snapshot['target'], signal: AbortSignal) {
  if ((await switchSessionActivity(target, signal)).running_sessions !== 0) throw new Error('未确认测试实例空闲；未复启实例')
}

export async function runRetainedReload(program: string, dataRoot: string, options: Options, signal: AbortSignal) {
  if (options.names.length !== 1 || options.applySourceMcp || options.modelPolicy) {
    throw new Error('保留已装载目录复启只允许一个实例，不能同时同步 MCP 或重新投影模型')
  }
  const selected = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)@([a-f0-9]{40})$/.exec(options.retainedSource)
  if (!selected) throw new Error('保留目录参数必须是 managed 顶层插件目录名@40位小写Git提交')
  const [name] = options.names, [, directory, commit] = selected
  const registry = new InstanceRegistry(program, dataRoot)
  const release = options.dryRun ? undefined : await acquireManagedInstanceLock(120_000, signal)
  try {
    const setup = await makePlan(program, dataRoot, registry, name, { directory, commit }, signal)
    const { current_asset_digest, generation_digest, plan_digest } = setup.plan
    if (options.dryRun) return setup.plan
    if (!isDeepStrictEqual(options.assetDigests, [current_asset_digest]) || !isDeepStrictEqual(options.generationDigests, [generation_digest])
      || options.retainedPlanDigest !== plan_digest) throw new Error('复启的来源、代次或保留目录计划已变化；请使用同一预览的三个摘要，本次未执行')
    return await applyRetained(program, registry, setup, signal)
  } finally { release?.() }
}
