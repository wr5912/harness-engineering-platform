import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { exportTaskResearchEvidence } from '../../../packages/host/hep-assistant-tools/src/assistant-evidence.ts'
import { readRunReport } from '../../../packages/host/hep-evaluation/src/run-files.ts'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { createGitWorkspaceFixture, linkPlatformFixtureModules, temporaryDirectory } from '../../support/testkit.mts'

isolateBusinessEnvironment(test)
test.beforeEach(() => linkPlatformFixtureModules(process.env.HARNESS_PROGRAM_ROOT))

function fixture(t) {
  const root = temporaryDirectory(t, 'research-evidence-')
  const { dataRoot } = createGitWorkspaceFixture(root)
  const signal = new AbortController().signal
  const feedback = async id => ({ ok: true, value: { feedback_id: id, status: 'archived', messages: [{ content: 'Bearer feedback-secret' }] } })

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
  for (const { artifacts } of snapshot.runs) for (const { content } of artifacts) {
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
