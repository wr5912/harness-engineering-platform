import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validSourceVerification } from '@harness-engineering-platform/hep-evaluation/experiment-validation'
import { validateExperiment } from '../../../packages/runtime/hep-business-runtime/adapter/validate-experiment.mts'

const validator = fileURLToPath(new URL('../../../packages/runtime/hep-business-runtime/adapter/validate-experiment.mts', import.meta.url))
const sha = value => createHash('sha256').update(value).digest('hex')
const toYaml = fields => Object.entries(fields).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n')
const contents = '# Evaluation\n\n## 基础\n\n#### U-CASE-001 基础\n**评估档位：** `fast`\n\n**用户输入**\n> ping\n\n**预期**\n返回 pong。\n'
const runId = 'run-20000000-0000-4000-8000-000000000004'
const agent = 'test01'
const evaluationRef = 'agents/' + agent + '/evaluation.md'

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

function historicalExperiment(t, id = 'EXP-test01-001') {
  const repository = mkdtempSync(join(tmpdir(), 'zz-test-experiment-validator-'))
  t.after(() => rmSync(repository, { recursive: true, force: true }))
  const experiment = join(repository, 'evolution', 'experiments', id)
  const run = join(experiment, 'runs', runId)
  write(join(repository, evaluationRef), contents)
  write(join(experiment, 'change.yaml'), toYaml({ schema_version: '1.0', experiment_id: id, agent_id: agent, baseline_ref: 'none:first-experiment', status: 'completed', outcome: 'continue' }))
  write(join(experiment, 'hypothesis.md'), '# 假设\n接口返回固定测试结果。')
  write(join(experiment, 'decision.md'), '# 结论\n历史证据已保留。')
  write(join(experiment, 'candidate', 'AGENTS.md'), '读取固定测试输入。')
  write(join(run, 'evidence', 'receipt.txt'), '固定响应：pong')
  const results = JSON.stringify({ run_id: runId, trial_id: 'trial-1', input_id: 'U-CASE-001', execution_status: 'completed',
    verdict: 'passed', observation: '固定响应', evidence_ref: 'evidence/receipt.txt' }) + '\n'
  const summary = JSON.stringify({
    schema_version: '2.0', run_id: runId, trial_count: 1, execution_status_counts: { completed: 1, error: 0, skipped: 0 },
    verdict_counts: { failed: 0, inconclusive: 0, passed: 1 }, overall_verdict: 'passed',
  })
  write(join(run, 'results.jsonl'), results)
  write(join(run, 'summary.json'), summary)
  write(join(run, 'inputs.lock.json'), JSON.stringify({ schema_version: '2.0', run_id: runId, evaluation_selection: { case_ids: ['U-CASE-001'] } }))
  write(join(run, 'run.yaml'), toYaml({
    schema_version: '2.0', agent_id: agent, experiment_id: id, run_id: runId, kind: 'research', status: 'completed',
    evaluation_ref: evaluationRef + '#historical', results_sha256: sha(results), summary_sha256: sha(summary),
  }))
  return { experiment, run, repository }
}

test('历史 Run 按冻结用例和逐项证据校验，终态可保留历史评测引用', t => {
  const { experiment, run } = historicalExperiment(t)
  const execute = () => spawnSync(process.execPath, [validator, experiment], { encoding: 'utf8' })
  const result = execute()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { schema_version: '1.0', experiment_id: 'EXP-test01-001', valid: true, errors: [], warnings: [] })
  rmSync(join(run, 'evidence', 'receipt.txt'))
  write(join(run, 'summary.json'), '{}')
  const invalid = execute()
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.deepEqual(JSON.parse(invalid.stdout).errors.map(item => item.code), ['RESULT_EVIDENCE', 'RUN_SUMMARY_CONTENT', 'RUN_HASH'])
})

test('保持固定历史身份、版本 ID 及评测资料目录边界', t => {
  const { experiment, repository } = historicalExperiment(t, 'EXP-test01-900')
  assert.equal(validateExperiment(join(repository, 'unknown')).code, 2)
  const invalid = validateExperiment(experiment)
  assert.equal(invalid.code, 1)
  assert.deepEqual(invalid.payload.errors.map(item => item.code), ['EXPERIMENT_NAME'])
  assert.equal(validateExperiment(historicalExperiment(t, 'EXP-test01-900-r123456abcdef').experiment).code, 0)
})

function verification(implementation, fixture) {
  const names = ['candidate', 'workspace', 'presets', 'managed']
  if (implementation) names.push('evaluation_implementation')
  if (fixture) names.push('mcp_fixture')
  return { status: 'matched', reason: null, checks: names.map(component => ({
    component, status: 'matched', expected_sha256: 'a'.repeat(64), actual_sha256: 'a'.repeat(64),
  })) }
}

test('来源核验严格保留必选组件和锁定的完整可选组件', () => {
  for (const implementation of [false, true]) for (const fixture of [false, true]) {
    const value = verification(implementation, fixture)
    assert.ok(validSourceVerification(value, implementation, fixture))
    assert.ok(!validSourceVerification(value, implementation, !fixture))
    assert.ok(!validSourceVerification(value, !implementation, fixture))
  }
  for (const component of ['workspace', 'arbitrary_fixture']) {
    const value = verification(true, true)
    value.checks.at(-1).component = component
    assert.ok(!validSourceVerification(value, true, true))
  }
})

test('变化和缺失来源分别受精确摘要、字段和汇总理由约束', () => {
  const changed = verification(true, true)
  Object.assign(changed.checks.at(-1), { status: 'changed', actual_sha256: 'b'.repeat(64) })
  assert.ok(!validSourceVerification(changed, true, true))
  Object.assign(changed, { status: 'changed', reason: 'source-changed' })
  assert.ok(validSourceVerification(changed, true, true))
  const unavailable = verification(true, true)
  Object.assign(unavailable.checks.at(-1), { status: 'unavailable', actual_sha256: null, error_type: 'FileNotFoundError' })
  Object.assign(unavailable, { status: 'unavailable', reason: 'source-unavailable' })
  assert.ok(validSourceVerification(unavailable, true, true))
  delete unavailable.checks.at(-1).error_type
  assert.ok(!validSourceVerification(unavailable, true, true))
  for (const modification of [{ actual_sha256: 'bad' }, { unexpected: true }, { status: 'ignored' }]) {
    const value = verification(true, true)
    Object.assign(value.checks.at(-1), modification)
    assert.ok(!validSourceVerification(value, true, true))
  }
})
