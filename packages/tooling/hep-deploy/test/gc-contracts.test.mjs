import assert from 'node:assert/strict'
import childProcess, { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs, { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { withGcAudit } from '@harness-engineering-platform/hep-deploy/gc-audit'
import { mentions, postgresRunReferences, releaseLocks, runReferences, runtimeSelections } from '@harness-engineering-platform/hep-deploy/gc-references'
import { postgresRunReferences as persistedRunReferences } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-references'
import { createGitWorkspaceFixture } from '../../../../tests/support/testkit.mts'
import { contract, ensureDirectory, initInstanceWorkspace, workspaceDirectoryLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { allocateCommandTemporaryDirectory, allocateTaskTemporaryDirectory, cleanTmp, inspectStorageReferences,
  inspectTemporaryRegistration, platformPackageDirectory, relocateGcDirectoryRecords, releaseCommandScratchReference,
  trackGcDirectory } from '../../../host/hep-context/contracts/temporary-gc.ts'
import { allocatePlatformPackageScratch } from '../dsh/scratch.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-gc-contracts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return createGitWorkspaceFixture(root)
}

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  return path
}

function receiptRows(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row))
}

function gcRecordPath(root, key) {
  return join(root, workspaceDirectoryLayout(root).gc.receiptDirectories.workspace,
    'record-' + createHash('sha256').update(key).digest('hex') + '.json')
}

test('临时回收不锁住其他暂存分配，删除前重验后加的保留引用', t => {
  const { controlRoot: root } = fixture(t)
  const removable = allocateCommandTemporaryDirectory(root, root, process.pid)
  const retained = allocateCommandTemporaryDirectory(root, root, process.pid)
  for (const path of [removable, retained]) trackGcDirectory(root, relative(root, path), { state: 'terminal', references: [] })
  const now = Date.now() + 30 * 86_400_000
  let created, scans = 0
  const result = cleanTmp(root, { apply: true, now, inspectOccupancy: () => {
    if (++scans === 1) {
      assert.equal(cleanTmp(root, { apply: true, now }).skipped, 'running')
      created = allocateCommandTemporaryDirectory(root, root, process.pid)
    }
    if (scans === 2) trackGcDirectory(root, relative(root, retained), { state: 'active', references: ['retained'] })
    return () => false
  } })
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.removed, [relative(root, removable)])
  assert.ok(existsSync(created) && existsSync(retained))
  assert.ok(result.skipped.includes(relative(root, retained)))
})

test('GC 重试临时不可读的进程句柄，持续无法核实时停止', t => {
  const { controlRoot: root } = fixture(t)
  const list = fs.readdirSync
  const descriptorPath = `/proc/${process.pid}/fd`
  let attempts = 0, persistent = false
  const mock = t.mock.method(fs, 'readdirSync', (path, ...args) => {
    if (path === descriptorPath && (++attempts === 1 || persistent)) {
      throw Object.assign(Error('无法读进程句柄'), { code: 'EACCES' })
    }
    return list(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    const inspect = () => inspectStorageReferences(root, 'workspace', { docker: () => '' })
    assert.doesNotThrow(inspect)
    assert.equal(attempts, 2)
    persistent = true
    assert.throws(inspect, { code: 'EACCES' })
    assert.equal(attempts, 5)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

function relocatedTask(t) {
  const { controlRoot: root, dataRoot } = fixture(t)
  const { projectWorkspace } = initInstanceWorkspace(root, 'zz-test-gc-split')
  const parent = relative(root, join(projectWorkspace, '.tmp'))
  const from = contract.repositories.data, to = contract.splitWorkspace.data
  const task = relative(root, allocateTaskTemporaryDirectory(root, parent).path)
  const moved = key => to + key.slice(from.length)
  const receipt = key => gcRecordPath(root, key)
  const record = key => JSON.parse(readFileSync(receipt(key), 'utf8'))
  const switchLayout = (reverse = false) => {
    const target = join(root, to)
    renameSync(reverse ? target : dataRoot, reverse ? dataRoot : target)
    write(join(root, '.hep/sources.json'), { directory_layout_version: reverse ? contract.schemaVersion : contract.splitWorkspace.version })
  }
  return { root, dataRoot, parent, from, to, task, moved, receipt, record, switchLayout }
}

test('GC 暂存随数据根双向切换，原状态、时间、引用和进程租约不变，控制仓登记不动', t => {
  const { root, dataRoot, parent, from, to, task, moved, receipt, record, switchLayout } = relocatedTask(t)
  const command = relative(root, allocateCommandTemporaryDirectory(root, dataRoot, process.pid, ['held']))
  const unrelated = relative(root, allocateCommandTemporaryDirectory(root, root, process.pid))
  const finished = relative(root, allocateTaskTemporaryDirectory(root, parent).path)
  trackGcDirectory(root, finished, { state: 'terminal', references: ['retained'] })
  const snapshot = [task, command, finished].map(record)
  const control = record(unrelated)
  const unknown = join(parent, randomUUID())
  mkdirSync(join(root, unknown))
  assert.throws(() => relocateGcDirectoryRecords(root, from, to), /切换方向/)
  switchLayout()
  assert.throws(() => relocateGcDirectoryRecords(root, 'manager-workspace', to), /切换方向/)
  relocateGcDirectoryRecords(root, from, to)
  for (const old of snapshot) {
    assert.equal(existsSync(receipt(old.path)), false)
    assert.deepEqual(record(moved(old.path)), { ...old, path: moved(old.path) })
  }
  assert.equal(inspectTemporaryRegistration(root, moved(command)).command.running, true)
  assert.equal(inspectTemporaryRegistration(root, moved(unknown)), undefined)
  assert.deepEqual(record(unrelated), control)
  switchLayout(true)
  relocateGcDirectoryRecords(root, to, from)
  for (const old of snapshot) assert.deepEqual(record(old.path), old)
  trackGcDirectory(root, task, { state: 'terminal', references: [], requireTracked: true })
  assert.equal(inspectTemporaryRegistration(root, task).state, 'terminal')
})

test('GC 重键拒绝身份变化与冲突记录，保留缺失目录的旧登记，重试同值双键只回收旧键', t => {
  const { root, from, to, task, moved, receipt, record, switchLayout } = relocatedTask(t)
  const old = record(task), next = { ...old, path: moved(task) }
  const file = join(root, next.path), saved = file + '.saved'
  const migrate = () => relocateGcDirectoryRecords(root, from, to)
  switchLayout()
  renameSync(file, saved)
  migrate()
  assert.deepEqual(record(task), old)
  mkdirSync(file)
  assert.throws(migrate, /身份已变化/)
  assert.equal(existsSync(receipt(next.path)), false)
  rmSync(file, { recursive: true })
  renameSync(saved, file)
  const conflict = { ...next, references: ['other'] }
  writeFileSync(receipt(next.path), JSON.stringify(conflict), { mode: 0o600 })
  assert.throws(migrate, /归属记录冲突/)
  assert.deepEqual(record(task), old)
  assert.deepEqual(record(next.path), conflict)
  write(receipt(next.path), next)
  migrate()
  migrate()
  assert.equal(existsSync(receipt(task)), false)
  assert.deepEqual(record(next.path), next)
  trackGcDirectory(root, next.path, { state: 'terminal', references: [], requireTracked: true })
  assert.equal(inspectTemporaryRegistration(root, next.path).state, 'terminal')
})

test('定期 GC 回收中断打包的共享目录条目，并保留原始资源和普通暂存', async t => {
  const { controlRoot: root, programRoot } = fixture(t)
  const source = write(join(programRoot, '.hep/state/deploy-platform-assets/amd64/runtime.bin'), 'runtime')
  const scratchEntry = new URL('../dsh/scratch.mts', import.meta.url).href
  const producer = spawn(process.execPath, ['--input-type=module', '-e', String.raw`
    import { allocatePlatformPackageScratch } from ${JSON.stringify(scratchEntry)}
    import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const [program, resource, directory] = process.argv.slice(1)
    const { path: scratch } = allocatePlatformPackageScratch(program)
    const bundle = join(scratch, directory)
    const nested = join(bundle, 'nested')
    mkdirSync(nested, { recursive: true })
    mkdirSync(join(bundle, '.git'))
    writeFileSync(join(bundle, '.git/HEAD'), 'ref: refs/heads/main\n')
    linkSync(resource, join(bundle, 'runtime-a'))
    linkSync(resource, join(nested, 'runtime-b'))
    symlinkSync(resource, join(nested, 'link'))
    console.log(scratch)
    setInterval(() => {}, 1000)
  `, programRoot, source, platformPackageDirectory], { stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(producer, 'close')
  t.after(async () => {
    producer.kill('SIGKILL')
    await closed
  })
  const [line] = await once(producer.stdout, 'data', { signal: AbortSignal.timeout(5000) })
  const scratch = line.toString().trim(), key = relative(root, scratch)
  const inspectOccupancy = () => () => false
  assert.equal(inspectTemporaryRegistration(root, key).contents, 'platform-package')
  assert.equal(cleanTmp(root, { inspectOccupancy }).skipReasons[key], 'active')
  producer.kill('SIGTERM')
  assert.deepEqual(await closed, [null, 'SIGTERM'])

  const ordinary = allocateCommandTemporaryDirectory(root, programRoot, process.pid)
  const ordinaryKey = relative(root, ordinary)
  linkSync(source, join(ordinary, 'runtime'))
  trackGcDirectory(root, ordinaryKey, { state: 'terminal', references: [] })
  const original = statSync(source)
  const now = Date.now() + 31 * 86_400_000
  assert.equal(cleanTmp(root, { apply: true, now, inspectOccupancy }).skipReasons[key], 'command_finished')
  const later = now + 31 * 86_400_000
  const occupied = () => path => path === scratch
  assert.equal(cleanTmp(root, { now: later, inspectOccupancy: occupied }).skipReasons[key], 'mounted_or_in_use')
  const preview = cleanTmp(root, { now: later, inspectOccupancy })
  const bundle = join(scratch, platformPackageDirectory)
  const bytes = lstatSync(join(bundle, 'nested/link')).size + statSync(join(bundle, '.git/HEAD')).size
  assert.equal(preview.candidates.find(candidate => candidate.path === key)?.bytes, bytes)
  assert.equal(preview.skipReasons[ordinaryKey], 'unsafe_tree')
  const applied = cleanTmp(root, { apply: true, automatic: true, now: later, inspectOccupancy })
  assert.deepEqual(applied.failed, [])
  assert.deepEqual(applied.removed, [key])
  assert.equal(existsSync(scratch), false)
  assert.equal(existsSync(gcRecordPath(root, key)), false)
  assert.equal(readFileSync(source, 'utf8'), 'runtime')
  assert.equal(statSync(source).ino, original.ino)
  assert.equal(statSync(source).mode, original.mode)
  assert.equal(statSync(source).nlink, original.nlink - 2)
  assert.equal(readFileSync(join(ordinary, 'runtime'), 'utf8'), 'runtime')
})

test('正常打包按登记收尾，按要求保留暂存直到原生入口解除引用', t => {
  const { controlRoot: root, programRoot } = fixture(t)
  const execFileSync = childProcess.execFileSync
  const docker = t.mock.method(childProcess, 'execFileSync', (file, ...args) => {
    if (file !== 'docker') return execFileSync(file, ...args)
    assert.deepEqual(args[0], ['ps', '-aq'])
    return ''
  })
  syncBuiltinESMExports()
  t.after(() => { docker.mock.restore(); syncBuiltinESMExports() })
  const source = write(join(programRoot, '.hep/state/deploy-platform-assets/amd64/runtime.bin'), 'runtime')
  const sourceLink = join(dirname(source), 'runtime-link')
  symlinkSync(source, sourceLink)
  const sourceLinkInode = lstatSync(sourceLink).ino
  for (const keep of [false, true]) {
    const scratch = allocatePlatformPackageScratch(programRoot, keep)
    const bundle = join(scratch.path, platformPackageDirectory)
    mkdirSync(bundle)
    linkSync(source, join(bundle, 'runtime'))
    linkSync(sourceLink, join(bundle, 'runtime-link'))
    linkSync(sourceLink, join(bundle, 'runtime-link-copy'))
    assert.equal(lstatSync(join(bundle, 'runtime-link')).ino, sourceLinkInode)
    scratch.close()
    const key = relative(root, scratch.path)
    if (keep) {
      assert.equal(inspectTemporaryRegistration(root, key).state, 'terminal')
      assert.equal(readFileSync(join(bundle, 'runtime'), 'utf8'), 'runtime')
      releaseCommandScratchReference(root, key, 'pack:keep-staging')
    }
    assert.equal(existsSync(scratch.path), false)
    assert.equal(existsSync(gcRecordPath(root, key)), false)
    assert.equal(readFileSync(source, 'utf8'), 'runtime')
    assert.equal(statSync(source).nlink, 1)
    assert.equal(readlinkSync(sourceLink), source)
    assert.equal(lstatSync(sourceLink).ino, sourceLinkInode)
    assert.equal(lstatSync(sourceLink).nlink, 1)
  }
})

test('GC 短暂持锁时仍能登记托管实例的运行暂存', async t => {
  const { controlRoot } = fixture(t)
  const { projectWorkspace } = initInstanceWorkspace(controlRoot, 'zz-test-gc-contention')
  const temporaryParent = relative(controlRoot, join(projectWorkspace, '.tmp'))
  const gc = workspaceDirectoryLayout(controlRoot).gc
  const registry = ensureDirectory(controlRoot, gc.receiptDirectories.workspace)
  const holder = spawn('flock', ['--exclusive', registry, process.execPath, '-e',
    "process.stdout.write('locked'); process.stdin.once('data', () => setTimeout(() => process.exit(), 600))"],
  { stdio: ['pipe', 'pipe', 'inherit'] })
  const closed = once(holder, 'close')
  t.after(async () => {
    holder.stdin.destroy()
    await closed
  })
  const [notice] = await once(holder.stdout, 'data', { signal: AbortSignal.timeout(5000) })
  assert.equal(notice.toString(), 'locked')
  holder.stdin.end('release')

  const scratch = allocateTaskTemporaryDirectory(controlRoot, temporaryParent)
  const key = relative(controlRoot, scratch.path)
  assert.equal(inspectTemporaryRegistration(controlRoot, key)?.state, 'active')
  scratch.close()
  assert.equal(inspectTemporaryRegistration(controlRoot, key)?.state, 'terminal')
  assert.deepEqual(await closed, [0, null])
})

test('卷退出后重读完整挂载清单，保留现行卷的宿主绑定', t => {
  const { controlRoot } = fixture(t)
  const device = join(controlRoot, '.tmp/work/live-device')
  const source = join(controlRoot, '.tmp/work/live-source')
  mkdirSync(device, { recursive: true })
  mkdirSync(source, { recursive: true })
  let scans = 0
  const references = inspectStorageReferences(controlRoot, 'workspace', { docker(args) {
    if (args[0] === 'ps') return ++scans === 1 ? 'retired' : 'current'
    if (args[0] === 'inspect') return JSON.stringify([
      { Type: 'bind', Source: source }, { Type: 'volume', Name: scans === 1 ? 'retired-volume' : 'current-volume' },
    ])
    assert.equal(args[0], 'volume')
    if (scans === 1) throw Object.assign(new Error('卷已退出'), { stderr: 'Error response from daemon: get retired-volume: no such volume' })
    return JSON.stringify({ device, o: 'bind' })
  } })
  assert.equal(scans, 2)
  assert.equal(references.docker(source), true)
  assert.equal(references.fixedDocker(source), false)
  assert.equal(references.fixedDocker(device), true)
})

test('文件回执先登记清理候选，再记录实际结果和私有权限', async t => {
  const roots = fixture(t), scope = 'workspace-fixture:control-files', candidates = [{ path: 'fixture.json' }]
  const directory = join(roots.dataRoot, '.hep/state/gc-runs')
  const outcome = { mode: 'dry-run', removedBytes: 0, failed: [] }
  const result = await withGcAudit({ ...roots, scope, apply: false, candidates }, async () => {
    const names = readdirSync(directory)
    assert.equal(names.length, 1)
    const path = join(directory, names[0]), rows = receiptRows(path)
    assert.equal(rows.length, 1)
    assert.equal(names[0], rows[0].id + '.jsonl')
    assert.equal(Number.isNaN(Date.parse(rows[0].at)), false)
    assert.deepEqual({ scope: rows[0].scope, dry_run: rows[0].dry_run, candidates: rows[0].candidates }, { scope, dry_run: true, candidates })
    assert.equal(statSync(directory).mode & 0o777, 0o700)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    return outcome
  })
  const [start, finish] = receiptRows(result.audit.path)
  assert.deepEqual(result, { ...outcome, audit: { kind: 'file', id: start.id, path: join(directory, start.id + '.jsonl') } })
  assert.deepEqual(finish, outcome)
})

test('七仓文件回执写入分离后的数据根', async t => {
  const { root, to, dataRoot: oldDataRoot, switchLayout } = relocatedTask(t)
  switchLayout()
  const programRoot = join(root, contract.repositories.program), dataRoot = join(root, to)
  const result = await withGcAudit({ programRoot, dataRoot, scope: 'split:control-files', apply: false, candidates: [] },
    async () => ({ removedBytes: 0, failed: [] }))
  assert.equal(dirname(result.audit.path), join(dataRoot, '.hep/state/gc-runs'))
  assert.equal(existsSync(oldDataRoot), false)
})

test('回执追加失败标记，并在数据根的本地目录被链接时阻止清理', async t => {
  const roots = fixture(t), context = { ...roots, scope: 'workspace-fixture:control-files', apply: true, candidates: [] }
  const failure = new Error('合成回收失败')
  await assert.rejects(withGcAudit(context, async () => { throw failure }), error => error === failure)
  const directory = join(roots.dataRoot, '.hep/state/gc-runs')
  const [start, finish] = receiptRows(join(directory, readdirSync(directory)[0]))
  assert.equal(start.dry_run, false)
  assert.deepEqual(finish, { status: 'failed' })

  const state = join(roots.dataRoot, '.hep/state'), retained = join(roots.dataRoot, '.hep/retained-state')
  renameSync(state, retained)
  symlinkSync(retained, state, 'dir')
  await assert.rejects(withGcAudit(context, async () => assert.fail('回执登记失败时不能执行清理')), /登记目录须为实体目录/)
  assert.equal(readdirSync(join(retained, 'gc-runs')).length, 1)
})

test('Run 引用包含登记文本和链接目标，运行镜像保留当前与实例上一版', t => {
  const { dataRoot, controlRoot } = fixture(t)
  const external = write(join(controlRoot, '合成回执.json'), '链接文件正文')
  const run = join(dataRoot, 'evolution/runs/fixture')
  write(join(run, 'run.yaml'), 'image: fixture-run')
  write(join(run, 'ignored.json'), '普通运行文件')
  symlinkSync(external, join(run, 'link.json'))
  write(join(dataRoot, '.hep/state/evaluation-staging/fixture/inputs.lock.json'), 'fixture-staging')
  write(join(dataRoot, '.hep/state/mcp/runs/fixture/manifest.json'), 'fixture-mcp')
  assert.deepEqual(new Set(runReferences(dataRoot)), new Set(['image: fixture-run', external, 'fixture-staging', 'fixture-mcp']))
  assert.equal(mentions([encodeURI(external)], [external]), true)
  assert.equal(mentions(runReferences(dataRoot), ['链接文件正文', '普通运行文件', '']), false)

  write(join(dataRoot, '.hep/state/artifacts/runtime-images/registry.json'), { selected: { id: 'fixture-current', tag: 'current:tag' },
    previousByInstance: { request: { id: 'fixture-previous', tag: 'previous:tag' } } })
  assert.deepEqual(runtimeSelections(dataRoot), ['fixture-current', 'current:tag', 'fixture-previous', 'previous:tag'])
  assert.equal(postgresRunReferences, persistedRunReferences)
})

test('发行引用保留安装、Runtime 来源、当前与上次工作区锁及受保护批次', t => {
  const { programRoot, controlRoot } = fixture(t)
  const locals = ['安装镜像 ID', 'Runtime 来源摘要', '当前工作区锁', '上一版工作区锁']
  write(join(programRoot, '.hep/state/installation.json'), locals[0])
  write(join(programRoot, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), locals[1])
  write(join(controlRoot, '.hep-lab/workspace.lock.yaml'), locals[2])
  write(join(controlRoot, '.hep-lab/workspace.lock.previous.yaml'), locals[3])

  function release(id, day, fields = {}, environment = 'fixture') {
    const directory = join(controlRoot, '.hep-lab/releases', id)
    write(join(directory, 'config.snapshot.json'), { environment })
    write(join(directory, 'release.manifest.yaml'), { status: 'completed', finishedAt: `2026-01-${day}T00:00:00.000Z`, ...fields })
    write(join(directory, 'workspace.lock.yaml'), id + ' 的摘要')
    return directory
  }
  for (const day of ['28', '27', '26', '25']) release('fixture-' + day, day)
  release('fixture-manifest-pin', '12', { pinned: true })
  write(join(release('fixture-file-pin', '11'), '.pin'), '')
  release('fixture-building', '10', { status: 'building' })
  release('fixture-other-environment', '09', {}, 'other')
  const references = releaseLocks(programRoot, controlRoot)
  assert.deepEqual(references.slice(0, 4), locals)
  assert.deepEqual(references.filter(row => row.endsWith(' 的摘要')), ['fixture-28', 'fixture-27', 'fixture-26',
    'fixture-manifest-pin', 'fixture-file-pin', 'fixture-building', 'fixture-other-environment'].map(id => id + ' 的摘要'))
  assert.equal(mentions(references, ['fixture-25']), false)
})
