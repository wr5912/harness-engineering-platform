import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isolatedWorkspace } from '../../../tests/support/testkit.mts'

const launcher = fileURLToPath(new URL('../hep.mts', import.meta.url))

function fixture(t) {
  const { root, data, program, env } = isolatedWorkspace(t, 'zz-test-hep-data-maintenance-')
  const workspace = 'workspace-zz-test-data-maintenance'
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const run = (...args) => {
    const result = spawnSync(process.execPath, [launcher, 'data', ...args, '--root', basename(program), '--data-root', basename(data), '--json'],
      { cwd: root, env: { ...env, HEP_NODE: process.execPath }, encoding: 'utf8', timeout: 10000 })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    return { status: result.status, output: result.stdout }
  }
  return { root, program, workspace, run }
}

test('数据切换检查从调用目录读取相对路径并在校验失败时拒绝连接', t => {
  const { root, run } = fixture(t)
  const help = run('cutover-check', '--help')
  assert.equal(help.status, 0)
  assert.match(help.output, /hep data cutover-check/)
  assert.match(help.output, /--instance-binding-digest/)
  const verifyBlocked = (args, code, message) => {
    const result = run('cutover-check', ...args)
    assert.equal(result.status, 1)
    assert.deepEqual(JSON.parse(result.output), { status: 'blocked', error: { code, message } })
  }
  const digest = 'a'.repeat(64)
  verifyBlocked(['absent'], 'cutover_domain_invalid', '请选择一个切换域')
  verifyBlocked(['instances'], 'cutover_report_missing', '需要人工核对过的迁移预览摘要 --source-digest')
  verifyBlocked(['business-control', '--source-digest', digest], 'cutover_report_missing', '业务控制域需要人工核对过的 PostgreSQL 预览实例绑定摘要 --instance-binding-digest')
  verifyBlocked(['audit', '--source-digest', digest], 'cutover_backup_missing', '需要使用 hep db backup 生成的备份 --backup-file')
  const archive = 'invalid.dump', original = 'synthetic archive contents\n'
  writeFileSync(join(root, archive), original)
  writeFileSync(join(root, archive + '.sha256'), digest + '\n')
  const withArchive = ['audit', '--source-digest', digest, '--backup-file', archive]
  verifyBlocked(withArchive, 'cutover_database_unconfigured', '缺少目标 PostgreSQL 连接文件')
  verifyBlocked([...withArchive, '--url-file', 'missing-url-file'], 'cutover_backup_invalid', '备份文件或 SHA-256 侧车缺失、不可读或校验不一致')
  assert.equal(readFileSync(join(root, archive), 'utf8'), original)
  assert.equal(readFileSync(join(root, archive + '.sha256'), 'utf8'), digest + '\n')
})

test('审计积压查询区分实例权威未启用与目标库未配置', t => {
  const { program, workspace, run } = fixture(t)
  const help = run('audit-backlog', '--help')
  assert.equal(help.status, 0)
  assert.match(help.output, /hep data audit-backlog/)
  const pending = run('audit-backlog')
  assert.equal(pending.status, 1)
  assert.deepEqual(JSON.parse(pending.output), { workspace_id: workspace, coverage: 'registered_local_retained_state',
    status: 'instance_authority_pending', instances: [] })
  mkdirSync(join(program, 'config'))
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=true\n')
  const unavailable = run('audit-backlog')
  assert.equal(unavailable.status, 1)
  assert.deepEqual(JSON.parse(unavailable.output), { status: 'unavailable', reason: 'runtime_registration_unavailable' })
})
