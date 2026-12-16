#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as fromRoot, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { parseDocument } from 'yaml'
import { VERSION_ID } from '../../packages/host/hep-assets/contracts/version-id.ts'
import { defaultProgramRoot, resolveWorkspaceLocation } from '../../packages/host/hep-context/contracts/paths.ts'
import { parseStrictJson } from '../../packages/host/hep-context/contracts/strict-json.ts'
import { readWorkspaceDescriptor } from '../../packages/host/hep-context/contracts/workspace.ts'

const SCHEMA_VERSION = '1.0'
const FROZEN_SPEC_COMMIT = 'aa3f27ae0b785191d0a122a6857154640073d73b'
export const STANDARD_COPIES = {
  'Harness_Repo目录结构设计说明_v1.1.md': 'cdea9c8612284a81f7a9c9cbbe1989996ff1c839f5b511c8bdfb8e56a76031fa',
  'Harness_Asset_Repository规范_v1.0.md': 'd1c5681232fa385b5caefaa2dabba941493a8bbce315eda0a0eedd3aca3011a3',
}
const REQUIRED_ROOT_FILES = [
  'README.md', 'AGENTS.md', 'VERSION.md', 'CHANGELOG.md', '.gitignore', '.codex/config.toml', 'docs/acceptance.md',
  'docs/项目审查原则.md', 'docs/AI纠错经验总结.md', 'docs/项目术语表.md', 'docs/standards/SOURCES.md',
  'docs/standards/PROJECT-INTERPRETATION.md',
]
const REQUIRED_SKILLS = {
  'ai-correction-log': ['scripts/record-correction.mts'],
  'dsh-platform-development': [],
  'continuous-dev-progress-vs-project-vision-gap-assessment': ['references/assessment-method.md', 'references/presentation-spec.md'],
}
const RETIRED_SKILLS = ['baseline-eval', 'delivery-review', 'dsh-release-verify', 'security-control-boundary']
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/
const RELEASE = /^([a-z0-9]+(?:-[a-z0-9]+)*)-v(.+)$/
const COMMIT = /^[0-9a-f]{40}$/
const PLACEHOLDERS = new Set(['.gitkeep', '.keep', '.DS_Store'])
const MAX_TEXT_BYTES = 4 * 1024 * 1024
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_ASSET_FILES = 100_000
const PROGRAM_ROOT = resolveWorkspaceLocation(defaultProgramRoot())
const reportScope = '校验项目与当前 Harness 资产合同'

type Issue = { code: string, message: string, path?: string }
type ArtifactRecord = { path: string, sha256: string, size: number }

const issue = (code: string, message: string, path?: string): Issue => ({ code, message, ...(path === undefined ? {} : { path }) })
const detail = (error: unknown) => error instanceof Error ? error.message : String(error)
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const stats = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const sorted = (entries: string[]) => entries.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function relative(path: string, root: string) {
  const result = fromRoot(root, path)
  return result === '..' || result.startsWith('..' + sep) || isAbsolute(result) ? path : result || '.'
}

function readText(path: string) {
  if ((stats(path)?.size ?? 0) > MAX_TEXT_BYTES) throw new Error('文本超过 4 MiB 上限')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

function yaml(path: string) {
  const document = parseDocument(readText(path), { version: '1.1', uniqueKeys: true, merge: false, prettyErrors: false })
  if (document.errors.length) throw document.errors[0]
  const value: unknown = document.toJS({ maxAliasCount: 100 })
  if (!object(value) || Object.keys(value).length === 0) throw new Error('必须是非空 YAML object')
  return value
}

function material(path: string) {
  const info = stats(path)
  return info?.isFile() && info.size > 0 && !PLACEHOLDERS.has(basename(path))
}

function* entries(directory: string, include: (path: string) => boolean = () => true): Generator<string> {
  const children = readdirSync(directory, { withFileTypes: true })
    .filter(entry => include(join(directory, entry.name)))
  for (const entry of children) yield join(directory, entry.name)
  for (const entry of children) {
    if (entry.isDirectory()) yield* entries(join(directory, entry.name), include)
  }
}

function validateGovernance(root: string, errors: Issue[]) {
  for (const name of REQUIRED_ROOT_FILES) {
    if (!material(join(root, name))) errors.push(issue('ROOT_FILE', '缺少非空实体文件', name))
  }
  const path = join(root, '.codex/config.toml')
  try {
    const config = parseToml(readText(path), { integersAsBigInt: true })
    if (!object(config.features) || config.features.memories !== true) {
      errors.push(issue('MEMORY', 'features.memories 必须显式为 true', relative(path, root)))
    }
  } catch (error) {
    errors.push(issue('MEMORY', '无法解析项目配置：' + detail(error), relative(path, root)))
  }
}

function skillName(path: string) {
  try {
    const text = readText(path)
    const end = text.indexOf('\n---\n', 4)
    return text.startsWith('---\n') && end >= 0
      ? text.slice(4, end).split('\n').find(line => line.startsWith('name:'))?.slice(5).trim()
      : undefined
  } catch { return undefined }
}

function validateSkills(root: string, errors: Issue[]) {
  const directory = join(root, '.agents/skills')
  if (!stats(directory)?.isDirectory()) {
    errors.push(issue('SKILLS_ROOT', '.agents/skills 必须是实体目录'))
    return
  }
  for (const retired of RETIRED_SKILLS) {
    const path = join(directory, retired)
    if (existsSync(path)) errors.push(issue('RETIRED_SKILL', '项目不维护已退役的生产化技能', path))
  }
  for (const [name, resources] of Object.entries(REQUIRED_SKILLS)) {
    const skill = join(directory, name)
    if (!stats(skill)?.isDirectory()) {
      errors.push(issue('SKILL_REQUIRED', '缺少项目技能', relative(skill, root)))
      continue
    }
    const instructions = join(skill, 'SKILL.md')
    if (skillName(instructions) !== name) {
      errors.push(issue('SKILL_NAME', 'SKILL.md name 必须与目录一致', relative(instructions, root)))
    }
    const metadata = join(skill, 'agents/openai.yaml')
    try {
      if (!material(metadata)) throw new Error('技能缺少 agents/openai.yaml')
      const { policy } = yaml(metadata)
      if (!object(policy) || typeof policy.allow_implicit_invocation !== 'boolean') {
        throw new Error('policy.allow_implicit_invocation 必须是 bool')
      }
      if (name === 'continuous-dev-progress-vs-project-vision-gap-assessment' && policy.allow_implicit_invocation) {
        throw new Error('此技能只允许显式调用')
      }
    } catch (error) { errors.push(issue('SKILL_OPENAI', detail(error), relative(metadata, root))) }
    for (const resource of resources) {
      const path = join(skill, resource)
      if (!material(path)) errors.push(issue('SKILL_RESOURCE', '技能缺少必要资源', relative(path, root)))
    }
  }
}

function validateStandards(root: string, errors: Issue[]) {
  const directory = join(root, 'docs/standards')
  for (const [name, expected] of Object.entries(STANDARD_COPIES)) {
    const path = join(directory, name)
    if (!stats(path)?.isFile()) errors.push(issue('STANDARD_COPY', '缺少受控规范副本', relative(path, root)))
    else if (hash(readFileSync(path)) !== expected) errors.push(issue('STANDARD_HASH', '受控规范副本摘要已变化', relative(path, root)))
  }
  const sourcePath = 'docs/standards/SOURCES.md'
  let sources: string
  try { sources = readText(join(root, sourcePath)) }
  catch (error) { errors.push(issue('SOURCES', detail(error), sourcePath)); return }
  if (!sources.includes(FROZEN_SPEC_COMMIT)) errors.push(issue('SPEC_COMMIT', 'SOURCES.md 缺少锁定提交', sourcePath))
  if (!sources.includes('未来生产化参考')) {
    errors.push(issue('SPEC_SCOPE', 'SOURCES.md 必须说明 agent-engineering-spec 仅作未来生产化参考', sourcePath))
  }
}

function validateJsonl(path: string, errors: Issue[]) {
  try {
    const lines = readText(path).split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
    if (lines.every(line => !line.trim())) errors.push(issue('JSONL_EMPTY', 'JSONL 不得为空', path))
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue
      try {
        if (!object(JSON.parse(line))) errors.push(issue('JSONL_OBJECT', '第 ' + (index+1) + ' 行必须是 object', path))
      } catch (error) { errors.push(issue('JSONL', '第 ' + (index+1) + ' 行不是合法 JSON：' + detail(error), path)) }
    }
  } catch (error) { errors.push(issue('JSONL', detail(error), path)) }
}

function validateAgents(root: string, errors: Issue[]) {
  const agents = join(root, 'agents')
  if (!existsSync(agents)) return
  if (!stats(agents)?.isDirectory()) { errors.push(issue('AGENTS_ROOT', 'agents 必须是实体目录')); return }
  for (const name of sorted(readdirSync(agents))) {
    const agent = join(agents, name)
    if (!stats(agent)?.isDirectory() || !KEBAB.test(name)) {
      errors.push(issue('AGENT_DIR', 'Agent 必须是小写 kebab-case 实体目录', relative(agent, root)))
      continue
    }
    const current = join(agent, 'current')
    if (stats(current)) errors.push(issue('CURRENT_FORBIDDEN', '项目不维护 agents/<id>/current', relative(current, root)))
    const manifestPath = join(agent, 'manifest.yaml')
    let manifest: Record<string, unknown>
    try { manifest = yaml(manifestPath) }
    catch (error) { errors.push(issue('AGENT_MANIFEST', detail(error), relative(manifestPath, root))); continue }
    if (manifest.agent_id !== name) errors.push(issue('AGENT_ID', 'manifest agent_id 必须与目录一致', relative(manifestPath, root)))
    const evaluation = join(agent, 'evaluation.md'), definition = join(agent, 'definition.md')
    if (!material(evaluation)) errors.push(issue('AGENT_SOURCE', 'Agent 缺少 evaluation.md', relative(evaluation, root)))
    if (stats(definition)) errors.push(issue('AGENT_SOURCE_DUPLICATE', 'Agent 当前业务测试只维护 evaluation.md', relative(definition, root)))
    for (const path of entries(agent)) {
      const info = stats(path)
      if (info?.isSymbolicLink()) {
        errors.push(issue('AGENT_SYMLINK', 'Agent 研究资产不得使用符号链接', relative(path, root)))
      } else if (info?.isFile() && /\.ya?ml$/.test(path)) {
        try { yaml(path) } catch (error) { errors.push(issue('AGENT_YAML', detail(error), relative(path, root))) }
      } else if (info?.isFile() && path.endsWith('.jsonl')) validateJsonl(path, errors)
    }
  }
}

function releaseRecords(release: string) {
  const records: ArtifactRecord[] = []
  for (const name of sorted([...entries(release)].map(path => relative(path, release)))) {
    const path = join(release, name), info = stats(path)
    if (info?.isSymbolicLink()) throw new Error('Release 不得包含符号链接：' + name)
    if (!info?.isFile() || name === 'manifest.yaml' || name === 'artifact-manifest.json') continue
    if (info.size > MAX_FILE_BYTES) throw new Error('Release 单文件超过 64 MiB：' + name)
    records.push({ path: name, sha256: hash(readFileSync(path)), size: info.size })
  }
  return records
}

function safeReleasePath(release: string, value: unknown) {
  return typeof value === 'string' && value.length > 0 && !isAbsolute(value) && !value.includes('\\') &&
    !value.split('/').includes('..') && stats(join(release, value))?.isFile()
}

function validateRelease(release: string, name: string, agent: string, version: string, root: string, errors: Issue[]) {
  const missing = ['manifest.yaml', 'harness.yaml', 'runtime.yaml', 'artifact-manifest.json', 'README.md']
    .filter(file => !material(join(release, file)))
  if (missing.length) {
    errors.push(issue('RELEASE_FILES', '缺少：' + missing.join(', '), relative(release, root)))
    return
  }
  const manifestPath = relative(join(release, 'manifest.yaml'), root)
  const artifactPath = relative(join(release, 'artifact-manifest.json'), root)
  let manifest: Record<string, unknown>, artifact: unknown, records: ArtifactRecord[]
  try {
    manifest = yaml(join(release, 'manifest.yaml'))
    yaml(join(release, 'harness.yaml'))
    yaml(join(release, 'runtime.yaml'))
    artifact = parseStrictJson(readText(join(release, 'artifact-manifest.json')), 'artifact-manifest.json')
    records = releaseRecords(release)
  } catch (error) { errors.push(issue('RELEASE_PARSE', detail(error), relative(release, root))); return }
  const identity = { schema_version: '1.0', release_id: name, agent_id: agent, version }
  const fields = [...Object.keys(identity), 'source_experiment', 'source_commit', 'evaluation_ref', 'runtime_compatibility', 'artifact_digest']
  if (!isDeepStrictEqual(Object.keys(manifest).sort(), fields.sort())) {
    errors.push(issue('RELEASE_MANIFEST_FIELDS', 'manifest.yaml 字段必须与 Research Release 最小合同完全一致', manifestPath))
  }
  for (const [key, value] of Object.entries(identity)) {
    if (String(manifest[key]) !== value) errors.push(issue('RELEASE_IDENTITY', key + ' 必须是 ' + value, manifestPath))
  }
  if (VERSION_ID.exec(String(manifest.source_experiment))?.[1] !== agent) {
    errors.push(issue('RELEASE_SOURCE', 'source_experiment 必须声明同一 Agent 的历史 Experiment 身份', manifestPath))
  }
  if (typeof manifest.source_commit !== 'string' || !COMMIT.test(manifest.source_commit)) {
    errors.push(issue('RELEASE_COMMIT', 'source_commit 必须是 40 位 Git commit', manifestPath))
  }
  if (!safeReleasePath(release, manifest.evaluation_ref)) {
    errors.push(issue('RELEASE_EVALUATION', 'evaluation_ref 必须指向 Release 内的实体文件', manifestPath))
  }
  if (typeof manifest.runtime_compatibility !== 'string' || !manifest.runtime_compatibility.trim()) {
    errors.push(issue('RELEASE_RUNTIME', 'runtime_compatibility 必须是非空字符串', manifestPath))
  }
  const digest = hash(JSON.stringify(records))
  if (manifest.artifact_digest !== 'sha256:' + digest) {
    errors.push(issue('RELEASE_DIGEST', 'artifact_digest 与实际文件树不一致', manifestPath))
  }
  if (!isDeepStrictEqual(artifact, { schema_version: '1.0', tree_sha256: digest, files: records })) {
    errors.push(issue('RELEASE_ARTIFACT', 'artifact-manifest.json 与实际文件树不一致', artifactPath))
  }
  const readme = join(release, 'README.md')
  try {
    if (!/不是生产|非生产/.test(readText(readme))) {
      errors.push(issue('RELEASE_SCOPE', 'Release README 必须明确它不是生产部署批准', relative(readme, root)))
    }
  } catch (error) { errors.push(issue('RELEASE_README', detail(error), relative(readme, root))) }
}

function validateReleases(root: string, errors: Issue[]) {
  const releases = join(root, 'releases')
  if (!existsSync(releases)) return
  if (!stats(releases)?.isDirectory()) { errors.push(issue('RELEASES_ROOT', 'releases 必须是实体目录')); return }
  for (const name of sorted(readdirSync(releases))) {
    const release = join(releases, name), match = RELEASE.exec(name)
    if (!stats(release)?.isDirectory() || !match || !SEMVER.test(match[2])) {
      errors.push(issue('RELEASE_DIR', 'Research Release 必须是 <agent-id>-v<semver> 实体目录', relative(release, root)))
    } else validateRelease(release, name, match[1], match[2], root, errors)
  }
}

function validateAssetNodes(root: string, errors: Issue[]) {
  const runtimeEntries = new Set(['README.md', 'decisions', 'evidence', 'runs'])
  for (const name of ['agents', 'evolution', 'extensions', 'plugins', 'platform', 'releases']) {
    const base = join(root, name)
    if (!stats(base)?.isDirectory()) continue
    let count = 0
    const include = (path: string) => {
      const parent = dirname(path), entry = basename(path)
      return (name !== 'evolution' || parent !== base || runtimeEntries.has(entry)) && entry !== 'node_modules' &&
        !(name === 'plugins' && dirname(parent) === base && entry === 'lib') &&
        !(name === 'platform' && parent === join(base, 'plugin') && entry === 'lib')
    }
    for (const path of entries(base, include)) {
      if (++count > MAX_ASSET_FILES) {
        errors.push(issue('ASSET_COUNT', name + ' 节点数超过 100000', name))
        return
      }
      try {
        const info = lstatSync(path)
        if (info.isSymbolicLink()) errors.push(issue('ASSET_SYMLINK', '研究资产不得使用符号链接', relative(path, root)))
        else if (!info.isFile() && !info.isDirectory()) errors.push(issue('ASSET_SPECIAL', '研究资产只能是普通文件或目录', relative(path, root)))
      } catch (error) { errors.push(issue('ASSET_READ', detail(error), relative(path, root))) }
    }
  }
}

export function validateRepository(root: string) {
  const errors: Issue[] = []
  const workspace = join(root, 'workspace.json')
  const split = existsSync(workspace)
  const program = split ? PROGRAM_ROOT : root
  validateGovernance(program, errors)
  validateSkills(program, errors)
  validateStandards(program, errors)
  if (split) {
    try { readWorkspaceDescriptor(root) } catch (error) { errors.push(issue('WORKSPACE', detail(error), workspace)) }
  }
  const baseline = join(root, 'evolution/baselines')
  if (stats(baseline)) errors.push(issue('BASELINES_FORBIDDEN', '项目不维护 evolution/baselines', relative(baseline, root)))
  validateAssetNodes(root, errors)
  validateAgents(root, errors)
  validateReleases(root, errors)
  return { schema_version: SCHEMA_VERSION, valid: errors.length === 0, errors, warnings: [], scope: reportScope }
}

export function main(args = process.argv.slice(2)) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：node scripts/check/validate-repository.mts [repo]\n\n校验 harness-engineering-platform 的项目与 Harness 资产合同。')
    return 0
  }
  const positional = args[0]?.startsWith('-') ? [] : args.slice(0, 1)
  const extra = args.slice(positional.length)
  if (extra.length) {
    console.error('unrecognized arguments: ' + extra.join(' '))
    return 2
  }
  const input = resolve(positional[0] ?? process.cwd())
  const fail = (entry: Issue) => ({ schema_version: SCHEMA_VERSION, valid: false, errors: [entry], warnings: [] })
  let result
  try {
    const root = existsSync(input) ? realpathSync(input) : input
    result = stats(root)?.isDirectory() ? validateRepository(root) : fail(issue('REPO', '仓库目录不存在', root))
  } catch (error) { result = fail(issue('VALIDATOR', detail(error))) }
  console.log(JSON.stringify(result, null, 2))
  return !('scope' in result) ? 2 : result.valid ? 0 : 1
}

if (import.meta.main) process.exitCode = main()
