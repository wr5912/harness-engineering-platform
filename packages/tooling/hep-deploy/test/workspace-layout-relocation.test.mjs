import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { managementCwdCanWrite, managementSessionRoots } from '../../../host/hep-context/contracts/workspace.ts'
import { relocateSourceWorkspace } from '../workspace-layout-relocation.mts'
import { checkSourceWorkspaceDataRoot, lockSourceWorkspaceLayout, workspaceLayoutJournal } from '../workspace-layout-lock.mts'

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const read = file => readFileSync(file, 'utf8')
const load = file => JSON.parse(read(file))
function write(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text) + '\n')
}

function fixture(t, linked = false) {
  const temporary = mkdtempSync(join(tmpdir(), 'hep-workspace-relocate-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const root = join(temporary, 'workspace'), prefix = join(root, contract.repositories.program)
  const from = join(root, contract.repositories.data), to = join(root, contract.splitWorkspace.data)
  const ids = ['data', 'business-agents', 'harness-engineering-platform', 'platform-manager-dsh-home']
  const init = path => {
    mkdirSync(path, { recursive: true })
    git(path, 'init', '-b', 'main', '--template=')
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  }
  for (const dir of [root, prefix, join(root, contract.repositories.managerHome), join(root, contract.repositories.business)]) init(dir)
  write(join(root, 'tools/hep-lab'), '')
  const sources = join(root, '.hep/sources.json')
  const lock = join(root, '.hep/workspace.lock.yaml')
  write(sources, { schema_version: 1, repositories: {} })
  write(lock, { repositories: { data: { path: contract.repositories.data, commit: 'pre-migration' } } })
  write(join(root, '.hep/state/manifest.json'), { repositories: { data: { path: contract.repositories.data, commit: 'unchanged' } } })
  write(join(root, '.hep/state/hep-lab.yaml'), { repositories: { data: { path: from, commit: 'unchanged' } } })
  write(join(root, 'manager-workspace/.manager-workspace'), '')
  const task = join(root, 'manager-workspace/.tmp/12345678-1234-4abc-8def-123456789abc/tmp/draft.md')
  write(task, 'unfinished')
  const session = join(root, contract.repositories.managerHome, 'sessions/session-fixture.json')
  write(session, { cwd: from, turns: ['原会话'] })
  const primary = join(temporary, 'main-data')
  init(linked ? primary : from)
  if (linked) git(primary, 'worktree', 'add', '-b', 'draft', from)
  write(join(from, 'workspace.json'), { schemaVersion: 1, id: 'workspace-kept', legacyRoots: ['/older/data'] })
  write(join(from, 'config/assistant-workspace.json'), {
    schemaVersion: 1, kind: 'platform-assistant-business-workspace', defaultRepositoryId: 'manager-workspace',
    businessRepositoryId: 'business-agents', allowedRepositoryIds: ids.slice(0, 2), excludedRepositoryIds: ids.slice(2),
    roles: Object.fromEntries(ids.map(id => [id, id])), workspaceRoot: '..',
  })
  write(join(from, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: '../business-agents', ref: 'draft' }] })
  write(join(from, 'config/deployment.yaml'), 'staged definition')
  git(from, 'add', 'config/deployment.yaml')
  write(join(from, 'config/deployment.yaml'), 'staged definition plus working draft')
  return { root, prefix, sources, lock, from, to, primary, task, session, options: { prefix, dryRun: false, resume: false } }
}

test('源码数据根切换保留实体 Git 工作树、索引、任务和历史会话', t => {
  const f = fixture(t, true)
  const before = read(f.sources), lock = read(f.lock)
  const inode = statSync(f.from).ino
  const preview = relocateSourceWorkspace({ ...f.options, dryRun: true })
  assert.equal(preview.status, 'planned')
  assert.equal(existsSync(f.to), false)
  assert.equal(read(f.sources), before)
  assert.equal(relocateSourceWorkspace(f.options).status, 'completed')
  assert.equal(load(f.sources).directory_layout_version, 3)
  assert.equal(read(f.lock), lock)
  assert.equal(existsSync(f.from), false)
  assert.equal(statSync(f.to).ino, inode)
  assert.match(git(f.primary, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${f.to}\n`))
  assert.equal(git(f.to, 'show', ':config/deployment.yaml'), 'staged definition')
  assert.equal(read(join(f.to, 'config/deployment.yaml')), 'staged definition plus working draft')
  assert.deepEqual(load(join(f.to, 'config/repositories.json')).repositories[0],
    { id: 'business-agents', path: '../manager-workspace/business-agents', ref: 'draft' })
  assert.deepEqual(load(join(f.to, 'config/assistant-workspace.json')).allowedRepositoryIds, ['business-agents'])
  assert.equal(load(join(f.root, '.hep/state/manifest.json')).repositories.data.path, contract.splitWorkspace.data)
  assert.equal(load(join(f.root, '.hep/state/hep-lab.yaml')).repositories.data.path, f.to)
  assert.equal(read(f.task), 'unfinished')
  assert.deepEqual(load(f.session), { cwd: f.from, turns: ['原会话'] })
  assert.ok(managementSessionRoots(f.to).includes(f.from))
  assert.equal(managementCwdCanWrite(f.to, f.from), false)
  assert.equal(managementCwdCanWrite(f.to, f.to), false)
  assert.throws(() => checkSourceWorkspaceDataRoot(f.prefix, f.from), /数据根已不属于/)
  assert.equal(relocateSourceWorkspace(f.options).status, 'already-completed')
})

test('目录占用、迁移目标冲突和并发启停均在写入前停止', async t => {
  const f = fixture(t)
  const original = read(f.sources)
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { cwd: f.from })
  const exited = once(child, 'exit')
  try {
    await once(child.stdout, 'data')
    const preview = relocateSourceWorkspace({ ...f.options, dryRun: true })
    assert.equal(preview.status, 'blocked')
    assert.match(preview.blockers.join(' '), /被进程、挂载或 Docker/)
    assert.throws(() => relocateSourceWorkspace(f.options), /数据根迁移已停止/)
  } finally {
    child.kill()
    await exited
  }
  const unlock = lockSourceWorkspaceLayout(f.root, 'use')
  try { assert.throws(() => relocateSourceWorkspace(f.options), /正在执行其他操作或迁移/) }
  finally { unlock() }
  mkdirSync(f.to)
  assert.throws(() => relocateSourceWorkspace(f.options), /只允许当前合同登记的数据根/)
  assert.deepEqual(readdirSync(f.to), [])
  assert.equal(read(f.sources), original)
  assert.equal(existsSync(join(f.root, workspaceLayoutJournal)), false)
})

test('配置外部 PostgreSQL 审计的工作区须通过安装迁移保留数据库归属', t => {
  const f = fixture(t)
  const original = read(f.sources)
  const connection = join(dirname(f.root), 'audit-db.url')
  setEnvironment({ root: f.prefix, entries: [`HEP_DATABASE_URL_FILE=${connection}`] })
  const preview = relocateSourceWorkspace({ ...f.options, dryRun: true })
  assert.equal(preview.status, 'blocked')
  assert.match(preview.blockers.join(' '), /已配置 PostgreSQL.*安装迁移/)
  assert.throws(() => relocateSourceWorkspace(f.options), /需要带数据库对账的安装迁移/)
  assert.equal(existsSync(f.from), true)
  assert.equal(existsSync(f.to), false)
  assert.equal(read(f.sources), original)
  assert.equal(existsSync(join(f.root, workspaceLayoutJournal)), false)
})

test('数据仓已移动时发生中断，可恢复原布局后再次迁移', t => {
  const f = fixture(t)
  const config = 'config/assistant-workspace.json'
  const original = read(join(f.from, config))
  const failure = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const rename = fs.renameSync
    fs.renameSync = (file, target) => {
      if (target.endsWith('/repositories.json')) process.kill(process.pid, 'SIGKILL')
      return rename(file, target)
    }
    syncBuiltinESMExports()
    const { relocateSourceWorkspace } = await import(${JSON.stringify(new URL('../workspace-layout-relocation.mts', import.meta.url).href)})
    relocateSourceWorkspace(${JSON.stringify(f.options)})
  `], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(failure.signal, 'SIGKILL', failure.stderr)
  assert.equal(existsSync(f.from), false)
  assert.notEqual(read(join(f.to, config)), original)
  const journal = join(f.root, workspaceLayoutJournal)
  assert.equal(statSync(journal).mode & 0o777, 0o600)
  assert.throws(() => lockSourceWorkspaceLayout(f.root, 'use'), /数据根迁移待恢复/)
  assert.throws(() => relocateSourceWorkspace(f.options), /上次迁移待恢复/)
  const stagedScope = read(join(f.to, config))
  write(join(f.to, config), 'modified by another client')
  assert.throws(() => relocateSourceWorkspace({ ...f.options, resume: true }), /迁移期间配置已被修改/)
  assert.equal(read(join(f.to, config)), 'modified by another client')
  assert.equal(existsSync(journal), true)
  write(join(f.to, config), stagedScope)
  assert.equal(relocateSourceWorkspace({ ...f.options, resume: true }).status, 'rolled-back')
  assert.equal(existsSync(f.to), false)
  assert.equal(existsSync(journal), false)
  assert.deepEqual(readdirSync(join(f.root, '.tmp/work')), [])
  assert.equal(read(join(f.from, config)), original)
  assert.equal(git(f.from, 'show', ':config/deployment.yaml'), 'staged definition')
  assert.equal(relocateSourceWorkspace(f.options).status, 'completed')
})
