import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { createRepositorySettingsHandler } from '../../../../host/hep-web/src/repository-settings.ts'
import { RepositorySynchronization } from '../../../../host/hep-assistant-tools/src/repository-sync.ts'
import { listRepositories, resolveRepository } from '../../../../host/hep-assistant-tools/src/repositories.ts'
import { initializeWorkspace } from '../../bootstrap/workspace.ts'
import { temporaryDirectory } from '../../../../../tests/support/testkit.mts'
import { businessGitFixture, git, json, publish } from './business-repository.fixture.mjs'

function peer(user, primary = false, stillAuthorized = () => true) {
  const connection = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  registerAuthenticatedUser(connection, () => stillAuthorized() ? user : undefined, { primaryAdministrator: primary })
  return connection
}

function scopedEnvironment(t, updates) {
  for (const [key, value] of Object.entries(updates)) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

function grant(t, reference, url, subject, secret) {
  const env = 'HEP_GIT_CREDENTIAL_FIXTURE'
  const path = join(temporaryDirectory(t, 'repository-credential-'), 'token')
  writeFileSync(path, secret, { mode: 0o600 })
  scopedEnvironment(t, {
    HARNESS_BUSINESS_AGENTS_ROOT: undefined,
    HEP_GIT_REPOSITORY_ACCESS: JSON.stringify({ [reference]: { subject, url, username: 'reader', env } }),
    [env]: path,
  })
}

test('仓库设置只接受主管理员确认，HTTPS 凭据限定到身份和远端', async t => {
  const secret = randomUUID()
  const header = 'Basic ' + Buffer.from('reader:' + secret).toString('base64')
  let authorizedRequests = 0
  const f = await businessGitFixture(t, req => {
    if (req.headers.authorization !== header) return false
    authorizedRequests++
    return true
  })
  const subject = 'platform-account:workspace-admin'
  const input = { ...f.request.businessRepository, credentialRef: 'read-business' }
  grant(t, input.credentialRef, input.url, subject, secret)
  await initializeWorkspace({ action: 'new', root: f.root })
  const primary = peer(subject, true), other = peer('platform-account:developer')
  const otherLogin = peer(subject, true)
  let applied = 0
  const settings = createRepositorySettingsHandler(f.root, () => applied++)
  const call = (action, payload, current = primary) => settings(action, payload, current.signal, current)
  assert.deepEqual((await call('status', {}, other)).value.writable, false)
  assert.equal((await call('preview', input, other)).error.code, 'forbidden')
  const wrongSource = await call('preview', { ...input, url: input.url + '/other' })
  assert.match(wrongSource.error.message, /未授权/)
  assert.equal(authorizedRequests, 0)
  const preview = await call('preview', input)
  assert.equal(preview.ok, true, preview.error?.message)
  assert.equal(preview.value.commit, f.commit)
  assert.equal(preview.value.credentialRef, input.credentialRef)
  assert.equal(existsSync(f.business), false)
  assert.equal((await call('apply', { token: preview.value.token }, otherLogin)).error.code, 'conflict')
  const result = await call('apply', { token: preview.value.token })
  assert.equal(result.ok, true, result.error?.message)
  assert.equal(applied, 1)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
  assert.equal(git(f.business, 'remote', 'get-url', 'origin'), input.url)
  assert.ok(authorizedRequests > 1)
  assert.equal((await call('apply', { token: preview.value.token })).error.code, 'conflict')
  const configuration = readFileSync(join(f.root, 'config/repositories.json'), 'utf8')
  assert.equal(JSON.parse(configuration).repositories[0].credential_ref, input.credentialRef)
  assert.equal(configuration.includes(secret), false)
  assert.equal(readFileSync(join(f.business, '.git/config'), 'utf8').includes(secret), false)
})

test('设置页确认验证远端基线和现有授权，失败保持仓库未接入', async t => {
  const f = await businessGitFixture(t)
  scopedEnvironment(t, { HARNESS_BUSINESS_AGENTS_ROOT: undefined })
  await initializeWorkspace({ action: 'new', root: f.root })
  let authorized = true
  const primary = peer('platform-account:workspace-admin', true, () => authorized)
  const settings = createRepositorySettingsHandler(f.root, () => assert.fail('失败不得通知已接入'))
  const call = (action, payload) => settings(action, payload, primary.signal, primary)
  const preview = await call('preview', f.request.businessRepository)
  assert.equal(preview.ok, true, preview.error?.message)
  authorized = false
  assert.equal((await call('apply', { token: preview.value.token })).error.code, 'forbidden')
  authorized = true
  json(join(f.source, 'revision.json'), { changed: true })
  publish(f.source, 'advance')
  const rejected = await call('apply', { token: preview.value.token })
  assert.match(rejected.error.message, /变化.*重新预览/)
  assert.equal(existsSync(f.business), false)
  assert.equal(existsSync(join(f.root, 'config/repositories.json')), false)
})

test('登记凭据的同步预览与确认使用当前发起人和获准远端', async t => {
  const secret = randomUUID(), header = 'Basic ' + Buffer.from('reader:' + secret).toString('base64')
  const f = await businessGitFixture(t, req => req.headers.authorization === header)
  const subject = 'platform-account:workspace-admin'
  const { url, baseBranch } = f.request.businessRepository
  const input = { url, baseBranch, credentialRef: 'read-business' }
  grant(t, input.credentialRef, url, subject, secret)
  await initializeWorkspace({ action: 'new', root: f.root })
  mkdirSync(join(f.workstation, 'tools'))
  writeFileSync(join(f.workstation, 'tools/hep-lab'), '')
  json(join(f.workstation, '.hep/sources.json'), { repositories: { business_agents: { url, ref: baseBranch } } })
  const primary = peer(subject, true), settings = createRepositorySettingsHandler(f.root, () => {})
  const preview = await settings('preview', input, primary.signal, primary)
  assert.equal(preview.ok, true, preview.error?.message)
  const attached = await settings('apply', { token: preview.value.token }, primary.signal, primary)
  assert.equal(attached.ok, true, attached.error?.message)
  json(join(f.source, 'revision.json'), { changed: true })
  const updated = publish(f.source, 'advance')
  const sync = new RepositorySynchronization(f.root)
  const denied = await sync.preview('platform-account:developer', 'business-agents', primary.signal)
  assert.equal(denied.action, 'blocked')
  assert.match(denied.message, /未授权/)
  const plan = await sync.preview(subject, 'business-agents', primary.signal)
  assert.equal(plan.action, 'would-pull', plan.message)
  assert.equal(plan.target_commit, updated)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
  const receipt = await sync.apply(subject, plan.confirmation, primary.signal)
  assert.equal(receipt.commit, updated)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), updated)
  assert.equal(readFileSync(join(f.business, '.git/config'), 'utf8').includes(secret), false)
})

test('可选业务插件仓使用专属来源与凭据，只进入已确认的同步路径', async t => {
  const secret = randomUUID(), header = 'Basic ' + Buffer.from('reader:' + secret).toString('base64')
  const f = await businessGitFixture(t, req => !req.url.startsWith('/plugins.git/') || req.headers.authorization === header)
  const plugins = f.addBusinessPlugins()
  const id = 'dsh-business-plugins', subject = 'platform-account:workspace-admin'
  const input = { ...plugins.request, repositoryId: id, credentialRef: 'read-plugins' }
  const target = join(f.workstation, 'manager-workspace', id)
  grant(t, input.credentialRef, input.url, subject, secret)
  scopedEnvironment(t, { HARNESS_MANAGER_WORKSPACE_ROOT: undefined })
  await initializeWorkspace(f.request)
  const primary = peer(subject, true), other = peer('platform-account:developer', true)
  const settings = createRepositorySettingsHandler(f.root, () => {})
  const call = (action, payload, actor = primary) => settings(action, payload, actor.signal, actor)
  assert.equal((await call('status', { repositoryId: id })).value.configured, false)
  const preview = await call('preview', input)
  assert.equal(preview.ok, true, preview.error?.message)
  assert.equal(preview.value.path, target)
  assert.equal(existsSync(target), false)
  assert.equal((await call('apply', { token: preview.value.token }, other)).error.code, 'conflict')
  const attached = await call('apply', { token: preview.value.token })
  assert.equal(attached.ok, true, attached.error?.message)
  assert.equal((await call('status', { repositoryId: id })).value.commit, plugins.commit)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
  const choice = listRepositories(f.root).repositories.find(item => item.id === id)
  assert.deepEqual([choice.available, choice.sync_only, choice.workspace], [true, true, target])
  assert.throws(() => resolveRepository(f.root, id), /不在管理助手业务工作区/)

  const sync = new RepositorySynchronization(f.root)
  json(join(plugins.source, plugins.packagePath, 'package.json'), { name: '@hep-platform/example', version: '1.0.1' })
  publish(plugins.source, 'wrong plugin domain')
  const bad = await sync.preview(subject, id, primary.signal)
  assert.equal(bad.action, 'blocked')
  assert.match(bad.message, /业务插件包名称或依赖锁无效/)
  assert.equal(git(target, 'rev-parse', 'HEAD'), plugins.commit)

  json(join(plugins.source, plugins.packagePath, 'package.json'), { name: '@hep-business/example', version: '1.0.2', exports: './index.mjs' })
  const updated = publish(plugins.source, 'valid business plugin')
  const denied = await sync.preview('platform-account:developer', id, primary.signal)
  assert.equal(denied.action, 'blocked')
  assert.match(denied.message, /未授权/)
  const plan = await sync.preview(subject, id, primary.signal)
  assert.equal(plan.action, 'would-pull', plan.message)
  assert.equal(plan.target_commit, updated)
  assert.equal(git(target, 'rev-parse', 'HEAD'), plugins.commit)
  assert.equal((await sync.apply(subject, plan.confirmation, primary.signal)).commit, updated)
  assert.equal(git(target, 'rev-parse', 'HEAD'), updated)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
})
