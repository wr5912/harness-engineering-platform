import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { parseArgs } from 'node:util'
import { businessSource } from '@harness-engineering-platform/hep-assets/source'
import { nativeHarnessHome } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { businessArtifacts } from '@harness-engineering-platform/hep-deploy/agent-artifacts'
import { nativeStandalonePaths, nativeStandaloneProfile } from './standalone/source.mts'
import { expandUserPath } from '../../../host/hep-context/contracts/paths.ts'
import { declaredBusinessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'
import { imageInputDigests, standardImage } from './image-identity.mts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { PROGRAM_ROOT, assetRoot, businessSourceIdentity, workspaceId, workspaceLocalPath } from './evaluation-workspace.mts'

export { readStrictJson as strictJson }
const adapter = import.meta.dirname
export const LOCK = join(adapter, 'source.lock.json')
export const IMAGE_LABEL_KEY = 'org.harness-engineering-platform.dsh.image-build-fingerprint'
const defaultSource = 'business:security-operations-expert'
type JsonMap = Record<string, any>

export function effectiveNode() {
  const selected = process.env.HEP_NODE || process.env.HARNESS_NODE
  if (!selected) return process.execPath
  const paths = selected.includes('/') ? [selected] : (process.env.PATH ?? '').split(delimiter).map(directory => join(directory, selected))
  for (const path of paths) {
    try { accessSync(path, constants.X_OK); return path } catch { continue }
  }
  throw new Error(`环境变量指定的 Node.js 不可执行：${selected}`)
}

export function selectedWorkspaceImage(repo: string): JsonMap {
  const path = workspaceLocalPath(repo, 'artifacts', 'runtime-images', 'registry.json')
  try {
    const value = readStrictJson(path), selected = value.selected
    if (!selected || typeof selected !== 'object' || Array.isArray(selected)) return {}
    if (value.schemaVersion !== 1) console.warn(`dsh-dev warning: Runtime 镜像登记版本为 ${value.schemaVersion}，继续读取所选镜像。`)
    const { tag, id, fingerprint, arch } = selected
    if (!id && !tag) throw new Error('selected 没有镜像引用')
    if (arch !== 'amd64' && arch !== 'arm64') console.warn(`dsh-dev warning: Runtime 镜像架构记录未识别：${arch}，继续使用所选镜像。`)
    return { local_image_tag: tag || id, image_id: id ?? null, build_fingerprint: fingerprint ?? null, workspace_default: true,
      platform: `linux/${arch ?? 'None'}` }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`dsh-dev warning: Runtime 镜像默认登记不可用（${path}: ${(error as Error).message}），沿用来源默认镜像`)
    return {}
  }
}

export function safeRelativePath(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\\')) throw new Error('source path must be a POSIX relative string')
  if (value.split('/').some(part => !part || part === '.' || part === '..') || value.includes('\0')) throw new Error(`unsafe relative path: ${value}`)
  return value
}

export function realFileBelow(root: string, path: string) {
  let current = root
  let info
  for (const part of safeRelativePath(path).split('/')) {
    current = join(current, part)
    try { info = lstatSync(current) } catch { return false }
    if (info.isSymbolicLink()) return false
  }
  return Boolean(info?.isFile() && info.nlink === 1)
}

function assertDirectories(repository: string, expected: string) {
  let current = repository
  for (const part of expected.split('/')) {
    current = join(current, part)
    if (!lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`missing or symlinked source ancestor: ${current}`)
  }
  for (const name of ['workspace', 'presets', 'managed']) {
    const directory = join(current, name)
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`missing or symlinked source directory: ${directory}`)
  }
}

function assertSourceFiles(item: JsonMap, root: string, requireAssets: boolean) {
  for (const [key, folder] of [['patch', 'managed'], ['preset', 'presets'], ['guard', 'managed']]) {
    if (key === 'guard' && item[key] == null) continue
    const path = safeRelativePath(item[key])
    if (requireAssets && !realFileBelow(root, `${folder}/${path}`)) throw new Error(`missing or unsafe source file: ${key}`)
  }
}

function assertRuntimeAssets(item: JsonMap, candidate: string) {
  const runtime = item.harness_runtime
  if (!runtime) return
  for (const file of [...Object.values(runtime.preset_files), ...Object.values(runtime.role_instructions)]) {
    if (!realFileBelow(candidate, safeRelativePath(file))) throw new Error('missing or unsafe Harness runtime asset')
  }
  if (runtime.project_workspace) {
    const project = join(candidate, safeRelativePath(runtime.project_workspace.path))
    if (!lstatSync(project, { throwIfNoEntry: false })?.isDirectory() || realpathSync(project) !== project) {
      throw new Error('project workspace seed must be a plain Candidate directory')
    }
  }
}

function environmentNames(item: JsonMap) {
  for (const key of ['config_markers', 'required_env_names', 'optional_env_names']) {
    const values = item[key] ?? []
    if (!Array.isArray(values) || key === 'config_markers' && !values.length || values.some(value => typeof value !== 'string' || !value)) throw new Error(`invalid ${key}`)
    if (values.length !== new Set(values).size) throw new Error(`duplicate ${key}`)
  }
  const required: string[] = item.required_env_names ?? [], optional: string[] = item.optional_env_names ?? []
  if (required.some(name => optional.includes(name))) throw new Error('environment name cannot be both required and optional')
  if ([...required, ...optional].some(name => !/^[A-Z][A-Z0-9_]*$/.test(name))) throw new Error('invalid environment name')
  return { required, optional }
}

function assertNativeSource(candidate: string, assetRoot: string, native: ReturnType<typeof nativeStandalonePaths>, item: JsonMap) {
  const artifacts = businessArtifacts(candidate, assetRoot)
  nativeStandaloneProfile(candidate, native, file => artifacts.get(file)?.sourcePath)
  const guard = item.guard ? [`${native.plugins}/${safeRelativePath(item.guard)}`] : []
  for (const file of [native.bundlePatch, `${native.presets}/${safeRelativePath(item.preset)}`, ...guard]) {
    if (!artifacts.has(file) && !realFileBelow(candidate, file)) throw new Error(`missing or unsafe native Harness file: ${file}`)
  }
}

function sourceRoots(item: JsonMap, assetRoot: string, requireAssets: boolean) {
  const [agent, variant, revision] = businessSourceIdentity(item.source_id)
  const main = `agents/${agent}`, path = variant ? `${main}/variants/${variant}` : main
  if (item.source_kind !== 'business' || item.agent_id !== agent || (item.variant_id ?? null) !== variant || safeRelativePath(item.source_path ?? path) !== path) {
    throw new Error('来源工具返回的业务 Harness 身份与目录不一致')
  }
  if (variant && (item.source_commit ?? null) !== revision) throw new Error('变体 Git 提交与业务来源身份不一致')
  const root = variant && !revision ? path : main
  const home = nativeHarnessHome(item.harness_schema_version)
  if (safeRelativePath(item.candidate_root) !== root + '/' + (home ?? 'dsh')) {
    throw new Error('candidate root does not belong to selected business agent')
  }
  const repository: string = item.repository_root, candidate = join(repository, root), dsh = join(candidate, home ?? 'dsh')
  const native = home ? nativeStandalonePaths(item.profile, home) : undefined
  if (native) {
    if (requireAssets) assertNativeSource(candidate, assetRoot, native, item)
  } else {
    if (requireAssets) assertDirectories(repository, `${root}/dsh`)
    assertSourceFiles(item, dsh, requireAssets)
  }
  if (requireAssets) assertRuntimeAssets(item, candidate)
  return { agent, variant, path, root, repository, candidate, dsh, native }
}

function businessContract(item: JsonMap, repo: string, lockPath: string, requireAssets: boolean, evaluationSource: 'source' | 'current'): JsonMap {
  const { agent, variant, path, root, repository, candidate, dsh, native } = sourceRoots(item, repo, requireAssets)
  if (!['web', 'sdk'].includes(item.profile)) throw new Error('only the DSH web and sdk profiles are supported')
  const { required, optional } = environmentNames(item)
  const preset = (item.preset as string).split('/')
  if (preset.length < 2) throw new Error('preset 必须声明为 <preset-id>/<file>，以便确定运行目标身份')
  let profile = join(adapter, 'verification-home-controls', `${item.profile}-profile.package.json`)
  if (item.profile_manifest !== undefined) {
    const relative = safeRelativePath(item.profile_manifest)
    const expected = native?.profileManifest ?? `dsh/managed/${item.profile}-profile.package.json`
    if (relative !== `${root}/${expected}` || !realFileBelow(repository, relative)) throw new Error('invalid business profile manifest')
    profile = join(repository, relative)
  }
  const nativeBundle = native ? '/var/lib/dsh/' + native.bundle.slice(native.home.length + 1) : undefined
  const relativeHome = (file: string) => '/var/lib/dsh/' + file.slice((native?.home.length ?? 0) + 1)
  const mounted = native ? [`${native.home}/AGENTS.md`, native.bundle] : []
  if (native) {
    for (const name of ['skills', 'references']) {
      const file = `${native.home}/${name}`, directory = join(candidate, file)
      const info = lstatSync(directory, { throwIfNoEntry: false })
      if (info && (!info.isDirectory() || realpathSync(directory) !== directory)) throw new Error(`unsafe native HOME directory: ${file}`)
      if (info) mounted.push(file)
    }
  }
  const currentEvaluation = `agents/${agent}/evaluation.md`
  return {
    schema_version: '2.1', source_kind: 'business', source_id: item.source_id, experiment_id: agent, agent_id: agent,
    ...(Object.hasOwn(item, 'business_entry') ? { business_entry: item.business_entry } : {}),
    ...(item.retention === 'ephemeral' ? { retention: 'ephemeral' } : {}),
    source_path: path, ...(variant ? { variant_id: variant } : {}), candidate_root: dsh, experiment_root: candidate,
    workspace: native ? join(candidate, 'project') : join(dsh, 'workspace'),
    presets: native ? join(candidate, native.presets) : join(dsh, 'presets'),
    managed: native ? join(candidate, native.plugins) : join(dsh, 'managed'),
    ...(native ? { harness_schema_version: item.harness_schema_version, native_home: { bundle: nativeBundle,
      patch_host: join(candidate, native.bundlePatch), profile_seed: join(candidate, native.profilePatch),
      mounts: mounted.map(file => ({ source: join(candidate, file), target: relativeHome(file) })) } } : {}),
    profile: item.profile, profile_manifest: profile, runtime_lock: lockPath, program_root: PROGRAM_ROOT, asset_root: repo,
    workspace_id: workspaceId(repo), evaluation_patch: '/opt/dsh-adapter/evaluation-registry.patch.yml',
    patch: nativeBundle ? `${nativeBundle}/${item.patch}` : '/opt/dsh-managed/' + item.patch,
    preset: (nativeBundle ? `${nativeBundle}/presets/` : '/opt/dsh-presets/') + item.preset, preset_id: preset[0],
    guard: item.guard ? (nativeBundle ? `${nativeBundle}/plugins/` : '/opt/dsh-managed/') + item.guard : null,
    config_markers: item.config_markers, required_env_names: required, optional_env_names: optional,
    environment_defaults: item.environment_defaults ?? {}, image: standardImage({ lockPath, lock: readStrictJson(lockPath) }),
    ...(item.harness_runtime ? { harness_runtime: item.harness_runtime } : {}),
    ...(item.profile === 'sdk' && item.harness_runtime?.project_workspace ? { workspace_path: '/work/project' } : {}),
    reference_root: candidate, business_root: realFileBelow(item.business_repository, currentEvaluation) ? item.business_repository : null,
    candidate_source_root: candidate, business_repository: item.business_repository,
    ...(item.source_commit ? { source_ref: `git:${item.source_commit}`, source_tag: item.tag ?? null, source_snapshot_root: repository } : {}),
    evaluation_path: evaluationSource === 'current' ? join(item.business_repository, currentEvaluation) : join(candidate, 'evaluation.md'),
    evaluation_source_path: evaluationSource === 'current' ? currentEvaluation : `${path}/evaluation.md`,
  }
}

function verifyUnsupportedRelease(repo: string, name: string): never {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(name)) throw new Error(`invalid release identity: ${name}`)
  const root = join(repo, 'releases', name)
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || !['manifest.yaml', 'artifact-manifest.json'].every(file => realFileBelow(root, file))) {
    throw new Error(`unknown release source: ${name}`)
  }
  throw new Error('release sources resolve only after the first immutable Release is published and its container mapping is wired')
}

export function resolveSource(source: string, { repo = assetRoot(), lockPath = LOCK, requireAssets = true, sourceRef, evaluationSource = 'source' }: {
  repo?: string; lockPath?: string; requireAssets?: boolean; sourceRef?: string; evaluationSource?: 'source' | 'current'
} = {}): JsonMap {
  if (evaluationSource !== 'source' && evaluationSource !== 'current') throw new Error('evaluation_source 必须是 source 或 current')
  if (!source && !sourceRef) source = defaultSource
  if (source.startsWith('business:')) {
    repo = realpathSync(expandUserPath(repo))
    const declared = declaredBusinessAgentsRoot(repo)
    if (!declared || !lstatSync(declared, { throwIfNoEntry: false })?.isDirectory()) throw new Error('未配置可用的业务智能体仓库')
    const origin = realpathSync(declared)
    if (origin === repo) throw new Error('业务智能体仓库必须独立于数据仓库')
    const contract = businessContract(businessSource(repo, source, origin), repo, lockPath, requireAssets, evaluationSource)
    if (sourceRef && sourceRef !== contract.source_ref) throw new Error('固定提交与业务 Git tag 不一致；当前工作树不接受 source_ref')
    return contract
  }
  if (sourceRef) throw new Error('source_ref 只能用于 business:<agent-id> 来源；旧 Experiment 评测来源已停用')
  if (source.startsWith('experiment:')) throw new Error('incompatible legacy source: experiment/Candidate 来源已停用')
  if (source.startsWith('release:')) return verifyUnsupportedRelease(realpathSync(expandUserPath(repo)), source.slice('release:'.length))
  if (source.includes(':')) throw new Error(`unknown source selector: ${source}`)
  throw new Error('source selector 必须使用 business:<agent-id>')
}

export function mountPlan(contract: JsonMap, role: string, { taskDir, outputDir, evalInput }: {
  taskDir?: string; outputDir?: string; evalInput?: string
} = {}) {
  if (role !== 'subject' && role !== 'scoring') throw new Error('role must be subject 或 scoring')
  if (evalInput !== undefined && role !== 'subject') throw new Error('eval-input 只允许挂载给被测角色（subject）')
  const mount = (host: string, container: string, mode: 'ro' | 'rw', purpose: string) => ({ host, container, mode, purpose })
  const mounts = [mount(contract.workspace, '/work/harness/workspace', 'ro', 'harness-workspace'),
    mount(contract.presets, '/opt/dsh-presets', 'ro', 'presets'), mount(contract.managed, '/opt/dsh-managed', 'ro', 'managed')]
  if (role === 'scoring' && contract.reference_root) mounts.push(mount(contract.reference_root, '/work/reference', 'ro', 'reference'))
  if (evalInput) mounts.push(mount(evalInput, '/work/eval-input', 'ro', 'eval-input'))
  if (taskDir) mounts.push(mount(taskDir, '/work/task', 'rw', 'task-workspace'))
  if (outputDir) mounts.push(mount(outputDir, '/work/output', 'rw', 'run-output'))
  return { schema_version: '2.1', role, source_id: contract.source_id, grading_material_exposed: role === 'scoring',
    subject_input_declared: role === 'subject' ? Boolean(evalInput) : null, mounts }
}

function main() {
  const { values } = parseArgs({ options: { source: { type: 'string' }, 'source-ref': { type: 'string' }, repo: { type: 'string' },
    'image-identity-for': { type: 'string' }, 'image-metadata': { type: 'boolean' },
    field: { type: 'string' }, 'image-input-digests': { type: 'boolean' }, 'env-names': { type: 'boolean' }, 'allow-missing-assets': { type: 'boolean' },
    'evaluation-source': { type: 'string' }, 'mount-plan': { type: 'string' }, 'task-dir': { type: 'string' },
    'output-dir': { type: 'string' }, 'eval-input': { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) { console.log('用法：node source-contract.mts [--source SOURCE] [--repo PATH] [--source-ref git:SHA] [--mount-plan subject|scoring]'); return }
  if (values['image-metadata'] || values['image-identity-for']) {
    const image = standardImage({ platform: values['image-identity-for'], lock: readStrictJson(LOCK) })
    console.log(JSON.stringify(values['image-metadata'] ? image : { tag: image.local_image_tag, fingerprint: image.build_fingerprint })); return
  }
  if ([values.field, values['image-input-digests'], values['env-names'], values['mount-plan']].filter(Boolean).length > 1) {
    throw new Error('choose only one of --field、--image-input-digests、--env-names、--mount-plan')
  }
  if (values['image-input-digests']) { console.log(JSON.stringify(imageInputDigests(adapter))); return }
  const evaluationSource = values['evaluation-source']
  if (evaluationSource !== undefined && evaluationSource !== 'source' && evaluationSource !== 'current') {
    throw new Error('evaluation_source 必须是 source 或 current')
  }
  const contract = resolveSource(values.source ?? '', { repo: values.repo, sourceRef: values['source-ref'],
    requireAssets: !values['allow-missing-assets'], evaluationSource })
  if (values['mount-plan']) {
    console.log(JSON.stringify(mountPlan(contract, values['mount-plan'], { taskDir: values['task-dir'], outputDir: values['output-dir'], evalInput: values['eval-input'] }))); return
  }
  if (values['env-names']) { if (contract.required_env_names.length) console.log(contract.required_env_names.join('\n')); return }
  if (values.field) {
    const value = values.field.split('.').reduce<any>((item, key) => item && typeof item === 'object' ? item[key] : undefined, contract)
    if (typeof value !== 'string') throw new Error('field must name a top-level string')
    console.log(value); return
  }
  console.log(JSON.stringify(contract))
}

if (import.meta.main) {
  try { main() }
  catch (error) { console.error(`DSH source resolution failed: ${(error as Error).message}`); process.exitCode = 1 }
}
