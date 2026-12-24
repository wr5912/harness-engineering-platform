import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import { pruneManagerTasks } from '../../../packages/host/hep-context/contracts/manager-task-retention.ts'
import { managerTaskActivityFile, withManagerTaskLock } from '../../../packages/host/hep-context/contracts/manager-task-files.ts'

const hep = fileURLToPath(new URL('../hep.mts', import.meta.url))

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hep-task-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manager = join(root, 'manager-workspace')
  const data = join(manager, 'harness-engineering-platform-data')
  mkdirSync(data, { recursive: true })
  for (const repository of [root, data, join(manager, 'business-agents'), join(root, 'harness-engineering-platform'), join(root, 'platform-manager-dsh-home')]) {
    mkdirSync(repository, { recursive: true })
    execFileSync('git', ['-C', repository, '-c', 'init.templateDir=', 'init', '-q'])
  }
  writeFileSync(join(manager, '.manager-workspace'), '管理工作区\n')
  function call(args: string[], dataRoot = data, entry = hep) {
    const env = { ...process.env, HEP_NODE: process.execPath, HEP_ROOT: '', HARNESS_PROGRAM_ROOT: '',
      HARNESS_MANAGER_WORKSPACE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '' }
    const child = spawnSync(process.execPath, [entry, 'data', 'task-files', ...args, '--data-root', dataRoot, '--json'], { encoding: 'utf8', env })
    assert.ok(child.stdout, child.stderr || child.error?.message)
    return { code: child.status, receipt: JSON.parse(child.stdout) }
  }
  return { root, manager, data, call }
}

test('冻结程序装入工作区锁及 H01 文件合同后能通过实际 CLI 分配任务目录', t => {
  const { root, data, manager, call } = workspace(t)
  const program = join(root, 'frozen program')
  for (const file of ['apps/cli/hep.mts', 'apps/cli/retired-instance.mts', 'apps/cli/task-files.mts',
    'packages/tooling/hep-deploy/workspace-layout-lock.mts',
    'packages/host/hep-context/contracts/business-plugin-source.ts', 'packages/host/hep-context/contracts/installed-workspace-identity.ts',
    'packages/host/hep-context/contracts/migration-file.ts', 'packages/host/hep-context/contracts/temporary-gc.ts',
    'packages/host/hep-context/contracts/temporary-gc-tree.ts',
    'packages/host/hep-context/contracts/manager-task-files.ts', 'packages/host/hep-context/contracts/paths.ts',
    'packages/host/hep-context/contracts/applied-platform.ts', 'packages/host/hep-context/contracts/workspace.ts',
    'packages/host/hep-context/contracts/directory-layout.ts', 'packages/host/hep-context/resources/directory-layout.json',
    'packages/host/hep-context/contracts/directory-layout-error.ts',
    'packages/host/hep-context/resources/plugin-catalog.json', 'packages/host/hep-context/contracts/config-lock.ts', 'packages/host/hep-context/contracts/strict-json.ts',
    'packages/host/hep-context/package.json']) {
    const target = join(program, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL('../../../' + file, import.meta.url), target)
  }
  const result = call(['open'], data, join(program, 'apps/cli/hep.mts'))
  assert.equal(result.code, 0, JSON.stringify(result.receipt))
  assert.equal(result.receipt.task_root, join(manager, '.tmp', result.receipt.task_id))
  assert.equal(result.receipt.tmp, join(manager, '.tmp', result.receipt.task_id, 'tmp'))
  assert.equal(existsSync(join(program, 'packages/tooling/hep-deploy/platform-support')), false)
  assert.equal(existsSync(join(program, 'packages/host/hep-assets')), false)
})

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
  assert.deepEqual(inspection.deliverables, [{ path: 'out/report.md', type: 'file', bytes: 6, sha256: createHash('sha256').update('报告').digest('hex') }])
  const completed = call(['close', '--task-id', id]).receipt
  assert.deepEqual(completed.cleanup_candidates, ['tmp/draft.md'])
  assert.deepEqual(completed.deliverables, inspection.deliverables)
  assert.equal(call(['close', '--task-id', id]).receipt.expires_at, completed.expires_at)
  assert.equal(completed.files.some((item: { path: string }) => item.path === managerTaskActivityFile), false)
  assert.equal(call(['inspect', '--task-id', id]).receipt.state, 'completed')
  const paused = call(['close', '--task-id', id, '--state', 'paused', '--retain-reason', '待续']).receipt
  assert.deepEqual(paused.cleanup_candidates, [])
  assert.equal(paused.retain_reason, '待续')
  assert.equal(readFileSync(join(tmp, 'draft.md'), 'utf8'), '草稿')
  rmSync(join(tmp, 'draft.md'))
  assert.equal(readFileSync(join(out, 'report.md'), 'utf8'), '报告')
  assert.deepEqual(call(['inspect', '--task-id', id]).receipt.deliverables, inspection.deliverables)
  assert.equal(call(['open', '--task-id', id]).receipt.tmp, tmp)
  assert.ok(existsSync(tmp))
})

test('盘点不建立目录，路径错误、旧布局和链接不会将输出移到其他目录', t => {
  const { root, data, manager, call } = workspace(t)
  const id = '88f695e0-3623-49a7-aeff-c6c4d7afd487'
  assert.equal(call(['inspect', '--task-id', id]).code, 1)
  assert.equal(existsSync(join(data, '.hep/state')), false)
  assert.equal(call(['open', '--task-id', '../outside']).code, 1)
  const legacy = join(root, 'legacy')
  mkdirSync(legacy)
  assert.equal(call(['open'], legacy).code, 1)
  assert.equal(existsSync(join(legacy, '.hep/state')), false)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(manager, '.tmp'))
  assert.equal(call(['open', '--task-id', id]).code, 1)
  assert.equal(existsSync(join(outside, id)), false)
})

test('保留期限由活动状态和文件时间确定，预览及未核实运行状态均保持文件', async t => {
  const { data, call } = workspace(t)
  const day = 86_400_000, now = Date.now()
  const completed = call(['open']).receipt
  const active = call(['open']).receipt
  const expired = call(['open']).receipt
  for (const [task, state, days] of [[completed, 'completed', 8], [active, 'paused', 32], [expired, 'completed', 9]]) {
    writeFileSync(join(task.task_root, managerTaskActivityFile),
      JSON.stringify({ schema_version: 1, state, last_used_at: now - Number(days) * day }))
    const lastUsed = new Date(now - Number(days) * day)
    for (const path of [task.tmp, task.out, join(task.task_root, managerTaskActivityFile), task.task_root]) utimesSync(path, lastUsed, lastUsed)
  }
  const pending = join(active.out, '续作报告.md')
  writeFileSync(pending, '新文件的写入时间用于留存')
  const legacyId = '88f695e0-3623-49a7-aeff-c6c4d7afd487'
  const legacy = join(dirname(completed.task_root), legacyId)
  for (const path of [join(legacy, 'tmp'), join(legacy, 'out')]) mkdirSync(path, { recursive: true })
  const legacyDate = new Date(now - 31 * day)
  for (const path of [legacy, join(legacy, 'tmp'), join(legacy, 'out')]) utimesSync(path, legacyDate, legacyDate)
  const report = call(['prune']).receipt
  assert.equal(report.applied, false)
  assert.deepEqual(new Set(report.candidates.map((item: { task_id: string }) => item.task_id)), new Set([completed.task_id, expired.task_id, legacyId]))
  assert.equal(call(['prune', '--apply']).receipt.skipped[0].reason, 'activity_unverified')
  assert.ok(existsSync(completed.task_root))

  const busy = await pruneManagerTasks({ dataRoot: data, apply: true, now, checkIdle: async () => false })
  assert.equal(busy.skipped[0].reason, 'platform_busy')
  const result = await pruneManagerTasks({ dataRoot: data, apply: true, now, checkIdle: async () => process.pid })
  assert.deepEqual(new Set(result.deleted.map(item => item.task_id)), new Set([completed.task_id, expired.task_id, legacyId]))
  assert.equal(existsSync(completed.task_root), false)
  assert.equal(readFileSync(pending, 'utf8'), '新文件的写入时间用于留存')
})

test('任务目录符号链接、目录锁与仍打开文件的进程阻止清理', async t => {
  const { data, call } = workspace(t)
  const item = call(['open']).receipt, now = Date.now()
  const work = join(item.tmp, 'occupied')
  const tasks = dirname(item.task_root)
  writeFileSync(join(item.task_root, managerTaskActivityFile),
    JSON.stringify({ schema_version: 1, state: 'completed', last_used_at: now - 8 * 86_400_000 }))
  writeFileSync(work, '仍由另一进程读取')
  const lastUsed = new Date(now - 8 * 86_400_000)
  for (const path of [work, item.tmp, item.out, join(item.task_root, managerTaskActivityFile), item.task_root]) utimesSync(path, lastUsed, lastUsed)
  const blocked = await withManagerTaskLock(tasks, false, () => assert.fail('夹具未获得目录锁'),
    () => pruneManagerTasks({ dataRoot: data, apply: false, now, checkIdle: async () => process.pid }))
  assert.equal(blocked.skipped[0].reason, 'workspace_busy')
  const linkedId = '88f695e0-3623-49a7-aeff-c6c4d7afd487'
  symlinkSync(item.task_root, join(tasks, linkedId))
  const started = spawn(process.execPath, ['-e', "require('node:fs').openSync(process.argv[1], 'r'); process.stdout.write('ready'); setInterval(() => {}, 1000)", work],
    { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => started.kill())
  await once(started.stdout, 'data')
  const result = await pruneManagerTasks({ dataRoot: data, apply: true, now, checkIdle: async () => process.pid })
  assert.ok(result.skipped.some(row => row.task_id === item.task_id && row.reason === 'in_use'))
  assert.ok(result.skipped.some(row => row.task_id === linkedId && row.reason === 'invalid_or_unreadable'))
  assert.equal(result.deleted.length, 0)
  const stopped = once(started, 'exit')
  started.kill()
  await stopped
  const ended = await pruneManagerTasks({ dataRoot: data, apply: true, now, checkIdle: async () => process.pid })
  assert.equal(ended.deleted[0].task_id, item.task_id)
})

test('任务目录与回收中断目录的未登记内容都会保留', async t => {
  const { data, call } = workspace(t)
  const item = call(['open']).receipt, now = Date.now()
  const tasks = dirname(item.task_root)
  const invalidFile = join(item.task_root, '未登记.md')
  writeFileSync(invalidFile, '保留原文')
  const old = new Date(now - 31 * 86_400_000)
  for (const path of [invalidFile, item.tmp, item.out, item.task_root]) utimesSync(path, old, old)
  assert.equal(call(['inspect', '--task-id', item.task_id]).code, 1)
  const pendingId = '88f695e0-3623-49a7-aeff-c6c4d7afd487'
  const invalidPending = join(tasks, '.prune-' + pendingId, 'extra')
  mkdirSync(invalidPending, { recursive: true })
  const retryId = '0cb60425-8b6a-4a2f-befb-f1b6c4eda228'
  const retry = join(tasks, '.prune-' + retryId)
  mkdirSync(retry)
  const result = await pruneManagerTasks({ dataRoot: data, apply: true, now, checkIdle: async () => process.pid })
  const invalid = result.skipped.filter(row => row.reason === 'invalid_or_unreadable')
  assert.deepEqual(new Set(invalid.map(row => row.task_id)), new Set([item.task_id, pendingId]))
  assert.deepEqual(result.deleted.map(row => row.task_id), [retryId])
  assert.equal(readFileSync(invalidFile, 'utf8'), '保留原文')
  assert.equal(existsSync(invalidPending), true)
  assert.equal(existsSync(retry), false)
})

test('隔离命名空间中的任务子目录和根目录挂载阻止清理', t => {
  const scope = ['--user', '--map-root-user', '--mount', '--propagation', 'private']
  if (spawnSync('unshare', [...scope, 'true']).status !== 0) {
    t.skip('当前测试环境不支持隔离挂载命名空间')
    return
  }
  const { root, data, manager, call } = workspace(t)
  const item = call(['open']).receipt, now = Date.now()
  writeFileSync(join(item.task_root, managerTaskActivityFile),
    JSON.stringify({ schema_version: 1, state: 'completed', last_used_at: now - 8 * 86_400_000 }))
  const mounted = join(root, 'mount-source')
  mkdirSync(mounted)
  const evidence = join(mounted, 'fixture')
  writeFileSync(evidence, '挂载源始终保留')
  const retention = new URL('../../../packages/host/hep-context/contracts/manager-task-retention.ts', import.meta.url)
  const source = `import { execFileSync } from 'node:child_process'
    import { pruneManagerTasks } from ${JSON.stringify(retention.href)}
    const [dataRoot, source, tmp, tasks] = process.argv.slice(1)
    const reports = []
    for (const target of [tmp, tasks]) {
      execFileSync('mount', ['--bind', source, target])
      try { reports.push(await pruneManagerTasks({ dataRoot, apply: true, checkIdle: async () => process.pid })) }
      finally { execFileSync('umount', [target]) }
    }
    console.log(JSON.stringify(reports))`
  const child = spawnSync('unshare', [...scope, process.execPath, '--input-type=module', '--eval', source,
    data, mounted, item.tmp, dirname(item.task_root)], { encoding: 'utf8', timeout: 15000 })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
  const [inner, outer] = JSON.parse(child.stdout)
  assert.deepEqual(inner.skipped, [{ task_id: item.task_id, reason: 'mount' }])
  assert.deepEqual(outer.skipped, [{ reason: 'root_mount' }])
  assert.ok(existsSync(item.task_root))
  assert.equal(readFileSync(evidence, 'utf8'), '挂载源始终保留')
})
