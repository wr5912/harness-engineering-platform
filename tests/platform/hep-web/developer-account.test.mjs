import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { activatePlatformDeveloper, assertDeveloperEnrollmentComplete, developerBranch, issuePlatformAccountCode, newPlatformAccountFile,
  platformAccountCodePurpose, platformDeveloper, redeemPlatformAccountCode, recoverPlatformAdministrator,
  withPlatformAccountChangesPaused } from '../../../packages/host/hep-context/contracts/platform-account-store.ts'
import { developerRepositoryCommand, provisionDeveloperRepositories } from '../../../packages/host/hep-assets/contracts/developer-repositories.ts'
import { installationOperationPath, platformInstallationGeneration } from '../../../packages/host/hep-context/contracts/installed-workspace-identity.ts'
import { openWorkspaceConfigLock, tryConfigLock } from '../../../packages/host/hep-context/contracts/config-lock.ts'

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

function divergentPersonalBranch(root, bin, checkedOut) {
  const business = join(root, 'manager-workspace', 'business-agents')
  mkdirSync(business, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', business, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { encoding: 'utf8' }).trim()
  const commit = message => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', message)
  git('init', '-q', '-b', 'main')
  commit('已登记远端基线')
  const base = git('rev-parse', 'HEAD')
  git('remote', 'add', 'origin', 'https://github.com/fixture/business-agents.git')
  git('switch', '-qc', 'test-dev')
  commit('本地个人分支尚未推送')
  const local = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/test-dev', base)
  git('branch', '--set-upstream-to=origin/test-dev', 'test-dev')
  if (!checkedOut) git('switch', '-q', 'main')
  const path = process.env.PATH
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args.includes('ls-remote')) {
  if (args.includes('https://github.com/fixture/business-agents.git')) console.log('${base} refs/heads/test-dev')
} else execFileSync('git', args, { stdio: 'inherit', env: { ...process.env, PATH: ${JSON.stringify(path)} } })
`, { mode: 0o755 })
  return () => {
    assert.equal(git('rev-parse', 'refs/heads/test-dev'), local)
    assert.equal(git('branch', '--show-current'), checkedOut ? 'test-dev' : 'main')
    assert.equal(git('status', '--porcelain'), '')
  }
}

test('个人分支绑定在远端写入前核对 PR 规则、本机提交与随包身份', async t => {
  const cases = [
    { administrator: false, approvals: 1, allowed: true },
    { administrator: true, approvals: 1, bypass: [], allowed: true },
    { administrator: true, approvals: 1, allowed: false },
    { administrator: false, approvals: 1, bypass: [{ bypass_mode: 'always' }], allowed: false },
    { administrator: false, approvals: 0, allowed: false },
    { administrator: false, approvals: 1, allowed: true, checkout: 'bundled' },
    { administrator: false, approvals: 1, allowed: false, checkout: 'unpublished' },
    { administrator: false, approvals: 1, allowed: false, divergent: 'current' },
    { administrator: false, approvals: 1, allowed: false, divergent: 'parked' },
  ]
  for (const scenario of cases) {
    const root = site(t)
    const data = join(root, 'harness-engineering-platform-data')
    const bin = join(root, 'bin')
    mkdirSync(join(data, 'config'), { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
    writeFileSync(join(data, 'config/repositories.json'), JSON.stringify({
      schemaVersion: 1,
      repositories: ['business-agents', 'dsh-business-plugins'].map(id => ({
        id, path: '../manager-workspace/' + id, url: 'https://github.com/fixture/' + id + '.git',
      })),
    }))
    writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const input = ${JSON.stringify(scenario)}
const endpoint = process.argv.slice(5).find(arg => arg === 'user' || arg === 'graphql' || arg.startsWith('repos/'))
const id = endpoint.includes('dsh-business-plugins') ? 3004 : 2003
const result = endpoint === 'user' ? { id: 912, login: 'test-octocat' }
  : endpoint === 'graphql' ? { data: { repository: { ref: { branchProtectionRule: null } } } }
  : endpoint.endsWith('/branches/main') && !endpoint.includes('/rules/') ? { commit: { sha: 'a'.repeat(40) } }
  : endpoint.endsWith('/rules/branches/main') ? [[{ type: 'pull_request', ruleset_id: 1,
    parameters: { required_approving_review_count: input.approvals } }]]
  : endpoint.endsWith('/rulesets/1') ? { enforcement: 'active', ...(input.bypass ? { bypass_actors: input.bypass } : {}) }
  : { id, full_name: endpoint.slice('repos/'.length), default_branch: 'main', permissions: { push: true, admin: input.administrator } }
console.log(JSON.stringify(result))
`, { mode: 0o755 })
    let verifyLocal
    if (scenario.divergent) verifyLocal = divergentPersonalBranch(root, bin, scenario.divergent === 'current')
    else if (scenario.checkout) {
      const workspaceId = 'workspace-developer-installation-fixture'
      const business = join(root, 'manager-workspace', 'business-agents')
      const program = join(root, 'harness-engineering-platform')
      const commit = 'a'.repeat(40), origin = 'https://github.com/fixture/shipped.git'
      mkdirSync(join(business, '.git'), { recursive: true })
      mkdirSync(join(program, '.hep/state'), { recursive: true })
      writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
      writeFileSync(join(program, '.hep/state/installation.json'), JSON.stringify({
        schemaVersion: 1, installationGeneration: platformInstallationGeneration, package: { commit }, data: { workspaceId },
        source: { programOrigin: origin, dataOrigin: origin },
        workspace: { directoryLayoutVersion: 3, repositories: [
          { name: 'control', path: '.', commit, origin }, { name: 'manager-home', path: 'platform-manager-dsh-home', commit, origin },
          { name: 'business', path: 'manager-workspace/business-agents', commit, origin },
        ] },
      }))
      writeFileSync(join(bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes('--show-toplevel')) console.log(process.cwd())
else if (args.includes('get-url')) console.log('https://github.com/fixture/business-agents.git')
else if (args.includes('--show-current')) console.log('bundled')
else if (args.includes('--git-path')) console.log(process.cwd() + '/.git/' + args.at(-1))
else if (args.includes('rev-list') || args.includes('rev-parse') && args.at(-1) === 'HEAD') {
  console.log(${JSON.stringify((scenario.checkout === 'bundled' ? 'a' : 'c').repeat(40))})
}
`, { mode: 0o755 })
    } else writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = bin + ':' + path
    const reserved = new Error('完成绑定前的保护校验')
    try {
      const result = provisionDeveloperRepositories(data, 'test', { githubLogin: 'test-octocat' }, (identity, plans) => {
        assert.deepEqual(identity, binding)
        assert.equal(Object.keys(plans).length, 2)
        if (!scenario.allowed) assert.fail('预检未通过时不能创建分支')
        throw reserved
      }, new AbortController().signal)
      if (scenario.allowed) await assert.rejects(result, error => error === reserved)
      else await assert.rejects(result, verifyLocal ? /本地 test-dev 与远端登记提交不同/ : scenario.checkout ? /当前分支包含远端/ : /Pull Request/)
    } finally { process.env.PATH = path }
    verifyLocal?.()
  }
})

function developerCheckouts(t) {
  const workspace = site(t), bin = join(workspace, 'bin')
  const data = join(workspace, 'harness-engineering-platform-data')
  const ids = ['business-agents', 'dsh-business-plugins']
  mkdirSync(bin)
  mkdirSync(join(data, 'config'), { recursive: true })
  mkdirSync(join(data, '.hep/state/credentials'), { recursive: true })
  writeFileSync(join(data, '.hep/state/credentials/admin.json'), JSON.stringify(newPlatformAccountFile()))
  writeFileSync(join(workspace, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const checkouts = ids.map(id => {
    const repo = join(workspace, 'manager-workspace', id), url = 'https://github.com/fixture/' + id + '.git'
    git('init', '-q', '-b', 'main', repo)
    git('-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', '远端登记基线')
    const head = git('-C', repo, 'rev-parse', 'HEAD')
    git('-C', repo, 'remote', 'add', 'origin', url)
    git('-C', repo, 'update-ref', 'refs/remotes/origin/test-dev', head)
    git('-C', repo, 'switch', '-q', '--track', 'origin/test-dev')
    return { id, repo, url, head }
  })
  writeFileSync(join(data, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1,
    repositories: checkouts.map(({ id, url }) => ({ id, path: '../manager-workspace/' + id, url, ref: 'main' })) }))
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const endpoint = process.argv[5]
const id = endpoint.includes('dsh-business-plugins') ? 3004 : 2003
const result = endpoint === 'user' ? { id: 912, login: 'test-octocat' }
  : endpoint === 'graphql' ? { data: { repository: { ref: { branchProtectionRule: {
    requiresApprovingReviews: true, isAdminEnforced: true, bypassPullRequestAllowances: { totalCount: 0 }
  } } } } } : endpoint.endsWith('/branches/main') ? { commit: { sha: 'a'.repeat(40) } }
  : { id, full_name: endpoint.slice('repos/'.length), default_branch: 'main', permissions: { push: true, admin: false } }
console.log(JSON.stringify(result))
`, { mode: 0o755 })
  return { workspace, bin, data, git, checkouts }
}

test('两仓远端回读期间本地切走个人分支时，不激活账号', async t => {
  const { workspace, bin, data, git, checkouts } = developerCheckouts(t)
  const path = process.env.PATH
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const fs = require('node:fs'), { execFileSync } = require('node:child_process')
const args = process.argv.slice(2), env = { ...process.env, PATH: ${JSON.stringify(path)} }
const checkout = ${JSON.stringify(checkouts)}.find(({ url }) => args.includes(url))
const marker = ${JSON.stringify(join(workspace, 'first-remote-read'))}
if (args.includes('ls-remote') && checkout) {
  if (checkout.id === 'business-agents') {
    if (fs.existsSync(marker)) execFileSync('git', ['-C', checkout.repo, 'switch', '-q', 'main'], { env })
    else fs.writeFileSync(marker, '')
  }
  console.log(checkout.head + ' refs/heads/test-dev')
} else execFileSync('git', args, { stdio: 'inherit', env })
`, { mode: 0o755 })
  const { secret } = issuePlatformAccountCode(data, 'admin', 'test', 'invite', { githubLogin: 'test-octocat', adoptExisting: true })
  process.env.PATH = bin + ':' + path
  try {
    await assert.rejects(activatePlatformDeveloper(data, 'test', secret, 'developer-fixture-password', (invitation, reserve) =>
      provisionDeveloperRepositories(data, 'test', invitation, reserve, AbortSignal.timeout(30_000))), /当前检出的个人分支.*在注册期间已变化/)
  } finally { process.env.PATH = path }
  assert.equal(platformDeveloper(data), undefined)
  assert.equal(git('-C', checkouts[0].repo, 'branch', '--show-current'), 'main')
  assert.equal(git('-C', checkouts[0].repo, 'rev-parse', 'refs/heads/test-dev'), checkouts[0].head)
  git('-C', checkouts[0].repo, 'switch', '-q', 'test-dev')
  await activatePlatformDeveloper(data, 'test', secret, 'developer-fixture-password', async (_, reserve) => {
    reserve(binding, Object.fromEntries(checkouts.map(({ id, head }) => [id, { base: head, existing: head }])))
    return binding
  })
  writeFileSync(installationOperationPath(workspace), '{}')
  writeFileSync(join(checkouts[0].repo, 'local-draft.txt'), '独立更新阶段的本地草稿')
  const command = (action, input = {}) => developerRepositoryCommand(data, 'platform-account:test', 'business-agents', action, input, AbortSignal.timeout(30_000))
  process.env.PATH = bin + ':' + path
  try {
    assert.equal((await command('status')).commit, checkouts[0].head)
    await assert.rejects(command('commit', { message: '写入即将切换的站点', paths: ['local-draft.txt'] }), /平台正在替换安装/)
  } finally { process.env.PATH = path }
  assert.equal(git('-C', checkouts[0].repo, 'status', '--porcelain'), '?? local-draft.txt')
  assert.equal(git('-C', checkouts[0].repo, 'rev-parse', 'HEAD'), checkouts[0].head)
})

test('注册期间配置文件改变 Git 来源时停止绑定，核对后可以重试', async t => {
  for (const editAt of [1, 2]) {
    await t.test(editAt === 1 ? '远端预检期间' : '最终远端回读期间', async t => {
      const { workspace, bin, data, git, checkouts } = developerCheckouts(t)
      const registry = join(data, 'config/repositories.json')
      const original = readFileSync(registry, 'utf8')
      const edited = JSON.parse(original)
      edited.repositories[1].url = 'https://github.com/fixture/reconfigured-plugins.git'
      const path = process.env.PATH
      writeFileSync(join(bin, 'git'), `#!${process.execPath}
const fs = require('node:fs'), { execFileSync } = require('node:child_process')
const args = process.argv.slice(2), env = { ...process.env, PATH: ${JSON.stringify(path)} }
const checkout = ${JSON.stringify(checkouts)}.find(({ url }) => args.includes(url))
const marker = ${JSON.stringify(join(workspace, 'registry-edit-checkpoint'))}
if (args.includes('ls-remote') && checkout) {
  if (checkout.id === 'business-agents') {
    const next = 1 + (fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) : 0)
    fs.writeFileSync(marker, String(next))
    if (next === ${editAt}) {
      const config = ${JSON.stringify(registry)}
      fs.writeFileSync(config + '.editor', ${JSON.stringify(JSON.stringify(edited))})
      fs.renameSync(config + '.editor', config)
    }
  }
  console.log(checkout.head + ' refs/heads/test-dev')
} else execFileSync('git', args, { stdio: 'inherit', env })
`, { mode: 0o755 })
      const { secret } = issuePlatformAccountCode(data, 'admin', 'test', 'invite', { githubLogin: 'test-octocat', adoptExisting: true })
      const activate = () => activatePlatformDeveloper(data, 'test', secret, 'developer-fixture-password', (invitation, reserve) =>
        provisionDeveloperRepositories(data, 'test', invitation, reserve, AbortSignal.timeout(30_000)))
      process.env.PATH = bin + ':' + path
      try {
        await assert.rejects(activate(), /注册期间业务仓 Git 来源或目录已变化/)
        assert.equal(platformDeveloper(data), undefined)
        assert.deepEqual(JSON.parse(readFileSync(registry, 'utf8')), edited)
        if (editAt === 1) assert.doesNotThrow(() => assertDeveloperEnrollmentComplete(data))
        else assert.throws(() => assertDeveloperEnrollmentComplete(data), /尚未完成的开发者双仓绑定/)
        for (const { repo, head } of checkouts) assert.equal(git('-C', repo, 'rev-parse', 'HEAD'), head)
        writeFileSync(registry, original)
        await activate()
      } finally { process.env.PATH = path }
      assert.deepEqual(platformDeveloper(data)?.binding, binding)
    })
  }
})

test('双仓注册与业务仓登记发布共用互斥保护', async t => {
  const root = site(t)
  const { secret } = issuePlatformAccountCode(root, 'admin', 'test', 'invite', { githubLogin: 'test-octocat' })
  const activate = provision => activatePlatformDeveloper(root, 'test', secret, 'developer-fixture-password', provision)
  const editor = openWorkspaceConfigLock(root, 'repositories.json')
  try {
    assert.equal(tryConfigLock(editor), true)
    await assert.rejects(activate(async () => assert.fail('登记发布期间不应开始绑定')), /业务仓登记正在更新/)
  } finally { closeSync(editor) }
  await activate(async (_, reserve) => {
    const publication = openWorkspaceConfigLock(root, 'repositories.json')
    try { assert.equal(tryConfigLock(publication), false) }
    finally { closeSync(publication) }
    const { confirm, heads } = reserve(binding, initial)
    for (const id of Object.keys(heads)) confirm(id, heads[id])
    return binding
  })
  const publication = openWorkspaceConfigLock(root, 'repositories.json')
  try { assert.equal(tryConfigLock(publication), true) }
  finally { closeSync(publication) }
  assert.deepEqual(platformDeveloper(root)?.binding, binding)
})

test('开发仓写入前保护本地分支、提交与草稿', async t => {
  for (const [action, change, reason] of [
    ['pull', 'checkout', /须检出 test-dev/],
    ['sync-main', 'checkout', /须检出 test-dev/],
    ['pull', 'draft', /有未提交内容/],
    ['sync-main', 'commit', /本地提交已变化/],
    ['commit', 'checkout', /须检出 test-dev/],
    ['pull', 'none'],
    ['sync-main', 'none'],
    ['commit', 'none'],
  ]) {
    await t.test(action + ' ' + change, async t => {
      const { bin, data, git, checkouts } = developerCheckouts(t)
      const [business, plugins] = checkouts
      const { repo, head, url } = business
      const localGit = (...args) => git('-C', repo, ...args)
      localGit('config', 'user.name', 'Fixture')
      localGit('config', 'user.email', 'fixture@example.invalid')
      localGit('config', 'commit.gpgSign', 'false')
      localGit('switch', '-qc', 'fixture-upstream')
      writeFileSync(join(repo, 'incoming.txt'), '来自远端的变更')
      localGit('add', 'incoming.txt')
      localGit('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', '远端新提交')
      const incoming = localGit('rev-parse', 'HEAD')
      localGit('switch', '-q', 'test-dev')
      const draft = '操作期间保存的草稿'
      const input = action === 'commit' ? { message: '提交草稿', paths: ['local-draft.txt'] } : {}
      if (action === 'commit') writeFileSync(join(repo, 'local-draft.txt'), draft)
      const { secret } = issuePlatformAccountCode(data, 'admin', 'test', 'invite', { githubLogin: 'test-octocat', adoptExisting: true })
      await activatePlatformDeveloper(data, 'test', secret, 'developer-fixture-password', async (_, reserve) => {
        reserve(binding, Object.fromEntries(checkouts.map(({ id, head }) => [id, { base: head, existing: head }])))
        return binding
      })
      const path = process.env.PATH
      writeFileSync(join(bin, 'git'), `#!${process.execPath}
const { execFileSync } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const args = process.argv.slice(2), env = { ...process.env, PATH: ${JSON.stringify(path)} }
const git = (...args) => execFileSync('git', args, { env, stdio: 'inherit' })
const change = '${change}'
if (args.includes('fetch')) {
  if (!args.includes(${JSON.stringify(url)})) throw Error('预期使用测试仓的 HTTPS 远端')
  git('update-ref', args.at(-1).split(':')[1], '${incoming}')
  if (change === 'checkout') git('switch', '-q', 'main')
  if (change === 'draft') writeFileSync('local-draft.txt', '${draft}')
  if (change === 'commit') git('-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', '并发本地提交')
} else {
  git(...args)
  if (args.includes('add') && change === 'checkout') git('switch', '-q', 'main')
}
`, { mode: 0o755 })
      process.env.PATH = bin + ':' + path
      try {
        const command = developerRepositoryCommand(data, 'platform-account:test', 'business-agents', action, input, AbortSignal.timeout(30_000))
        if (reason) await assert.rejects(command, reason)
        else await command
      } finally { process.env.PATH = path }
      assert.equal(localGit('rev-parse', 'refs/heads/main'), head)
      assert.equal(localGit('branch', '--show-current'), change === 'checkout' ? 'main' : 'test-dev')
      if (change === 'commit') {
        assert.equal(localGit('rev-parse', 'HEAD^'), head)
        assert.equal(localGit('log', '-1', '--format=%s'), '并发本地提交')
      } else if (action === 'commit' && !reason) {
        assert.equal(localGit('rev-parse', 'HEAD^'), head)
        assert.equal(localGit('log', '-1', '--format=%s'), input.message)
        assert.equal(localGit('show', 'HEAD:local-draft.txt'), draft)
      } else assert.equal(localGit('rev-parse', 'refs/heads/test-dev'), reason ? head : incoming)
      if (change === 'draft' || action === 'commit' && !!reason) {
        assert.equal(readFileSync(join(repo, 'local-draft.txt'), 'utf8'), draft)
        assert.equal(localGit('status', '--porcelain'), action === 'commit' ? 'A  local-draft.txt' : '?? local-draft.txt')
      } else assert.equal(localGit('status', '--porcelain'), '')
      if (reason || action === 'commit') assert.throws(() => readFileSync(join(repo, 'incoming.txt')), { code: 'ENOENT' })
      else assert.equal(readFileSync(join(repo, 'incoming.txt'), 'utf8'), '来自远端的变更')
      assert.equal(git('-C', plugins.repo, 'rev-parse', 'HEAD'), plugins.head)
    })
  }
})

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
  assert.throws(() => assertDeveloperEnrollmentComplete(root), /尚未完成的开发者双仓绑定/)
  await assert.rejects(withPlatformAccountChangesPaused(root, async () => assert.fail('双仓绑定未完成时不能替换安装')), /双仓绑定/)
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
  await withPlatformAccountChangesPaused(root, async () => {
    assert.throws(() => issuePlatformAccountCode(root, 'admin', username, 'reset'), /账号正在更新/)
  })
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

test('替换安装的事务回执继续保护新目录中的平台账号', t => {
  const workspace = site(t)
  const data = join(workspace, 'harness-engineering-platform-data')
  const credentials = join(data, '.hep/state/credentials')
  mkdirSync(credentials, { recursive: true })
  writeFileSync(join(workspace, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
  const freshFile = () => writeFileSync(join(credentials, 'admin.json'), JSON.stringify(newPlatformAccountFile()))
  freshFile()
  writeFileSync(installationOperationPath(workspace), '{}')
  const issue = () => issuePlatformAccountCode(data, 'admin', 'test', 'invite', { githubLogin: 'test-octocat' })
  assert.throws(issue, /平台正在替换安装/)
  renameSync(credentials, credentials + '-moved')
  mkdirSync(credentials)
  freshFile()
  assert.throws(issue, /平台正在替换安装/)
  rmSync(installationOperationPath(workspace))
  assert.ok(issue().secret)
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
