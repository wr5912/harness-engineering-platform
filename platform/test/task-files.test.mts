import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'

const hep = fileURLToPath(new URL('../hep.mts', import.meta.url))

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hep-task-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manager = join(root, 'manager-workspace')
  const data = join(manager, 'harness-engineering-platform-data')
  mkdirSync(data, { recursive: true })
  mkdirSync(join(manager, 'business-agents'))
  writeFileSync(join(manager, '.manager-workspace'), '管理工作区\n')
  function call(args: string[], dataRoot = data) {
    const env = { ...process.env, HEP_NODE: process.execPath, HARNESS_MANAGER_WORKSPACE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '' }
    const child = spawnSync(process.execPath, [hep, 'data', 'task-files', ...args, '--data-root', dataRoot, '--json'], { encoding: 'utf8', env })
    return { code: child.status, receipt: JSON.parse(child.stdout) }
  }
  return { root, manager, data, call }
}

test('任务文件 CLI 分配独立目录，续作回读原文件，交付通过摘要核对', t => {
  const { manager, call } = workspace(t)
  const first = call(['open'])
  assert.equal(first.code, 0)
  const { task_id: id, task_root: root, tmp, out } = first.receipt
  assert.equal(root, join(manager, '.local/tasks', id))
  assert.notEqual(call(['open']).receipt.task_id, id)
  writeFileSync(join(tmp, 'draft.md'), '草稿')
  writeFileSync(join(out, 'report.md'), '报告')
  assert.deepEqual(call(['open', '--task-id', id]).receipt, first.receipt)
  const inspection = call(['inspect', '--task-id', id]).receipt
  assert.deepEqual(inspection.deliverables, [{ path: 'out/report.md', type: 'file', bytes: 6, sha256: createHash('sha256').update('报告').digest('hex') }])
  const completed = call(['close', '--task-id', id]).receipt
  assert.deepEqual(completed.cleanup_candidates, ['tmp/draft.md'])
  assert.deepEqual(completed.deliverables, inspection.deliverables)
  const paused = call(['close', '--task-id', id, '--state', 'paused', '--retain-reason', '待续']).receipt
  assert.deepEqual(paused.cleanup_candidates, [])
  assert.equal(paused.retain_reason, '待续')
  assert.equal(readFileSync(join(tmp, 'draft.md'), 'utf8'), '草稿')
  assert.equal(readFileSync(join(out, 'report.md'), 'utf8'), '报告')
})

test('盘点不建立目录，路径错误、旧布局和链接不会将输出移到其他目录', t => {
  const { root, manager, call } = workspace(t)
  const id = '88f695e0-3623-49a7-aeff-c6c4d7afd487'
  assert.equal(call(['inspect', '--task-id', id]).code, 1)
  assert.equal(existsSync(join(manager, '.local')), false)
  assert.equal(call(['open', '--task-id', '../outside']).code, 1)
  const legacy = join(root, 'legacy')
  mkdirSync(legacy)
  assert.equal(call(['open'], legacy).code, 1)
  assert.equal(existsSync(join(legacy, '.local')), false)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(manager, '.local'))
  assert.equal(call(['open', '--task-id', id]).code, 1)
  assert.equal(existsSync(join(outside, 'tasks')), false)
})
