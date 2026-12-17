import { readdirSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Document, Node, YAMLSeq } from '../platform-support/plugin/node_modules/yaml/dist/index.js'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { createWorkspaceOperation, defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'
import { loadProfileYaml } from './rendered-profile.mts'
import { profileFileStat, readProfileFile, sameProfileFile, withProfileLock } from '../../../host/hep-context/contracts/profile-files.ts'
import { formatProfileJson, parseProfileJson } from './rendered-profile.mts'

const packageName = 'dsh-codex-connect'
const patchId = 'llm-openai-codex'
const profileDirectory = 'profiles/harness-platform'
const homeEntries = ['.openai-codex-auth.json', '.openai-codex-auth.json.v1-backup', '.openai-codex-trusted-origins.json',
  packageName, 'codex-connect-tasks']
export class CodexYamlUnavailable extends Error {}

type Yaml = NonNullable<ReturnType<typeof loadProfileYaml>>
type Edit = { start: number; end: number }
type Original = NonNullable<ReturnType<typeof readProfileFile>>
type Change = { path: string; original: Original; replacement: Buffer }
type Removal = { path: string; info: BigIntStats }
type Plan = { home: string; profile: string; parents: Map<string, BigIntStats>; changes: Change[]; removals: Removal[] }

function yamlForPatch(source: string): Yaml | undefined {
  if (source.trim() === '' || source.trim() === '[]') return
  const yaml = loadProfileYaml()
  if (!yaml) throw new CodexYamlUnavailable('Codex Connect 退役缺少随程序固定的 YAML 解析器；请准备插件依赖。')
  return yaml
}

function profilePatch(source: string, yaml: Yaml) {
  const doc = yaml.parseDocument(source, { version: '1.1', uniqueKeys: false, keepSourceTokens: true, prettyErrors: false, logLevel: 'error' })
  if (doc.errors.length) throw new Error('原生 Profile Patch YAML 格式无效；保留原配置。')
  yaml.visit(doc, (_, node) => {
    if (yaml.isAlias(node) && !node.resolve(doc)) throw new Error('原生 Profile Patch 有未解析的 YAML 引用；保留原配置。')
  })
  return doc
}

function matchesPatch(item: unknown, doc: Document, yaml: Yaml): boolean {
  const resolveAlias = (value: unknown) => yaml.isAlias(value) ? value.resolve(doc) : value
  const row = resolveAlias(item)
  return yaml.isMap(row) && row.items.some(({ key, value }) => {
    const field = resolveAlias(key), id = resolveAlias(value)
    return yaml.isScalar(field) && field.value === 'id' && yaml.isScalar(id) && id.value === patchId
  })
}

function patchItemToken(sequence: YAMLSeq, index: number, type: 'seq-item-ind' | 'comma') {
  const token = sequence.srcToken
  if (!token || (token.type !== 'block-seq' && token.type !== 'flow-collection')) return
  return token.items[index]?.start.find(item => item.type === type)
}

function itemEnd(item: unknown) {
  const range = (item as Node | undefined)?.range
  if (!range) throw new Error('无法定位 Codex Connect 的 YAML 配置；保留原配置。')
  return range[2]
}

function blockPatchEdits(source: string, sequence: YAMLSeq, removed: number[]): Edit[] {
  return removed.map(index => {
    const start = patchItemToken(sequence, index, 'seq-item-ind')?.offset
    if (start === undefined) throw new Error('无法定位 Codex Connect 的 YAML 配置；保留原配置。')
    return { start: source.lastIndexOf('\n', start - 1) + 1, end: itemEnd(sequence.items[index]) }
  })
}

function flowPatchEdits(sequence: YAMLSeq, removed: number[]): Edit[] {
  const range = sequence.range!
  const edits: Edit[] = []
  for (let offset = 0; offset < removed.length; offset++) {
    const first = removed[offset]
    while (removed[offset + 1] === removed[offset] + 1) offset++
    const last = removed[offset]
    const start = first === 0 ? range[0] + 1 : patchItemToken(sequence, first, 'comma')?.offset
    const end = last === sequence.items.length - 1 ? range[1] - 1
      : first === 0 ? (patchItemToken(sequence, last + 1, 'comma')?.offset ?? -1) + 1 : itemEnd(sequence.items[last])
    if (start === undefined || end <= start) throw new Error('无法定位 Codex Connect 的 YAML 配置；保留原配置。')
    edits.push({ start, end })
  }
  return edits
}

export function withoutCodexPatch(source: string) {
  const yaml = yamlForPatch(source)
  if (!yaml) return source
  const doc = profilePatch(source, yaml), sequence = doc.contents
  if (!yaml.isSeq(sequence)) return source
  const removed = sequence.items.flatMap((item, index) => matchesPatch(item, doc, yaml) ? [index] : [])
  if (!removed.length) return source
  const edits = sequence.flow ? flowPatchEdits(sequence, removed) : blockPatchEdits(source, sequence, removed)
  const result = edits.reverse().reduce((text, edit) => text.slice(0, edit.start) + text.slice(edit.end), source)
  profilePatch(result, yaml)
  return result.trim() ? result : '[]\n'
}

export function codexPatchForUpdate(homePath: string) {
  const home = resolve(homePath), profile = join(home, profileDirectory), path = join(profile, 'cordis.patch.yml')
  if (!directory({ home, parents: new Map() }, profile)) throw new Error(`缺少原生 Profile Patch：${path}`)
  const original = readProfileFile(path)
  if (!original) throw new Error(`原生 Profile Patch 不是普通文件；保留原路径：${path}`)
  return withoutCodexPatch(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.bytes))
}

function withoutCodexManifest(source: string) {
  let manifest: unknown
  try { manifest = parseProfileJson(source) }
  catch { throw new Error('原生 Profile 清单 JSON 格式无效；保留原配置，请先修复。') }
  if (!(manifest instanceof Map)) throw new Error('原生 Profile 清单必须是对象；保留原配置，请先修复。')
  const dependencies = manifest.get('dependencies'), dsh = manifest.get('dsh')
  const profile = dsh instanceof Map ? dsh.get('profile') : undefined
  const bundles = profile instanceof Map ? profile.get('bundles') : undefined
  const dropped = dependencies instanceof Map && dependencies.delete(packageName)
  if (!dropped && !(Array.isArray(bundles) && bundles.includes(packageName))) return source
  if (profile instanceof Map && Array.isArray(bundles)) profile.set('bundles', bundles.filter(name => name !== packageName))
  return formatProfileJson(manifest)
}

function withoutCodexLock(source: string) {
  return source.replace(/^      dsh-codex-connect:\r?\n(?:^        [^\r\n]*\r?\n)*/gm, '')
    .replace(/^  dsh-codex-connect@[^\r\n]*\r?\n(?:(?:^    [^\r\n]*|^)\r?\n)*/gm, '')
}

const conflict = () => new Error('Codex Connect 退役期间配置或目录发生修改；保留并行写入。')
const owner = (info: BigIntStats) => ({ uid: Number(info.uid), gid: Number(info.gid) })
const mode = (info: BigIntStats) => Number(info.mode & 0o7777n)

function directory(plan: Pick<Plan, 'home' | 'parents'>, path: string): boolean {
  const parts = relative(plan.home, path)
  if (isAbsolute(parts) || parts === '..' || parts.startsWith('..' + sep)) throw conflict()
  let parent = plan.home
  for (const part of ['', ...parts.split(sep).filter(Boolean)]) {
    parent = join(parent, part)
    const info = profileFileStat(parent)
    if (!info) return false
    if (!info.isDirectory()) throw new Error(`Codex Connect 退役目录不是实际目录；保留原路径：${parent}`)
    plan.parents.set(parent, info)
  }
  return true
}

function plannedChange(plan: Plan, name: string, transform: (source: string) => string) {
  const path = join(plan.profile, name)
  const info = profileFileStat(path)
  if (!info) return
  const original = readProfileFile(path)
  if (!original || !sameProfileFile(original.info, info)) throw conflict()
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.bytes)
  const replacement = transform(source)
  if (replacement !== source) plan.changes.push({ path, original, replacement: Buffer.from(replacement) })
}

function addRemoval(plan: Plan, path: string) {
  const info = profileFileStat(path)
  if (info) plan.removals.push({ path, info })
}

function installedRemovals(plan: Plan) {
  const modules = join(plan.profile, 'node_modules')
  if (!directory(plan, modules)) return
  addRemoval(plan, join(modules, packageName))
  const store = join(modules, '.pnpm')
  if (directory(plan, store)) {
    for (const name of readdirSync(store).filter(name => name.startsWith(packageName + '@'))) addRemoval(plan, join(store, name))
  }
  const wrappers = join(modules, '.bin')
  if (directory(plan, wrappers)) {
    for (const name of [packageName, packageName + '.cmd', packageName + '.ps1']) addRemoval(plan, join(wrappers, name))
  }
}

export function planCodexRetirement(homePath: string): Plan {
  const home = resolve(homePath)
  const plan: Plan = { home, profile: join(home, profileDirectory), parents: new Map(), changes: [], removals: [] }
  if (!directory(plan, home)) return plan
  if (directory(plan, plan.profile)) {
    plannedChange(plan, 'package.json', withoutCodexManifest)
    plannedChange(plan, 'cordis.patch.yml', withoutCodexPatch)
    plannedChange(plan, 'pnpm-lock.yaml', withoutCodexLock)
    installedRemovals(plan)
  }
  for (const name of homeEntries) addRemoval(plan, join(home, name))
  return plan
}

function assertParents(plan: Plan) {
  for (const [path, saved] of plan.parents) {
    const current = profileFileStat(path)
    if (current?.dev !== saved.dev || current.ino !== saved.ino || current.mode !== saved.mode) throw conflict()
  }
}

function assertOriginal(path: string, original: Original) {
  const current = readProfileFile(path)
  if (!current || !sameProfileFile(current.info, original.info) || !current.bytes.equals(original.bytes)) throw conflict()
}

function publishFile(dataRoot: string, plan: Plan, change: Change, bytes: Buffer, expected: Original, ownsLock: () => boolean) {
  writeMigrationFile(dataRoot, change.path, bytes, mode(change.original.info), false, () => {
    if (!ownsLock()) throw conflict()
    assertParents(plan)
    assertOriginal(change.path, expected)
  }, owner(change.original.info))
}

function rollbackRetirement(undo: (() => void)[], stage: string, failure: unknown) {
  const conflicts: unknown[] = []
  for (const reverse of undo.reverse()) {
    try { reverse() } catch (error) { conflicts.push(error) }
  }
  if (conflicts.length) throw new Error(`Codex Connect 退役回退遇到并行变更；保留恢复目录：${stage}。`,
    { cause: new AggregateError([failure, ...conflicts]) })
  rmSync(stage, { recursive: true, force: true })
  throw failure
}

function recordRetirement(plan: Plan, stage: string) {
  const files = plan.changes.map(({ path, original }, index) => {
    const backup = 'config-' + index
    writeFileSync(join(stage, backup), original.bytes, { mode: 0o600, flag: 'wx' })
    return { path: relative(plan.home, path), backup, mode: mode(original.info), ...owner(original.info) }
  })
  const removals = plan.removals.map(({ path }, index) => ({ path: relative(plan.home, path), backup: String(index) }))
  writeFileSync(join(stage, 'receipt.json'), JSON.stringify({ files, removals }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
}

function publishRetirement(dataRoot: string, plan: Plan, ownsLock: () => boolean) {
  assertParents(plan)
  for (const change of plan.changes) assertOriginal(change.path, change.original)
  for (const removal of plan.removals) {
    if (!sameProfileFile(profileFileStat(removal.path), removal.info)) throw conflict()
  }
  const stage = createWorkspaceOperation(dataRoot, 'codex-retirement', plan.home)
  const undo: (() => void)[] = []
  try {
    recordRetirement(plan, stage)
    for (const [index, removal] of plan.removals.entries()) {
      assertParents(plan)
      if (!ownsLock() || !sameProfileFile(profileFileStat(removal.path), removal.info)) throw conflict()
      const retired = join(stage, String(index))
      renameSync(removal.path, retired)
      undo.push(() => {
        assertParents(plan)
        if (!ownsLock() || profileFileStat(removal.path)) throw conflict()
        renameSync(retired, removal.path)
      })
    }
    for (const change of plan.changes) {
      publishFile(dataRoot, plan, change, change.replacement, change.original, ownsLock)
      let published: Original | undefined
      undo.push(() => {
        if (!published?.bytes.equals(change.replacement)) throw conflict()
        publishFile(dataRoot, plan, change, change.original.bytes, published, ownsLock)
      })
      published = readProfileFile(change.path)
      if (!published?.bytes.equals(change.replacement)) throw conflict()
    }
  } catch (error) {
    rollbackRetirement(undo, stage, error)
  }
  try { rmSync(stage, { recursive: true, force: true }) }
  catch (error) { throw new Error(`Codex Connect 已退役，但恢复目录回收失败：${stage}。`, { cause: error }) }
}

export function applyCodexRetirement(plan: Plan, dataRoot = defaultAssetRoot()) {
  if (!plan.changes.length && !plan.removals.length) return
  assertParents(plan)
  if (plan.parents.has(plan.profile)) withProfileLock(plan.profile, ownsLock => publishRetirement(dataRoot, plan, ownsLock))
  else publishRetirement(dataRoot, plan, () => true)
}

if (import.meta.main) {
  try {
    const [action, home] = process.argv.slice(2)
    if (action !== 'apply' || !home) throw new Error('使用 codex-retirement.mts apply HOME')
    applyCodexRetirement(planCodexRetirement(home))
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = error instanceof CodexYamlUnavailable ? 69 : 1
  }
}
