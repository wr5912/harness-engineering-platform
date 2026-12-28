import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { activatePlatformDeveloper, developerBranch, issuePlatformAccountCode, newPlatformAccountFile, platformAccountCodePurpose,
  platformDeveloper, redeemPlatformAccountCode, recoverPlatformAdministrator } from '../../../packages/host/hep-context/contracts/platform-account-store.ts'

const binding = { githubUserId: 912, repositoryIds: { 'business-agents': 2003, 'dsh-business-plugins': 3004 } }

function site(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-developer-account-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.hep/state/credentials')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'admin.json'), JSON.stringify(newPlatformAccountFile()))
  return root
}

test('两仓绑定成功才激活账户，连接中断后复用同一 GitHub 用户和仓库', async t => {
  const root = site(t)
  const username = 'test'
  const password = 'developer-fixture-password'
  const { secret } = issuePlatformAccountCode(root, 'admin', username, 'invite', { githubLogin: 'test-octocat' })
  assert.equal(developerBranch(username), 'test-dev')
  assert.throws(() => redeemPlatformAccountCode(root, username, secret, password), /凭据无效/)
  await assert.rejects(activatePlatformDeveloper(root, username, secret, password, async (invitation, reserve) => {
    assert.equal(invitation.githubLogin, 'test-octocat')
    reserve(binding, false)
    assert.equal(platformDeveloper(root), undefined)
    throw new Error('第二仓连接中断')
  }), /第二仓连接中断/)
  assert.equal(platformAccountCodePurpose(root, username, secret), 'invite')
  await assert.rejects(activatePlatformDeveloper(root, username, secret, password, async (_, reserve) => {
    reserve({ ...binding, githubUserId: 913 }, true)
    return binding
  }), /另一 GitHub 身份或项目/)
  await activatePlatformDeveloper(root, username, secret, password, async (_, reserve) => {
    reserve(binding, true)
    return binding
  })
  assert.deepEqual(platformDeveloper(root, 'platform-account:test'), { username, branch: 'test-dev', binding })
  assert.equal(platformDeveloper(root, 'platform-account:other'), undefined)
  assert.equal(platformAccountCodePurpose(root, username, secret), undefined)
  assert.throws(() => recoverPlatformAdministrator(root, username, password), /仅用于已登记的管理员/)
  const reset = issuePlatformAccountCode(root, 'admin', username, 'reset')
  redeemPlatformAccountCode(root, username, reset.secret, 'developer-fixture-password-next')
  assert.deepEqual(platformDeveloper(root).binding, binding)
})

test('另一台安装上的同名分支须经管理员显式确认后接回', async t => {
  const root = site(t)
  const name = 'test'
  const password = 'developer-fixture-password'
  const unconfirmed = issuePlatformAccountCode(root, 'admin', name, 'invite', { githubLogin: 'test-octocat' })
  const provision = async (_, reserve) => { reserve(binding, true); return binding }
  await assert.rejects(activatePlatformDeveloper(root, name, unconfirmed.secret, password, provision), /核对归属/)
  assert.equal(platformDeveloper(root), undefined)
  const confirmed = issuePlatformAccountCode(root, 'admin', name, 'invite', { githubLogin: 'test-octocat', adoptExisting: true })
  await activatePlatformDeveloper(root, name, confirmed.secret, password, provision)
  assert.deepEqual(platformDeveloper(root).binding, binding)
})
