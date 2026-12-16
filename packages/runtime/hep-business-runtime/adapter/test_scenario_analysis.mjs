import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { reviewFull, runCancellableProcess } from './scenario-analysis.mts'
import { validateAnalysis } from './scenario-analysis-source.mts'
import { analysisModelPolicy, modelPolicy } from './run-record-policy.mts'
import { createBusinessRepository } from '../../../../tests/support/business-workspace.mjs'

const selectedCase = { case_id: 'U-WEATHER-001' }
const inputs = {
  run_id: 'run-11111111-1111-4111-8111-111111111111', review_mode: 'none',
  evaluation_cases: [selectedCase],
  case_catalog: [{ ...selectedCase, scene: '天气' }, { case_id: 'U-WEATHER-002', scene: '未选' }],
}

test('评测子进程收到完整标准输入并保留退出码', async () => {
  const result = await runCancellableProcess([process.execPath, '-e',
    'process.stdin.pipe(process.stdout); process.exitCode = 7'], { timeout: 5, inputText: '天气\n' })
  assert.equal(result.stdout, '天气\n')
  assert.equal(result.returncode, 7)
})

test('评测子进程取消后确认原进程组已退出', async () => {
  const abort = new AbortController()
  let started = false
  let pid
  const run = mkdtempSync(join(tmpdir(), 'hep-scenario-cancellation-'))
  try {
    const path = join(run, 'owner')
    const task = runCancellableProcess([process.execPath, '-e',
      'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', path], {
      timeout: 5, signal: abort.signal, onPoll: () => {
        if (!existsSync(path)) return
        pid = Number(readFileSync(path, 'utf8'))
        started = true
        abort.abort(new Error('fixture cancellation'))
      },
    })
    await assert.rejects(task, /fixture cancellation/)
    assert.equal(started, true)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally { rmSync(run, { recursive: true, force: true }) }
})

test('取消评测等待正在提交的 Case 回执，并保留原始取消原因', async t => {
  const run = mkdtempSync(join(tmpdir(), 'hep-scenario-cancel-record-'))
  t.after(() => rmSync(run, { recursive: true, force: true }))
  const marker = join(run, 'pid'), abort = new AbortController(), reason = new Error('取消原因')
  const started = Promise.withResolvers(), finishRecord = Promise.withResolvers()
  let settled = false, pollsWithEvidence = 0, recorded = false
  const task = runCancellableProcess([process.execPath, '-e',
    'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', marker], {
    timeout: 5, signal: abort.signal, onPoll: async () => {
      if (!existsSync(marker)) return
      pollsWithEvidence++
      started.resolve()
      await finishRecord.promise
      recorded = true
    },
  })
  void task.then(() => { settled = true }, () => { settled = true })
  await started.promise
  try {
    abort.abort(reason)
    const pid = Number(readFileSync(marker, 'utf8'))
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.equal(settled, false)
  } finally { finishRecord.resolve() }
  await assert.rejects(task, error => error === reason)
  assert.equal(recorded, true)
  assert.equal(pollsWithEvidence, 1)
})

test('驱动退出后的最后一次回执读取保留回调错误', async () => {
  const failure = new Error('回执写入失败')
  let reads = 0
  await assert.rejects(runCancellableProcess([process.execPath, '-e', ''], { timeout: 5, onPoll: () => {
    if (++reads === 2) throw failure
  } }), error => error === failure)
  assert.equal(reads, 2)
})

async function fixtureReview(t, diagnosis = 'on-failure') {
  const run = mkdtempSync(join(tmpdir(), 'hep-scenario-review-'))
  const hash = content => createHash('sha256').update(content).digest('hex')
  const evidence = join(run, 'evidence', selectedCase.case_id)
  const analysis = join(run, 'evidence/analysis')
  mkdirSync(evidence, { recursive: true })
  mkdirSync(analysis, { recursive: true })
  const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data))
  const route = { provider: 'fixture-review', model: 'fixture-weather', reasoningEffort: 'off' }
  const policy = {
    agent_id: 'zz-test-weather-review', manifest_sha256: 'a'.repeat(64), business_model_revision: 'b'.repeat(64),
    allowed: [{ provider: route.provider, model: route.model }], default: route,
    patch: [{ id: 'agent-default-model', config: route }], credential_refs: [],
  }
  const policyPath = join(analysis, 'model-policy.json')
  writeJson(policyPath, policy)
  const projected = analysisModelPolicy(policy.agent_id, modelPolicy(policy, policy.agent_id, 'platform', policy.manifest_sha256))
  const contract = {
    ...inputs, source_id: 'business:zz-test-weather-review', executor: 'api', review_mode: 'ai', source_diagnosis_mode: diagnosis,
    evaluation_cases: [{ ...selectedCase, inputs: ['今天是什么天气？'], expected_behavior: '回答天气示例。' }],
    review_contract: { schema_version: 1, effect_scope: 'business-evidence', source_scope: 'frozen-harness', model_route: route,
      model_policy_sha256: projected.sha256,
      model_policy_snapshot: { path: 'evidence/analysis/model-policy.json', sha256: hash(readFileSync(policyPath)) } },
  }
  const rows = [{ input_id: selectedCase.case_id, verdict: 'passed', execution_status: 'completed',
    evidence_ref: `evidence/${selectedCase.case_id}/checks.json` }]
  const envNames = ['DSH_EVAL_DSH_DEV', 'DSH_EVAL_API_DRIVER', 'HARNESS_ASSET_ROOT',
    'HARNESS_BUSINESS_AGENTS_ROOT', 'HARNESS_MANAGER_DSH_HOME']
  const previous = envNames.map(name => process.env[name])
  t.after(() => {
    envNames.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    })
    rmSync(run, { recursive: true, force: true })
  })
  if (diagnosis === 'always') {
    const { agent } = createBusinessRepository(run, { id: policy.agent_id })
    writeFileSync(join(agent, 'evaluation.md'), '# 评测\n\n#### U-WEATHER-001 示例\n')
    const path = 'AGENTS.md', bytes = readFileSync(join(agent, 'dsh/workspace', path))
    contract.harness_trees = { workspace: { files: [{ path, size: bytes.length, sha256: hash(bytes) }] },
      presets: { files: [] }, managed: { files: [] } }
  }
  writeJson(join(run, 'inputs.lock.json'), contract)
  writeFileSync(join(run, 'results.jsonl'), JSON.stringify(rows[0]) + '\n')
  writeJson(join(evidence, 'response.json'), { assistant_texts: ['天气示例。'], turns: [] })
  writeJson(join(evidence, 'checks.json'), { trace_available: true })
  writeFileSync(join(evidence, 'tools.jsonl'), '')
  writeFileSync(join(evidence, 'trace.jsonl'), '')
  const log = join(run, 'lifecycle.log')
  const command = join(run, 'instance-fixture')
  writeFileSync(command, `#!${process.execPath}
const { appendFileSync } = require("node:fs")
const mode = process.argv[2]
appendFileSync(${JSON.stringify(log)}, mode + "\\n")
if (mode === "up") console.log(JSON.stringify({ image_ref: "fixture-image" }))
if (mode === "url") console.log("http://127.0.0.1:13080/?token=fixture-only")
`, { mode: 0o700 })
  const driver = join(run, 'driver-fixture')
  writeFileSync(driver, `#!${process.execPath}
const { readFileSync, appendFileSync } = require("node:fs")
const input = JSON.parse(readFileSync(0))
const results = input.scenes.map(scene => {
  const first = JSON.parse(scene.prior_prompts?.[0] ?? scene.prompt)
  appendFileSync(${JSON.stringify(log)}, (scene.session_id ? "repair" : first.review_task) + "\\n")
  const tool_accesses = first.required_evidence.map(e => ({ name: "read", arguments: { file_path: e.path },
    result: { is_error: false, read: { path: e.path, offset: 1, total_lines: e.total_lines,
      line_numbers: Array.from({ length: e.total_lines }, (_, i) => i + 1) } } }))
  const output = first.review_task === "source" ? { findings: [] } : { findings: [],
    case_reviews: first.case_order.map(case_id => ({ case_id, reviewed_verdict: "passed",
      reason: "冻结证据支持天气示例", ...(scene.session_id ? {} : { machine_verdict: "passed" }) })) }
  return { scene_id: scene.scene_id, session_id: scene.session_id ?? "session-weather-" + first.review_task, route: input.model_route,
    tool_names: ["glob", "grep", "read"], tool_accesses, text: JSON.stringify(output) }
})
console.log(JSON.stringify({ operation: "review", results }))
`, { mode: 0o700 })
  process.env.DSH_EVAL_DSH_DEV = command
  process.env.DSH_EVAL_API_DRIVER = driver
  const result = await reviewFull(run, rows, contract, { repo: run, timeoutSeconds: 5 })
  return { run, analysis, log, rows, contract, result }
}

test('完整业务复核读取冻结证据，沿同一 Session 修正格式并完成清理', async t => {
  const { run, analysis, log, rows, contract, result } = await fixtureReview(t)
  assert.equal(result.review_status, 'completed', result.review_reason)
  assert.equal(result.reviewed_case_count, 1)
  assert.equal(result.source_diagnosis.status, 'not_requested')
  assert.equal(readFileSync(log, 'utf8'), 'up\nurl\neffect\nrepair\nstop\n')
  assert.ok(existsSync(join(analysis, 'scene-01/attempt-01-response.json')))
  validateAnalysis(result, run, rows, contract, { repo: run })
  const partDirectory = join(analysis, 'readable/scene-01')
  const part = join(partDirectory, 'part-001.txt')
  writeFileSync(part, readFileSync(part, 'utf8') + 'changed\n')
  assert.throws(() => validateAnalysis(result, run, rows, contract, { repo: run }), /analysis-readable-part/)
})

test('源码诊断独立会话核对冻结 Harness，结论绑定源码与阅读证据', async t => {
  const { run, analysis, log, rows, contract, result } = await fixtureReview(t, 'always')
  assert.equal(result.review_status, 'completed', result.review_reason)
  assert.equal(result.source_diagnosis.status, 'completed', result.source_diagnosis.reason)
  assert.equal(result.source_diagnosis.conclusion, 'no_findings')
  assert.equal(result.source_diagnosis.analysis_session.session_id, 'session-weather-source')
  assert.equal(result.scenes[0].analysis_session.session_id, 'session-weather-effect')
  assert.ok(result.source_diagnosis.scope.every(file => file.complete))
  assert.equal(readFileSync(log, 'utf8'), 'up\nurl\neffect\nrepair\nsource\nstop\n')
  validateAnalysis(result, run, rows, contract, { repo: run })
  const harness = join(analysis, 'harness.json')
  writeFileSync(harness, readFileSync(harness, 'utf8').replace('固定测试角色', '篡改测试角色'))
  assert.throws(() => validateAnalysis(result, run, rows, contract, { repo: run }), /harness|source/)
})
