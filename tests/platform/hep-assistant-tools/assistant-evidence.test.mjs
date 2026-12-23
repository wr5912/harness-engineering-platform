import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { exportTaskResearchEvidence } from '../../../packages/host/hep-assistant-tools/src/assistant-evidence.ts'
import { assistantActionContract } from '../../../packages/host/hep-assistant-tools/src/tool-contracts.ts'
import { taskFiles, withManagerTaskWriter } from '../../../packages/host/hep-context/contracts/manager-task-files.ts'
import { readRunReport } from '../../../packages/host/hep-evaluation/src/run-files.ts'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { createGitWorkspaceFixture, linkPlatformFixtureModules, temporaryDirectory } from '../../support/testkit.mts'

isolateBusinessEnvironment(test)
test.beforeEach(() => linkPlatformFixtureModules(process.env.HARNESS_PROGRAM_ROOT))

test('分离数据根后，研究证据在任务所在挂载发布，兼容同设备独立绑定和不同文件系统', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, t => {
  const run = `
    import assert from 'node:assert/strict'
    import { execFileSync } from 'node:child_process'
    import { randomUUID } from 'node:crypto'
    import { mkdirSync, statSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { workspaceDirectoryLayout } from '@harness-engineering-platform/hep-context/directory-layout'
    import { sameDirectoryMount } from '@harness-engineering-platform/hep-context/paths'
    import { exportTaskResearchEvidence } from ${JSON.stringify(new URL('../../../packages/host/hep-assistant-tools/src/assistant-evidence.ts', import.meta.url).href)}
    const [root, mode] = process.argv.slice(1)
    mkdirSync(join(root, '.hep'))
    writeFileSync(join(root, '.hep/sources.json'), '{"directory_layout_version":3}')
    const { repositories } = workspaceDirectoryLayout(root)
    for (const path of Object.values(repositories)) {
      const dir = join(root, path)
      mkdirSync(dir, { recursive: true })
      execFileSync('git', ['init', '-q', '--template=', dir])
    }
    const manager = join(root, 'manager-workspace'), data = join(root, repositories.data)
    writeFileSync(join(manager, '.manager-workspace'), '')
    assert.equal(sameDirectoryMount(data, manager), false)
    assert.equal(statSync(data).dev === statSync(manager).dev, mode === 'bind')
    const state = { actor_id: 'alice', session_id: 'session', task_context: { context_id: 'ctx-' + randomUUID(), feedback_id: 'sample' } }
    const result = await exportTaskResearchEvidence(data, state, 'alice', { feedback_id: 'sample' },
      async () => ({ ok: true, value: { feedback_id: 'sample', status: 'archived' } }), new AbortController().signal)
    console.log(JSON.stringify(result))
  `
  for (const mode of ['bind', 'tmpfs']) {
    const root = temporaryDirectory(t, 'research-evidence-mount-')
    const data = join(root, 'harness-engineering-platform-data')
    mkdirSync(data)
    const receipt = JSON.parse(execFileSync('/usr/bin/bwrap', [
      '--die-with-parent', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', root, root,
      ...(mode === 'bind' ? ['--bind', data, data] : ['--tmpfs', data]),
      '--', process.execPath, '--input-type=module', '-e', run, root, mode,
    ], { encoding: 'utf8', timeout: 15_000 }))
    const tmp = join(root, 'manager-workspace/.tmp', receipt.task_id, 'tmp')
    assert.deepEqual(readdirSync(tmp).map(file => join(tmp, file)), [receipt.path])
    assert.equal(statSync(receipt.path).mode & 0o777, 0o600)
    assert.equal(createHash('sha256').update(readFileSync(receipt.path)).digest('hex'), receipt.sha256)
  }
})

function fixture(t) {
  const root = temporaryDirectory(t, 'research-evidence-')
  const { dataRoot } = createGitWorkspaceFixture(root)
  const signal = new AbortController().signal
  const feedback = async (action, input) => {
    const id = input.feedback_id
    if (id === 'missing-feedback') return { ok: true, value: action === 'feedback/list' ? { items: [] } : { feedback_id: id, status: 'unavailable' } }
    if (action === 'feedback/selected-trace') return { ok: true, value: {
      feedback_id: id, status: 'archived', messages: [{ content: 'Bearer feedback-secret' }],
    } }
    const agent = id === 'beta-secret' ? 'agent-two' : 'agent-one'
    const record = { id, agent_id: agent, source_id: `business:${agent}`, source_digest: 'sealed-origin',
      instance_id: 'fixture-instance', runtime_generation: 'generation-1', session_id: `business-${id}`,
      message_id: `message-${id}`, native_version: 'v1', selected_turn_ids: [`turn-${id}`], applied_case_id: 'U-001' }
    return { ok: true, value: { items: !input.agent_id || input.agent_id === agent ? [record] : [] } }
  }

  function createRun(agent) {
    const id = 'run-' + randomUUID()
    const directory = join(dataRoot, 'evolution/runs', id)
    const selected = join(directory, 'cases/U-001')
    mkdirSync(selected, { recursive: true })
    writeFileSync(join(directory, 'run.yaml'),
      `run_id: ${id}\nagent_id: ${agent}\nsource_id: business:${agent}\nexperiment_id: business:${agent}\nstatus: completed\n`)
    const content = JSON.stringify({ result: 'failed', reason: 'timeout', password: 'fixture-password' }) + '\n'
    writeFileSync(join(selected, 'trace.jsonl'), content)
    return { id, directory, content }
  }

  function task(actor, agent, run) {
    return { actor_id: actor, session_id: 'session-' + randomUUID(), task_context: {
      context_id: 'ctx-' + randomUUID(), agent_id: agent, run_id: run, case_id: 'U-001', feedback_id: 'selected-feedback',
    } }
  }
  const exportFor = (state, actor, input) => exportTaskResearchEvidence(dataRoot, state, actor, input, feedback, signal)
  return { root, dataRoot, createRun, task, exportFor }
}

test('任务写入拒绝路径越界、符号链接、重名及锁外复用', t => {
  const { dataRoot } = fixture(t)
  const { task_id, tmp, out } = taskFiles('open', { dataRoot })
  const other = taskFiles('open', { dataRoot })
  const held = join(other.tmp, 'original')
  writeFileSync(held, 'kept')
  symlinkSync(held, join(out, 'report'))
  const released = withManagerTaskWriter(dataRoot, task_id, write => {
    assert.throws(() => write('tmp', held, 'invalid'), /单个文件名/)
    assert.throws(() => write('tmp', '../out/cross', 'invalid'), /单个文件名/)
    assert.throws(() => write('out', 'report', 'invalid'), /普通文件/)
    write('tmp', 'sample', 'initial')
    assert.throws(() => write('tmp', 'sample', 'invalid'), { code: 'EEXIST' })
    return write
  })
  assert.throws(() => released('out', 'late', 'invalid'), /单个文件名/)
  assert.deepEqual(readdirSync(tmp), ['sample'])
  assert.deepEqual(readdirSync(out), ['report'])
  assert.equal(readFileSync(join(tmp, 'sample'), 'utf8'), 'initial')
  assert.equal(readFileSync(held, 'utf8'), 'kept')
})

test('研究导出锁定原 Run、用例和反馈范围，任务文件保留摘要和可复算的脱敏证据', async t => {
  const f = fixture(t), one = f.createRun('agent-one')
  const state = f.task('alice', 'agent-one', one.id)
  const exportReceipt = await f.exportFor(state, 'alice', {
    runs: [{ run_id: one.id, artifacts: [{ path: 'cases/U-001/trace.jsonl' }] }], feedback_id: 'selected-feedback',
  })
  assert.equal(exportReceipt.path.startsWith(join(f.root, 'manager-workspace/.tmp', exportReceipt.task_id, 'tmp') + '/'), true)
  const raw = readFileSync(exportReceipt.path, 'utf8')
  assert.equal(createHash('sha256').update(raw).digest('hex'), exportReceipt.sha256)
  const snapshot = JSON.parse(raw)
  const artifact = snapshot.runs[0].artifacts[0]
  assert.equal(snapshot.runs[0].run_id, one.id)
  assert.equal(artifact.source_sha256, createHash('sha256').update(one.content).digest('hex'))
  assert.equal(JSON.parse(artifact.content).reason, 'timeout')
  assert.equal(snapshot.feedback.feedback_id, 'selected-feedback')
  assert.doesNotMatch(raw, /fixture-password|feedback-secret/)
  assert.equal(readFileSync(join(one.directory, 'cases/U-001/trace.jsonl'), 'utf8'), one.content)

  const script = join(exportReceipt.output_directory, 'count-failures.py')
  const report = join(exportReceipt.output_directory, 'failure-report.json')
  writeFileSync(script, `import collections, hashlib, json, pathlib, sys
source = pathlib.Path(sys.argv[1]).read_bytes()
assert hashlib.sha256(source).hexdigest() == sys.argv[2]
snapshot = json.loads(source)
counts = collections.Counter()
for run in snapshot['runs']:
    for artifact in run['artifacts']:
        assert hashlib.sha256(artifact['content'].encode()).hexdigest() == artifact['exported_sha256']
        for line in artifact['content'].splitlines():
            record = json.loads(line)
            if record['result'] == 'failed':
                counts[record['reason']] += 1
pathlib.Path(sys.argv[3]).write_text(json.dumps(dict(counts)), encoding='utf-8')
`)
  execFileSync('/usr/bin/python3', ['-I', '-B', script, exportReceipt.path, exportReceipt.sha256, report],
    { timeout: 3000, env: { LANG: 'C.UTF-8' } })
  const independentlyCounted = {}
  for (const { content } of snapshot.runs.flatMap(run => run.artifacts)) {
    for (const line of content.trim().split('\n')) {
      const { result, reason } = JSON.parse(line)
      if (result === 'failed') independentlyCounted[reason] = (independentlyCounted[reason] ?? 0) + 1
    }
  }
  assert.deepEqual(independentlyCounted, { timeout: 1 })
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), independentlyCounted)
})

test('运行报告和任务证据移除完整及截断的多行凭据，保留原件与其余报告', async t => {
  const f = fixture(t), run = f.createRun('agent-one')
  const kind = ['OPENSSH', 'PRIVATE KEY'].join(' ')
  const begin = `-----BEGIN ${kind}-----`, end = `-----END ${kind}-----`
  const original = ['概况', begin, 'synthetic-evidence-body', end, '结论', ''].join('\n')
  const report = join(run.directory, 'report.md')
  writeFileSync(report, original)
  writeFileSync(join(run.directory, 'worker.log'), ['诊断', begin, 'synthetic-truncated-body'].join('\n'))
  const expected = '概况\n[REDACTED]\n结论\n'
  assert.equal((await readRunReport(f.dataRoot, run.id)).content, expected)

  const state = f.task('alice', 'agent-one', run.id)
  delete state.task_context.case_id
  const receipt = await f.exportFor(state, 'alice', {
    runs: [{ run_id: run.id, artifacts: [{ path: 'report.md' }, { path: 'worker.log' }] }],
  })
  const [exportedReport, exportedLog] = JSON.parse(readFileSync(receipt.path, 'utf8')).runs[0].artifacts
  assert.equal(exportedReport.content, expected)
  assert.equal(exportedLog.content, '诊断\n[REDACTED]')
  assert.equal(exportedReport.source_sha256, createHash('sha256').update(original).digest('hex'))
  assert.equal(readFileSync(report, 'utf8'), original)
})

test('拒绝其他主体、跨 Agent、未选反馈、越用例路径及已替换制品', async t => {
  const f = fixture(t), one = f.createRun('agent-one'), other = f.createRun('agent-two')
  const alice = f.task('alice', 'agent-one', one.id)
  const bob = f.task('bob', 'agent-two', other.id)
  const selection = (id, path = 'cases/U-001/trace.jsonl', source_sha256) =>
    ({ runs: [{ run_id: id, artifacts: [{ path, ...(source_sha256 && { source_sha256 }) }] }] })
  await assert.rejects(f.exportFor(alice, 'bob', selection(one.id)), /真实发起人/)
  await assert.rejects(f.exportFor(bob, 'bob', selection(one.id)), /超出当前任务/)
  await assert.rejects(f.exportFor({ ...alice, task_context: { ...alice.task_context, run_id: undefined } },
    'alice', selection(other.id)), /超出当前任务/)
  await assert.rejects(f.exportFor(alice, 'alice', { feedback_id: 'other-feedback' }), /超出当前任务/)
  await assert.rejects(f.exportFor(alice, 'alice', selection(one.id, 'cases/U-002/trace.jsonl')), /授权的用例/)
  await assert.rejects(f.exportFor(alice, 'alice', selection(one.id, 'cases/U-001/../U-002/trace.jsonl')), /证据路径/)
  await assert.rejects(f.exportFor(alice, 'alice', selection(one.id, 'cases/U-001/trace.jsonl', '0'.repeat(64))), /摘要已变化/)
  symlinkSync(join(other.directory, 'cases/U-001/trace.jsonl'), join(one.directory, 'cases/U-001/other.jsonl'))
  await assert.rejects(f.exportFor(alice, 'alice', selection(one.id, 'cases/U-001/other.jsonl')), /符号链接/)
  const authorized = await f.exportFor(bob, 'bob', selection(other.id))
  assert.equal(authorized.run_count, 1)
  assert.deepEqual(readdirSync(join(f.root, 'manager-workspace/.tmp')).filter(path => path === alice.task_context.context_id.slice(4)), [])
})

test('研究工具公布分页合同，同一快照跨页覆盖多个 Run、日志与原反馈轮次', async t => {
  const f = fixture(t)
  const runs = Array.from({ length: 10 }, () => f.createRun('agent-one'))
  const state = f.task('alice', 'agent-one')
  delete state.task_context.feedback_id
  const files = runs.map(run => ({ run_id: run.id, artifacts: [{ path: 'cases/U-001/trace.jsonl' }] }))
  files[0].artifacts.push({ path: 'cases/U-001/worker.log' })
  writeFileSync(join(runs[0].directory, 'cases/U-001/worker.log'), 'worker diagnostic\n')
  const feedback = ['feedback-first', 'feedback-second', 'feedback-third']
  const properties = assistantActionContract('agents', 'evidence/export').input_schema.properties
  assert.equal(properties.page.properties.limit.maximum, 16)
  assert.equal(properties.feedback_ids.type, 'array')

  const seen = { runs: [], paths: [], feedback: [], replies: [] }
  const selection = { runs: files, feedback_ids: feedback }
  let offset = 0, snapshot
  do {
    const receipt = await f.exportFor(state, 'alice', { ...selection, page: { offset, limit: 4, snapshot_sha256: snapshot } })
    const raw = readFileSync(receipt.path, 'utf8')
    assert.equal(createHash('sha256').update(raw).digest('hex'), receipt.sha256)
    assert.doesNotMatch(raw, /fixture-password|feedback-secret/)
    const page = JSON.parse(raw)
    assert.equal(page.schema_version, 2)
    assert.deepEqual(page.page, receipt.page)
    snapshot ??= page.page.snapshot_sha256
    assert.equal(page.page.snapshot_sha256, snapshot)
    assert.equal(page.page.total, 14)
    assert.equal(page.page.offset, offset)
    for (const run of page.runs) for (const artifact of run.artifacts) {
      seen.runs.push(run.run_id)
      seen.paths.push(artifact.path)
    }
    for (const original of page.feedback_items) {
      seen.feedback.push(original.feedback_id)
      seen.replies.push(original.binding.message_id)
      assert.deepEqual(original.binding.selected_turn_ids, [`turn-${original.feedback_id}`])
      assert.equal(original.binding.source_id, 'business:agent-one')
    }
    offset = page.page.next_offset
    assert.equal(page.page.complete, offset === null)
  } while (offset !== null)

  assert.equal(seen.runs.length, 11)
  assert.deepEqual(new Set(seen.runs), new Set(runs.map(run => run.id)))
  assert.equal(seen.paths.filter(path => path.endsWith('worker.log')).length, 1)
  assert.deepEqual(seen.feedback, feedback)
  assert.deepEqual(seen.replies, feedback.map(id => `message-${id}`))
})

test('续页拒绝未读原件改动、任务身份变化、跨 Agent 反馈与缺失轨迹', async t => {
  const f = fixture(t), one = f.createRun('agent-one'), two = f.createRun('agent-one')
  const alice = f.task('alice', 'agent-one')
  delete alice.task_context.feedback_id
  const selection = { runs: [one, two].map(run => ({ run_id: run.id, artifacts: [{ path: 'cases/U-001/trace.jsonl' }] })),
    feedback_ids: ['feedback-first', 'feedback-second'] }
  const first = await f.exportFor(alice, 'alice', { ...selection, page: { limit: 1 } })
  const more = { ...selection, page: { offset: 1, limit: 1, snapshot_sha256: first.page.snapshot_sha256 } }
  const otherPath = join(two.directory, 'cases/U-001/trace.jsonl')
  writeFileSync(otherPath, two.content + '{"result":"changed"}\n')
  await assert.rejects(f.exportFor(alice, 'alice', more), /快照已变化/)
  writeFileSync(otherPath, two.content)

  const bob = { ...alice, actor_id: 'bob' }
  await assert.rejects(f.exportFor(alice, 'bob', more), /真实发起人/)
  await assert.rejects(f.exportFor(bob, 'bob', more), /快照已变化/)
  await assert.rejects(f.exportFor(alice, 'alice', { ...more, page: { offset: 1, limit: 1 } }), /续页须使用快照摘要/)
  await assert.rejects(f.exportFor(alice, 'alice', { feedback_ids: ['beta-secret'], page: {} }), /匹配的反馈来源/)
  await assert.rejects(f.exportFor(f.task('alice', 'agent-one'), 'alice', { feedback_ids: ['feedback-first'], page: {} }), /授权范围/)
  const pending = { ...alice, task_context: { ...alice.task_context, feedback_id: 'missing-feedback' } }
  await assert.rejects(f.exportFor(pending, 'alice', { feedback_id: 'missing-feedback' }), /缺少已封存的所选轮次/)
  assert.equal((await f.exportFor(alice, 'alice', more)).page.offset, 1)
})
