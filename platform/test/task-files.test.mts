import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import * as tasks from '../task-files.mts'
import { tryConfigLock } from '../env/file-lock.mts'
import { workspaceLocalPath } from '../paths.mts'
import { processBirth } from '../plugin/src/platform-entry.ts'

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
  assert.equal(root, join(manager, '.tmp', id))
  assert.notEqual(call(['open']).receipt.task_id, id)
  writeFileSync(join(tmp, 'draft.md'), '草稿')
  writeFileSync(join(out, 'report.md'), '报告')
  assert.deepEqual(call(['open', '--task-id', id]).receipt, first.receipt)
  const inspection = call(['inspect', '--task-id', id]).receipt
  assert.ok(inspection.files.every(file => !file.path.startsWith('.')))
  assert.deepEqual(inspection.deliverables, [{ path: 'out/report.md', type: 'file', bytes: 6, sha256: createHash('sha256').update('报告').digest('hex') }])
  const completed = call(['close', '--task-id', id]).receipt
  assert.equal(call(['close', '--task-id', id]).receipt.expires_at, completed.expires_at)
  assert.deepEqual(completed.cleanup_candidates, ['tmp/draft.md'])
  assert.deepEqual(completed.deliverables, inspection.deliverables)
  const paused = call(['close', '--task-id', id, '--state', 'paused', '--retain-reason', '待续']).receipt
  assert.deepEqual(paused.cleanup_candidates, [])
  assert.equal(paused.retain_reason, '待续')
  assert.equal(call(['inspect', '--task-id', id]).receipt.retain_reason, '待续')
  assert.equal(readFileSync(join(tmp, 'draft.md'), 'utf8'), '草稿')
  assert.equal(readFileSync(join(out, 'report.md'), 'utf8'), '报告')
})

test('盘点不建立目录，路径错误、旧布局和链接不会将输出移到其他目录', t => {
  const { root, manager, call } = workspace(t)
  const id = '88f695e0-3623-49a7-aeff-c6c4d7afd487'
  assert.equal(call(['inspect', '--task-id', id]).code, 1)
  assert.equal(existsSync(join(manager, '.tmp')), false)
  assert.equal(call(['open', '--task-id', '../outside']).code, 1)
  const legacy = join(root, 'legacy')
  mkdirSync(legacy)
  assert.equal(call(['open'], legacy).code, 1)
  assert.equal(existsSync(join(legacy, '.local')), false)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(manager, '.tmp'))
  assert.equal(call(['open', '--task-id', id]).code, 1)
  assert.equal(call(['prune', '--apply']).code, 1)
  assert.equal(existsSync(join(outside, id)), false)
})

test('预览、到期边界、续作、活动检查和清空后的重建', async t => {
  const { manager, data, call } = workspace(t)
  const day = 86_400_000
  const completed = tasks.taskFiles('open', { dataRoot: data })
  const paused = tasks.taskFiles('open', { dataRoot: data })
  writeFileSync(join(completed.out, 'report.md'), '报告')
  symlinkSync(join(manager, '.manager-workspace'), join(completed.tmp, 'link'))
  const closed = call(['close', '--task-id', completed.task_id, '--retain-reason', '仍可重建']).receipt
  const pause = call(['close', '--task-id', paused.task_id, '--state', 'paused']).receipt
  const now = Date.parse(closed.expires_at)
  const idle = async () => process.pid
  const prune = (at: number, apply = false, checkIdle: () => Promise<number | false> = idle) => tasks.pruneManagerTasks({ dataRoot: data, apply, now: at, checkIdle })
  assert.equal(call(['prune']).receipt.candidates.length, 0)
  assert.deepEqual((await prune(now - 1)).candidates, [])
  assert.deepEqual((await prune(now)).candidates.map(item => item.task_id), [completed.task_id])
  assert.equal((await prune(now, true, async () => false)).skipped[0].reason, 'platform_busy')
  assert.equal((await prune(now, true, async () => { throw new Error('unavailable') })).skipped[0].reason, 'activity_unverified')
  assert.equal(existsSync(join(completed.out, 'report.md')), true)
  const locked = openSync(join(manager, '.tmp'), constants.O_RDONLY)
  try {
    assert.equal(tryConfigLock(locked), true)
    assert.equal((await prune(now, true)).skipped[0].reason, 'workspace_busy')
    assert.equal(call(['open', '--task-id', completed.task_id]).code, 1)
  } finally { closeSync(locked) }
  const active = openSync(join(completed.out, 'report.md'), constants.O_RDONLY)
  try { assert.equal((await prune(now, true)).skipped[0].reason, 'in_use') }
  finally { closeSync(active) }
  assert.equal((await prune(now, true)).deleted[0].task_id, completed.task_id)
  assert.equal(existsSync(completed.task_root), false)
  assert.equal(existsSync(join(manager, '.manager-workspace')), true)
  assert.ok(Date.parse(pause.expires_at) - now >= 23 * day)
  assert.equal((await prune(Date.parse(pause.expires_at) - 1)).candidates.length, 0)
  assert.equal((await prune(Date.parse(pause.expires_at))).candidates[0].task_id, paused.task_id)
  const reopened = call(['open', '--task-id', paused.task_id]).receipt
  assert.equal(reopened.task_root, paused.task_root)
  assert.equal((await prune(now)).candidates.length, 0)
  const modified = join(paused.tmp, 'continued.txt')
  const later = Date.parse(pause.expires_at)
  writeFileSync(modified, '续作')
  utimesSync(modified, later / 1000, later / 1000)
  assert.equal((await prune(later + 30 * day - 1)).candidates.length, 0)
  assert.equal((await prune(later + 30 * day)).candidates[0].task_id, paused.task_id)
  const changed = await prune(later + 30 * day, true, async () => {
    rmSync(modified)
    const newer = new Date(later + day)
    utimesSync(paused.tmp, newer, newer)
    return process.pid
  })
  assert.equal(changed.skipped[0].reason, 'changed')
  assert.equal(existsSync(paused.task_root), true)
  const pending = join(manager, '.tmp', '.prune-' + paused.task_id)
  renameSync(paused.task_root, pending)
  assert.equal((await prune(now, true)).deleted[0].reason, 'retry')
  rmSync(join(manager, '.tmp'), { recursive: true })
  assert.deepEqual((await prune(now, true)).deleted, [])
  assert.equal(existsSync(join(manager, '.tmp')), false)
  assert.equal(call(['open']).code, 0)
})

test('管理任务与定期清理共用目录检查，保留目录中未登记的数据', async t => {
  const { data, call } = workspace(t)
  const task = call(['open']).receipt
  const completed = call(['close', '--task-id', task.task_id]).receipt
  const unexpected = join(task.task_root, 'unregistered')
  mkdirSync(unexpected)
  writeFileSync(join(unexpected, 'keep.txt'), '保留现场')
  assert.equal(call(['open', '--task-id', task.task_id]).code, 1)
  assert.equal(call(['inspect', '--task-id', task.task_id]).code, 1)
  const report = await tasks.pruneManagerTasks({
    dataRoot: data, now: Date.parse(completed.expires_at), apply: true, checkIdle: async () => process.pid,
  })
  assert.deepEqual(report.candidates, [])
  assert.deepEqual(report.skipped, [{ task_id: task.task_id, reason: 'invalid_or_unreadable' }])
  assert.equal(readFileSync(join(unexpected, 'keep.txt'), 'utf8'), '保留现场')
})

test('公开清理命令验证受管进程、在线工作区与活动会话后才删除', async t => {
  const { manager, data, call } = workspace(t)
  const opened = call(['open']).receipt
  const target = join(opened.out, 'report.md')
  writeFileSync(target, '交付')
  const closed = call(['close', '--task-id', opened.task_id]).receipt
  writeFileSync(join(closed.task_root, '.task.json'), JSON.stringify({ schema_version: 1, state: 'completed', last_used_at: 1 }))
  assert.equal(call(['prune', '--apply']).receipt.skipped[0].reason, 'activity_unverified')
  assert.equal(existsSync(target), true)

  const identity = 'workspace-task-cleanup-fixture'
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: identity }))
  const local = workspaceLocalPath(data)
  for (const name of ['platform-service', 'credentials']) mkdirSync(join(local, name), { recursive: true })
  const credentials = join(local, 'credentials/admin.json')
  writeFileSync(credentials, JSON.stringify({ username: 'fixture', password: 'fixture' }))
  let running = true
  const server = createServer((request, response) => {
    const cookie = 'dsh-auth-' + createHash('sha256').update(request.headers.host!).digest('base64url') + '=fixture'
    if (request.url === '/login') { response.writeHead(303, { 'set-cookie': cookie }); response.end(); return }
    if (request.headers.cookie !== cookie) { response.writeHead(401); response.end(); return }
    const values: Record<string, unknown> = {
      '/harness-platform/inventory': { root: data, workspace: { root: data, id: identity } },
      '/harness-platform/agents/eval/list': { runs: [] },
      '/harness-platform/agents/sdk/list': [],
      '/api/session/list': { items: [{ sessionId: 'test-session', running }] },
    }
    response.end(JSON.stringify({ result: { ok: true, value: values[request.url!] } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const { address: host, port } = server.address() as import('node:net').AddressInfo
  const programRoot = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '')
  writeFileSync(join(local, 'platform-service/state.json'), JSON.stringify({
    programRoot, dataRoot: data, pid: process.pid, birth: processBirth(process.pid), host, port, url: `http://${host}:${port}/`,
  }))
  const apply = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [hep, 'data', 'task-files', 'prune', '--data-root', data, '--apply', '--json'],
    { env: { ...process.env, HEP_NODE: process.execPath, HARNESS_MANAGER_WORKSPACE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '' } })).stdout)
  assert.equal((await apply()).skipped[0].reason, 'platform_busy')
  assert.equal(existsSync(target), true)
  running = false
  assert.equal((await apply()).deleted[0].task_id, opened.task_id)
  assert.equal(existsSync(target), false)
  assert.equal(existsSync(join(manager, '.manager-workspace')), true)
  assert.equal(existsSync(credentials), true)
})
