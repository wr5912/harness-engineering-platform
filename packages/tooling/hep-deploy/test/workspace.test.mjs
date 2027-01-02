import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { run } from '../fsutil.mts'
import { restoreRepository } from '../repository.mts'
import { copyManagerState, packWorkspace, workspaceTargets } from '../workspace.mts'
import { managerHome } from '../../../host/hep-context/contracts/manager-home.ts'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'

test('完整安装快照保留当前业务资产和 HOME，排除旧标签', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep seven repos '))
  const write = (path, content) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content) }
  const git = (path, ...args) => run('git', ['-C', path, ...args]).trim()
  const repository = (path, files, remote = 'origin') => {
    mkdirSync(path, { recursive: true }); git(path, 'init', '-b', 'main')
    git(path, 'config', 'user.name', 'fixture'); git(path, 'config', 'user.email', 'fixture@example.invalid')
    git(path, 'remote', 'add', remote, 'https://example.invalid/' + remote + '.git')
    for (const [file, content] of Object.entries(files)) write(join(path, file), content)
    git(path, 'add', '.'); git(path, 'commit', '-m', 'baseline')
  }
  try {
    const home = join(root, 'platform-manager-dsh-home'), business = join(root, 'manager-workspace/business-agents')
    const manager = join(root, 'manager-workspace')
    const developmentSkill = '.agents/skills/fixture/SKILL.md'
    repository(root, {
      '.hep/sources.json': JSON.stringify({ directory_layout_version: contract.splitWorkspace.version,
        repositories: { platform_plugins: { url: 'https://example.invalid/platform-plugins.git' },
          business_plugins: { url: 'https://example.invalid/business-plugins.git' } } }),
      'tools/hep-lab': 'control entry', 'manager-workspace/.manager-workspace': 'committed marker',
      [developmentSkill]: 'committed skill',
      '.gitignore': 'harness-engineering-platform/\nharness-engineering-platform-data/\nplatform-manager-dsh-home/\ndsh-platform-plugins/\n/manager-workspace/business-agents/\n/manager-workspace/dsh-business-plugins/\n/manager-workspace/.hep/state/\nstaging/\n',
    })
    repository(join(root, 'harness-engineering-platform'), { 'README.md': 'program root' })
    repository(join(root, 'dsh-platform-plugins'), { 'README.md': 'platform plugin source' })
    repository(join(manager, 'dsh-business-plugins'), { 'README.md': 'business plugin source' })
    repository(home, { 'profiles/harness-platform/package.json': '{}', 'AGENTS.md': 'committed', '.credentials.yaml': 'fixture-secret', '.gitignore': 'sessions/\nnode_modules/\n/plugins/subscriptions/\n' })
    const plugins = ['runtime.mjs', 'status.mjs'].map(file => `agents/example/dsh-home/profiles/web/harness-bundle/plugins/${file}`)
    const privateFile = 'agents/example/dsh-home/.credentials.yaml'
    repository(business, { 'manifest.yaml': 'schema_version: 1\nagents:\n- {agent_id: example, path: agents/example, status: active}\n',
      [privateFile]: 'fixture-private',
      ...Object.fromEntries(plugins.map(path => [path, 'export {}'])) }, 'gitlab')
    const retired = 'agents/example/dsh/managed/retired.mjs'
    write(join(business, retired), 'export {}')
    git(business, 'add', '.')
    git(business, 'commit', '-m', '固定旧版业务源码')
    git(business, 'tag', '-a', 'example-v1', '-m', 'release')
    git(business, 'rm', retired)
    writeNativeHarnessFixture(business, join(business, 'agents/example'), 'example')
    git(business, 'add', '.')
    git(business, 'commit', '-m', '启用当前原生业务源码')
    for (const file of [...plugins, privateFile]) chmodSync(join(business, file), 0o600)
    write(join(home, 'AGENTS.md'), 'uncommitted')
    chmodSync(join(home, '.credentials.yaml'), 0o644)
    write(join(home, 'sessions/saved.json'), '{}')
    write(join(home, 'plugins/subscriptions/auth.json'), 'fixture-subscription')
    write(join(home, 'plugins/subscriptions/proxy.json'), 'fixture-proxy')
    write(join(home, 'node_modules/excluded'), 'cache')
    const stray = 'handoff-fixture/draft.md'
    const tasks = ['.tmp/11111111-1111-4111-8111-111111111111/tmp/draft.md']
    write(join(manager, stray), '现场历史产物')
    for (const task of tasks) write(join(manager, task), '现场任务状态')
    write(join(manager, '.manager-workspace'), 'working marker')
    write(join(root, developmentSkill), 'working skill')
    const staging = join(root, 'staging'), data = join(root, 'harness-engineering-platform-data')
    repository(data, { 'README.md': 'data root' })
    const previous = process.env.HARNESS_MANAGER_DSH_HOME
    process.env.HARNESS_MANAGER_DSH_HOME = home
    let workspace
    const workingStage = join(root, 'staging/working')
    try {
      workspace = packWorkspace(join(root, 'harness-engineering-platform'), data, staging)
      packWorkspace(join(root, 'harness-engineering-platform'), data, workingStage, true)
      assert.equal(existsSync(join(workingStage, 'manager-workspace/.tmp')), false)
      assert.equal(readFileSync(join(staging, 'manager-workspace/.manager-workspace'), 'utf8'), 'committed marker')
      assert.equal(readFileSync(join(workingStage, 'manager-workspace/.manager-workspace'), 'utf8'), 'working marker')
      assert.equal(readFileSync(join(staging, developmentSkill), 'utf8'), 'committed skill')
      assert.equal(readFileSync(join(workingStage, developmentSkill), 'utf8'), 'working skill')
      for (const stage of [staging, workingStage]) {
        for (const path of [stray, ...tasks]) assert.equal(existsSync(join(stage, 'manager-workspace', path)), false)
      }
      assert.equal(readFileSync(join(manager, stray), 'utf8'), '现场历史产物')
      for (const task of tasks) assert.equal(readFileSync(join(manager, task), 'utf8'), '现场任务状态')
      assert.match(git(root, 'status', '--porcelain'), /\?\? manager-workspace\/handoff-fixture/)
      git(root, 'checkout', '-b', 'fixture-old-tag-source')
      git(root, 'add', join('manager-workspace', stray))
      git(root, 'commit', '-m', '越界产物进入临时分支')
      git(root, 'tag', '-a', 'fixture-old-release', '-m', 'fixture')
      git(root, 'checkout', 'main')
      git(root, 'branch', '-D', 'fixture-old-tag-source')
      const unstaged = join(staging, 'tagged')
      const oldCommit = git(root, 'rev-parse', 'fixture-old-release^{commit}')
      const control = packWorkspace(join(root, 'harness-engineering-platform'), data, unstaged).repositories[0]
      restoreRepository(unstaged, join(unstaged, 'install/repositories/control.bundle'), control.commit, control.origin)
      assert.throws(() => git(unstaged, 'cat-file', '-e', oldCommit))
      assert.equal(git(unstaged, 'tag', '--list'), '')
    }
    finally { if (previous === undefined) delete process.env.HARNESS_MANAGER_DSH_HOME; else process.env.HARNESS_MANAGER_DSH_HOME = previous }
    for (const file of plugins) {
      assert.equal(statSync(join(workingStage, 'manager-workspace/business-agents', file)).mode & 0o777, 0o644)
      assert.equal(statSync(join(business, file)).mode & 0o777, 0o600)
    }
    assert.equal(statSync(join(workingStage, 'manager-workspace/business-agents', privateFile)).mode & 0o777, 0o600)
    assert.deepEqual(workspace.repositories.map(repo => repo.name), ['control', 'manager-home', 'business'])
    const targetHome = join(staging, 'platform-manager-dsh-home')
    assert.equal(readFileSync(join(targetHome, 'AGENTS.md'), 'utf8'), 'committed')
    assert.equal(readFileSync(join(targetHome, '.credentials.yaml'), 'utf8'), 'fixture-secret')
    assert.equal(statSync(join(targetHome, '.credentials.yaml')).mode & 0o777, 0o600)
    assert.equal(statSync(join(workingStage, 'platform-manager-dsh-home/.credentials.yaml')).mode & 0o777, 0o600)
    assert.equal(statSync(join(home, '.credentials.yaml')).mode & 0o777, 0o644)
    assert.equal(existsSync(join(targetHome, 'sessions/saved.json')), false)
    assert.ok(!existsSync(join(targetHome, 'node_modules')))
    assert.equal(existsSync(join(targetHome, 'plugins/subscriptions')), false)
    assert.equal(existsSync(join(workingStage, 'platform-manager-dsh-home/plugins/subscriptions')), false)
    copyManagerState(home, targetHome)
    assert.equal(readFileSync(join(targetHome, 'sessions/saved.json'), 'utf8'), '{}')
    assert.equal(readFileSync(join(targetHome, 'plugins/subscriptions/auth.json'), 'utf8'), 'fixture-subscription')
    assert.equal(readFileSync(join(targetHome, 'plugins/subscriptions/proxy.json'), 'utf8'), 'fixture-proxy')
    const target = join(staging, 'manager-workspace/business-agents'), info = workspace.repositories[2]
    restoreRepository(target, join(staging, 'install/repositories/business.bundle'), info.commit, info.origin)
    assert.equal(git(target, 'tag', '--list'), '')
    assert.equal(existsSync(join(target, retired)), false)
    assert.throws(() => git(target, 'cat-file', '-e', git(business, 'rev-parse', 'example-v1^{commit}')))
    assert.equal(git(target, 'status', '--porcelain'), '')
    assert.equal(git(target, 'remote', 'get-url', 'origin'), info.origin)
    const env = { ...process.env, HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: home }
    const runtimeHome = managerHome(data, env)
    assert.equal(runtimeHome, home)
    assert.equal(readFileSync(join(runtimeHome, 'AGENTS.md'), 'utf8'), 'uncommitted')
    assert.equal(readFileSync(join(runtimeHome, 'sessions/saved.json'), 'utf8'), '{}')
    assert.equal(existsSync(join(home, '.hep/state/home')), false)
    assert.equal(workspaceTargets({ workspace }, '/opt/hep/harness-engineering-platform', '/opt/hep/harness-engineering-platform-data').root, '/opt/hep')
    assert.equal(workspaceTargets({ workspace }, '/opt/hep lab/harness-engineering-platform', '/opt/hep lab/harness-engineering-platform-data').root, '/opt/hep lab')
    assert.throws(() => workspaceTargets({ workspace }, '/opt/hep/program', '/opt/hep/harness-engineering-platform-data'), /平台包的程序目录/)
    assert.throws(() => workspaceTargets({ workspace }, '/opt/hep/harness-engineering-platform', '/other/data'), /平台包的数据目录/)
    for (const alias of ['program', 'data', 'workspace']) assert.equal(existsSync(join(staging, alias)), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
