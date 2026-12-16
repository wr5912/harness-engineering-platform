import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, chownSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { get } from 'node:http'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import { inspectImage, verifyImageInfo } from '@harness-engineering-platform/hep-deploy/image'
import { instancePortRange } from '../../../host/hep-context/contracts/environment.ts'
import { ensureDirectory, initInstanceWorkspace, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { withoutPlatformInjectedModelCredential } from '../../../host/hep-context/contracts/model-credential.ts'
import { preflightGatewayRegistration, updateGatewayRegistration } from '@harness-engineering-platform/hep-instances/gateway-registration'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { businessSourceDigest, businessSourcePaths, initializeBusinessWebProfile, prepareRuntimeConfiguration, readBusinessLaunchConfig, readLocalCapabilities, renderBusinessInstance } from './business.ts'
import { assetRoot, InstanceRegistry, InstancePortConflict, instancesRoot, platformServiceRoot, PROGRAM_ROOT, sitesConfig, workspaceId } from './evaluation-workspace.mts'
import { evaluationProject, ownedEvaluationProject } from './evaluation-execution-runtime.mts'
import { managedPluginDependencies, profileManager, verifyLegacyMcpClosure } from './evaluation-execution-plugins.mts'
import { compose, execute, startWeb, verifyRuntimeDshVersion } from './instance-execution.mts'
import { harnessWorkspacePath, projectWorkspacePath } from './instance-compose.mts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { initializeManagedWorkspace } from './instance-workspace.mts'
import startupPolicy from './instance-startup.json' with { type: 'json' }
import { prepareManagedMount } from './managed-artifacts.mts'
import { renderManagedCompose } from './managed-compose.mts'
import { acquireManagedInstanceLock, withManagedLaunchLocks } from './managed-instance-host-lock.mts'
import { launchAssetDependencies } from './managed-launch-dependencies.mts'
import { managedPatchSource, normalizeHomeOwner } from './managed-launch-assembly.mts'
import { prepareManagedLaunchPresets } from './managed-launch-presets.mts'
import { retireManagedLaunchTemporary, validateAnalysisWorkspace } from './managed-launch-workspace.mts'
import { disableUnavailablePlugins } from './managed-plugins.mts'
import { projectMcpFixture, renderMcpFixtureCompose } from './mcp-fixture.mts'
import { projectManagedPatch, projectProfile, projectProfileBundles } from './profile-compat.mts'
import { analysisModelPolicy, assertDirectModelAvailable, assertModelPolicyCurrent, modelPolicyPatch, modelPolicySummary, readModelPolicy, requiredEnvNames, sourceOptionalEnvNames } from './run-record-policy.mts'
import { runsRoot } from './run-record.mts'
import { effectiveNode, IMAGE_LABEL_KEY, resolveSource, selectedWorkspaceImage, strictJson } from './source-contract.mts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { allocateTaskTemporaryDirectory } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { runtimeRoleLabel } from './runtime-role.mts'
import { tcpPortAvailable } from './tcp-port-probe.mts'

const adapter = import.meta.dirname
const webAdapter = join(adapter, '../../../../apps/web/dsh-adapter')
const plugin = join(PROGRAM_ROOT, 'packages/tooling/hep-deploy/platform-support/plugin/lib')
const secretFile = 'runtime-environment.secret.json'
const ownerFile = 'evaluation-owner.json'
const generatedDirectories = ['asset-load', 'runtime-presets', 'profile-compat', 'profile-seed']
const generatedFiles = ['compose.yaml', secretFile, 'business.patch.yml', 'model.patch.yml', 'mcp.fixture.patch.yml', 'asset-file-cache.json']
const fallbackProfile = join(adapter, 'verification-home-controls/web-profile.package.json')
const hexImage = /^sha256:[a-f0-9]{64}$/
const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const yaml = require('js-yaml')
type Json = Record<string, any>

function node(script: string, args: string[], payload?: unknown) {
  return execute(effectiveNode(), ['--experimental-transform-types', join(adapter, script), ...args], {
    input: payload === undefined ? undefined : JSON.stringify(payload), stage: basename(script), timeout: 60_000,
  }).stdout.trim()
}

function writeJson(path: string, data: unknown, mode = 0o600) {
  atomicWrite(path, JSON.stringify(data) + '\n', mode)
}

function exists(path: string) {
  return Boolean(lstatSync(path, { throwIfNoEntry: false }))
}

function requireDirectory(path: string) {
  let anchor = path
  while (!exists(anchor) && dirname(anchor) !== anchor) anchor = dirname(anchor)
  if (!lstatSync(anchor).isDirectory() || realpathSync(anchor) !== anchor) throw new Error('实例目录必须为实体目录')
}

function startupStage(enabled: boolean | undefined, stage: string) {
  if (enabled) console.error(startupPolicy.stagePrefix + stage)
}

function readManifest(registry: InstanceRegistry, directory: string) {
  const file = lstatSync(join(directory, 'instance.json'), { throwIfNoEntry: false })
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('本地评测实例登记必须为单链接普通文件')
  try { return registry.read(directory) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

function readOwnerProof(directory: string) {
  const path = join(directory, ownerFile), file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return undefined
  if (!file.isFile() || file.nlink !== 1) throw new Error('评测启动归属回执必须为单链接普通文件')
  return strictJson(path, 16 * 1024)
}

function listDocker(kind: 'container' | 'network' | 'volume', project: string): string[] {
  const args = kind === 'container' ? ['ps', '-a'] : [kind, 'ls']
  const field = kind === 'volume' ? '{{.Name}}' : '{{.ID}}'
  return execute('docker', [...args, '--filter', `label=com.docker.compose.project=${project}`, '--format', field], {
    timeout: 10_000, stage: '核对评测 Docker 资源',
  }).stdout.trim().split(/\r?\n/).filter(Boolean)
}

function inspectDocker(kind: 'container' | 'network' | 'volume', identity: string): Json {
  const value = JSON.parse(execute('docker', ['inspect', '--type', kind, identity], { timeout: 15_000 }).stdout)
  if (!Array.isArray(value) || value.length !== 1 || !value[0] || typeof value[0] !== 'object') throw new Error('Docker 资源身份无法确认')
  return value[0]
}

function scopedLabels(repo: string, name: string, project: string, labels: Json = {}) {
  return labels['com.docker.compose.project'] === project
    && (project === `dsh-dev-${name}` || labels['io.hep.workspace'] === workspaceId(repo) && labels['io.hep.instance'] === name)
}

function scopedContainers(repo: string, name: string, project: string, directory: string) {
  return listDocker('container', project).map(id => {
    const value = inspectDocker('container', id), labels = value.Config?.Labels
    if (!scopedLabels(repo, name, project, labels)
      || labels?.['com.docker.compose.project.config_files'] !== join(directory, 'compose.yaml')
      || labels?.['com.docker.compose.project.working_dir'] !== directory
      || !/^[a-f0-9]{64}$/.test(value.Id)) throw new Error('Docker 容器项目或来源目录归属无法确认')
    return value
  })
}

function assertNameUnused(repo: string, name: string, directory: string, project: string) {
  if (exists(directory) && readdirSync(directory).length) throw new Error('同名实例已留存目录；请使用新的评测实例名')
  for (const value of new Set([project, `dsh-dev-${name}`])) {
    if (listDocker('container', value).length || listDocker('network', value).length || listDocker('volume', value).length) {
      throw new Error('同名评测实例存在 Docker 资源；未改变原实例')
    }
  }
  if (workspaceId(repo) && execute('docker', ['ps', '-a', '--format', '{{.Names}}'], { timeout: 10_000 }).stdout.split(/\r?\n/).includes(`${project}-dsh`)) {
    throw new Error('同名 Docker 容器名称已在使用')
  }
}

function clearGeneratedFiles(directory: string, schemaVersion?: unknown) {
  for (const file of generatedFiles) rmSync(join(directory, file), { recursive: true, force: true })
  const generated = managedRuntimeFileRoot(directory, schemaVersion)
  if (!exists(generated)) return
  requireDirectory(generated)
  for (const child of generatedDirectories) rmSync(join(generated, child), { recursive: true, force: true })
}

function lookupContainer(repo: string, name: string, project: string, directory: string) {
  const found = scopedContainers(repo, name, project, directory).filter(item => item.Config.Labels['com.docker.compose.service'] === 'dsh')
  if (found.length > 1) throw new Error('同一评测实例出现多份运行容器')
  return found[0]
}

function reservedPorts(registry: InstanceRegistry, repo: string) {
  const root = instancesRoot(repo)
  const records = registry.postgres ? Object.values(registry.list())
    : exists(root) ? readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory() && validName.test(item.name))
      .map(item => readManifest(registry, join(root, item.name))).filter(Boolean) : []
  return new Set(records.map(record => record?.port).filter(port => Number.isInteger(port)))
}

async function choosePort(registry: InstanceRegistry, repo: string, attempted: Set<number>) {
  const reserved = reservedPorts(registry, repo)
  const [start, end] = instancePortRange(PROGRAM_ROOT)
  for (let port = start; port <= end; port++) {
    if (!reserved.has(port) && !attempted.has(port) && await tcpPortAvailable(port, '127.0.0.1')) return port
  }
  throw new Error(`实例端口范围 ${start}–${end} 已耗尽`)
}

function runtimeImage(repo: string, contract: Json, explicit: Json) {
  const chosen = Object.values(explicit).some(Boolean) ? explicit : selectedWorkspaceImage(repo)
  const request = { ...contract.image, ...Object.fromEntries(Object.entries(chosen).filter(([, value]) => value != null)) }
  const image = inspectImage(request.image_id || request.local_image_tag)
  const platform = `${image.os}/${image.arch}`
  const arch = platform === 'linux/arm64' ? 'arm64' : 'amd64'
  if (!['linux/amd64', 'linux/arm64'].includes(platform) || request.platform && request.platform !== platform) throw new Error('评测 Runtime 镜像平台不一致')
  const issues = verifyImageInfo(image, { id: request.image_id, arch, fingerprint: request.build_fingerprint })
  const fingerprint = image.labels?.[IMAGE_LABEL_KEY]
  if (issues.length || !fingerprint || !hexImage.test(fingerprint)) throw new Error(issues.join('；') || '评测 Runtime 镜像未登记构建指纹')
  const imageRole = image.labels?.[runtimeRoleLabel]
  verifyRuntimeDshVersion(image.id, String(readDshSourceLock(PROGRAM_ROOT).cli_version), undefined, imageRole === 'managed' ? 'managed' : imageRole === 'standalone' ? 'standalone' : 'standard')
  return { image_tag: request.local_image_tag, image_id: image.id, image_ref: image.id, image_build_fingerprint: fingerprint, platform, role: imageRole }
}

function nativeSettings(repo: string, contract: Json, policy: Json, analysis?: string) {
  const file = join(repo, 'config/deployment.yaml')
  const configured = exists(file) ? yaml.load(readFileSync(file, 'utf8'))?.runtimeEnvironment ?? {} : {}
  if (!configured || Array.isArray(configured) || typeof configured !== 'object'
    || Object.entries(configured).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0'))) {
    throw new Error('runtimeEnvironment 必须是环境变量名到字符串的映射')
  }
  const names = requiredEnvNames({ ...contract, model_policy: policy }, analysis), optional = analysis ? [] : sourceOptionalEnvNames({ ...contract, model_policy: policy })
  const ambient = withoutPlatformInjectedModelCredential()
  const values: Record<string, string> = Object.create(null), sources: Record<string, string> = Object.create(null)
  for (const key of new Set([...names, ...optional])) {
    const source = Object.hasOwn(configured, key) ? 'deployment' : ambient[key] !== undefined ? 'environment' : 'source-default'
    const value = configured[key] ?? ambient[key] ?? contract.environment_defaults?.[key]
    if (typeof value === 'string' && value) { values[key] = value; sources[key] = source }
  }
  const missing = names.filter(key => !values[key])
  if (missing.length) throw new Error(`缺少评测运行环境：${missing.join(', ')}`)
  return { names, values, sources }
}

function owner() {
  const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000
  return { uid: uid === 0 ? 1000 : uid, gid: uid === 0 ? 1000 : gid }
}

function makeUserDirectory(path: string, user: ReturnType<typeof owner>) {
  requireDirectory(path)
  mkdirSync(path, { recursive: true, mode: 0o755 })
  if (process.getuid?.() === 0) chownSync(path, user.uid, user.gid)
}

function makeSecret(path: string, value: string, user: ReturnType<typeof owner>) {
  atomicWrite(path, value, 0o600)
  if (process.getuid?.() === 0) chownSync(path, user.uid, user.gid)
}

function evaluationProfileSeed(repo: string, profile: string, generated: string, nativeSeed: string | undefined, useLegacy: boolean) {
  const original = dirname(nativeSeed ?? profile)
  if (!useLegacy) return original
  const source = join(original, 'web-profile.seed.patch.yml')
  const compatible = existsSync(source) ? node('native-mcp-seed.mts', [source, repo]) : ''
  if (!compatible) return original
  const seed = join(generated, 'profile-seed')
  mkdirSync(seed, { mode: 0o755 })
  atomicWrite(join(seed, 'web-profile.seed.patch.yml'), compatible, 0o644)
  atomicWrite(join(seed, 'web-profile.package.json'), readFileSync(profile), 0o644)
  return seed
}

function nativeProfile(repo: string, contract: Json, directory: string, analysis: string | undefined, business: boolean) {
  const generated = managedRuntimeFileRoot(directory, contract.harness_schema_version)
  const profile = analysis ? fallbackProfile : contract.profile_manifest
  const projected = projectProfile(profile, join(generated, 'profile-compat/web-profile.package.json'))
  const webProfile = analysis ? projected : projectProfile(projected, join(generated, 'profile-compat/business-web.package.json'), true)
  const sourcePatch = analysis ? undefined : managedPatchSource(contract)
  const projectedPatch = sourcePatch && !contract.native_home && projected !== profile
    ? projectManagedPatch(sourcePatch, join(generated, 'profile-compat/managed.patch.yml')) : undefined
  const unavailable = (contract.optional_managed_plugins ?? []).filter((item: Json) => item.reason).map((item: Json) => item.path)
  const managedPatch = unavailable.length && sourcePatch ? disableUnavailablePlugins(projectedPatch ?? sourcePatch, contract.patch,
    join(generated, 'profile-compat/managed-availability.patch.yml'), unavailable) : projectedPatch === sourcePatch ? undefined : projectedPatch
  const modules = analysis ? undefined : projectProfileBundles(webProfile, join(generated, 'profile-compat/modules'), contract.native_home?.bundle).directory
  const seed = evaluationProfileSeed(repo, profile, generated, analysis ? undefined : contract.native_home?.profile_seed,
    !analysis && !business && !contract.native_home)
  return { original: profile, profile: projected, webProfile, managedPatch, modules, seed }
}

function frozenWorkspace(repo: string, contract: Json, policy: Json, directory: string, nativeProject?: string) {
  const runtime = contract.harness_runtime
  const presets = runtime ? prepareManagedLaunchPresets(PROGRAM_ROOT, contract, policy, directory, { persistRuntime: false }) : undefined
  if (nativeProject) return { presets, project: nativeProject }
  if (!runtime?.project_workspace) return { presets }
  const project = join(directory, 'project-workspace')
  initializeManagedWorkspace(project, contract.candidate_source_root, runtime.project_workspace.path, repo)
  return { presets, project }
}

function inspectedAsset(operation: string, contract: Json, manifest: Json, directory: string) {
  return JSON.parse(node('instance-assets.mts', [operation], { contract, manifest, directory }))
}

function expectedAssets(contract: Json, manifest: Json, directory: string) {
  const source = inspectedAsset('source', contract, manifest, directory)
  const files = inspectedAsset('applied', contract, manifest, directory)
  const expected = { nonce: randomBytes(16).toString('hex'), source_id: manifest.source_id, digest: source.digest,
    preset_id: manifest.session_preset, files, source_files: source.files, configuration_digest: source.configuration_digest,
    ...(manifest.native_home ? { native_bundle: manifest.native_home.bundle } : {}),
    ...(manifest.optional_managed_plugins?.length ? { optional_plugins: manifest.optional_managed_plugins } : {}) }
  const target = join(managedRuntimeFileRoot(directory, manifest.harness_schema_version), 'asset-load')
  mkdirSync(target, { mode: 0o755 })
  writeJson(join(target, 'expected.json'), expected, 0o644)
  return expected
}

async function awaitAssetReceipt(containerId: string, expected: ReturnType<typeof expectedAssets>): Promise<Json> {
  for (let index = 0; index < 40; index++) {
    const result = execute('docker', ['exec', containerId, 'cat', '/tmp/hep-asset-load.json'], { unchecked: true, timeout: 2_000 })
    let receipt: Json = {}
    try { if (!result.code) receipt = JSON.parse(result.stdout) } catch { /* 等待完整回执。 */ }
    if (receipt?.nonce === expected.nonce && receipt.ok === false) throw new Error('评测实例资产装载失败：' + redactText(String(receipt.error ?? '未提供失败原因')))
    if (receipt?.ok === true && ['nonce', 'source_id', 'digest', 'preset_id'].every(key => receipt[key] === (expected as Json)[key])) return receipt
    await delay(250)
  }
  throw new Error('评测实例没有返回本次运行代次的资产装载回执')
}

async function verifyAssets(repo: string, name: string, project: string, directory: string, contract: Json, manifest: Json,
  container: Json, expected: ReturnType<typeof expectedAssets>) {
  const filesDigest = 'sha256:' + createHash('sha256').update(JSON.stringify(expected.files)).digest('hex')
  const receipt = await awaitAssetReceipt(container.Id, expected)
  if (receipt.files_digest !== filesDigest || !receipt.loaded_at || !receipt.pid) throw new Error('评测实例资产装载回执不完整')
  const current = lookupContainer(repo, name, project, directory)
  if (current?.Id !== container.Id || current.State.StartedAt !== container.State.StartedAt) throw new Error('资产回执不属于当前运行代次')
  const source = inspectedAsset('source', contract, manifest, directory)
  const files = inspectedAsset('applied', contract, manifest, directory)
  if (source.digest !== expected.digest || JSON.stringify(files) !== JSON.stringify(expected.files)) throw new Error('启动过程中评测资产已变化')
  return { ...receipt, source_files: expected.source_files, configuration_digest: expected.configuration_digest,
    verification: 'runtime-observer', container_id: container.Id, started_at: container.State.StartedAt }
}

const listenerProbe = `
const fs = require('node:fs');
const port = Number(process.argv[1]), inodes = new Set();
for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
  if (!fs.existsSync(file)) continue;
  for (const row of fs.readFileSync(file, 'utf8').trim().split('\\n').slice(1)) {
    const fields = row.trim().split(/\\s+/), [address, hexPort] = fields[1].split(':');
    if (fields[3] === '0A' && parseInt(hexPort, 16) === port
      && ['00000000', '0100007F', '00000000000000000000000000000000'].includes(address)) inodes.add(fields[9]);
  }
}
for (const pid of fs.readdirSync('/proc').filter(value => /^\\d+$/.test(value))) {
  try {
    for (const fd of fs.readdirSync('/proc/' + pid + '/fd')) {
      try {
        const match = /^socket:\\[(\\d+)\\]$/.exec(fs.readlinkSync('/proc/' + pid + '/fd/' + fd));
        if (match && inodes.has(match[1])) process.exit(0);
      } catch {}
    }
  } catch {}
}
process.exit(1);`

async function readyContainer(repo: string, name: string, project: string, directory: string, image: string, port: number) {
  const deadline = performance.now() + 90_000
  while (performance.now() < deadline) {
    const running = lookupContainer(repo, name, project, directory)
    if (running?.Image !== undefined && running.Image !== image) throw new Error('评测实例使用了不同的 Runtime 镜像 ID')
    if (running?.State?.Running && !execute('docker', ['exec', running.Id, 'node', '-e', listenerProbe, String(port)],
      { unchecked: true, timeout: 5_000 }).code) return running
    await delay(250)
  }
  throw new Error('无法核对评测实例容器拥有指定监听端口')
}

function registration(manifest: Json) {
  const value = manifest.business_control
  if (!value || typeof value.source_digest !== 'string' || !value.source_digest) throw new Error('受控实例来源登记不完整')
  return { agentId: manifest.agent_id, instanceId: manifest.name, sourceId: manifest.source_id, sourceDigest: value.source_digest,
    accessMode: value.access_mode, identityMode: value.identity_mode, providerBindings: value.provider_bindings }
}

const options = { name: { type: 'string' }, source: { type: 'string' }, mode: { type: 'string' },
  'source-ref': { type: 'string' }, 'analysis-workspace': { type: 'string' }, 'model-policy': { type: 'string' },
  'mcp-fixture': { type: 'string' }, 'startup-progress': { type: 'boolean' }, 'evaluation-startup': { type: 'boolean' },
  'evaluation-cleanup': { type: 'boolean' }, 'expected-instance-id': { type: 'string' }, 'instance-id': { type: 'string' }, 'non-interactive': { type: 'boolean' },
  'business-control': { type: 'string' }, 'business-identity-mode': { type: 'string' }, 'business-access-mode': { type: 'string' },
  'image-tag': { type: 'string' }, 'image-id': { type: 'string' }, 'image-fingerprint': { type: 'string' }, 'image-platform': { type: 'string' } } as const
type Values = ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>['values']
type LaunchOptions = { analysis?: string; businessFile?: string; fixture?: ReturnType<typeof projectMcpFixture>; progress?: boolean; instanceId: string }

function prepareSubjectSource(repo: string, contract: Json, policy: Json, image: ReturnType<typeof runtimeImage>, businessFile?: string) {
  const dependencies = launchAssetDependencies(repo, { ...contract, model_policy: policy }, image.image_id)
  if (!dependencies) throw new Error('评测启动缺少已解析的业务依赖来源')
  contract.asset_dependencies = dependencies
  const original = contract.managed
  contract.managed = prepareManagedMount(contract.candidate_source_root, repo, false, contract.source_ref, contract.source_path).managed
  if (original !== contract.managed) contract.managed_source = original
  contract.optional_managed_plugins = managedPluginDependencies(contract, image.image_id)
  if (!businessFile) {
    const manager = profileManager(contract.profile_manifest)
    if (manager === 'native') {
      if (image.role === 'managed') throw new Error('原生 MCP 分组要求 standalone Runtime 镜像')
      contract.native_mcp = true
    } else if (manager === 'legacy') verifyLegacyMcpClosure(contract, image.image_id)
  }
}

function evaluationModelPolicy(repo: string, contract: Json, path: string | undefined, analysis: string | undefined) {
  if (analysis) return analysisModelPolicy(contract.agent_id, path ? readModelPolicy(repo, contract.agent_id, path, { contract }) : undefined)
  const policy = readModelPolicy(repo, contract.agent_id, path, { contract })
  assertDirectModelAvailable(contract, policy)
  assertModelPolicyCurrent(policy, repo, contract)
  if (!isDeepStrictEqual(contract.harness_runtime ?? null, policy.harness_runtime ?? null)) {
    throw new Error('Harness 运行声明与模型投影不一致')
  }
  return policy
}

async function provisionWithAvailablePort(repo: string, registry: InstanceRegistry, name: string, directory: string,
  project: string, contract: Json, flags: Values, launch: Pick<LaunchOptions, 'analysis' | 'businessFile' | 'progress' | 'instanceId'>) {
  const { analysis, businessFile, progress, instanceId } = launch
  startupStage(progress, 'prepare')
  if (readManifest(registry, directory)) throw new Error('同名实例已有登记；请使用新的评测实例名')
  assertNameUnused(repo, name, directory, project)
  const policy = evaluationModelPolicy(repo, contract, flags['model-policy'], analysis)
  const image = runtimeImage(repo, contract, { local_image_tag: flags['image-tag'], image_id: flags['image-id'],
    build_fingerprint: flags['image-fingerprint'], platform: flags['image-platform'] })
  if (!analysis) prepareSubjectSource(repo, contract, policy, image, businessFile)
  const fixture = flags['mcp-fixture'] ? projectMcpFixture(contract.candidate_source_root, readFileSync(flags['mcp-fixture']), repo) : undefined
  const attempted = new Set<number>()
  while (true) {
    const port = await choosePort(registry, repo, attempted)
    try { return await provision(repo, registry, name, directory, project, port, contract, policy, image,
      { analysis, businessFile, fixture, progress, instanceId }) }
    catch (error) {
      if (!(error instanceof InstancePortConflict)) throw error
      const staged = readOwnerProof(directory)
      if (staged?.instance_id !== instanceId || readManifest(registry, directory)) throw error
      clearGeneratedFiles(directory, staged.harness_schema_version)
      rmSync(join(directory, ownerFile))
      attempted.add(port)
    }
  }
}

async function start(repo: string, registry: InstanceRegistry, name: string, directory: string, flags: Values) {
  if (flags.mode !== 'eval' || !flags.source?.startsWith('business:')) throw new Error('临时评测实例只接受业务来源和 eval 模式')
  const analysis = validateAnalysisWorkspace(flags['analysis-workspace'], repo, runsRoot(repo)) ?? undefined
  const businessFile = flags['business-control']
  const instanceId = flags['instance-id'] ?? randomBytes(16).toString('hex')
  if (!/^[a-f0-9]{32}$/.test(instanceId) || !analysis && !flags['instance-id']) throw new Error('评测启动缺少本次实例身份')
  if (businessFile && (resolve(businessFile) !== join(repo, 'config/business-access.json') || analysis || flags['mcp-fixture']
    || flags['business-identity-mode'] !== 'development' || flags['business-access-mode'] !== 'anonymous')) throw new Error('评测实例业务访问方式不受支持')
  if (!businessFile && !analysis && !flags['mcp-fixture']) throw new Error('临时直连实例须绑定受控 Mock MCP 或归因 Run')
  const contract = resolveSource(flags.source, { repo, sourceRef: flags['source-ref'] })
  if (contract.profile !== 'web' || contract.variant_id && !contract.source_ref) throw new Error('评测实例要求 Web Profile 和已冻结的变体来源')
  const project = evaluationProject(repo, name), progress = flags['startup-progress']
  return withManagedLaunchLocks(repo, { signal: new AbortController().signal, policyWait: 120_000,
    hostWait: flags['evaluation-startup'] ? startupPolicy.evaluationQueueSeconds * 1000 : 120_000,
    stage: value => startupStage(progress, value) },
  () => provisionWithAvailablePort(repo, registry, name, directory, project, contract, flags, { analysis, businessFile, progress, instanceId }))
}

async function writeBusinessConfiguration({ repo, name, directory, businessFile, workspace, home, user,
  contract, port, rendered, originalProfile, base, preset, workspacePath }: {
  repo: string; name: string; directory: string; businessFile: string; workspace: string | null; home: string; user: ReturnType<typeof owner>;
  contract: Json; port: number; rendered: string; originalProfile: string; base: string; preset: string; workspacePath: string
}) {
  const runtimeSettings = join(home, 'profiles/web/cordis.patch.yml')
  if (!workspace) throw new Error('受管评测实例要求工作区身份')
  const config = readBusinessLaunchConfig(businessFile, { name, agentId: contract.agent_id, accessMode: 'anonymous', identityMode: 'development' })
  if (config.assetRoot !== repo) throw new Error('业务启动配置的工作区与本次评测不一致')
  const sourcePaths = businessSourcePaths(contract)
  const sourceDigest = businessSourceDigest(sourcePaths)
  await preflightGatewayRegistration(repo, { agentId: contract.agent_id, instanceId: name, sourceId: contract.source_id,
    sourceDigest, accessMode: 'anonymous', identityMode: 'development' })
  const profileSeed = contract.native_home?.profile_seed
  initializeBusinessWebProfile(runtimeSettings, originalProfile, user.uid, user.gid, profileSeed)
  const business = renderBusinessInstance(config, { name, agentId: contract.agent_id, workspaceId: workspace, sourceDigest,
    runtimeGeneration: randomBytes(16).toString('hex'), accessMode: 'anonymous', identityMode: 'development',
    port, compose: rendered, profileManifest: originalProfile, profileSeed, harnessSchemaVersion: contract.harness_schema_version,
    basePath: base, presetId: preset, sourcePaths, runtimeSettings, workspacePath,
    managedPatch: managedPatchSource(contract), materializeRuntimeBundle: true })
  makeSecret(join(directory, 'business.patch.yml'), business.patch, user)
  return business
}

function runtimeMountRegistration(contract: Json, body: ReturnType<typeof frozenWorkspace>, analysis?: string) {
  const permission = body.project ? 'workspace-write' : 'read-only'
  return { mounts: analysis ? { analysis_workspace: analysis } : { workspace: contract.workspace, presets: body.presets ?? contract.presets, managed: contract.managed },
    mount_modes: analysis ? { analysis_workspace: 'ro' } : { workspace: 'ro', presets: 'ro', managed: 'ro', ...(body.project ? { project_workspace: 'rw' } : {}) },
    workspace_mode: permission, permission_mode: permission, project_workspace_path: contract.harness_runtime?.project_workspace?.path ?? null,
    project_workspace_persistent: Boolean(body.project),
    ...(body.project ? { project_workspace_host: body.project, project_workspace_host_sha256: 'sha256:' + createHash('sha256').update(body.project).digest('hex') } : {}),
    ...(!analysis && contract.harness_runtime ? { harness_runtime: contract.harness_runtime, candidate_source_root: contract.candidate_source_root } : {}),
    ...(!analysis && contract.native_home ? { native_home: contract.native_home } : {}),
    ...(contract.harness_schema_version ? { harness_schema_version: contract.harness_schema_version } : {}),
    ...(contract.runtime_temporary_directory ? { runtime_temporary_directory: contract.runtime_temporary_directory } : {}),
    context_mounts: [], ...(!analysis && contract.asset_dependencies ? { asset_dependencies: contract.asset_dependencies } : {}),
    ...(contract.native_mcp ? { native_mcp: true } : {}),
    ...(contract.optional_managed_plugins?.length ? { optional_managed_plugins: contract.optional_managed_plugins } : {}) }
}

function evaluationInstanceManifest({ repo, workspace, home, name, project, port, containerName, contract, policy, image,
  analysis, fixture, body, profiles, instanceId, preset, environment, workspacePath, base, business, businessFile }: {
  repo: string; workspace: string | null; home: string; name: string; project: string; port: number; containerName: string; contract: Json;
  policy: Json; image: ReturnType<typeof runtimeImage>; analysis?: string; fixture?: LaunchOptions['fixture']; body: ReturnType<typeof frozenWorkspace>;
  profiles: ReturnType<typeof nativeProfile>; instanceId: string; preset: string; environment: ReturnType<typeof nativeSettings>;
  workspacePath: string; base: string; business?: ReturnType<typeof renderBusinessInstance>; businessFile?: string
}): Json {
  return { schema_version: '2.8', instance_id: instanceId, asset_root: repo, workspace_id: workspace,
    home_directory: home, name, project, container_name: containerName, source_id: contract.source_id, source_kind: contract.source_kind,
    ...(contract.variant_id ? { variant_id: contract.variant_id, source_path: contract.source_path } : {}),
    ...(contract.source_ref ? { source_ref: contract.source_ref } : {}), ...(fixture ? { mcp_fixture: fixture.metadata } : {}),
    mode: 'verification', purpose: 'eval', agent_id: contract.agent_id, target_preset: contract.preset_id, session_preset: preset, profile: 'web',
    status: 'creating', route_ready: false, listen_host: '127.0.0.1', unsafe_no_auth: Boolean(fixture), lan_access: false,
    skip_testing_notice: !analysis, trusted_host: null, port, image_tag: image.image_tag, image_id: image.image_id,
    image_build_fingerprint: image.image_build_fingerprint, image_platform: image.platform, adapter_root: adapter, web_adapter_root: webAdapter,
    web_base_path: base, sites_config_file: sitesConfig(repo), runtime_environment_secret: secretFile, runtime_environment_sources: environment.sources,
    web_profile_manifest: profiles.profile, web_profile_runtime_manifest: profiles.webProfile, web_profile_seed_directory: profiles.seed,
    evaluation_patch: contract.evaluation_patch, managed_patch: analysis ? null : profiles.managedPatch && !contract.native_home ? '/opt/dsh-profile-compat/managed.patch.yml' : contract.patch,
    ...(profiles.managedPatch ? { runtime_managed_patch_host: profiles.managedPatch, original_managed_patch: contract.patch } : {}),
    workspace_path: workspacePath, ...runtimeMountRegistration(contract, body, analysis),
    required_env_names: environment.names, optional_env_names: Object.keys(environment.values).filter(key => !environment.names.includes(key)), model_policy: modelPolicySummary(policy),
    ...(business ? { business_control: { ...business.registration, launch_config_file: businessFile } } : {}) }
}

async function startConfiguredInstance(repo: string, registry: InstanceRegistry, target: Parameters<typeof compose>[0],
  contract: Json, manifest: Json, progress?: boolean) {
  const { directory, project } = target
  const { name, port, business_control: business, image_id: imageId, mounts } = manifest
  compose(target, ['config', '--quiet'])
  registry.write(directory, manifest)
  const expected = mounts.analysis_workspace ? undefined : expectedAssets(contract, manifest, directory)
  startupStage(progress, 'compose-up')
  startWeb(target)
  startupStage(progress, 'listener-verify')
  const container = await readyContainer(repo, name, project, directory, imageId, port)
  if (registry.postgres) registry.confirm(directory, 'running', business?.runtime_generation)
  else registry.write(directory, { ...manifest, status: 'running', route_ready: true })
  let gateway: string | undefined
  if (business) {
    startupStage(progress, 'gateway-registration')
    gateway = JSON.parse(node('business.ts', ['--register', repo, name])).url
  }
  let assetStatus: Json | undefined
  if (expected) {
    startupStage(progress, 'asset-verification')
    const loaded = await verifyAssets(repo, name, project, directory, contract, manifest, container, expected)
    const current = registry.read(directory)
    if (current.instance_id !== manifest.instance_id) throw new Error('评测实例登记在启动期间已改变')
    registry.write(directory, { ...current, asset_load: loaded }, business?.runtime_generation)
    assetStatus = { status: 'current', current_digest: expected.digest, loaded }
  }
  return { gateway, assetStatus }
}

function privateRuntimeMounts(repo: string, contract: Json, analysis?: string) {
  const mounts = analysis ? [] : JSON.parse(node('harness-runtime.mts', ['--private-files', repo, contract.experiment_id]))
  if (!contract.native_mcp) return mounts
  const source = join(plugin, 'native-mcp')
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory() || !['index.mjs', 'client.js', 'package.json']
    .every(file => lstatSync(join(source, file), { throwIfNoEntry: false })?.isFile())) throw new Error('原生 MCP 入口尚未构建')
  return [...mounts, { source, target: '/opt/harness-native-mcp' }]
}

function prepareEvaluationDirectory(repo: string, name: string, directory: string, contract: Json, analysis?: string) {
  requireDirectory(directory)
  if (contract.harness_schema_version !== '3.0') {
    mkdirSync(directory, { recursive: true, mode: 0o755 })
    return
  }
  const root = requirePlatformLayout(PROGRAM_ROOT, repo)
  if (directory !== join(repo, '.hep/state/instances', name)) throw new Error('原生评测实例必须使用目录合同中的实例根')
  const seedPath = analysis ? undefined : contract.harness_runtime?.project_workspace?.path
  const seed = seedPath ? assertCandidatePath(contract.candidate_source_root, seedPath, true) : undefined
  const { created, projectWorkspace } = initInstanceWorkspace(root, name, { seed })
  ensureDirectory(root, relative(root, managedRuntimeFileRoot(directory, contract.harness_schema_version)))
  if (created && process.geteuid?.() === 0) normalizeHomeOwner(projectWorkspace)
  return { root, projectWorkspace }
}

function evaluationNativeHome(contract: Json, presets: string | undefined, patch: string | undefined) {
  const home = contract.native_home
  if (!home) return
  return { ...home, mounts: [...home.mounts,
    ...(contract.managed_source ? [{ source: contract.managed, target: home.bundle + '/plugins' }] : []),
    ...(presets ? [{ source: presets, target: home.bundle + '/presets' }] : []),
    ...(patch ? [{ source: patch, target: contract.patch }] : []),
  ] }
}

async function provision(repo: string, registry: InstanceRegistry, name: string, directory: string, project: string, port: number, contract: Json, policy: Json,
  image: ReturnType<typeof runtimeImage>, launch: LaunchOptions) {
  const { analysis, businessFile, instanceId } = launch
  const user = owner()
  const workspace = workspaceId(repo), home = join(directory, 'dsh-home')
  const base = analysis ? '/' : businessFile ? `/agents/${contract.agent_id}/instances/${name}/` : strictJson(sitesConfig(repo)).assistant
  if (typeof base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw new Error('评测 Web 基址无效')
  const containerName = project === `dsh-dev-${name}` ? name : project + '-dsh'
  const preset = analysis ? 'scenario-analysis' : contract.preset_id
  const environment = nativeSettings(repo, contract, policy, analysis)
  const layout = prepareEvaluationDirectory(repo, name, directory, contract, analysis)
  writeJson(join(directory, ownerFile), { schema_version: '1.0', name, project, workspace_id: workspace, asset_root: repo,
    instance_id: instanceId, ...(analysis ? { analysis_workspace: analysis } : {}),
    ...(layout ? { harness_schema_version: contract.harness_schema_version } : {}) })
  const temporary = layout && allocateTaskTemporaryDirectory(layout.root, relative(layout.root, join(layout.projectWorkspace, '.tmp')))
  try {
    if (temporary) makeUserDirectory(temporary.path, user)
    return await launchPreparedEvaluation(repo, registry, directory, contract, policy, image, {
      ...launch, user, workspace, home, base, containerName, preset, environment, name, project, port,
      projectWorkspace: layout?.projectWorkspace, temporary: temporary?.path,
    })
  } catch (error) {
    temporary?.close()
    throw error
  }
}

async function launchPreparedEvaluation(repo: string, registry: InstanceRegistry, directory: string, contract: Json, policy: Json,
  image: ReturnType<typeof runtimeImage>, { analysis, businessFile, fixture, progress, instanceId, user, workspace, home, base, containerName,
    preset, environment, name, project, port, projectWorkspace, temporary }: LaunchOptions & {
    user: ReturnType<typeof owner>; workspace: string | null; home: string; base: string; containerName: string; preset: string;
    environment: ReturnType<typeof nativeSettings>; name: string; project: string; port: number; projectWorkspace?: string; temporary?: string
  }) {
  const body = analysis ? {} : frozenWorkspace(repo, contract, policy, directory, projectWorkspace)
  const workspacePath = analysis ? '/work/evaluation-run' : body.project ? projectWorkspacePath : harnessWorkspacePath
  makeUserDirectory(home, user)
  makeUserDirectory(join(home, 'profiles/web'), user)
  const profiles = nativeProfile(repo, contract, directory, analysis, Boolean(businessFile))
  prepareRuntimeConfiguration(repo, sitesConfig(repo), user.uid, user.gid, Boolean(businessFile))

  const dependencyMounts = privateRuntimeMounts(repo, contract, analysis)
  const nativeHome = !analysis ? evaluationNativeHome(contract, body.presets, profiles.managedPatch) : undefined
  const generated = managedRuntimeFileRoot(directory, contract.harness_schema_version)
  let rendered = renderManagedCompose({ template: readFileSync(join(adapter, 'verification.compose.yaml'), 'utf8'),
    name, project, workspaceId: workspace ?? undefined, port, analysisWorkspace: Boolean(analysis), bindHome: true,
    imageId: image.image_id, imageFingerprint: image.image_build_fingerprint, scheduleCompat: profiles.profile !== profiles.original,
    managedPatchCompat: !nativeHome && Boolean(profiles.managedPatch),
    harnessRuntime: Boolean(contract.harness_runtime), projectWorkspace: Boolean(body.project), dependencyMounts,
    nativeHome, nativeTask: nativeHome ? body.project ?? contract.workspace : undefined, taskTemporary: temporary,
    assetLoadDirectory: analysis ? undefined : join(generated, 'asset-load'), workspaceEnv: !analysis && existsSync(join(contract.workspace, '.env')),
    evaluationWait: true, healthPath: base, runtimeSecret: true, profileModules: profiles.modules,
    unsafeNoAuth: Boolean(fixture), skipTestingNotice: !analysis })
  const business = businessFile ? await writeBusinessConfiguration({ repo, name, directory, businessFile, workspace, home, user,
    contract, port, rendered, originalProfile: profiles.original, base, preset, workspacePath }) : undefined
  rendered = business?.compose ?? rendered
  if (fixture) {
    const patch = join(directory, 'mcp.fixture.patch.yml')
    atomicWrite(patch, fixture.patch, 0o644)
    rendered = renderMcpFixtureCompose(rendered, patch)
  }
  const localRoutes = analysis ? undefined : (business?.localModelRoutes ?? readLocalCapabilities(contract.managed).localModelRoutes)
  atomicWrite(join(directory, 'model.patch.yml'), modelPolicyPatch(policy, localRoutes, { business: Boolean(business) }), 0o644)
  makeSecret(join(directory, secretFile), JSON.stringify(environment.values) + '\n', user)
  const composePath = join(directory, 'compose.yaml')
  atomicWrite(composePath, rendered, 0o644)
  const mounted = { ...contract, native_home: nativeHome, runtime_temporary_directory: temporary }
  const manifest = evaluationInstanceManifest({ repo, workspace, home, name, project, port, containerName, contract: mounted, policy, image,
    analysis, fixture, body, profiles, instanceId, preset, environment, workspacePath, base, business, businessFile })
  const composeEnv = { DSH_IMAGE_TAG: image.image_id, DSH_RUNTIME_UID: String(user.uid), DSH_RUNTIME_GID: String(user.gid),
    DSH_ADAPTER_HOST: adapter, DSH_HOME_HOST: home, DSH_SITES_CONFIG_HOST: sitesConfig(repo), DSH_WEB_ADAPTER_HOST: webAdapter,
    DSH_MODEL_RUNTIME_HOST: join(plugin, 'model-runtime.js'), DSH_MODEL_PATCH_HOST: join(directory, 'model.patch.yml'),
    DSH_EVALUATION_WAIT_HOST: join(plugin, 'evaluation-wait.mjs'), DSH_EVAL_TARGET_PRESET: preset, DSH_WORKSPACE_PATH: workspacePath,
    DSH_EVALUATION_PATCH: contract.evaluation_patch, DSH_WEB_PROFILE_MANIFEST_HOST: profiles.profile,
    DSH_WEB_PROFILE_RUNTIME_MANIFEST_HOST: profiles.webProfile, DSH_WEB_PROFILE_SEED_DIR_HOST: profiles.seed,
    DSH_FALLBACK_VOLUME: `${project}-fallback-${image.image_id.slice(7)}`,
    DSH_ANALYSIS_WORKSPACE_HOST: analysis, DSH_MANAGED_PATCH: manifest.managed_patch ?? undefined,
    DSH_WORKSPACE_HOST: contract.workspace, DSH_PRESETS_HOST: body.presets ?? contract.presets, DSH_MANAGED_HOST: contract.managed,
    DSH_RUNTIME_MANAGED_PATCH_HOST: profiles.managedPatch, DSH_MODEL_BINDING_HOST: join(plugin, 'model-binding-runtime.js'),
    DSH_CANDIDATE_SOURCE_HOST: contract.candidate_source_root, DSH_PROJECT_WORKSPACE_HOST: body.project,
    DSH_BUSINESS_PATCH_HOST: business ? join(directory, 'business.patch.yml') : undefined,
  }
  const target = { directory, project, file: composePath, environment: composeEnv }
  const { gateway, assetStatus } = await startConfiguredInstance(repo, registry, target, contract, manifest, progress)
  return { name, project, port, ...image, container_name: containerName, state_dir: directory, agent_id: contract.agent_id,
    workspace_path: workspacePath, workspace_mode: manifest.workspace_mode, target_preset: contract.preset_id, session_preset: preset, profile: 'web',
    dsh_running: true, listener_verified: true, base_url: gateway ?? `http://127.0.0.1:${port}${base}`, web_base_path: base,
    asset_status: assetStatus, mcp_fixture: fixture?.metadata, business_control: manifest.business_control }
}

function loopbackResponse(url: string) {
  return new Promise<{ status: number; body: string; cookie: boolean }>((accept, reject) => {
    const request = get(url, { timeout: 10_000 }, response => {
      const parts: Buffer[] = [], limit = 65_536
      let length = 0
      response.on('data', (chunk: Buffer) => {
        if (length < limit) parts.push(chunk.subarray(0, limit - length))
        length += chunk.length
      })
      response.once('end', () => accept({ status: response.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8'), cookie: Boolean(response.headers['set-cookie']?.length) }))
      response.once('error', reject)
    })
    request.once('timeout', () => request.destroy(new Error('回环端口响应超时')))
    request.once('error', reject)
  })
}

async function accessUrl(repo: string, name: string, directory: string, manifest: Json) {
  const project = ownedEvaluationProject(repo, name, manifest)
  const running = lookupContainer(repo, name, project, directory)
  if (!running?.State?.Running) throw new Error('评测实例当前未运行')
  if (manifest.business_control) {
    const state = JSON.parse(node('business.ts', ['--check-entry', repo, manifest.agent_id, name]))
    if (state.ready !== true || typeof state.url !== 'string') {
      const detail = typeof state.detail === 'string' ? '：' + redactText(state.detail) : ''
      throw new Error('无法确认评测实例业务网关入口' + detail)
    }
    return state.url
  }
  const port = manifest.port, base = manifest.web_base_path ?? '/'
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) {
    throw new Error('评测实例登记的回环入口无效')
  }
  const root = `http://127.0.0.1:${port}${base}`
  if (manifest.unsafe_no_auth) {
    const response = await loopbackResponse(root)
    if (response.status !== 200 || !response.body.includes('__DSH_BOOT__')) throw new Error('未确认原生 DSH Web 回环入口')
    return root
  }
  const logs = execute('docker', ['logs', '--tail', '200', running.Id], { timeout: 15_000 })
  const candidates = new Set([...((logs.stdout + '\n' + logs.stderr).matchAll(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9/_-]*\?token=[^\s()]+)/g))]
    .map(match => match[1]).filter(url => url.startsWith(root + '?token=')))
  if (candidates.size !== 1) throw new Error('当前运行代次未提供唯一的原生认证入口')
  const url = [...candidates][0]!
  const probe = await loopbackResponse(url)
  if (![200, 301, 302, 303, 307, 308].includes(probe.status) || !probe.cookie) throw new Error('未确认当前运行代次的原生认证入口')
  return url
}

function cleanupUnregisteredInstance(repo: string, name: string, directory: string, expected: string | undefined, remove: boolean) {
  const staged = readOwnerProof(directory)
  const project = evaluationProject(repo, name)
  if (!remove || !expected || !/^[a-f0-9]{32}$/.test(expected) || !staged || staged.schema_version !== '1.0'
    || staged.name !== name || staged.project !== project || staged.workspace_id !== workspaceId(repo) || staged.asset_root !== repo
    || staged.instance_id !== expected) throw new Error('没有可供核对的评测实例登记')
  if (listDocker('container', project).length || listDocker('network', project).length || listDocker('volume', project).length) {
    throw new Error('实例登记缺失且 Docker 仍报告项目资源；保留现场')
  }
  clearGeneratedFiles(directory, staged.harness_schema_version)
  rmSync(join(directory, ownerFile))
  return { name, project, status: 'deleted', home_retained: true, deleted: true, registration_deleted: true }
}

function ownedCleanupResources(repo: string, name: string, project: string, manifest: Json, containers: Json[]) {
  const networkIds = listDocker('network', project), volumeNames = listDocker('volume', project)
  const allowedVolumes = new Set([`${project}-fallback-${String(manifest.image_id).replace(/^sha256:/, '')}`])
  const networks = networkIds.map(id => {
    const value = inspectDocker('network', id)
    if (!scopedLabels(repo, name, project, value.Labels) || ![project + '_business', project + '_default'].includes(value.Name)
      || Object.keys(value.Containers ?? {}).some(id => !containers.some(container => container.Id === id))) {
      throw new Error('网络归属或连接实例无法确认；未移除资源')
    }
    return value
  })
  for (const name of volumeNames) {
    const volume = inspectDocker('volume', name)
    if (!scopedLabels(repo, manifest.name, project, volume.Labels) || !allowedVolumes.has(volume.Name)
      || volume.Driver !== 'local' || volume.Scope !== 'local' || volume.Options && Object.keys(volume.Options).length) {
      throw new Error('卷归属或用途无法确认；未移除资源')
    }
  }
  return { networks, volumeNames }
}

async function cleanup(repo: string, registry: InstanceRegistry, name: string, directory: string, expected: string | undefined, remove: boolean, queued = false) {
  const release = await acquireManagedInstanceLock(queued ? startupPolicy.evaluationQueueSeconds * 1000 : 120_000, new AbortController().signal)
  try {
    if (queued) startupStage(true, 'prepare')
    const manifest = readManifest(registry, directory)
    if (!manifest) return cleanupUnregisteredInstance(repo, name, directory, expected, remove)
    if (manifest.mode !== 'verification' || manifest.purpose !== 'eval' || !/^[a-f0-9]{32}$/.test(manifest.instance_id ?? '')
      || remove && (expected !== manifest.instance_id || !expected)) throw new Error('评测实例登记与清理授权不一致')
    const project = ownedEvaluationProject(repo, name, manifest)
    const containers = scopedContainers(repo, name, project, directory)
    const { networks, volumeNames } = ownedCleanupResources(repo, name, project, manifest, containers)
    const operate = async () => {
      const current = registry.read(directory)
      if (current.instance_id !== manifest.instance_id) throw new Error('评测实例操作期间登记已改变')
      for (const container of containers) {
        if (container.State?.Running) execute('docker', ['stop', '-t', '20', container.Id], { timeout: 40_000 })
        execute('docker', ['rm', container.Id], { timeout: 20_000 })
      }
      for (const network of networks) execute('docker', ['network', 'rm', network.Id], { timeout: 20_000 })
      if (listDocker('container', project).length || listDocker('network', project).length) throw new Error('评测容器或网络仍存在；保留登记')
      retireManagedLaunchTemporary(PROGRAM_ROOT, repo, directory, manifest.runtime_temporary_directory)
      if (remove) {
        for (const name of volumeNames) execute('docker', ['volume', 'rm', name], { timeout: 20_000 })
        if (listDocker('volume', project).length) throw new Error('评测镜像派生卷仍存在；保留登记')
        // 只回收本次的运行目录，已登记 HOME 与业务项目文件保持可独立检查。
        clearGeneratedFiles(directory, manifest.harness_schema_version)
      }
    }
    if (remove && manifest.business_control) await updateGatewayRegistration(repo, registration(manifest), true, undefined, operate)
    else await operate()
    if (remove) {
      registry.delete(directory)
      rmSync(join(directory, ownerFile), { force: true })
    }
    else if (registry.postgres) registry.confirm(directory, 'stopped', manifest.business_control?.runtime_generation)
    else registry.write(directory, { ...manifest, status: 'stopped', route_ready: false })
    return { name, project, status: remove ? 'deleted' : 'stopped', home_retained: true,
      ...(remove ? { deleted: true, registration_deleted: true } : {}) }
  } finally { release() }
}

try {
  const [command, ...args] = process.argv.slice(2)
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true })
  const name = values.name ?? positionals[0]
  if (!name || !validName.test(name) || positionals.length > (command === 'up' ? 0 : 1)) throw new Error('评测实例名必须使用小写 kebab-case')
  const repo = realpathSync(assetRoot()), root = instancesRoot(repo), directory = join(root, name)
  const serviceRoot = platformServiceRoot()
  if (serviceRoot !== PROGRAM_ROOT) Object.assign(process.env, { HEP_ROOT: serviceRoot, HARNESS_PROGRAM_ROOT: serviceRoot })
  const registry = new InstanceRegistry(serviceRoot, repo, effectiveNode())
  requireDirectory(root)
  requireDirectory(directory)
  if (command === 'up') console.log(JSON.stringify(await start(repo, registry, name, directory, values)))
  else if (command === 'url') {
    if (!values['non-interactive']) throw new Error('评测入口须使用 --non-interactive')
    const manifest = readManifest(registry, directory)
    if (!manifest) throw new Error('未找到评测实例登记')
    console.log(await accessUrl(repo, name, directory, manifest))
  } else if (command === 'stop' || command === 'delete') {
    console.log(JSON.stringify(await cleanup(repo, registry, name, directory, values['expected-instance-id'], command === 'delete', values['evaluation-cleanup'])))
  } else throw new Error('未知评测实例操作')
} catch (error) {
  console.error('dsh-dev: ' + redactText((error as Error).message))
  process.exitCode = 1
}
