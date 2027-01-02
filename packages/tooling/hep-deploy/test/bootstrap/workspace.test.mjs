import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { initializeLocalAccount, initializeWorkspace, inspectWorkspace, previewWorkspace } from '../../bootstrap/workspace.ts'
import { createBootstrapServer } from '../../bootstrap/server.mts'
import { readBootstrapRepositoryDraft, retireBootstrapRepositoryDraft, saveBootstrapRepositoryDraft } from '../../bootstrap/repository-draft.ts'
import { temporaryDirectory } from '../../../../../tests/support/testkit.mts'

function fixture(t) {
  const directory = temporaryDirectory(t, 'bootstrap contract ')
  const previousConfigHome = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(directory, 'home', '.config')
  t.after(() => {
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousConfigHome
  })
  return { directory, root: join(directory, 'user data'), account: { username: 'basic-user', password: 'fixture-private-password' } }
}

test('文件编辑与页面发布或安装清理重叠时保留最新的磁盘配置', t => {
  const f = fixture(t)
  const name = 'bootstrap.repositories.json'
  const file = join(f.directory, 'home/.config/harness-engineering-platform', name)
  const original = { businessRepository: { url: 'https://example.invalid/original.git', baseBranch: 'main' } }
  const external = { businessRepository: { url: 'https://example.invalid/editor.git', baseBranch: 'main' } }
  const browser = { businessRepository: { url: 'https://example.invalid/browser.git', baseBranch: 'main' } }
  const { revision } = saveBootstrapRepositoryDraft({ repositories: original, revision: null })
  const move = fs.renameSync
  let races = 0
  const replaceAtPublication = () => {
    execFileSync(process.execPath, ['-e', `const fs = require('node:fs')
const file = process.argv[1], staged = file + '.file-editor'
fs.writeFileSync(staged, process.argv[2], { flag: 'wx', mode: 0o600 })
fs.renameSync(staged, file)`, file, JSON.stringify(external)])
    races++
  }
  const beforeMove = t.mock.method(fs, 'renameSync', (source, target) => {
    if (basename(String(source)) === name && String(target).endsWith('.pending')) replaceAtPublication()
    return move(source, target)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => saveBootstrapRepositoryDraft({ repositories: browser, revision }), /Git 仓库配置已变化/)
    assert.deepEqual(JSON.parse(readFileSync(file)), external)
    writeFileSync(file, JSON.stringify(original, null, 2) + '\n')
    retireBootstrapRepositoryDraft(revision)
    assert.deepEqual(JSON.parse(readFileSync(file)), external)
    assert.equal(races, 2)
  } finally {
    beforeMove.mock.restore()
    syncBuiltinESMExports()
  }
  move(file, file + '.pending')
  assert.equal(readBootstrapRepositoryDraft().repositories.businessRepository.url, external.businessRepository.url)
  assert.equal(existsSync(file + '.pending'), false)
})

test('文件编辑器使用同一配置锁时，页面拒绝并行写入', { timeout: 10_000 }, async t => {
  const f = fixture(t)
  const path = join(f.directory, 'home/.config/harness-engineering-platform/bootstrap.repositories.json')
  const settings = { repositoryUrl: 'https://example.invalid/a.git' }
  const next = { repositoryUrl: 'https://example.invalid/b.git' }
  const { revision } = saveBootstrapRepositoryDraft({ repositories: settings, revision: null })
  const editor = spawn('flock', [path + '.lock', process.execPath, '-e', `const fs = require('node:fs')
process.stdout.write('ready\\n')
process.stdin.once('data', () => fs.writeFileSync(process.argv[1], process.argv[2]))
`, path, JSON.stringify(next)], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(editor, 'close')
  t.after(() => { if (editor.exitCode === null) editor.stdin.end('收尾') })
  await once(editor.stdout, 'data')
  assert.throws(() => saveBootstrapRepositoryDraft({ repositories: settings, revision }), /Git 仓库配置正在保存/)
  editor.stdin.end('提交')
  assert.deepEqual(await exited, [0, null])
  assert.equal(readBootstrapRepositoryDraft().repositories.repositoryUrl, next.repositoryUrl)
})

test('共用账号初始化保留有效文件，拒绝损坏内容和指向外部的链接', t => {
  const f = fixture(t), file = join(f.root, '.hep/state/credentials/admin.json')
  initializeLocalAccount(f.root)
  const original = readFileSync(file, 'utf8')
  initializeLocalAccount(f.root)
  assert.equal(readFileSync(file, 'utf8'), original)
  writeFileSync(file, '{invalid')
  assert.throws(() => initializeLocalAccount(f.root), /不会覆盖/)
  assert.equal(readFileSync(file, 'utf8'), '{invalid')
  const external = join(f.directory, 'external.json')
  writeFileSync(external, original)
  rmSync(file)
  symlinkSync(external, file)
  assert.throws(() => initializeLocalAccount(f.root), /符号链接/)
  assert.equal(readFileSync(external, 'utf8'), original)
})

test('新部署由本机初始化独立管理员账号，已有账号原样读取', async t => {
  const f = fixture(t)
  await assert.rejects(() => initializeWorkspace({
    action: 'new', root: f.root, account: { username: 'admin', password: 'custom-fixture-password' },
  }), /本机命令初始化平台账号/)
  assert.equal(existsSync(f.root), false)
  await initializeWorkspace({ action: 'new', root: f.root })
  const file = join(f.root, '.hep/state/credentials/admin.json')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).accounts, [
    { username: 'admin', role: 'admin' }, { username: 'superadmin', role: 'superadmin' },
  ])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  writeFileSync(file, JSON.stringify(f.account))
  await initializeWorkspace({ action: 'existing', root: f.root })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), f.account)
})

test('新工作区预览无写入，初始化保持空业务并可复用账号，非空目录禁止覆盖', async t => {
  const f = fixture(t)
  const request = { action: 'new', root: f.root }
  const plan = await previewWorkspace(request)
  assert.equal(plan.canApply, true)
  assert.equal(plan.needsAccount, true)
  assert.equal(JSON.stringify(plan).includes(f.account.password), false)
  assert.equal(existsSync(f.root), false)
  await initializeWorkspace(request)
  assert.equal((await inspectWorkspace(f.root)).ready, true)
  assert.equal(JSON.parse(readFileSync(join(f.root, 'mcp/compositions.json'))).schema_version, '2.0')
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'mcp/manager.json'))), {
    schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' },
  })
  assert.equal(existsSync(join(f.root, '.hep/state/mcp/credentials/manager.json')), false)
  assert.equal(existsSync(join(f.root, 'config/mcp-compositions.json')), false)
  assert.equal(existsSync(join(f.root, 'agents')), false)
  assert.equal(existsSync(join(f.root, 'evolution')), false)
  assert.equal(statSync(join(f.root, '.hep/state/credentials/admin.json')).mode & 0o777, 0o600)
  await assert.rejects(() => initializeWorkspace(request), /不会覆盖/)
  const accountFile = join(f.root, '.hep/state/credentials/admin.json')
  const original = readFileSync(accountFile, 'utf8')
  await assert.rejects(initializeWorkspace({ action: 'existing', root: f.root, account: { username: 'different', password: 'discard' } }), /本机命令初始化平台账号/)
  assert.equal(readFileSync(accountFile, 'utf8'), original)
  const primary = JSON.parse(original)
  const approved = JSON.stringify({ ...primary, accounts: [...primary.accounts, { username: f.account.username, role: 'admin', legacyPassword: f.account.password }] })
  writeFileSync(accountFile, approved)
  await initializeWorkspace({ action: 'existing', root: f.root })
  assert.equal(readFileSync(accountFile, 'utf8'), approved)
  const duplicate = JSON.stringify({ ...primary, accounts: [...primary.accounts, primary.accounts[0]] })
  writeFileSync(accountFile, duplicate)
  assert.equal((await inspectWorkspace(f.root)).ready, false)
  await assert.rejects(initializeWorkspace({ action: 'existing', root: f.root }), /已有文件无效/)
  assert.equal(readFileSync(accountFile, 'utf8'), duplicate)
})

test('当前 MCP 根扩展可直接启动，旧组合目录在初始化写入前被拒绝', async t => {
  const f = fixture(t)
  await initializeWorkspace({ action: 'new', root: f.root })
  const workspace = JSON.parse(readFileSync(join(f.root, 'workspace.json')))
  const entry = 'mcp/extensions/ledger/build.mjs'
  mkdirSync(dirname(join(f.root, entry)), { recursive: true })
  writeFileSync(join(f.root, entry), '// 数据仓声明的组合编排扩展入口\n')
  workspace.extensions = [{ id: 'ledger-compositions', path: 'mcp', entry }]
  writeFileSync(join(f.root, 'workspace.json'), JSON.stringify(workspace))
  assert.equal((await inspectWorkspace(f.root)).ready, true)
  rmSync(join(f.root, 'mcp/compositions.json'))
  const previous = join(f.root, 'config/mcp-compositions.json')
  const history = JSON.stringify({ schema_version: '1.0', compositions: [] })
  writeFileSync(previous, history)
  assert.equal((await inspectWorkspace(f.root)).ready, false)
  await assert.rejects(initializeWorkspace({ action: 'existing', root: f.root }), /已有文件无效|已退役/)
  assert.equal(existsSync(join(f.root, 'mcp/compositions.json')), false)
  assert.equal(readFileSync(previous, 'utf8'), history)
})

test('已有非Git数据预览git init且保留文件，损坏身份不得静默覆盖', async t => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'config'), { recursive: true })
  writeFileSync(join(f.root, 'keep.txt'), 'existing data')
  const originalIgnore = '# 保留已有规则\nreports/\n*.llm-api-key\n!local.llm-api-key'
  writeFileSync(join(f.root, '.gitignore'), originalIgnore)
  const plan = await previewWorkspace({ action: 'existing', root: f.root })
  assert.ok(plan.plannedChanges.some(item => item.includes('git init')))
  assert.ok(plan.plannedChanges.some(item => item.includes('追加必要忽略规则')))
  await initializeWorkspace({ action: 'existing', root: f.root })
  assert.equal(readFileSync(join(f.root, 'keep.txt'), 'utf8'), 'existing data')
  const finalIgnore = readFileSync(join(f.root, '.gitignore'), 'utf8')
  assert.ok(finalIgnore.startsWith(originalIgnore + '\n/.tmp/\n/.hep/state/\n'))
  for (const file of ['.hep/state/credentials/admin.json', '.hep/state/platform-home/session.json', 'config/provider.llm-api-key']) {
    execFileSync('git', ['check-ignore', '--no-index', '--quiet', '--', file], { cwd: f.root })
  }
  assert.equal(spawnSync('git', ['check-ignore', '--no-index', '--quiet', '--', 'local.llm-api-key'], { cwd: f.root }).status, 1)
  await initializeWorkspace({ action: 'existing', root: f.root })
  assert.equal(readFileSync(join(f.root, '.gitignore'), 'utf8'), finalIgnore)
  writeFileSync(join(f.root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-test","legacyRoots":["relative"]}')
  assert.equal((await previewWorkspace({ action: 'existing', root: f.root })).canApply, false)
  await assert.rejects(() => initializeWorkspace({ action: 'existing', root: f.root }), /已有文件无效/)
})

test('克隆保留Git来源且允许凭据提交，失败不留下半成品或覆盖目标', async t => {
  const f = fixture(t), source = join(f.directory, 'source')
  mkdirSync(source)
  execFileSync('git', ['init', '--quiet', source])
  writeFileSync(join(source, 'source.txt'), 'fixed source')
  writeFileSync(join(source, '.gitignore'), 'reports/\n')
  execFileSync('git', ['add', 'source.txt', '.gitignore'], { cwd: source })
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: source })
  await initializeWorkspace({ action: 'clone', root: f.root, repositoryUrl: source })
  assert.equal(readFileSync(join(f.root, 'source.txt'), 'utf8'), 'fixed source')
  assert.ok(readFileSync(join(f.root, '.gitignore'), 'utf8').startsWith('reports/\n/.tmp/\n/.hep/state/\n'))
  execFileSync('git', ['check-ignore', '--quiet', '--', '.hep/state/credentials/admin.json'], { cwd: f.root })
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }), execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }))
  const credentialFiles = ['.env', '.env.lab', '.credentials.yaml', 'test.llm-api-key', 'service.token', 'private.key', 'certificate.pem']
  for (const file of credentialFiles) writeFileSync(join(f.root, file), 'synthetic-credential-fixture\n')
  execFileSync('git', ['add', '--', ...credentialFiles], { cwd: f.root })
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Track credential fixtures'], { cwd: f.root })
  const committed = execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim().split('\n')
  for (const file of credentialFiles) assert.ok(committed.includes(file), `${file} should be committable`)
  const failed = join(f.directory, 'failed')
  await assert.rejects(() => initializeWorkspace({ action: 'clone', root: failed, repositoryUrl: join(f.directory, 'absent') }), /克隆失败/)
  assert.equal(existsSync(failed), false)
  assert.equal(readdirSync(f.directory).some(name => name.startsWith('.harness-clone-')), false)
  await assert.rejects(() => previewWorkspace({ action: 'clone', root: failed, repositoryUrl: 'https://user:private-value@example.invalid/repo' }), error => !error.message.includes('private-value'))
})

test('克隆预览支持 HTTP GitLab 地址并沿用已有 Git 认证', async t => {
  const f = fixture(t)
  const plan = await previewWorkspace({ action: 'clone', root: f.root, repositoryUrl: 'http://gitlab.example.invalid/ai-soc/data.git' })
  assert.equal(plan.canApply, true)
  assert.equal(existsSync(f.root), false)
  await assert.rejects(() => previewWorkspace({ action: 'clone', root: f.root, repositoryUrl: 'http://user:private-value@gitlab.example.invalid/data.git' }), error => /仓库地址/.test(error.message) && !error.message.includes('private-value'))
})

test('离线新装的 Git 配置由同一草稿确认，外部改动要求重新读取', async t => {
  const f = fixture(t), resultFile = join(f.directory, 'offline-repositories.json')
  const app = await createBootstrapServer({ root: f.root, host: '127.0.0.1', port: 0, token: 'fixture-install',
    resultFile, programRoot: '/unused', installationRepositories: true })
  t.after(() => app.close())
  const authorized = await fetch(app.url + '?bootstrap=fixture-install', { redirect: 'manual' })
  assert.equal(authorized.status, 303)
  const cookie = authorized.headers.get('set-cookie').split(';')[0]
  const headers = { cookie, 'content-type': 'application/json', origin: new URL(app.url).origin }
  const post = (path, input) => fetch(app.url + 'bootstrap/' + path, { method: 'POST', headers, body: JSON.stringify(input) })
  const state = () => fetch(app.url + 'bootstrap/status', { headers: { cookie } }).then(response => response.json())
  const browserDraft = { businessRepository: { url: 'https://example.invalid/agents.git', baseBranch: 'main' } }
  assert.equal((await post('repositories', { repositories: browserDraft, revision: null })).status, 200)
  const browserRevision = (await state()).repositoryDraftRevision
  const draftPath = join(process.env.XDG_CONFIG_HOME, 'harness-engineering-platform/bootstrap.repositories.json')
  const fileDraft = { ...browserDraft, businessPluginRepository: { url: 'https://example.invalid/plugins.git', baseBranch: 'main' } }
  writeFileSync(draftPath, JSON.stringify(fileDraft))
  assert.equal((await post('apply', { repositoryDraftRevision: browserRevision })).status, 409)
  assert.equal(existsSync(resultFile), false)
  assert.equal(existsSync(f.root), false)
  const observed = await state()
  assert.deepEqual(observed.businessPluginRepository, fileDraft.businessPluginRepository)
  assert.equal((await post('apply', { repositoryDraftRevision: observed.repositoryDraftRevision })).status, 200)
  assert.deepEqual(JSON.parse(readFileSync(resultFile, 'utf8')), { root: f.root, repositoryDraftRevision: observed.repositoryDraftRevision })
  assert.deepEqual(JSON.parse(readFileSync(draftPath, 'utf8')), fileDraft)
  assert.equal(existsSync(f.root), false)
})

test('初始化HTTP要求一次性入口和同源写，prepare失败可重试且成功交接实际根', async t => {
  const f = fixture(t), home = join(f.directory, 'home'), oldHome = process.env.HOME
  process.env.HOME = home
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome })
  let attempts = 0
  const resultFile = join(f.directory, 'result.json')
  const app = await createBootstrapServer({ root: f.root, host: '127.0.0.1', port: 0, token: 'fixture-once', resultFile, programRoot: '/unused', prepare: async root => { assert.equal(root, f.root); if (++attempts === 1) throw new Error('fixture prepare failure') } })
  t.after(() => app.close())
  const page = await (await fetch(app.url)).text()
  assert.match(page, /account-recover --username admin/)
  assert.doesNotMatch(page, /admin123|superadmin123/)
  assert.doesNotMatch(page, /<input[^>]+type="password"/)
  assert.equal((await fetch(app.url + 'bootstrap/status')).status, 401)
  const authorized = await fetch(app.url + '?bootstrap=fixture-once', { redirect: 'manual' })
  assert.equal(authorized.status, 303)
  const cookie = authorized.headers.get('set-cookie').split(';')[0]
  const headers = { cookie, 'content-type': 'application/json', origin: new URL(app.url).origin }
  const draftPath = join(process.env.XDG_CONFIG_HOME, 'harness-engineering-platform/bootstrap.repositories.json')
  const draftEndpoint = app.url + 'bootstrap/repositories'
  const initialDraft = { repositories: { repositoryUrl: 'http://gitlab.example.invalid/ai-soc/data.git' }, revision: null }
  const blockedDraft = await fetch(draftEndpoint, { method: 'POST', headers: { ...headers, origin: 'http://elsewhere.invalid' }, body: JSON.stringify(initialDraft) })
  assert.equal(blockedDraft.status, 403)
  assert.equal(existsSync(draftPath), false)
  const saved = await fetch(draftEndpoint, { method: 'POST', headers, body: JSON.stringify(initialDraft) })
  assert.equal(saved.status, 200)
  const { repositoryDraftRevision } = await saved.json()
  assert.equal(statSync(draftPath).mode & 0o777, 0o600)
  const edited = { repositoryUrl: 'http://gitlab.example.invalid:8080/another/data.git' }
  writeFileSync(draftPath, JSON.stringify(edited))
  const observed = await (await fetch(app.url + 'bootstrap/status', { headers: { cookie } })).json()
  assert.equal(observed.repositoryUrl, edited.repositoryUrl)
  assert.notEqual(observed.repositoryDraftRevision, repositoryDraftRevision)
  const staleDraft = await fetch(draftEndpoint, { method: 'POST', headers, body: JSON.stringify({ ...initialDraft, revision: repositoryDraftRevision }) })
  assert.equal(staleDraft.status, 400)
  assert.match((await staleDraft.json()).error, /重新读取状态/)
  assert.deepEqual(JSON.parse(readFileSync(draftPath, 'utf8')), edited)
  const input = { action: 'new', root: f.root, previewRevision: (await previewWorkspace({ action: 'new', root: f.root })).revision }
  const denied = await fetch(app.url + 'bootstrap/apply', { method: 'POST', headers: { ...headers, origin: 'http://elsewhere.invalid' }, body: JSON.stringify(input) })
  assert.equal(denied.status, 403)
  assert.equal(existsSync(f.root), false)
  const custom = await fetch(app.url + 'bootstrap/apply', { method: 'POST', headers, body: JSON.stringify({ ...input, account: f.account }) })
  assert.equal(custom.status, 400)
  assert.match((await custom.json()).error, /本机命令初始化平台账号/)
  assert.equal(existsSync(f.root), false)
  assert.equal(attempts, 0)
  const failure = await fetch(app.url + 'bootstrap/apply', { method: 'POST', headers, body: JSON.stringify(input) })
  assert.equal(failure.status, 400)
  assert.equal((await failure.json()).error, 'fixture prepare failure')
  assert.deepEqual(JSON.parse(readFileSync(draftPath, 'utf8')), edited)
  const file = join(f.root, '.hep/state/credentials/admin.json')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).accounts, [
    { username: 'admin', role: 'admin' }, { username: 'superadmin', role: 'superadmin' },
  ])
  assert.equal(existsSync(resultFile), false)
  const state = await (await fetch(app.url + 'bootstrap/status', { headers: { cookie } })).json()
  assert.equal(state.phase, 'idle')
  assert.equal(JSON.stringify(state).includes(f.account.password), false)
  writeFileSync(join(f.root, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/', platform: '/review/' }))
  const customSite = await (await fetch(app.url + 'bootstrap/status', { headers: { cookie } })).json()
  assert.equal(customSite.normalUrl, '/review/')
  const success = await fetch(app.url + 'bootstrap/apply', { method: 'POST', headers, body: JSON.stringify({ action: 'existing', root: f.root, previewRevision: (await previewWorkspace({ action: 'existing', root: f.root })).revision }) })
  assert.equal(success.status, 200)
  assert.equal((await success.json()).normalUrl, '/review/')
  assert.equal(existsSync(draftPath), false)
  assert.deepEqual(JSON.parse(readFileSync(resultFile, 'utf8')), { root: f.root })
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.config/harness-engineering-platform/workspace.json'), 'utf8')), { assetRoot: f.root })
  assert.equal(attempts, 2)
})

test('克隆的扩展必须先盘点再确认，预览后源码变化阻止装载', async t => {
  const f = fixture(t), source = join(f.directory, 'extension source'), oldHome = process.env.HOME
  process.env.HOME = join(f.directory, 'home')
  const oldProgram = process.env.HARNESS_PROGRAM_ROOT
  process.env.HARNESS_PROGRAM_ROOT = join(f.directory, 'program')
  const entry = join(process.env.HARNESS_PROGRAM_ROOT, 'platform/extensions/basic/build.mjs')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(join(dirname(entry), '../entries.json'), '{}\n')
  writeFileSync(entry, '// 平台中的扩展构建入口\n')
  writeFileSync(join(dirname(entry), '../entries.json'), '{}\n')
  t.after(() => { if (oldProgram === undefined) delete process.env.HARNESS_PROGRAM_ROOT; else process.env.HARNESS_PROGRAM_ROOT = oldProgram })
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome })
  mkdirSync(join(source, 'extensions/basic'), { recursive: true })
  writeFileSync(join(source, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-basic', extensions: [{ id: 'basic', path: 'extensions/basic' }] }))
  writeFileSync(join(source, 'extensions/basic/config.json'), '{}')
  execFileSync('git', ['init', '--quiet', source])
  execFileSync('git', ['add', '.'], { cwd: source })
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: source })
  let prepared = 0
  const resultFile = join(f.directory, 'result.json')
  const app = await createBootstrapServer({ root: f.root, host: '127.0.0.1', port: 0, token: 'once', resultFile, programRoot: '/unused', prepare: async () => { prepared++ } })
  t.after(() => app.close())
  const authorized = await fetch(app.url + '?bootstrap=once', { redirect: 'manual' })
  const headers = { cookie: authorized.headers.get('set-cookie').split(';')[0], origin: new URL(app.url).origin, 'content-type': 'application/json' }
  const post = (endpoint, input) => fetch(app.url + 'bootstrap/' + endpoint, { method: 'POST', headers, body: JSON.stringify(input) })
  const clone = { action: 'clone', root: f.root, repositoryUrl: source }
  const first = await (await post('preview', clone)).json()
  const cloned = await (await post('apply', { ...clone, previewRevision: first.revision })).json()
  assert.equal(cloned.requiresReview, true)
  assert.equal(cloned.extensions[0].id, 'basic')
  assert.equal(prepared, 0)
  assert.equal(existsSync(resultFile), false)
  const existing = { action: 'existing', root: f.root }
  const reviewed = await (await post('preview', existing)).json()
  writeFileSync(entry, '// 更新平台中的扩展构建入口。\n')
  const stale = await post('apply', { ...existing, previewRevision: reviewed.revision })
  assert.equal(stale.status, 400)
  assert.equal(prepared, 0)
  const latest = await (await post('preview', existing)).json()
  assert.notEqual(latest.revision, reviewed.revision)
  assert.equal((await post('apply', { ...existing, previewRevision: latest.revision })).status, 200)
  assert.equal(prepared, 1)
})
