import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { activatePlatformDeveloper, developerBranch, issuePlatformAccountCode, newPlatformAccountFile, platformAccountCodePurpose,
  platformDeveloper, redeemPlatformAccountCode, recoverPlatformAdministrator } from '../../../packages/host/hep-context/contracts/platform-account-store.ts'

const binding = { githubUserId: 912, repositoryIds: { 'business-agents': 2003, 'dsh-business-plugins': 3004 } }
const initial = {
  'business-agents': { base: 'a'.repeat(40) },
  'dsh-business-plugins': { base: 'b'.repeat(40) },
}
const retried = {
  'business-agents': { base: 'c'.repeat(40), existing: initial['business-agents'].base },
  'dsh-business-plugins': { base: 'd'.repeat(40) },
}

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
    reserve(binding, initial).confirm('business-agents', initial['business-agents'].base)
    assert.equal(platformDeveloper(root), undefined)
    throw new Error('第二仓连接中断')
  }), /第二仓连接中断/)
  assert.equal(platformAccountCodePurpose(root, username, secret), 'invite')
  await assert.rejects(activatePlatformDeveloper(root, username, secret, password, async (_, reserve) => {
    reserve({ ...binding, githubUserId: 913 }, retried)
    return binding
  }), /另一 GitHub 身份或项目/)
  await assert.rejects(activatePlatformDeveloper(root, username, secret, password, async (_, reserve) => {
    reserve(binding, { ...retried, 'business-agents': { base: 'c'.repeat(40), existing: 'e'.repeat(40) } })
    return binding
  }), /同名分支缺少本次绑定证据/)
  assert.equal(platformDeveloper(root), undefined)
  await activatePlatformDeveloper(root, username, secret, password, async (_, reserve) => {
    const reservation = reserve(binding, retried)
    assert.deepEqual(reservation.heads, {
      'business-agents': initial['business-agents'].base,
      'dsh-business-plugins': initial['dsh-business-plugins'].base,
    })
    reservation.confirm('dsh-business-plugins', initial['dsh-business-plugins'].base)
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

test('创建响应丢失时，同一提交的远端分支仍需核对归属', async t => {
  const root = site(t)
  const { secret } = issuePlatformAccountCode(root, 'admin', 'test', 'invite', { githubLogin: 'test-octocat' })
  const password = 'developer-fixture-password'
  await assert.rejects(activatePlatformDeveloper(root, 'test', secret, password, async (_, reserve) => {
    reserve(binding, initial)
    throw new Error('创建请求没有确认回执')
  }), /没有确认回执/)
  await assert.rejects(activatePlatformDeveloper(root, 'test', secret, password, async (_, reserve) => {
    reserve(binding, retried)
    return binding
  }), /同名分支缺少本次绑定证据/)
  assert.equal(platformDeveloper(root), undefined)
})

test('另一台安装上的同名分支须经管理员显式确认后接回', async t => {
  const root = site(t)
  const name = 'test'
  const password = 'developer-fixture-password'
  const unconfirmed = issuePlatformAccountCode(root, 'admin', name, 'invite', { githubLogin: 'test-octocat' })
  const provision = async (_, reserve) => {
    reserve(binding, retried).confirm('dsh-business-plugins', retried['dsh-business-plugins'].base)
    return binding
  }
  await assert.rejects(activatePlatformDeveloper(root, name, unconfirmed.secret, password, provision), /核对归属/)
  assert.equal(platformDeveloper(root), undefined)
  const confirmed = issuePlatformAccountCode(root, 'admin', name, 'invite', { githubLogin: 'test-octocat', adoptExisting: true })
  await activatePlatformDeveloper(root, name, confirmed.secret, password, provision)
  assert.deepEqual(platformDeveloper(root).binding, binding)
})
