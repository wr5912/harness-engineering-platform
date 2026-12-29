import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { businessSource, harnessSource } from '@harness-engineering-platform/hep-assets/source'
import { ensurePublicationParent, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { assertAssetPath, candidateDigest, containsLiteralLlmKey } from '../contracts/candidate-files.ts'
import { dataPath, sha256 } from '../contracts/asset-files.ts'
import { validateAuthoredBusinessHarness } from '../contracts/business-asset-contract.ts'
import { nativeHarnessBundle } from '../contracts/harness-runtime-config.ts'
import { validateAssetSyntax } from './asset-syntax.ts'

const schema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value }))
const yaml = (text: string) => load(text, { schema })

export interface TaskAssemblyInput {
  target_source: string
  expected_candidate_sha256: string
  files: { source: string; path: string; target_path?: string; expected_source_sha256: string; expected_target_sha256: string | null }[]
  configuration_edits?: { path: string; content: string; expected_target_sha256: string | null }[]
}

type AssemblyContext = { stage: string; path: string }
type RejectAssembly = (message: string, details?: Record<string, any>) => never
type AssemblySource = { source: string; agent_id: string; candidate: string; entry: Record<string, any> }

async function prepare(root: string, input: TaskAssemblyInput) {
  const context = { stage: 'target', path: '' }
  try { return await prepareAssets(root, input, context) }
  catch (error) {
    if (error instanceof AssetOperationError) throw error
    const message = (error as Error).message
    const pathError = ['路径必须是工作区内的 POSIX 相对路径', '不允许符号链接路径', 'Candidate 不能包含符号链接', '运行状态、依赖、环境凭据和 LLM API Key 不能作为装配资产'].includes(message)
    throw new AssetOperationError('assembly_validation_failed', pathError ? message : '装配预检失败，请核对该阶段的来源、路径和配置格式', { ...context, filesystem_code: (error as NodeJS.ErrnoException).code ?? null, next_action: 'tasks/assembly-preview' })
  }
}

async function prepareAssets(root: string, input: TaskAssemblyInput, context: AssemblyContext) {
  const reject = (message: string, details: Record<string, any> = {}): never => { throw new AssetOperationError('assembly_validation_failed', message, { ...context, ...details, next_action: 'tasks/assembly-preview' }) }
  const assetPath = (path: string) => {
    if (path === 'dsh' || path.startsWith('dsh/')) reject('装配资产须使用当前 dsh-home 布局', { path })
    assertAssetPath(path)
  }
  const selected = (selector: string) => {
    if (typeof selector !== 'string' || !selector.startsWith('business:')) reject('请选择 business:<agent-id>；研究来源已停用')
    const entry = businessSource(root, selector)
    if (entry.harness_schema_version !== '3.0') reject('资产装配需要当前的 Harness v3 和 dsh-home')
    return { source: entry.source_id as string, agent_id: entry.agent_id as string, candidate: dataPath(entry.repository_root, entry.asset_root), entry }
  }
  const target = selected(input.target_source)
  if (target.entry.tag !== undefined) throw new AssetOperationError('read_only', 'Git tag 或固定提交只读，请选择当前业务工作树作为装配目标')
  const actual = candidateDigest(target.candidate)
  if (actual !== input.expected_candidate_sha256) reject('目标 Candidate 已变化，请重新预览', { expected_sha256: input.expected_candidate_sha256, actual_sha256: actual })
  if (!Array.isArray(input.files) || !input.files.length) reject('请选择需要复用的资产文件')
  const seen = new Set<string>()
  const files = [...requestedAssetCopies(input.files, target, selected, seen, context, assetPath, reject),
    ...requestedConfigurationEdits(input.configuration_edits ?? [], target, seen, context, assetPath, reject)]
  await validateAssetSyntax(files.map(file => ({ rel: file.path, content: file.content })))
  return { target, files, references: prepareAssemblyReferences(target, files, context, assetPath, reject) }
}

function requestedAssetCopies(requested: TaskAssemblyInput['files'], target: AssemblySource, selected: (source: string) => AssemblySource,
  seen: Set<string>, context: AssemblyContext, assetPath: (path: string) => void, reject: RejectAssembly) {
  return requested.map(item => {
    context.stage = 'source'; context.path = item.path
    const source = selected(item.source)
    const targetPath = item.target_path ?? item.path
    assetPath(item.path)
    assetPath(targetPath)
    const from = dataPath(source.candidate, item.path), to = dataPath(target.candidate, targetPath)
    if (seen.has(to)) reject('装配目标路径重复')
    seen.add(to)
    if (!lstatSync(from).isFile() || lstatSync(from).size > 1024 * 1024) reject('仅支持不超过 1 MiB 的普通资产文件')
    const content = readFileSync(from)
    assertAssetPath(item.path, content); assertAssetPath(targetPath, content)
    if (sha256(content) !== item.expected_source_sha256) reject('复用来源已变化，请重新选择', { expected_sha256: item.expected_source_sha256, actual_sha256: sha256(content) })
    if (containsLiteralLlmKey(item.path, content.toString('utf8'))) reject('资产包含 LLM API Key 常量，不能装配')
    context.stage = 'target-file'; context.path = targetPath
    const before = existsSync(to) ? readFileSync(to) : null
    if ((before === null ? null : sha256(before)) !== item.expected_target_sha256) reject('装配目标已变化，请重新预览', { expected_sha256: item.expected_target_sha256, actual_sha256: before === null ? null : sha256(before) })
    return { from, to, path: targetPath, content, before, mode: lstatSync(from).mode & 0o111 ? 0o755 : 0o644,
      previousMode: before ? lstatSync(to).mode & 0o777 : null, source: source.source, source_path: item.path,
      sha256: sha256(content), operation: before === null ? 'create' : 'replace' }
  })
}

function requestedConfigurationEdits(requested: NonNullable<TaskAssemblyInput['configuration_edits']>, target: AssemblySource,
  seen: Set<string>, context: AssemblyContext, assetPath: (path: string) => void, reject: RejectAssembly) {
  return requested.map(edit => {
    context.stage = 'configuration'; context.path = edit.path
    assetPath(edit.path)
    const to = dataPath(target.candidate, edit.path)
    if (seen.has(to)) reject('装配目标路径重复')
    seen.add(to)
    if (typeof edit.content !== 'string' || Buffer.byteLength(edit.content) > 1024 * 1024) reject('配置编辑内容无效或过大')
    assertAssetPath(edit.path, edit.content)
    if (containsLiteralLlmKey(edit.path, edit.content)) reject('配置不能包含 LLM API Key 常量')
    const before = existsSync(to) ? readFileSync(to) : null
    if ((before === null ? null : sha256(before)) !== edit.expected_target_sha256) reject('装配配置已变化，请重新预览', { expected_sha256: edit.expected_target_sha256, actual_sha256: before === null ? null : sha256(before) })
    if (/\.ya?ml$/.test(edit.path)) yaml(edit.content)
    if (/\.json$/.test(edit.path)) JSON.parse(edit.content)
    return { from: '', to, path: edit.path, content: Buffer.from(edit.content), before,
      mode: before && lstatSync(to).mode & 0o111 ? 0o755 : 0o644,
      previousMode: before ? lstatSync(to).mode & 0o777 : null, source: target.source, source_path: edit.path,
      sha256: sha256(edit.content), operation: before === null ? 'create' : 'replace' }
  })
}

function prepareAssemblyReferences(target: AssemblySource, files: { path: string; content: Buffer }[],
  context: AssemblyContext, assetPath: (path: string) => void, reject: RejectAssembly) {
  const read = (path: string, optional = false) => {
    context.stage = 'configuration-references'; context.path = path
    const draft = files.find(file => file.path === path)?.content.toString('utf8')
    if (draft !== undefined) return draft
    const file = dataPath(target.candidate, path)
    if (optional && !existsSync(file)) return undefined
    if (!lstatSync(file).isFile()) reject('装载引用需要普通资产文件')
    return readFileSync(file, 'utf8')
  }
  const harnessText = read('harness.yaml')!, harness = yaml(harnessText) as Record<string, any>
  if (harness?.agent?.id !== target.agent_id) reject('Harness 的智能体 ID 不能改变')
  const base = `${target.entry.asset_root}/`
  validateAuthoredBusinessHarness(target.entry.business_repository, harness, base + 'harness.yaml')
  const profile = `dsh-home/profiles/${harness.loadable_assets.profile}`
  const bundle = nativeHarnessBundle(harness.loadable_assets.profile, harness.loadable_assets.home)
  target.entry = harnessSource(target.agent_id, base.slice(0, -1), harness, (path, optional) => read(path.slice(base.length), optional), harnessText)
  const references = new Set<string>()
  function inspect(value: unknown): void {
    if (typeof value === 'string') {
      if (value.startsWith('/opt/dsh-presets/') || value.startsWith('/opt/dsh-managed/')) reject('配置引用须使用原生 DSH HOME 路径')
      const prefix = '/var/lib/dsh/'
      if (!value.startsWith(prefix) || value.includes('${')) return
      const path = 'dsh-home/' + value.slice(prefix.length)
      assetPath(path)
      const file = dataPath(target.candidate, path)
      if (!files.some(item => item.path === path) && !existsSync(file)) reject('目标配置引用了不存在的资产', { path })
      references.add(path)
    } else if (Array.isArray(value)) value.forEach(inspect)
    else if (value && typeof value === 'object') Object.values(value).forEach(inspect)
  }
  for (const path of new Set([`${profile}/cordis.patch.yml`, `${profile}/package.json`, `${bundle}/cordis.patch.yml`,
    `${bundle}/package.json`, `${bundle}/presets/${target.entry.preset}`,
    ...(target.entry.guard ? [`${bundle}/plugins/${target.entry.guard}`] : []),
    ...Object.values(target.entry.harness_runtime?.role_instructions ?? {}),
    ...Object.values(target.entry.harness_runtime?.preset_files ?? {})] as string[])) {
    const body = read(path)!
    if (/\.ya?ml$/.test(path)) inspect(yaml(body))
    if (path.endsWith('.json')) JSON.parse(body)
  }
  return [...references]
}

function assertAssemblyActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new AssetOperationError('aborted', '智能体操作已取消')
}

export async function previewTaskAssembly(root: string, input: TaskAssemblyInput, signal?: AbortSignal) {
  assertAssemblyActive(signal)
  const { target, files, references } = await prepare(root, input)
  assertAssemblyActive(signal)
  return { source: target.source, candidate_sha256: candidateDigest(target.candidate),
    files: files.map(({ path, source, source_path, sha256, operation }) => ({ path, source, source_path, sha256, operation })),
    bindings: { status: 'declared', referenced_assets: references, runtime_verified: false },
    note: '选定资产和配置引用已核对；实际 Plugin 依赖、MCP 可达性和装载仍须通过新 Session 验证。' }
}

export async function applyTaskAssembly(root: string, input: TaskAssemblyInput, signal?: AbortSignal) {
  assertAssemblyActive(signal)
  const { target, files, references } = await prepare(root, input)
  assertAssemblyActive(signal)
  const written: typeof files = []
  try {
    for (const file of files) {
      ensurePublicationParent(file.to, root)
      writeMigrationFile(root, file.to, file.content, { mode: file.mode, deferCollection: true }, file.before === null, () => {
        const current = existsSync(file.to) ? sha256(readFileSync(file.to)) : null
        if (current !== (file.before === null ? null : sha256(file.before))) throw new Error('装配期间目标已被修改，请重新预览')
      })
      written.push(file)
    }
  } catch (error) {
    for (const file of written.reverse()) {
      if (!existsSync(file.to) || sha256(readFileSync(file.to)) !== file.sha256 || (lstatSync(file.to).mode & 0o111 ? 0o755 : 0o644) !== file.mode) continue
      if (file.before === null) rmSync(file.to)
      else writeMigrationFile(root, file.to, file.before, { mode: file.previousMode!, deferCollection: true })
    }
    throw new AssetOperationError('assembly_apply_failed', '装配写入失败；已恢复未被并行修改的本次写入，请核对实际状态后继续', { stage: 'write', filesystem_code: (error as NodeJS.ErrnoException).code ?? null, next_action: 'tasks/assembly-preview' })
  }
  return { source: target.source, candidate_sha256: candidateDigest(target.candidate),
    files: files.map(({ path, source, source_path, sha256 }) => ({ path, source, source_path, sha256 })),
    bindings: { status: 'declared', referenced_assets: references, runtime_verified: false, preset: target.entry.preset, patch: target.entry.patch,
      required_env_names: target.entry.required_env_names ?? [] },
    next_step: '在目标 Preset/Plugin 配置中绑定所选资产；工具通过 MCP 配置管理接入，再用新 Session 和业务评测核验。' }
}
