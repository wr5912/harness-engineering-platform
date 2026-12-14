import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const validator = fileURLToPath(new URL('./validate-repository.mts', import.meta.url))
const digest = raw => createHash('sha256').update(raw).digest('hex')

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-repository-validation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-validator-fixture"}')
  return root
}

function validate(root, ...args) {
  const result = spawnSync(process.execPath, ['--experimental-transform-types', validator, root, ...args],
    { encoding: 'utf8', timeout: 10_000 })
  if (result.error) throw result.error
  return result
}

test('仓库校验检查当前 Run 资产与来源，保留旧工作树的只读边界', t => {
  const root = fixture(t)
  const historical = join(root, 'evolution/experiments/EXP-example-001')
  write(join(historical, 'change.yaml'), '无法解析的旧工作树')
  symlinkSync('missing', join(historical, 'symlink'))
  write(join(root, 'agents/example/manifest.yaml'), 'agent_id: example\nactive_experiment: EXP-example-002\n')
  write(join(root, 'agents/example/evaluation.md'), '当前评测口径')
  const current = join(root, 'evolution/runs/fixture/missing-evidence')
  mkdirSync(dirname(current), { recursive: true })
  symlinkSync('missing', current)

  let result = validate(root)
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).errors.map(({ code, path }) => [code, path]),
    [['ASSET_SYMLINK', 'evolution/runs/fixture/missing-evidence']])
  unlinkSync(current)
  result = validate(root)
  assert.equal(result.status, 0, result.stdout)

  write(join(root, 'agents/example/manifest.yaml'), 'agent_id: example\nagent_id: another\n')
  result = validate(root)
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).errors.map(({ code, path }) => [code, path]),
    [['AGENT_MANIFEST', 'agents/example/manifest.yaml']])
})

test('仓库校验的退出码区分未知参数和不存在的目录', t => {
  const root = fixture(t)
  const unknown = validate(root, '--experiment', 'EXP-example-001')
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unrecognized arguments: --experiment/)
  assert.equal(unknown.stdout, '')

  const missing = validate(join(root, 'missing'))
  assert.equal(missing.status, 2)
  assert.equal(JSON.parse(missing.stdout).errors[0].code, 'REPO')
})

test('仓库校验严格读取磁盘工作区描述，版本不同时保留提醒', t => {
  const root = fixture(t)
  const descriptor = join(root, 'workspace.json')
  write(descriptor, '{"schemaVersion":2,"id":"workspace-fixture"}')
  const warning = validate(root)
  assert.equal(warning.status, 0, warning.stdout)
  assert.match(warning.stderr, /工作区记录版本为 2/)

  for (const [input, message] of [
    ['{"schemaVersion":1,"id":"workspace-first","id":"workspace-second"}', 'duplicate key in workspace.json: id'],
    ['{"schemaVersion":1,"id":"workspace-fixture","legacyRoots":["relative/path"]}', 'workspace.json 的 id 或 legacyRoots 无效'],
  ]) {
    write(descriptor, input)
    const invalid = validate(root)
    assert.equal(invalid.status, 1, invalid.stderr)
    assert.deepEqual(JSON.parse(invalid.stdout).errors, [{ code: 'WORKSPACE', message, path: descriptor }])
  }
})

test('只读 Release 检查使用原始资产摘要并识别篡改', t => {
  const root = fixture(t), release = join(root, 'releases/example-v1.0.0')
  const files = {
    'README.md': '非生产',
    'evaluation.md': '固定评测口径',
    'harness.yaml': "schema_version: '1.0'\n",
    'runtime.yaml': "schema_version: '1.0'\n",
    '产物证据.md': '扩展文件名',
  }
  const records = Object.keys(files).sort().map(path => {
    const raw = Buffer.from(files[path])
    write(join(release, path), raw)
    return { path, sha256: digest(raw), size: raw.length }
  })
  const tree = digest(JSON.stringify(records))
  write(join(release, 'artifact-manifest.json'), JSON.stringify({ schema_version: '1.0', tree_sha256: tree, files: records }))
  const manifest = {
    schema_version: '1.0', release_id: 'example-v1.0.0', agent_id: 'example', version: '1.0.0',
    source_experiment: 'EXP-example-001', source_commit: 'a'.repeat(40), evaluation_ref: 'evaluation.md',
    runtime_compatibility: 'fixture-runtime', artifact_digest: 'sha256:' + tree,
  }
  write(join(release, 'manifest.yaml'), JSON.stringify(manifest))

  let result = validate(root)
  assert.equal(result.status, 0, result.stdout)
  write(join(release, 'harness.yaml'), "schema_version: '1.1'\n")
  result = validate(root)
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).errors.map(item => item.code), ['RELEASE_DIGEST', 'RELEASE_ARTIFACT'])
})
