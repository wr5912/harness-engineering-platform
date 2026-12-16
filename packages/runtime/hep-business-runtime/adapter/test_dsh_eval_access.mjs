import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createBusinessRepository, isolateBusinessEnvironment, runManifest, workspaceSnapshot } from '../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)

test('API 评测执行器支持免认证入口并保留历史 Token 握手校验', async () => {
  let mode = 'plain', rpcCalls = 0, basePath = '/'
  const server = createServer(async (request, response) => {
    if (request.url.startsWith(basePath + 'api/')) {
      rpcCalls += 1
      assert.equal(request.headers.cookie || '', mode === 'token' ? 'dsh=test-only' : '')
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      assert.equal(body.method, 'workspace/create')
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ result: { ok: true, value: { workspace: { workspaceId: 'test-workspace', path: '/work/harness/workspace' } } } }))
      return
    }
    assert.equal(request.url.split('?')[0], basePath)
    response.statusCode = mode === 'denied' ? 403 : ['token', 'missing-cookie'].includes(mode) ? 303 : 200
    if (mode === 'token') response.setHeader('set-cookie', 'dsh=test-only; Path=/')
    response.end('test-only')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${server.address().port}`
    const modes = ['plain', 'token', 'missing-cookie', 'denied', 'token-without-redirect']
    const paths = ['/', '/assistant/', '/agents/test/instances/test-eval/']
    for ([basePath, mode] of paths.flatMap(path => modes.map(mode => [path, mode]))) {
      rpcCalls = 0
      const child = spawn(process.execPath, [new URL('./dsh-eval-api.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = '', stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.stdin.end(JSON.stringify({ auth_url: origin + basePath + (mode === 'plain' || mode === 'denied' ? '' : '?token=test-only'),
        workspace: '/work/harness/workspace', preset_id: 'test', judge_preset_id: 'test-judge',
        evidence_root: join(process.env.HOME, 'api-evidence'), cases: [], timeout_ms: 1000 }))
      const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve) })
      assert.equal(code, ['plain', 'token'].includes(mode) ? 0 : 2, mode + ': ' + stderr)
      assert.equal(rpcCalls, ['plain', 'token'].includes(mode) ? 1 : 0, mode)
      if (code === 0) assert.deepEqual(JSON.parse(stdout).rows, [])
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

const program = resolve(import.meta.dirname, '../../../..')
const launcher = join(program, 'packages/tooling/hep-deploy/platform-support/hep')
const application = join(program, 'apps/cli/hep.mts')
const historical = ['run-11111111-1111-4111-8111-111111111111', 'run-22222222-2222-4222-8222-222222222222']
const fresh = 'run-33333333-3333-4333-8333-333333333333'
const sha256 = text => createHash('sha256').update(text).digest('hex')

function writeHistoricalRun(data, source, runId) {
  const run = join(data, 'evolution/runs', runId)
  mkdirSync(run, { recursive: true })
  const files = {
    results: ['results.jsonl', ''], summary: ['summary.json', '{}\n'],
    analysis: ['analysis.json', '{}\n'], report: ['report.md', '# 固定用例回执\n'],
  }
  const digests = Object.fromEntries(Object.entries(files).map(([key, [file, content]]) => {
    writeFileSync(join(run, file), content)
    return [`${key}_sha256`, sha256(content)]
  }))
  writeFileSync(join(run, 'inputs.lock.json'), JSON.stringify({ run_id: runId, source_id: source, evaluation_cases: [] }))
  writeFileSync(join(run, 'run.yaml'), runManifest(runId, { source, agentId: 'fixture', ...digests }))
}

function addEvaluationAssets(data, agent) {
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  writeFileSync(join(data, 'config/business-model-default.json'), JSON.stringify({ schema_version: '1.2', default: {
    provider: 'fixture-direct', model: 'fixture-model', reasoningEffort: 'off',
  } }))
  writeFileSync(join(agent, 'evaluation.md'), '# 评测\n\n#### U-BASIC-001 核对\n\n**用户输入**\n\n> 核对固定材料。\n\n**预期**\n\n回读固定记录。\n')
  writeFileSync(join(agent, 'dsh/managed/main.patch.yml'), [
    '- id: agent-default-model', '  config:', '    provider: fixture-direct', '    model: fixture-model',
    '- id: llm-pi-ai', '  config:', '    providers:', '      fixture-direct:', '        models:', '          - id: fixture-model', '',
  ].join('\n'))
}

function selectedNode(root, bin) {
  const node = join(bin, 'selected-node'), trace = join(root, 'node.jsonl')
  writeFileSync(node, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n')
const child = spawnSync(process.execPath, args, { stdio: 'inherit' })
if (child.error) throw child.error
process.exitCode = child.status ?? 1
`, { mode: 0o700 })
  return { node, calls: () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) }
}

function actualCli(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-eval-access-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), bin = join(root, 'bin'), dockerTrace = join(root, 'docker.log')
  const business = createBusinessRepository(data, { id: 'fixture' })
  addEvaluationAssets(data, business.agent)
  mkdirSync(bin)
  const { node, calls } = selectedNode(root, bin), python = join(bin, 'missing-python')
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$EVAL_TEST_DOCKER_TRACE"\nexit 91\n`, { mode: 0o700 })
  const privateProgram = process.env.HARNESS_PROGRAM_ROOT
  const persistence = 'packages/host/hep-persistence-postgres'
  for (const file of ['apps/cli/package.json', 'apps/cli/paths.mts', 'apps/cli/evaluation-io.mts', 'apps/cli/instance-io.mts',
    'packages/host/hep-context/contracts/paths.ts', `${persistence}/package.json`,
    `${persistence}/contracts/evaluation-registration.ts`, `${persistence}/contracts/evaluation-runs.ts`, `${persistence}/contracts/evaluation-artifacts.ts`]) {
    const target = join(privateProgram, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(program, file), target)
  }
  symlinkSync(join(program, 'node_modules'), join(privateProgram, 'node_modules'), 'dir')
  const plugin = 'packages/tooling/hep-deploy/platform-support/plugin'
  mkdirSync(join(privateProgram, plugin), { recursive: true })
  symlinkSync(join(program, plugin, 'node_modules'), join(privateProgram, plugin, 'node_modules'), 'dir')
  const sourceLoader = join(root, 'program-sources.mjs')
  writeFileSync(sourceLoader, `import { registerProgramPluginSources } from ${JSON.stringify(new URL('../../../../tests/support/program-plugin-sources.mjs', import.meta.url).href)}
registerProgramPluginSources(new URL(${JSON.stringify(new URL('../../../../', import.meta.url).href)}))
`)
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HEP_NODE: node, HARNESS_NODE: node,
    HEP_PYTHON: python, HARNESS_PYTHON: python, HEP_TEST_INSTANCE_REGISTRY: 'file',
    HEP_ROOT: privateProgram, HARNESS_PLATFORM_SERVICE_ROOT: privateProgram,
    NODE_OPTIONS: `--import=${pathToFileURL(sourceLoader).href} --disable-warning=MODULE_TYPELESS_PACKAGE_JSON`,
    DOCKER_HOST: `unix://${join(root, 'unused-docker.sock')}`, EVAL_TEST_DOCKER_TRACE: dockerTrace }
  function execute(command, args, status = 0) {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 35000, env })
    assert.ifError(result.error)
    assert.equal(result.status, status, `${args[0]}: ${result.stderr}\n${result.stdout}`)
    return result
  }
  function agent(action, payload) {
    const input = join(root, 'input.json')
    writeFileSync(input, JSON.stringify(payload))
    const reply = JSON.parse(execute(node, [application, 'agent', action, '--asset-root', data, '--input', input, '--json']).stdout)
    assert.equal(reply.ok, true, JSON.stringify(reply))
    return reply.value
  }
  return { root, data, business, calls, execute, agent, assertNoDocker: () => assert.equal(existsSync(dockerTrace), false) }
}

test('真实 agent 与 H06 预览和拒绝路径使用选定 Node，保留已确认 Run', t => {
  const { data, business, calls, execute, agent, assertNoDocker } = actualCli(t)
  const [left, right] = historical, runs = join(data, 'evolution/runs')
  for (const runId of historical) writeHistoricalRun(data, business.source, runId)
  const frozen = workspaceSnapshot(runs)
  const detail = agent('business/detail', { source: business.source })
  assert.equal(detail.id, 'fixture')
  const asset = { experiment_id: business.source, path: 'dsh/workspace/AGENTS.md' }
  const previous = agent('edit/read', asset), content = '# 固定公开 CLI 回读示例\n'
  const edits = { experiment_id: business.source, edits: [{ path: asset.path, expected_sha256: previous.sha256, content }] }
  agent('edit/preview', edits)
  assert.equal(readFileSync(join(business.agent, asset.path), 'utf8'), previous.content)
  agent('edit/apply', edits)
  const edited = agent('edit/read', asset)
  assert.equal(edited.content, content)
  assert.equal(edited.sha256, sha256(content))
  const index = agent('runs/index', { agent_id: 'fixture' })
  assert.deepEqual(index.experiments[0].runs.map(run => run.run_id).sort(), historical)
  const comparison = agent('runs/compare', { left, right })
  assert.equal(comparison.left_run, left)
  assert.equal(comparison.right_run, right)
  const args = ['eval', '--repo', data, '--source', business.source, '--case', 'U-BASIC-001', '--review', 'ai']
  const source = JSON.parse(execute(launcher, [...args, '--dry-run', '--source-check']).stdout)
  assert.equal(source.preflight_scope, 'source-and-cases')
  assert.deepEqual(source.case_ids, ['U-BASIC-001'])
  const plan = JSON.parse(execute(launcher, [...args, '--dry-run', '--run-id', left]).stdout)
  assert.equal(plan.preflight_scope, 'source-cases-and-model-policy')
  assert.equal(plan.review_mode, 'ai')
  assert.match(plan.inputs_sha256, /^[a-f0-9]{64}$/)
  const browser = execute(launcher, [...args, '--executor', 'browser', '--dry-run'], 2)
  assert.match(browser.stderr, /浏览器通道仅执行 UI 冒烟/)
  const stale = execute(launcher, [...args, '--run-id', fresh, '--expected-inputs-sha256', '0'.repeat(64)], 2)
  assert.match(stale.stderr, /在预览后已变化/)
  const existing = execute(launcher, [...args, '--run-id', left, '--expected-inputs-sha256', plan.inputs_sha256], 2)
  assert.match(existing.stderr, /EEXIST/)
  assert.deepEqual(workspaceSnapshot(runs), frozen)
  for (const script of ['../../../../apps/cli/agent.mts', './dsh-eval.mts', './run-record.mts']) {
    assert(calls().some(call => call.includes(resolve(import.meta.dirname, script))), script)
  }
  assert(calls().some(call => call.includes(join(process.env.HARNESS_PROGRAM_ROOT, 'apps/cli/evaluation-io.mts'))))
  assertNoDocker()
})

test('H06 通过选定 Node 启动原生评测子工具并拒绝不受控目录与访问模式', t => {
  const { root, data, business, calls, execute, assertNoDocker } = actualCli(t)
  const name = 'zz-test-eval-access', id = 'f'.repeat(32)
  const instanceRoot = join(data, '.hep/state/instances'), foreign = join(root, 'protected')
  mkdirSync(instanceRoot, { recursive: true })
  mkdirSync(foreign)
  writeFileSync(join(foreign, 'marker'), '固定内容\n')
  symlinkSync(foreign, join(instanceRoot, name), 'dir')
  const before = [instanceRoot, foreign].map(workspaceSnapshot)
  const runtime = new URL('./evaluation-execution-runtime.mts', import.meta.url).href
  const missing = execute(process.execPath, ['--input-type=module', '--eval', `
import { EvaluationRuntime } from ${JSON.stringify(runtime)}
await new EvaluationRuntime(process.argv[1], new AbortController().signal).existingIdentity(process.argv[2], {})
`, data, `${name}-missing`], 1)
  assert.match(missing.stderr, /未找到实例.*登记.*hep instance up/)
  const failed = execute(process.execPath, ['--input-type=module', '--eval', `
import { EvaluationRuntime } from ${JSON.stringify(runtime)}
const [repo, source, name, instanceId] = process.argv.slice(1)
await new EvaluationRuntime(repo, new AbortController().signal).startInstance(source, name, { instanceId })
`, data, business.source, name, id], 1)
  assert.match(failed.stderr, /实例目录必须为实体目录/)
  const script = resolve(import.meta.dirname, 'evaluation-instance.mts')
  const args = ['up', '--source', business.source, '--mode', 'eval', '--name', name, '--startup-progress', '--evaluation-startup',
    '--instance-id', id, '--business-control', join(data, 'config/business-access.json'), '--business-identity-mode', 'development',
    '--business-access-mode', 'anonymous']
  assert.deepEqual(calls().find(call => call.includes(script)), ['--experimental-transform-types', script, ...args])
  const denied = execute(process.execPath, [script, 'up', '--source', business.source, '--mode', 'eval', '--name', `${name}-denied`,
    '--instance-id', id, '--business-control', join(data, 'config/business-access.json'), '--business-identity-mode', 'development',
    '--business-access-mode', 'authenticated'], 1)
  assert.match(denied.stderr, /评测实例业务访问方式不受支持/)
  assert.deepEqual([instanceRoot, foreign].map(workspaceSnapshot), before)
  assertNoDocker()
})
