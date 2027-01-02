import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compareBusinessSources } from '../business-source-impact.mts'
import { run } from '../fsutil.mts'

test('全量替换判定离线固定版本，单仓追加保留本机对象', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-business-source-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (p, ...args) => run('git', ['-C', p, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args]).trim()
  function repo(name, text) {
    const path = join(root, name), assets = join(path, 'agents/alpha')
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, 'harness.yaml'), text)
    git(path, 'init', '-b', 'main')
    git(path, 'config', 'user.email', 'test@example.invalid')
    git(path, 'config', 'user.name', 'fixture')
    git(path, 'add', '.')
    git(path, 'commit', '-m', 'fixtures')
    return path
  }
  const before = repo('before', '旧版本'), after = repo('after', '当前版本')
  const commit = git(before, 'rev-parse', 'HEAD'), sourceId = `business:alpha@${commit}`
  const registration = { name: 'zz-test-alpha', agent_id: 'alpha', source_id: sourceId, instance_id: 'd'.repeat(32), source_ref: `git:${commit}` }
  const selections = [{ sourceId, identity: { id: 'alpha', tag: commit }, registration },
    { sourceId: 'business:alpha', identity: { id: 'alpha' }, registration: { name: 'worktree-instance' } }]
  assert.deepEqual(compareBusinessSources(before, after, selections, true), [])
  assert.deepEqual(compareBusinessSources(before, after, selections), ['更新介质缺少实例 zz-test-alpha 的固定业务来源'])
  assert.match(compareBusinessSources(after, before, selections)[0], /实际固定来源与登记不一致/u)
})
