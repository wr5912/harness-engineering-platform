import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { activatePlatformDeveloper, developerRepositoryIds, issuePlatformAccountCode, newPlatformAccountFile } from '../../../host/hep-context/contracts/platform-account-store.ts'
import { restorePersonalWorktrees } from '../installation-repositories.mts'
import { alignBusinessRepository } from '../workspace.mts'

function runGit(path, ...args) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function site(root, label) {
  const workspace = join(root, label), data = join(workspace, 'harness-engineering-platform-data')
  const repos = developerRepositoryIds.map(id => ({ id, url: 'https://github.com/test/' + id, path: '../manager-workspace/' + id, ref: 'main' }))
  const accounts = join(data, '.hep/state/credentials/admin.json')
  for (const dir of [join(workspace, '.hep'), join(data, 'config'), join(data, '.hep/state/credentials'), join(workspace, 'manager-workspace')]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(workspace, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
  writeFileSync(join(data, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: repos }))
  return { workspace, data, accounts, path: id => join(workspace, 'manager-workspace', id) }
}

test('初装保留站点 main 基准，随包分支只表示业务快照', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-personal-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const installed = site(root, 'installed')
  const config = join(installed.data, 'config')
  writeFileSync(join(config, 'assistant-workspace.json'), JSON.stringify({
    schemaVersion: 1, defaultRepositoryId: 'manager-workspace', excludedRepositoryIds: [],
  }))
  alignBusinessRepository({ workspace: { directoryLayoutVersion: 3, repositories: [{
    name: 'business', branch: 'frozen-build', origin: 'https://github.com/test/business-agents',
  }] } }, join(installed.workspace, 'harness-engineering-platform'), installed.data)
  const { repositories } = JSON.parse(readFileSync(join(config, 'repositories.json'), 'utf8'))
  assert.deepEqual(repositories.map(({ id, ref, path }) => [id, ref, path]), developerRepositoryIds.map(id =>
    [id, 'main', '../manager-workspace/' + id]))
})

test('完整平台升级从回退原件保留两仓分支、索引和未提交工作', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-personal-upgrade-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const backup = site(root, 'previous'), installed = site(root, 'installed')
  const developer = { githubUserId: 23, repositoryIds: { 'business-agents': 31, 'dsh-business-plugins': 42 } }
  writeFileSync(backup.accounts, JSON.stringify(newPlatformAccountFile()), { mode: 0o600 })
  const { secret } = issuePlatformAccountCode(backup.data, 'admin', 'test', 'invite', { githubLogin: 'test-octocat' })
  const states = new Map()
  for (const id of developerRepositoryIds) {
    const path = backup.path(id)
    mkdirSync(path)
    runGit(path, 'init', '-b', 'test-dev')
    runGit(path, 'remote', 'add', 'origin', 'https://github.com/test/' + id)
    runGit(path, 'config', 'user.name', '测试开发者')
    runGit(path, 'config', 'user.email', 'fixture@example.invalid')
    writeFileSync(join(path, '.gitignore'), 'cache.txt\n')
    writeFileSync(join(path, 'agent.md'), '初始\n')
    runGit(path, 'add', '.')
    runGit(path, 'commit', '-m', '冻结起点')
    runGit(path, 'update-ref', 'refs/remotes/origin/test-dev', 'HEAD')
    runGit(path, 'branch', '--set-upstream-to=origin/test-dev')
    writeFileSync(join(path, 'agent.md'), '未推送提交\n')
    runGit(path, 'commit', '-am', '保留本地提交')
    writeFileSync(join(path, 'agent.md'), '暂存修改\n')
    runGit(path, 'add', 'agent.md')
    writeFileSync(join(path, 'agent.md'), '工作区修改\n')
    writeFileSync(join(path, 'draft.md'), '未跟踪草稿\n')
    writeFileSync(join(path, 'cache.txt'), '忽略的本地数据\n')
    states.set(id, {
      branch: runGit(path, 'branch', '--show-current'), head: runGit(path, 'rev-parse', 'HEAD'),
      status: runGit(path, '--no-optional-locks', 'status', '--porcelain=v1', '--ignored'), index: readFileSync(join(path, '.git/index')),
      work: readFileSync(join(path, 'agent.md')), draft: readFileSync(join(path, 'draft.md')), cache: readFileSync(join(path, 'cache.txt')),
    })
  }
  const plans = Object.fromEntries(developerRepositoryIds.map(id =>
    [id, { base: runGit(backup.path(id), 'rev-parse', 'refs/remotes/origin/test-dev').trim() }]))
  await activatePlatformDeveloper(backup.data, 'test', secret, 'upgrade-fixture-password', async (_, reserve) => {
    const reservation = reserve(developer, plans)
    for (const id of developerRepositoryIds) reservation.confirm(id, plans[id].base)
    return developer
  })
  copyFileSync(backup.accounts, installed.accounts)
  assert.equal(restorePersonalWorktrees(backup.data, installed.data).length, 2)
  for (const [id, state] of states) {
    const path = installed.path(id)
    assert.equal(runGit(path, 'branch', '--show-current'), state.branch)
    assert.equal(runGit(path, 'rev-parse', 'HEAD'), state.head)
    assert.equal(runGit(path, '--no-optional-locks', 'status', '--porcelain=v1', '--ignored'), state.status)
    assert.deepEqual(readFileSync(join(path, '.git/index')), state.index)
    assert.deepEqual(readFileSync(join(path, 'agent.md')), state.work)
    assert.deepEqual(readFileSync(join(path, 'draft.md')), state.draft)
    assert.deepEqual(readFileSync(join(path, 'cache.txt')), state.cache)
  }
})
