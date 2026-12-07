import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment, runManifest } from '../../../platform/plugin/test/fixtures/business-workspace.mjs'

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
    for (basePath of ['/', '/assistant/', '/agents/test/instances/test-eval/']) {
      for (mode of ['plain', 'token', 'missing-cookie', 'denied', 'token-without-redirect']) {
        rpcCalls = 0
        const child = spawn(process.execPath, [new URL('./dsh-eval-api.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = '', stderr = ''
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        child.stdin.end(JSON.stringify({ auth_url: origin + basePath + (mode === 'plain' || mode === 'denied' ? '' : '?token=test-only'), workspace: '/work/harness/workspace', preset_id: 'test', judge_preset_id: 'test-judge', evidence_root: '/tmp/unused-eval-access-evidence', cases: [], timeout_ms: 1000 }))
        const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve) })
        assert.equal(code, ['plain', 'token'].includes(mode) ? 0 : 2, mode + ': ' + stderr)
        assert.equal(rpcCalls, ['plain', 'token'].includes(mode) ? 1 : 0, mode)
        if (code === 0) assert.deepEqual(JSON.parse(stdout).rows, [])
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('统一 CLI 的业务编辑、Run 查询、评测与实例调度沿用生效的 Node 和 Python', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-interpreter-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const adapter = join(root, 'runtime/adapters/dsh-container'), platform = join(root, 'platform')
  const bin = join(root, 'bin'), log = join(root, 'calls.jsonl')
  const cli = join(platform, 'plugin/src/agents')
  for (const directory of [adapter, cli, bin]) mkdirSync(directory, { recursive: true })
  copyFileSync(new URL('../../../platform/hep.mts', import.meta.url), join(platform, 'hep.mts'))
  const python = execFileSync(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'python3'), '#!/bin/sh\necho unavailable-python3 >&2\nexit 77\n', { mode: 0o755 })
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho unavailable-node >&2\nexit 78\n', { mode: 0o755 })
  // 业务编辑和 Run 查询使用真实代码。临时 Python 入口记录评测、实例调用及意外的旧 Run 查询。
  writeFileSync(join(cli, 'cli.ts'), `import {appendFileSync} from 'node:fs';
appendFileSync(process.env.INTERPRETER_TEST_LOG,JSON.stringify({script:'cli.ts',node:process.execPath,args:process.argv.slice(2)})+'\\n');
await import(${JSON.stringify(new URL('../../../platform/plugin/src/agents/cli.ts', import.meta.url).href)});
`)
  const child = `import json,os,sys
from pathlib import Path
with open(os.environ["INTERPRETER_TEST_LOG"],"a") as output:
    output.write(json.dumps({"script":Path(__file__).name,"args":sys.argv[1:],"python":sys.executable})+"\\n")
print(json.dumps({"script":Path(__file__).name,"args":sys.argv[1:]}))
`
  for (const name of ['run_record.py', 'dsh-eval', 'dsh-dev']) writeFileSync(join(adapter, name), child)
  const data = join(root, 'data')
  const business = createBusinessRepository(data, { id: 'fixture' })
  const left = 'run-11111111-1111-4111-8111-111111111111', right = 'run-22222222-2222-4222-8222-222222222222'
  for (const runId of [left, right]) {
    const run = join(data, 'evolution/runs', runId)
    mkdirSync(run, { recursive: true })
    const files = [
      ['results_sha256', 'results.jsonl', ''],
      ['summary_sha256', 'summary.json', '{}\n'],
      ['analysis_sha256', 'analysis.json', '{}\n'],
      ['report_sha256', 'report.md', '# 固定用例回执\n'],
    ]
    const digests = Object.fromEntries(files.map(([key, file, content]) => {
      writeFileSync(join(run, file), content)
      return [key, createHash('sha256').update(content).digest('hex')]
    }))
    writeFileSync(join(run, 'inputs.lock.json'), JSON.stringify({ run_id: runId, source_id: business.source, evaluation_cases: [] }))
    writeFileSync(join(run, 'run.yaml'), runManifest(runId, { source: business.source, agentId: 'fixture', ...digests }))
  }
  const environment = { ...process.env }
  for (const key of Object.keys(environment)) {
    if (/^(?:HARNESS_|HEP_|DSH_|XDG_)/.test(key) || /(?:_API_KEY|_TOKEN)$/.test(key)) delete environment[key]
  }
  Object.assign(environment, { HOME: join(root, 'home'), PATH: `${bin}:${process.env.PATH}`,
    HEP_NODE: process.execPath, HARNESS_NODE: process.execPath, HEP_PYTHON: python, HARNESS_PYTHON: python,
    HARNESS_ASSET_ROOT: data, HARNESS_PROGRAM_ROOT: root,
    HARNESS_MANAGER_DSH_HOME: join(root, 'home'), HARNESS_BUSINESS_AGENTS_ROOT: business.business,
    INTERPRETER_TEST_LOG: log })
  mkdirSync(environment.HOME, { recursive: true })
  const run = (args, payload) => {
    const input = join(root, 'input.json')
    if (payload) writeFileSync(input, JSON.stringify(payload))
    const result = spawnSync(process.execPath, [join(platform, 'hep.mts'), ...args,
      ...(payload ? ['--asset-root', data, '--input', input, '--json'] : [])], {
      cwd: root, encoding: 'utf8', timeout: 15000, env: environment,
    })
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}\n${result.stdout}`)
    const value = JSON.parse(result.stdout)
    if (args[0] === 'agent') assert.equal(value.ok, true, JSON.stringify(value))
    return value.value ?? value
  }
  const detail = run(['agent', 'business/detail'], { source: business.source })
  assert.equal(detail.id, 'fixture')
  const asset = { experiment_id: business.source, path: 'dsh/workspace/AGENTS.md' }
  const previous = run(['agent', 'edit/read'], asset), content = '# 固定公开CLI回读示例\n'
  const edits = { experiment_id: business.source, edits: [{ path: asset.path, expected_sha256: previous.sha256, content }] }
  run(['agent', 'edit/preview'], edits)
  assert.equal(readFileSync(join(business.agent, asset.path), 'utf8'), previous.content)
  run(['agent', 'edit/apply'], edits)
  const edited = run(['agent', 'edit/read'], asset)
  assert.equal(edited.content, content)
  assert.equal(edited.sha256, createHash('sha256').update(content).digest('hex'))
  run(['agent', 'runs/index'], { agent_id: 'fixture' })
  const comparison = run(['agent', 'runs/compare'], { left, right })
  assert.equal(comparison.left_run, left)
  assert.equal(comparison.right_run, right)
  for (const args of [
    ['eval', '--source', business.source, '--case', 'U-BASIC-001', '--review', 'ai', '--dry-run'],
    ['instance', 'ps', '--all'],
    ['instance', 'up', '--source', business.source, '--mode', 'eval', '--name', 'fixture', '--replace'],
  ]) assert.deepEqual(run(args).args, args.slice(1))
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(new Set(calls.map(call => call.script)), new Set(['cli.ts', 'dsh-eval', 'dsh-dev']))
  assert.deepEqual(new Set(calls.filter(call => call.python).map(call => call.python)), new Set([python]))
  assert.deepEqual(new Set(calls.filter(call => call.node).map(call => call.node)), new Set([process.execPath]))
  assert(calls.some(call => call.script === 'dsh-dev' && call.args[0] === 'up'))
})
