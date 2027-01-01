import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { applyCompositionDevelopment, prepareCompositionDevelopment, verifyCompositionDevelopment } from '../../../packages/host/hep-mcp/contracts/composition-development.ts'
import { readCompositions, writeCompositions } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { compositionExecutionFileName } from '../../../packages/host/hep-mcp/contracts/execution-receipts.ts'
import { inspectLayout } from '../../../packages/host/hep-context/contracts/directory-layout.ts'
import { createMcpHandler } from '../../../packages/host/hep-mcp/src/composition-handler.ts'
import { custom, edge, flow as graph, node, renderNativeFlow } from '../../../packages/host/hep-mcp/tests/lfx/native-engine.mts'
import { createGitWorkspaceFixture, temporaryDirectory } from '../../support/testkit.mts'
import { applyDevelopment, developComposition } from '../../../packages/host/hep-assistant-tools/src/assistant-composition-development.ts'

function component(id, output = false) {
  return { id, position: { x: 20, y: 20 }, data: { id, type: output ? 'TestComponent' : 'HepInput', node: {
    display_name: id, is_output: output, outputs: [{ name: 'result' }],
    template: { code: { value: 'value = "offline"' }, value: {} },
  } } }
}

function fixture(t, nativeFlow) {
  const root = temporaryDirectory(t, 'composition-development-')
  const { dataRoot } = createGitWorkspaceFixture(root)
  const directory = join(dataRoot, 'mcp/compositions/local-report')
  mkdirSync(join(directory, 'src'), { recursive: true })
  writeFileSync(join(dataRoot, 'mcp/manager.json'), '{}')
  const flow = {
    metadata: { hep: { modules: { report_tools: 'src/report_tools.py' },
      contract: { schemaVersion: 1, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, responseMode: nativeFlow ? 'complete' : 'accepted' } } },
    data: nativeFlow?.data ?? { nodes: [component('input'), component('output', true)],
      edges: [{ source: 'input', target: 'output', data: { sourceHandle: { id: 'input', name: 'result' }, targetHandle: { id: 'output', fieldName: 'value' } } }] },
  }
  const manifest = join(dataRoot, 'mcp/compositions.json')
  writeFileSync(manifest, JSON.stringify({ schema_version: '2.0', compositions: [
    { id: 'local-report', path: 'compositions/local-report/composition.json' },
  ] }))
  writeFileSync(join(directory, 'composition.json'), JSON.stringify({ id: 'local-report', draft: {
    kind: 'workflow', engine: 'lfx', workflow: 'local-report', toolName: 'local_report', title: '本地报告夹具', description: '',
  } }))
  writeFileSync(join(directory, 'flow.json'), JSON.stringify(flow))
  writeFileSync(join(directory, 'src/report_tools.py'), 'title = "initial"\n')
  const signal = new AbortController().signal
  const task = prepareCompositionDevelopment(dataRoot, randomUUID(), { id: 'local-report', version: 'draft' }, signal)
  return { root, dataRoot, directory, manifest, signal, task, flow }
}

test('任务内修改 Python 后按候选摘要写回当前草稿，源码原件在确认前保持不变', async t => {
  const f = fixture(t)
  const source = join(f.directory, 'src/report_tools.py')
  writeFileSync(join(f.task.directory, f.task.receipt.modules.report_tools.name), 'title = "reviewed"\n')
  f.flow.data.nodes[1].data.node.template.code.value = 'value = "approved"'
  writeFileSync(join(f.task.directory, f.task.receipt.flow.name), JSON.stringify(f.flow))
  const candidate = await verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal)
  assert.equal(candidate.changed.length, 2)
  assert.equal(readFileSync(source, 'utf8'), 'title = "initial"\n')
  assert.throws(() => applyCompositionDevelopment(f.dataRoot, f.task.receipt, '0'.repeat(64), f.signal), /候选源码已变化/)
  const applied = applyCompositionDevelopment(f.dataRoot, f.task.receipt, candidate.candidate_sha256, f.signal)
  assert.equal(applied.state, 'saved')
  assert.equal(readFileSync(source, 'utf8'), 'title = "reviewed"\n')
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'flow.json'), 'utf8')).data.nodes[1].data.node.template.code.value, 'value = "approved"')
  assert.equal(readCompositions(f.manifest).catalog.compositions[0].published, undefined)
  assert.throws(() => applyCompositionDevelopment(f.dataRoot, f.task.receipt, candidate.candidate_sha256, f.signal), /当前版本或源码已变化/)
})

test('复用其他编排工作流的草稿无法创建源码工作区', t => {
  const f = fixture(t)
  const definition = join(f.directory, 'composition.json')
  const source = join(f.directory, 'src/report_tools.py')
  const owner = join(f.dataRoot, 'mcp/compositions/source-owner')
  const ownedSource = join(owner, 'src/report_tools.py')
  mkdirSync(join(owner, 'src'), { recursive: true })
  writeFileSync(join(owner, 'flow.json'), JSON.stringify(f.flow))
  writeFileSync(ownedSource, 'title = "owned"\n')
  const config = JSON.parse(readFileSync(definition, 'utf8'))
  config.draft.workflow = 'source-owner'
  writeFileSync(definition, JSON.stringify(config))
  const before = [source, ownedSource].map(path => readFileSync(path))
  assert.throws(() => prepareCompositionDevelopment(f.dataRoot, randomUUID(), { id: 'local-report', version: 'draft' }, f.signal),
    /源码归属/)
  assert.deepEqual([source, ownedSource].map(path => readFileSync(path)), before)
})

test('同一管理会话在暂存清除后能恢复未完成源码及测试，已验证候选只写回一次', async t => {
  const f = fixture(t), id = f.task.receipt.taskId, original = join(f.directory, 'src/report_tools.py')
  const baseline = readCompositions(f.manifest)
  const revision = writeCompositions(f.manifest, baseline.catalog, baseline.revision).revision
  let state = { session_id: 'fixture-session', task_context: { context_id: `ctx-${id}`, composition_id: 'local-report', version: 'draft' } }
  const invoke = async (action, testFiles) => {
    const { value, record } = await developComposition(f.dataRoot, state, action, f.signal, testFiles)
    if (record) state = JSON.parse(JSON.stringify({ ...state, composition_development: record }))
    return value
  }
  const workbench = await invoke('development/prepare')
  const module = workbench.writable.find(name => name.endsWith('report_tools.py'))
  const testFile = 'test_report.py'
  writeFileSync(join(workbench.directory, module), 'title = "unfinished\n')
  writeFileSync(join(workbench.directory, testFile), 'import unittest\nfrom report_tools import title\nclass Report(unittest.TestCase):\n def test_title(self):\n  self.assertEqual(title, "saved")\n')
  writeFileSync(original, 'title = "parallel"\n')
  await invoke('development/checkpoint', [testFile])
  rmSync(join(workbench.directory, '..'), { recursive: true })

  const resumed = await invoke('development/prepare')
  assert.equal(readFileSync(join(resumed.directory, module), 'utf8'), 'title = "unfinished\n')
  assert.ok(existsSync(join(resumed.directory, testFile)))
  await assert.rejects(invoke('development/verify'), /当前版本或源码已变化/)
  assert.equal(readFileSync(original, 'utf8'), 'title = "parallel"\n')
  writeFileSync(original, 'title = "initial"\n')
  await assert.rejects(invoke('development/verify'), /模块 report_tools 第 1 行/)
  writeFileSync(join(resumed.directory, module), 'title = "saved"\n')
  unlinkSync(join(resumed.directory, testFile))
  const partiallyRestored = await invoke('development/prepare')
  assert.deepEqual(partiallyRestored.restored_files, [testFile])
  assert.equal(readFileSync(join(resumed.directory, module), 'utf8'), 'title = "saved"\n')
  const reviewed = await invoke('development/verify')
  assert.equal(reviewed.tests.count, 1)
  assert.equal(readFileSync(original, 'utf8'), 'title = "initial"\n')
  rmSync(join(resumed.directory, '..'), { recursive: true })

  const applied = applyDevelopment(f.dataRoot, state, reviewed.candidate_sha256, f.signal)
  assert.equal(applied.value.state, 'saved')
  assert.equal(applied.value.revision, revision)
  assert.equal(readFileSync(original, 'utf8'), 'title = "saved"\n')
  const interrupted = applyDevelopment(f.dataRoot, state, reviewed.candidate_sha256, f.signal)
  assert.equal(interrupted.value.state, 'unchanged')
  assert.equal(interrupted.value.revision, applied.value.revision)
  const reloaded = JSON.parse(JSON.stringify({ ...state, composition_development: applied.record }))
  assert.deepEqual(applyDevelopment(f.dataRoot, reloaded, reviewed.candidate_sha256, f.signal).value, applied.value)

  const older = JSON.parse(JSON.stringify(state))
  delete older.composition_development.receipt.definitionId
  assert.deepEqual(applyDevelopment(f.dataRoot, older, reviewed.candidate_sha256, f.signal).value, interrupted.value)

  const edited = readCompositions(f.manifest)
  edited.catalog.compositions[0].draft.description = '另一编辑者确认的说明'
  const editedRevision = writeCompositions(f.manifest, edited.catalog, edited.revision).revision
  assert.notEqual(editedRevision, revision)
  assert.throws(() => applyDevelopment(f.dataRoot, state, reviewed.candidate_sha256, f.signal), /当前版本或源码已变化/)
  assert.equal(readCompositions(f.manifest).catalog.compositions[0].draft.description, '另一编辑者确认的说明')
  assert.equal(readFileSync(original, 'utf8'), 'title = "saved"\n')
})

test('拒绝跨任务链接、依赖范围变化和未通过 Python 校验的候选', async t => {
  const f = fixture(t)
  const local = join(f.task.directory, f.task.receipt.modules.report_tools.name)
  writeFileSync(local, 'not valid python (\n')
  await assert.rejects(verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal), /模块 report_tools 第 1 行/)
  writeFileSync(local, 'title = "reviewed"\n')
  f.flow.metadata.hep.modules.other = 'src/extra.py'
  const workflow = join(f.task.directory, f.task.receipt.flow.name)
  writeFileSync(workflow, JSON.stringify(f.flow))
  await assert.rejects(verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal), /固定依赖/)
  delete f.flow.metadata.hep.modules.other
  writeFileSync(workflow, JSON.stringify(f.flow))
  unlinkSync(local)
  symlinkSync(join(f.directory, 'src/report_tools.py'), local)
  await assert.rejects(verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal), /ELOOP|符号链接/)
})

test('任务暂存第二份源码重名时保留已有文件，回收本批第一份源码和发布暂存', t => {
  const f = fixture(t)
  const before = readdirSync(f.task.directory)
  const link = fs.linkSync
  const injection = t.mock.method(fs, 'linkSync', (temporary, target) => {
    if (target.endsWith('-report_tools.py')) writeFileSync(target, 'occupied', { flag: 'wx' })
    return link(temporary, target)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => prepareCompositionDevelopment(f.dataRoot, f.task.receipt.taskId, f.task.receipt.selection, f.signal),
      { code: 'EEXIST' })
  } finally {
    injection.mock.restore()
    syncBuiltinESMExports()
  }
  const added = readdirSync(f.task.directory).filter(name => !before.includes(name))
  assert.equal(added.length, 1)
  assert.equal(readFileSync(join(f.task.directory, added[0]), 'utf8'), 'occupied')
  for (const name of before) assert.ok(existsSync(join(f.task.directory, name)))
})

test('任务交付原子替换本任务候选，拒绝覆盖链接并回收暂存', async t => {
  const f = fixture(t)
  const verify = () => verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal)
  const { path } = await verify()
  const original = fs.openSync(path, 'r')
  try {
    const previous = readFileSync(original, 'utf8')
    writeFileSync(join(f.task.directory, f.task.receipt.modules.report_tools.name), 'title = "changed"\n')
    assert.equal((await verify()).path, path)
    assert.notEqual(fs.fstatSync(original).ino, fs.statSync(path).ino)
    assert.notEqual(readFileSync(path, 'utf8'), previous)
  } finally { fs.closeSync(original) }
  const held = readFileSync(path)
  const before = readdirSync(f.task.directory)
  fs.linkSync(path, join(f.task.directory, 'retained'))
  await assert.rejects(verify(), /硬链接/)
  assert.deepEqual(readFileSync(path), held)
  assert.deepEqual(readdirSync(f.task.directory).sort(), [...before, 'retained'].sort())
})

test('多文件写回第二个文件失败后恢复原稿，原候选仍可重试', async t => {
  const f = fixture(t)
  const module = join(f.directory, 'src/report_tools.py')
  const flow = join(f.directory, 'flow.json')
  const originalFlow = readFileSync(flow, 'utf8')
  const originalRevision = readCompositions(f.manifest).revision
  writeFileSync(join(f.task.directory, f.task.receipt.modules.report_tools.name), 'title = "updated"\n')
  f.flow.data.nodes[1].data.node.template.code.value = 'value = "updated"'
  writeFileSync(join(f.task.directory, f.task.receipt.flow.name), JSON.stringify(f.flow))
  const { candidate_sha256: candidate } = await verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal)

  const rename = fs.renameSync
  let failed = false
  const injection = t.mock.method(fs, 'renameSync', (before, after) => {
    if (!failed && String(after).endsWith('/flow.json')) {
      failed = true
      assert.equal(readFileSync(module, 'utf8'), 'title = "updated"\n')
      throw new Error('fixture-write-failed')
    }
    return rename(before, after)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => applyCompositionDevelopment(f.dataRoot, f.task.receipt, candidate, f.signal), /fixture-write-failed/)
  } finally {
    injection.mock.restore()
    syncBuiltinESMExports()
  }

  assert.equal(readFileSync(flow, 'utf8'), originalFlow)
  assert.equal(readFileSync(module, 'utf8'), 'title = "initial"\n')
  assert.equal(readCompositions(f.manifest).revision, originalRevision)
  assert.equal(existsSync(f.manifest + '.lock'), false)
  assert.equal(applyCompositionDevelopment(f.dataRoot, f.task.receipt, candidate, f.signal).state, 'saved')
})

test('草稿在写回过程中被另一个编辑者更新时，失败恢复保留该编辑', async t => {
  const f = fixture(t)
  const flow = join(f.directory, 'flow.json')
  const module = join(f.directory, 'src/report_tools.py')
  const parallelFlow = structuredClone(f.flow)
  parallelFlow.data.nodes[1].data.node.template.code.value = 'value = "parallel"'
  f.flow.data.nodes[1].data.node.template.code.value = 'value = "candidate"'
  writeFileSync(join(f.task.directory, f.task.receipt.flow.name), JSON.stringify(f.flow))
  writeFileSync(join(f.task.directory, f.task.receipt.modules.report_tools.name), 'title = "candidate"\n')
  const { candidate_sha256: candidate } = await verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal)

  const rename = fs.renameSync
  let changed = false
  const injection = t.mock.method(fs, 'renameSync', (before, after) => {
    const result = rename(before, after)
    if (!changed && String(after).endsWith('/report_tools.py')) {
      changed = true
      writeFileSync(flow, JSON.stringify(parallelFlow))
    }
    return result
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => applyCompositionDevelopment(f.dataRoot, f.task.receipt, candidate, f.signal), /草稿源码已变化/)
  } finally {
    injection.mock.restore()
    syncBuiltinESMExports()
  }

  assert.equal(changed, true)
  assert.equal(readFileSync(module, 'utf8'), 'title = "initial"\n')
  assert.deepEqual(JSON.parse(readFileSync(flow, 'utf8')), parallelFlow)
  assert.equal(existsSync(f.manifest + '.lock'), false)
})

test('候选 Python 连同测试运行在隔离进程，成功回执绑定测试文件与源码摘要', async t => {
  const f = fixture(t)
  const files = ['test_report.py']
  const testFile = join(f.task.directory, files[0])
  const original = join(f.directory, 'src/report_tools.py')
  const listener = createServer(socket => socket.end()).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => listener.close(resolve)))
  await once(listener, 'listening')
  writeFileSync(testFile, `import socket, tempfile, unittest
from pathlib import Path
from report_tools import title

class OfflineReportTest(unittest.TestCase):
    def test_source_and_execution_scope(self):
        self.assertEqual(title, 'updated')
        self.assertFalse(Path(${JSON.stringify(original)}).exists())
        with self.assertRaises(OSError):
            socket.create_connection(('127.0.0.1', ${listener.address().port}), timeout=1).close()
        self.assertEqual(tempfile.gettempdir(), '/work/.tmp')
`)
  await assert.rejects(verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal, ['../outside.py']), /test_\*\.py/)
  await assert.rejects(verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal, files), /隔离 Python 测试未通过/)
  writeFileSync(join(f.task.directory, f.task.receipt.modules.report_tools.name), 'title = "updated"\n')
  const reviewed = await verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal, files)
  assert.equal(reviewed.tests.count, 1)
  const candidate = JSON.parse(readFileSync(reviewed.path, 'utf8'))
  assert.equal(candidate.candidate, reviewed.candidate_sha256)
  assert.equal(candidate.tests.runner, 'bwrap')
  assert.equal(candidate.tests.files[0].name, files[0])
  assert.equal(readFileSync(original, 'utf8'), 'title = "initial"\n')
})

test('异步隔离测试可以撤销，运行期间改稿须重验，测试暂存随进程回收', async t => {
  const f = fixture(t)
  const testFiles = ['test_report.py']
  const testFile = join(f.task.directory, testFiles[0])
  const work = join(f.dataRoot, '.tmp/work'), out = join(f.task.directory, '../out')
  assert.equal(existsSync(work), false, '准备源码只应分配管理任务暂存')
  const source = join(f.task.directory, f.task.receipt.modules.report_tools.name)
  const draftSource = join(f.directory, 'src/report_tools.py')
  const original = readFileSync(draftSource)
  writeFileSync(testFile, `import time, unittest
class TestReport(unittest.TestCase):
    def test_report(self):
        time.sleep(0.3)
`)
  const controller = new AbortController()
  const cancelled = verifyCompositionDevelopment(f.dataRoot, f.task.receipt, controller.signal, testFiles)
  setImmediate(() => controller.abort())
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.deepEqual(readdirSync(out), [])
  assert.deepEqual(readdirSync(work), [])

  const edited = verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal, testFiles)
  setImmediate(() => writeFileSync(source, 'title = "concurrent edit"\n'))
  await assert.rejects(edited, /测试期间候选源码或测试文件已变化/)
  assert.deepEqual(readdirSync(out), [])
  assert.deepEqual(readdirSync(work), [])
  const retried = await verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal, testFiles)
  assert.equal(retried.tests.count, 1)
  assert.deepEqual(readFileSync(draftSource), original)
})

test('当前草稿经审核和隔离测试后，只能按已测摘要发布，原生 LFX 执行返回新源码结果', async t => {
  const nativeFlow = await renderNativeFlow(t, graph([
    node('HepInput', 'input'), custom('report', ' def build(self):\n  return Data(data={"title": business("report_tools").title})\n', { output: true }),
  ], [edge('input', 'report')]))
  const code = nativeFlow.data.nodes.find(item => item.id === 'report').data.node.template.code
  code.value = code.value.replace(/^from hep_lfx import .*$/m, 'from hep_lfx import HepComponent, business')
  const f = fixture(t, nativeFlow)
  const testFiles = ['test_report.py']
  writeFileSync(join(f.task.directory, testFiles[0]), 'import unittest\nfrom report_tools import title\nclass TestReport(unittest.TestCase):\n def test_title(self):\n  self.assertEqual(title, "approved")\n')
  writeFileSync(join(f.task.directory, f.task.receipt.modules.report_tools.name), 'title = "approved"\n')
  const tested = await verifyCompositionDevelopment(f.dataRoot, f.task.receipt, f.signal, testFiles)
  const sha256 = tested.candidate_sha256
  const applied = applyCompositionDevelopment(f.dataRoot, f.task.receipt, sha256, f.signal)
  const handle = createMcpHandler(f.dataRoot, { compositionsFile: f.manifest, servers: () => [],
    extension: { lfxAdapter: () => assert.fail('本地报告不允许调用上游') } })
  const request = { compositionId: 'local-report', version: 'draft', revision: applied.revision, input: {} }
  const stale = await handle('publishComposition', { ...request, expectedCandidateDigest: '0'.repeat(64) }, f.signal)
  assert.equal(stale.error?.code, 'conflict')
  assert.ok(readCompositions(f.manifest).catalog.compositions[0].draft)
  const published = await handle('publishComposition', { ...request, expectedCandidateDigest: sha256 }, f.signal)
  assert.ok(published.ok, JSON.stringify(published))
  assert.equal(published.value.publication.flowDigest, sha256)
  const { versions, draft } = readCompositions(f.manifest).catalog.compositions[0]
  assert.equal(versions.length, 1)
  assert.equal(draft, undefined)
  const executionId = 'review:local-report'
  const actual = await handle('executeComposition', { compositionId: 'local-report', version: 'published',
    versionId: versions[0].versionId, revision: readCompositions(f.manifest).revision,
    execution: { execution_id: executionId }, input: {} }, AbortSignal.timeout(20_000))
  assert.ok(actual.ok, JSON.stringify(actual))
  const { run_id: runId, ...result } = actual.value.result
  assert.match(runId, /^run-[a-f0-9-]{36}$/u)
  assert.deepEqual(result, { title: 'approved' })
  const runFile = join(f.dataRoot, '.hep/state/mcp/runs', runId + '.json')
  assert.equal(JSON.parse(readFileSync(runFile, 'utf8')).status, 'completed')
  const receiptFile = join(f.dataRoot, '.hep/state/mcp/executions', compositionExecutionFileName(executionId))
  assert.equal(JSON.parse(readFileSync(receiptFile, 'utf8')).execution_id, executionId)
  assert.equal(inspectLayout(f.root).ok, true)
})
