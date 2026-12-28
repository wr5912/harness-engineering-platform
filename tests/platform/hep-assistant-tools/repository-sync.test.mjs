import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { RepositorySynchronization } from '../../../packages/host/hep-assistant-tools/src/repository-sync.ts'
import { createGitWorkspaceFixture, temporaryDirectory } from '../../support/testkit.mts'

function git(path, ...args) {
  return execFileSync('git', ['-C', path, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture(t) {
  const scratch = temporaryDirectory(t, 'repository-sync-'), control = join(scratch, 'workspace')
  mkdirSync(control)
  git(control, 'init', '--quiet')
  const { dataRoot } = createGitWorkspaceFixture(control)
  const upstream = join(scratch, 'upstream'), remote = join(scratch, 'remote.git')
  mkdirSync(upstream)
  git(upstream, 'init', '--quiet', '-b', 'development')
  writeFileSync(join(upstream, 'work.txt'), '初始版本')
  git(upstream, 'add', '--', 'work.txt')
  git(upstream, 'commit', '--quiet', '-m', '初始版本')
  git(upstream, 'clone', '--quiet', '--bare', '--', upstream, remote)
  const url = pathToFileURL(remote).href
  git(upstream, 'remote', 'add', 'origin', url)
  git(dataRoot, 'remote', 'add', 'origin', url)
  git(dataRoot, 'fetch', '--quiet', 'origin', 'development')
  git(dataRoot, 'switch', '--quiet', '--create', 'development', '--track', 'origin/development')
  mkdirSync(join(control, '.hep'))
  mkdirSync(join(control, 'tools'))
  writeFileSync(join(control, 'tools/hep-lab'), '')
  writeFileSync(join(control, '.hep/sources.json'), JSON.stringify({ repositories: { data: { url, ref: 'development' } } }))
  git(control, 'add', 'tools/hep-lab', '.hep/sources.json')
  git(control, 'commit', '--quiet', '-m', '登记来源')
  // 管理服务读取控制仓清单时，部署隔离可能屏蔽控制仓 Git 元数据。
  renameSync(join(control, '.git'), join(scratch, 'control-git'))
  return { dataRoot, sync: new RepositorySynchronization(dataRoot), signal: new AbortController().signal,
    publish(file, content) {
      writeFileSync(join(upstream, file), content)
      git(upstream, 'add', '--', file)
      git(upstream, 'commit', '--quiet', '-m', '更新远端')
      git(upstream, 'push', '--quiet', 'origin', 'development')
      return git(upstream, 'rev-parse', 'HEAD')
    } }
}

test('从实际远端预览后仅允许发起人确认该提交，重复确认无效', async t => {
  const { dataRoot, sync, signal, publish } = fixture(t)
  const previous = git(dataRoot, 'rev-parse', 'HEAD')
  const target = publish('work.txt', '远端版本')
  const preview = await sync.preview('alice', 'data', signal)
  assert.equal(preview.action, 'would-pull', preview.message)
  assert.equal(preview.commit, previous)
  assert.equal(preview.target_commit, target)
  assert.deepEqual(preview.paths, ['work.txt'])
  assert.equal(readFileSync(join(dataRoot, 'work.txt'), 'utf8'), '初始版本')
  assert.equal(sync.latest('alice', 'data').confirmation, preview.confirmation)
  assert.equal(sync.latest('bob', 'data'), undefined)
  await assert.rejects(sync.apply('bob', preview.confirmation, signal), /不属于当前登录/)
  const applied = await sync.apply('alice', preview.confirmation, signal)
  assert.equal(applied.action, 'pulled')
  assert.equal(applied.commit, target)
  assert.equal(git(dataRoot, 'status', '--porcelain'), '')
  assert.equal(readFileSync(join(dataRoot, 'work.txt'), 'utf8'), '远端版本')
  await assert.rejects(sync.apply('alice', preview.confirmation, signal), /预览已失效/)
})

test('同步复核远端提交和当前工作树，报告忽略路径冲突', async t => {
  const { dataRoot, sync, signal, publish } = fixture(t)
  const previous = git(dataRoot, 'rev-parse', 'HEAD')
  publish('work.txt', '远端一')
  const old = await sync.preview('alice', 'data', signal)
  assert.equal(old.action, 'would-pull', old.message)
  publish('work.txt', '远端二')
  await assert.rejects(sync.apply('alice', old.confirmation, signal), /远端分支已变化/)
  const preview = await sync.preview('alice', 'data', signal)
  assert.equal(preview.action, 'would-pull', preview.message)
  writeFileSync(join(dataRoot, 'local.txt'), '本地未提交')
  await assert.rejects(sync.apply('alice', preview.confirmation, signal), /工作树、分支或当前提交已变化/)
  mkdirSync(join(dataRoot, '.git/info'), { recursive: true })
  writeFileSync(join(dataRoot, '.git/info/exclude'), 'local.txt\n')
  publish('local.txt', '远端新增')
  const blocked = await sync.preview('alice', 'data', signal)
  assert.equal(blocked.action, 'blocked')
  assert.deepEqual(blocked.conflicts, ['local.txt'])
  assert.equal(readFileSync(join(dataRoot, 'local.txt'), 'utf8'), '本地未提交')
  assert.equal(git(dataRoot, 'rev-parse', 'HEAD'), previous)
})
