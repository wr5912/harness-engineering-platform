import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { assetText } from '@harness-engineering-platform/hep-assets/assets'
import { withPhysicalDirectory } from '@harness-engineering-platform/hep-context/directory-layout'
import { managerTasksRoot, taskFiles, withManagerTaskLock } from '@harness-engineering-platform/hep-context/manager-task-files'
import { writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { loadLfxBundle } from '../src/lfx-assets.ts'
import { readCompositions, requireOwnedLfxDraft, selectedComposition, writeCompositions } from './composition-catalog.ts'
import { validateCompositionContract } from './composition-contract.ts'
import { flowChildren, validateLfxFlow } from './lfx-bundle.ts'
import { lfxDigest } from './lfx-bundle-digest.ts'
import { validateLfxPythonBundle } from './lfx-python-assets.ts'
import { editableLfxPythonModule } from './lfx-python-path.ts'
import { compositionTestFiles, runCompositionSourceTests } from './composition-development-tests.ts'

type Selection = { id: string; version?: 'draft' | 'published'; versionId?: string }
type File = { name: string; sha256: string }
type SourceFile = File & { content: string }
export type CompositionDevelopment = {
  id: string
  taskId: string
  selection: Selection
  revision: string
  baseline: string
  flow: File
  modules: Record<string, File>
}

export type CompositionDevelopmentCheckpoint = { developmentId: string; sources: SourceFile[]; tests: SourceFile[]; changed: File[] }

const maxFileBytes = 1024 * 1024
const sourceName = /^composition-[a-f0-9-]{36}(?:\.flow\.json|-[A-Za-z_][A-Za-z0-9_]*\.py)$/u
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

function current(assetRoot: string, selection: Selection) {
  if (!/^[a-z0-9-]{1,80}$/u.test(selection.id)) throw new Error('请选择任务绑定的编排')
  const { catalog, revision } = readCompositions(join(assetRoot, 'mcp/compositions.json'))
  const found = catalog.compositions.find(entry => entry.id === selection.id)
  const version = selection.version ?? (found?.draft ? 'draft' : 'published')
  const config = selectedComposition(catalog, { compositionId: selection.id, version, versionId: selection.versionId })
  if (config.engine !== 'lfx' || !config.workflow || version === 'published' && !config.flowDigest) {
    throw new Error('请选择具有完整 Python 源码的 LFX 草稿或当前发布')
  }
  if (version === 'draft') requireOwnedLfxDraft(catalog, selection.id)
  const bundle = loadLfxBundle(assetRoot, config.workflow, config, catalog)
  const selected = { id: selection.id, version, ...(version === 'published' && { versionId: found?.publishedVersionId }) }
  return { catalog, revision, bundle, config, selected }
}

function checkedSource(name: string, content: string) {
  if (Buffer.byteLength(content) > maxFileBytes || assetText(name, content).redacted) {
    throw new Error('编排源码体积超出任务范围或包含不可复制的凭据')
  }
  return { name, sha256: digest(content), content }
}

function keepFile({ name, sha256 }: File) { return { name, sha256 } }

export function prepareCompositionDevelopment(assetRoot: string, taskId: string, selection: Selection, signal: AbortSignal) {
  signal.throwIfAborted()
  const root = current(assetRoot, selection)
  const id = randomUUID()
  const flow = checkedSource(`composition-${id}.flow.json`, json(root.bundle.flow))
  const declared = root.bundle.flow.metadata?.hep?.modules ?? {}
  const dir = 'mcp/compositions/' + root.config.workflow
  const editable = Object.entries(root.bundle.modules).filter(([name]) => editableLfxPythonModule(dir, name, declared[name]))
  const modules = Object.fromEntries(editable.map(([name, content]) => [name, checkedSource(`composition-${id}-${name}.py`, content)]))
  const files = [flow, ...Object.values(modules)]
  const directory = taskFiles('open', { dataRoot: assetRoot, taskId })
  withManagerTaskLock(managerTasksRoot(assetRoot)!, false, () => { throw new Error('任务暂存正在使用，请重试') }, verify =>
    writeSourceFiles(assetRoot, directory.tmp!, files, verify, signal))
  const receipt: CompositionDevelopment = { id, taskId, selection: root.selected, revision: root.revision,
    baseline: lfxDigest(root.bundle), flow: keepFile(flow), modules: Object.fromEntries(Object.entries(modules).map(([name, item]) => [name, keepFile(item)])) }
  return { receipt, directory: directory.tmp, writable: files.map(file => file.name), dependency_ids: flowChildren(root.bundle.flow) }
}

function writeSourceFiles(assetRoot: string, directory: string, files: { name: string; content: string }[], verify: () => void, signal: AbortSignal) {
  withPhysicalDirectory(directory, anchor => {
    const written: string[] = []
    try {
      for (const file of files) {
        signal.throwIfAborted()
        writeMigrationFile(assetRoot, join(directory, file.name), file.content, 0o600, true, verify)
        written.push(file.name)
      }
    } catch (error) {
      for (const name of written) unlinkSync(join(anchor, name))
      throw error
    }
  })
}

function readTaskSource(directory: string, name: string) {
  if (!sourceName.test(name)) throw new Error('候选文件身份无效')
  return readTaskFile(directory, name)
}

function readTaskFile(directory: string, name: string) {
  return withPhysicalDirectory(directory, anchor => {
    const fd = openSync(join(anchor, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || before.nlink !== 1 || before.size > maxFileBytes) throw new Error('候选需要本任务内的普通文件')
      const bytes = readFileSync(fd)
      const after = fstatSync(fd)
      if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw new Error('候选读取时发生变化，请重新验证')
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return checkedSource(name, content)
    } finally { closeSync(fd) }
  })
}

function validateDependencies(flow: ReturnType<typeof validateLfxFlow>, baseline: ReturnType<typeof current>['bundle']['flow']) {
  const hep = flow.metadata?.hep, expected = baseline.metadata?.hep
  const dependencies = (current: typeof hep) => [current?.modules, current?.resources, current?.hooks]
  if (!isDeepStrictEqual(dependencies(hep), dependencies(expected)) || !isDeepStrictEqual(flowChildren(flow), flowChildren(baseline))) {
    throw new Error('候选改变了固定依赖，须从新依赖合同重新准备')
  }
}

function fixedBaseline(assetRoot: string, receipt: CompositionDevelopment) {
  const baseline = current(assetRoot, receipt.selection)
  if (baseline.revision !== receipt.revision || lfxDigest(baseline.bundle) !== receipt.baseline) {
    throw new Error('编排当前版本或源码已变化，请重新准备任务')
  }
  return baseline
}

function developmentFiles(receipt: CompositionDevelopment) {
  return [receipt.flow, ...Object.values(receipt.modules)]
}

function developmentCheckpoint(receipt: CompositionDevelopment, sources: SourceFile[], tests: SourceFile[]): CompositionDevelopmentCheckpoint {
  const original = new Map(developmentFiles(receipt).map(file => [file.name, file.sha256]))
  const changed = sources.filter(file => file.sha256 !== original.get(file.name)).map(keepFile)
  return { developmentId: receipt.id, sources, tests, changed }
}

export function checkpointCompositionDevelopment(assetRoot: string, receipt: CompositionDevelopment, signal: AbortSignal, testFiles?: unknown) {
  signal.throwIfAborted()
  const task = taskFiles('inspect', { dataRoot: assetRoot, taskId: receipt.taskId })
  return withManagerTaskLock(managerTasksRoot(assetRoot)!, true, () => { throw new Error('任务暂存正在使用，请重试') }, () => {
    signal.throwIfAborted()
    const files = developmentFiles(receipt).map(file => readTaskSource(task.tmp, file.name))
    const tests = compositionTestFiles(testFiles).map(file => readTaskFile(task.tmp, file))
    if ([...files, ...tests].some(file => readTaskFile(task.tmp, file.name).sha256 !== file.sha256)) {
      throw new Error('保存期间源码或测试文件已变化，请重新保存')
    }
    return developmentCheckpoint(receipt, files, tests)
  })
}

function checkpointContent(receipt: CompositionDevelopment, checkpoint: CompositionDevelopmentCheckpoint) {
  const names = new Set(checkpoint.sources.map(file => file.name))
  const expected = developmentFiles(receipt)
  if (checkpoint.developmentId !== receipt.id || names.size !== checkpoint.sources.length
    || names.size !== expected.length || expected.some(file => !names.has(file.name))) {
    throw new Error('编排续作存档与任务不一致')
  }
  if (checkpoint.tests.length) compositionTestFiles(checkpoint.tests.map(file => file.name))
  return [...checkpoint.sources, ...checkpoint.tests]
}

export function resumeCompositionDevelopment(assetRoot: string, receipt: CompositionDevelopment, checkpoint: CompositionDevelopmentCheckpoint | undefined,
  signal: AbortSignal) {
  signal.throwIfAborted()
  const writable = developmentFiles(receipt).map(file => file.name)
  if (writable.some(name => !sourceName.test(name))) throw new Error('候选文件身份无效')
  const saved = checkpoint ? checkpointContent(receipt, checkpoint) : []
  const task = taskFiles(checkpoint ? 'open' : 'inspect', { dataRoot: assetRoot, taskId: receipt.taskId })
  return withManagerTaskLock(managerTasksRoot(assetRoot)!, false, () => { throw new Error('任务暂存正在使用，请重试') }, verify => {
    const names = checkpoint ? saved.map(file => file.name) : writable
    const missing = withPhysicalDirectory(task.tmp, anchor => names.filter(name => {
      const file = lstatSync(join(anchor, name), { throwIfNoEntry: false })
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('候选需要本任务内的普通文件')
      return !file
    }))
    if (!checkpoint && missing.length) throw new Error('任务暂存已缺失且没有续作存档，请重新发起源码任务')
    const restore = saved.filter(file => missing.includes(file.name)).map(file => {
      const source = checkedSource(file.name, file.content)
      if (source.sha256 !== file.sha256) throw new Error('编排续作存档的文件摘要不一致')
      return source
    })
    writeSourceFiles(assetRoot, task.tmp, restore, verify, signal)
    return { directory: task.tmp, writable, restored_files: missing }
  })
}

function inspectCandidate(assetRoot: string, receipt: CompositionDevelopment, signal: AbortSignal) {
  signal.throwIfAborted()
  const baseline = fixedBaseline(assetRoot, receipt)
  const task = taskFiles('inspect', { dataRoot: assetRoot, taskId: receipt.taskId })
  const flowFile = readTaskSource(task.tmp, receipt.flow.name)
  const flow = validateLfxFlow(JSON.parse(flowFile.content))
  validateDependencies(flow, baseline.bundle.flow)
  const modules = Object.entries(receipt.modules).map(([name, file]) => [name, readTaskSource(task.tmp, file.name)] as const)
  const bundle = { ...baseline.bundle, flow, contract: validateCompositionContract(flow.metadata?.hep?.contract),
    modules: { ...baseline.bundle.modules, ...Object.fromEntries(modules.map(([name, file]) => [name, file.content])) } }
  validateLfxPythonBundle(bundle, programRoot())
  signal.throwIfAborted()
  return { baseline, candidate: lfxDigest(bundle), flow, bundle, modules, flowFile, task }
}

export async function verifyCompositionDevelopment(assetRoot: string, receipt: CompositionDevelopment, signal: AbortSignal, testFiles?: unknown) {
  const { baseline, candidate, flow, bundle, modules, flowFile, task } = inspectCandidate(assetRoot, receipt, signal)
  const path = join(task.out, `composition-${receipt.id}.candidate.json`)
  const sources = [flowFile, ...modules.map(([, file]) => file)]
  const tests = compositionTestFiles(testFiles).map(file => readTaskFile(task.tmp, file))
  const checkpoint = developmentCheckpoint(receipt, sources, tests)
  const change = checkpoint.changed
  const execution = tests.length ? await runCompositionSourceTests(assetRoot, [{ name: 'flow.json', content: flowFile.content },
    ...Object.entries(bundle.modules).map(([name, content]) => checkedSource(`${name}.py`, content))], tests, signal) : undefined
  const testEvidence = execution && { ...execution, files: tests.map(keepFile) }
  withManagerTaskLock(managerTasksRoot(assetRoot)!, false, () => { throw new Error('任务暂存正在使用，请重试') }, verify => {
    signal.throwIfAborted()
    if (testEvidence) {
      fixedBaseline(assetRoot, receipt)
      if ([...sources, ...tests].some(file => readTaskFile(task.tmp, file.name).sha256 !== file.sha256)) {
        throw new Error('测试期间候选源码或测试文件已变化，请重新验证')
      }
    }
    writeMigrationFile(assetRoot, path, json({ composition: baseline.selected, revision: receipt.revision, baseline: receipt.baseline,
      candidate, changed: change, flow, modules: Object.fromEntries(modules.map(([name, file]) => [name, file.content])),
      ...(testEvidence && { tests: testEvidence }) }), 0o600, false, verify)
  })
  return { path, candidate_sha256: candidate, baseline_sha256: receipt.baseline, changed: change, checkpoint,
    ...(testEvidence && { tests: { count: testEvidence.count, files: testEvidence.files } }) }
}

function draftEdit(assetRoot: string, path: string, content: string, matches: (current: string) => boolean) {
  const file = join(assetRoot, path)
  if (realpathSync(file) !== file) throw new Error('草稿源码不能通过符号链接写回')
  const original = readFileSync(file)
  if (!matches(original.toString('utf8'))) throw new Error('草稿源码已变化，请重新验证候选')
  return { path, content, sha256: digest(original) }
}

export function observeCompositionDevelopment(assetRoot: string, receipt: CompositionDevelopment, expected: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (receipt.selection.version !== 'draft') return undefined
  const live = current(assetRoot, receipt.selection)
  if (live.revision !== receipt.revision && lfxDigest(live.bundle) === expected) {
    return { state: 'unchanged', revision: live.revision, candidate_sha256: expected, files: [] }
  }
}

export function applyCompositionDevelopment(assetRoot: string, receipt: CompositionDevelopment, expected: string, signal: AbortSignal) {
  if (receipt.selection.version !== 'draft') throw new Error('请在当前 LFX 草稿上确认源码写回')
  const { baseline, candidate, bundle } = inspectCandidate(assetRoot, receipt, signal)
  if (candidate !== expected) throw new Error('候选源码已变化，请核对并重新确认摘要')
  const flow = bundle.flow, currentFlow = baseline.bundle.flow
  const directory = 'mcp/compositions/' + receipt.selection.id
  const changed = Object.entries(bundle.modules).filter(([name, text]) => baseline.bundle.modules[name] !== text)
  const edits = changed.map(([name, text]) => {
    const path = editableLfxPythonModule(directory, name, currentFlow.metadata?.hep?.modules?.[name])
    if (!path) throw new Error('候选修改了只读的编排源码')
    return draftEdit(assetRoot, path, text, before => before === baseline.bundle.modules[name])
  })
  if (!isDeepStrictEqual(flow, currentFlow)) {
    edits.push(draftEdit(assetRoot, directory + '/flow.json', json(flow), before =>
      isDeepStrictEqual(JSON.parse(before), currentFlow)))
  }
  if (!edits.length) return { state: 'unchanged', candidate_sha256: candidate, files: [] }
  signal.throwIfAborted()
  const saved = writeCompositions(join(assetRoot, 'mcp/compositions.json'), baseline.catalog, baseline.revision, undefined, {
    draft: { compositionId: receipt.selection.id, edits, verify() {
      signal.throwIfAborted()
      const loaded = loadLfxBundle(assetRoot, baseline.config.workflow!, baseline.config, baseline.catalog)
      if (lfxDigest(loaded) !== candidate) throw new Error('写回源码与已确认候选不一致')
    } },
  })
  return { state: 'saved', revision: saved.revision, candidate_sha256: candidate,
    files: edits.map(edit => edit.path), ...(saved.cleanupError !== undefined && { cleanup_error: saved.cleanupError }) }
}
