import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test, { type TestContext } from 'node:test'

const source = readFileSync(new URL('./build-image.sh', import.meta.url), 'utf8')
const actualSource = source.slice(source.indexOf('task_declared_source_commit='), source.indexOf('# 记录实际来源后'))
const diagnostics = source.slice(source.indexOf('task_diagnostic_probe() {'))
const imageId = 'sha256:' + '1'.repeat(64)

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'hep-image-diagnostics-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function git(directory: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function reportSource(directory: string) {
  mkdirSync(directory)
  git(directory, 'init', '-q')
  const lock = "lockfileVersion: '9.0'\n"
  writeFileSync(join(directory, 'pnpm-lock.yaml'), lock)
  git(directory, 'add', '.')
  git(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'source')
  return { commit: git(directory, 'rev-parse', 'HEAD'), tree: git(directory, 'rev-parse', 'HEAD^{tree}'),
    pnpm_lock_sha256: createHash('sha256').update(lock).digest('hex') }
}

function installDiagnosticDocker(directory: string) {
  writeFileSync(join(directory, 'docker'), '#!/bin/sh\nexec "$FIXTURE_NODE" "$0.mjs" "$@"\n', { mode: 0o755 })
  writeFileSync(join(directory, 'docker.mjs'), `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2), mode = process.env.PROBE_MODE;
appendFileSync(process.env.PROBE_CALLS, JSON.stringify(args) + '\\n');
if (mode === 'stderr') console.error('successful native probe warning');
if ((mode === 'inspect-failure' && args[0] === 'image') || (mode === 'run-failure' && args[0] === 'run')) {
  console.error('native diagnostic failure');
  process.exit(42);
}
const mismatch = mode === 'mismatch';
if (args[0] === 'image') {
  const values = { '{{.Id}}': '${imageId}', '{{.Os}}/{{.Architecture}}': mismatch ? 'linux/arm64' : 'linux/amd64',
    '{{json .Config.Labels}}': JSON.stringify({ fingerprint: mismatch ? 'different' : 'expected-fp' }) };
  console.log(values[args.at(-1)]);
} else {
  const entry = args[args.indexOf('--entrypoint') + 1];
  if (entry === 'fc-match') console.log(mismatch ? 'DejaVu Sans' : 'Noto Sans CJK SC');
  else if (entry === 'sh') console.log('available');
  else if (args.at(-2) === 'web' && args.at(-1) === '--help') console.log('Usage: dsh --profile web');
  else if (mismatch) console.log('99');
  else console.log(entry === 'pnpm' ? '10' : '1.0');
}
`)
}

function bash(script: string, variables: Record<string, string>, env = process.env) {
  const entries = Object.entries(variables)
  const setup = entries.map(([key], index) => `${key}="\${${index + 1}}"`).join('\n')
  return spawnSync('bash', ['--norc', '-eu', '-c', setup + '\n' + script, 'test-image-build-diagnostics', ...entries.map(([, value]) => value)], {
    env: { ...env, BASH_ENV: '' }, encoding: 'utf8', timeout: 20_000,
  })
}

for (const mode of ['match', 'stderr', 'mismatch', 'run-failure', 'inspect-failure']) {
  test(`标准镜像构建报告保留实际 Git 来源和诊断（${mode}）`, t => {
    const directory = fixture(t), repository = join(directory, 'source with spaces')
    const actual = reportSource(repository)
    const matches = mode === 'match' || mode === 'stderr'
    const declared = matches ? actual : { commit: 'a'.repeat(40), tree: 'b'.repeat(40), pnpm_lock_sha256: 'c'.repeat(64) }
    installDiagnosticDocker(directory)
    const evidence = join(directory, 'evidence.json'), calls = join(directory, 'calls.jsonl')
    const variables = {
      task_source_dir: repository, task_source_commit: declared.commit, task_source_tree: declared.tree, task_lock_sha: declared.pnpm_lock_sha256,
      task_evidence_file: evidence, task_source_id: 'business:fixture', task_source_repository: 'file://fixture',
      task_package_manager: 'pnpm@10', task_node_base: 'node@sha256:fixture', task_image_tag: 'runtime:fixture', task_platform: 'linux/amd64',
      task_cli_version: '1.0', task_pnpm_version: '10', task_build_network: 'default',
      task_npm_registry: 'https://npm.example/', task_image_build_fingerprint: 'expected-fp', task_image_label_key: 'fingerprint', task_image_input_digests: '{}',
      task_node: process.execPath, task_adapter_dir: import.meta.dirname, task_context: import.meta.dirname,
    }
    const result = bash(actualSource + '\n' + diagnostics, variables, { ...process.env, PATH: directory + delimiter + process.env.PATH,
      FIXTURE_NODE: process.execPath, PROBE_MODE: mode, PROBE_CALLS: calls })
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(readFileSync(evidence, 'utf8'))
    assert.equal(report.source_commit, actual.commit)
    assert.equal(report.source_tree, actual.tree)
    assert.equal(report.pnpm_lock_sha256, actual.pnpm_lock_sha256)
    assert.deepEqual(report.declared_source, declared)
    assert.equal(report.runtime_role, undefined)
    assert.equal(report.chromium_executable, '/usr/bin/chromium')
    assert.equal(report.diagnostic_status, matches ? 'pass' : 'warning')
    assert.equal(Boolean(report.warnings.length), !matches)
    assert.equal(report.local_image_id, mode === 'inspect-failure' ? 'unknown' : imageId)
    if (!matches) assert.match(result.stderr, /提醒/)
    if (mode === 'stderr') {
      assert.match(result.stderr, /successful native probe warning/)
      assert.equal(report.image_label_fingerprint, 'expected-fp')
      assert.equal(report.dsh_cli_version, '1.0')
    }
    const commands: string[][] = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(commands.some(args => args.at(-1)?.includes('/usr/bin/chromium')), true)
    const runs = commands.filter(args => args[0] === 'run')
    const fonts = runs.filter(args => args[args.indexOf('--entrypoint') + 1] === 'fc-match')
    assert.deepEqual(fonts.map(args => args.slice(-3)), [['-f', '%{family}\\n', 'sans-serif:lang=zh-cn']])
    const family = mode === 'mismatch' ? 'DejaVu Sans' : mode === 'run-failure' ? 'unknown' : 'Noto Sans CJK SC'
    assert.equal(report.chinese_font_family, family)
    assert.equal(report.warnings.some((warning: string) => warning.startsWith('中文字体探测结果')), ['mismatch', 'run-failure'].includes(mode))
    for (const args of runs) {
      assert.ok(args.includes('--pull') && args[args.indexOf('--pull') + 1] === 'never')
      assert.ok(args.includes('--network') && args[args.indexOf('--network') + 1] === 'none')
      assert.ok(args.includes(mode === 'inspect-failure' ? 'runtime:fixture' : imageId))
    }
  })
}

test('实际 Git 读取失败保留原退出码和错误', t => {
  const directory = fixture(t)
  git(directory, 'init', '-q')
  const result = bash(actualSource, { task_source_dir: directory, task_source_commit: 'declared', task_source_tree: 'declared', task_lock_sha: 'declared' })
  const actual = spawnSync('git', ['-C', directory, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 })
  assert.notEqual(actual.status, 0)
  assert.equal(result.status, actual.status)
  assert.equal(result.stderr, actual.stderr)
})
