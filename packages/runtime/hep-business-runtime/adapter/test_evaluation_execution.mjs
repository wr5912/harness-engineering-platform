import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)

test('评测预览通过 Node 入口读取当前用例并保留文档顺序', t => {
  const repo = mkdtempSync(join(tmpdir(), 'evaluation-ts-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const { agent, source } = createBusinessRepository(repo, { id: 'fixture' })
  writeFileSync(join(agent, 'evaluation.md'), [
    '# 评测', '', '## 基础', '',
    '#### U-FIXTURE-002 第二项', '', '**用户输入**', '', '> 查询状态', '', '**预期**', '', '状态存在。', '',
    '#### U-FIXTURE-001 第一项', '', '**用户输入**', '', '> 查询历史', '', '**预期**', '', '历史存在。', '',
  ].join('\n'))
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./dsh-eval.mts', import.meta.url)),
    '--repo', repo, '--source', source, '--dry-run', '--source-check', '--case', 'U-FIXTURE-001', '--case', 'U-FIXTURE-*'], {
    encoding: 'utf8', env: { ...process.env, HEP_PYTHON: '/unavailable/python' },
  })
  assert.equal(result.status, 0, result.stderr)
  const preview = JSON.parse(result.stdout)
  assert.deepEqual(preview.case_ids, ['U-FIXTURE-002', 'U-FIXTURE-001'])
  assert.deepEqual([preview.source_id, preview.review_mode, preview.selection_mode, preview.preflight_scope],
    [source, 'none', 'explicit', 'source-and-cases'])
  assert.equal(existsSync(join(repo, 'evolution')), false)
})

test('原生评测入口用 Node 建立只读归因实例，按同一登记清理并保留 HOME', t => {
  const repo = mkdtempSync(join(tmpdir(), 'evaluation-instance-ts-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const { source } = createBusinessRepository(repo, { id: 'fixture' })
  const instanceName = 'zz-test-eval-analysis'
  const workspaceId = 'workspace-fixture'
  const project = `hep-${workspaceId}-${instanceName}`
  const id = '9'.repeat(64), image = 'sha256:' + 'a'.repeat(64), fingerprint = 'sha256:' + 'b'.repeat(64)
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const directory = join(repo, '.hep/state/instances', instanceName)
  const version = JSON.parse(readFileSync(new URL('./source.lock.json', import.meta.url), 'utf8')).cli_version
  const startedAt = '2026-01-01T00:00:00.000Z'
  const run = join(repo, 'evolution/runs/run-00000000-0000-4000-8000-000000000000')
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, 'run.yaml'), 'status: running\n')
  writeFileSync(join(repo, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/' }))
  writeFileSync(join(repo, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const docker = join(repo, 'docker'), state = join(repo, 'docker-state.json')
  writeFileSync(docker, `#!${process.execPath}\n` + `
    const { existsSync, readFileSync, writeFileSync, unlinkSync } = require('node:fs');
    const args = process.argv.slice(2), marker = ${JSON.stringify(state)};
    const image = ${JSON.stringify(image)}, containerId = ${JSON.stringify(id)};
    const labels = { 'io.hep.workspace': ${JSON.stringify(workspaceId)}, 'io.hep.instance': ${JSON.stringify(instanceName)},
      'com.docker.compose.project': ${JSON.stringify(project)}, 'com.docker.compose.service': 'dsh',
      'com.docker.compose.project.working_dir': ${JSON.stringify(directory)},
      'com.docker.compose.project.config_files': ${JSON.stringify(join(directory, 'compose.yaml'))} };
    if (args[0] === 'image') console.log(JSON.stringify([{ Id: image, Architecture: ${JSON.stringify(arch)}, Os: 'linux',
      Config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': ${JSON.stringify(fingerprint)}, 'io.hep.runtime-role': 'managed' } } }]));
    else if (args[0] === 'run') console.log(${JSON.stringify(version)});
    else if (args[0] === 'compose' && args.includes('up')) writeFileSync(marker, 'running');
    else if (args[0] === 'ps' && existsSync(marker)) console.log(containerId);
    else if (args[0] === 'inspect' && args[2] === 'container') console.log(JSON.stringify([{
      Id: containerId, Image: image, State: { Running: readFileSync(marker, 'utf8') === 'running', StartedAt: ${JSON.stringify(startedAt)} }, Config: { Labels: labels },
    }]));
    else if (args[0] === 'stop') writeFileSync(marker, 'stopped');
    else if (args[0] === 'rm') unlinkSync(marker);
    else if (args[0] === 'exec' || args[0] === 'ps' || args[0] === 'network' || args[0] === 'volume' || args[0] === 'compose' && args.includes('config')) {}
    else { console.error('unexpected Docker command', args); process.exitCode = 10; }
  `, { mode: 0o755 })
  const execute = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./evaluation-instance.mts', import.meta.url)), ...args], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: `${repo}:${process.env.PATH}`, HEP_TEST_INSTANCE_REGISTRY: 'file', HEP_PYTHON: '/unavailable/python', DEEPSEEK_API_KEY: 'fixture-credential' },
  })
  const startup = execute('up', '--mode', 'eval', '--name', instanceName, '--source', source, '--analysis-workspace', run,
    '--startup-progress', '--image-tag', 'fake:fixture', '--image-id', image, '--image-fingerprint', fingerprint, '--image-platform', `linux/${arch}`)
  assert.equal(startup.status, 0, startup.stderr)
  const report = JSON.parse(startup.stdout)
  assert.equal(report.workspace_path, '/work/evaluation-run')
  assert.equal(report.listener_verified, true)
  assert.equal(report.image_id, image)
  const manifestPath = join(directory, 'instance.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.deepEqual(manifest.mounts, { analysis_workspace: run })
  assert.deepEqual(manifest.mount_modes, { analysis_workspace: 'ro' })
  assert.equal(JSON.stringify(manifest).includes('fixture-credential'), false)
  assert.equal(readFileSync(join(directory, 'compose.yaml'), 'utf8').includes('fixture-credential'), false)
  assert.notEqual(execute('delete', instanceName, '--evaluation-cleanup', '--expected-instance-id', '0'.repeat(32)).status, 0)
  assert.equal(existsSync(state), true)
  const cleanup = execute('delete', instanceName, '--evaluation-cleanup', '--expected-instance-id', manifest.instance_id)
  assert.equal(cleanup.status, 0, cleanup.stderr)
  assert.equal(JSON.parse(cleanup.stdout).registration_deleted, true)
  assert.equal(existsSync(state), false)
  assert.equal(existsSync(manifestPath), false)
  assert.equal(existsSync(join(directory, 'runtime-environment.secret.json')), false)
  assert.equal(existsSync(join(directory, 'dsh-home')), true)
})

test('封存失败仍返回原 Run ID、已证实的实例清理和持久化错误', t => {
  const root = mkdtempSync(join(tmpdir(), 'evaluation-run-failure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'data'), alias = join(root, 'alias')
  const { agent, source } = createBusinessRepository(repo, { id: 'fixture' })
  symlinkSync(repo, alias, 'dir')
  writeFileSync(join(agent, 'evaluation.md'), '# 评测\n\n## 基础\n\n#### U-FIXTURE-001 一项\n\n**用户输入**\n\n> 查询状态\n\n**预期**\n\n状态存在。\n')
  writeFileSync(join(repo, 'config/business-model-default.json'), JSON.stringify({ schema_version: '1.2', default: {
    provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off',
  } }))
  const runId = 'run-00000000-0000-4000-8000-000000000000', run = join(repo, 'evolution/runs', runId)
  const fake = join(root, 'instance'), stopped = join(root, 'stopped')
  writeFileSync(fake, `#!${process.execPath}\n` + `
    const fs = require('node:fs');
    if (process.argv[2] === 'up') {
      fs.mkdirSync(${JSON.stringify(join(run, 'results.jsonl'))});
      fs.mkdirSync(${JSON.stringify(join(run, 'summary.json'))});
      console.error('simulated instance startup failure');
      process.exitCode = 17;
    } else if (process.argv[2] === 'stop') fs.writeFileSync(${JSON.stringify(stopped)}, process.argv[3]);
    else process.exitCode = 18;
  `, { mode: 0o755 })
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./dsh-eval.mts', import.meta.url)), '--repo', alias,
    '--source', source, '--mode', 'fast', '--run-id', runId, '--case', 'U-FIXTURE-001', '--executor', 'browser'], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HEP_PYTHON: '/unavailable/python',
      HEP_TEST_INSTANCE_REGISTRY: 'file', DSH_EVAL_DSH_DEV: fake },
  })
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, /Run 封存/)
  const receipt = JSON.parse(result.stdout)
  assert.equal(receipt.run_id, runId)
  assert.equal(receipt.instance_stopped, true)
  assert.equal(receipt.cleanup_complete, true)
  assert.equal(receipt.cases.total, 1)
  const execution = JSON.parse(readFileSync(join(run, 'execution.json'), 'utf8'))
  assert.equal(execution.asset_root, repo)
  assert.equal(execution.status, 'failed')
  assert.equal(execution.instance_name, readFileSync(stopped, 'utf8'))
  assert.match(execution.failure_reason, /simulated instance startup failure/)
  assert.ok(execution.persistence_errors.some(error => error.startsWith('U-FIXTURE-001: ')))
})
