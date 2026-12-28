import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { initializeWorkspace, previewWorkspace } from '../../bootstrap/workspace.ts'
import { businessSources } from '@harness-engineering-platform/hep-assets/source'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { requireLayoutIdentity, requireWorkspaceBootstrapSeed, workspaceDirectoryLayout, isDeclaredDirectory } from '@harness-engineering-platform/hep-context/directory-layout'
import { pendingSourceBootstrap, sourceBootstrapServicePath } from '../../bootstrap/source-layout.mts'
import { baseBranch, businessGitFixture, git, json, publish, validRelease } from './business-repository.fixture.mjs'

test('真实控制根只在首次向导暂缓计划导入的仓，完成后恢复完整校验', async t => {
  const f = await businessGitFixture(t)
  const plugin = f.addBusinessPlugins()
  const workspace = f.workstation
  const program = join(workspace, 'harness-engineering-platform')
  const manager = join(workspace, 'manager-workspace')
  const data = join(workspace, 'harness-engineering-platform-data')
  const business = join(manager, 'business-agents')
  const businessPlugins = join(manager, 'dsh-business-plugins')
  for (const directory of [workspace, program, join(workspace, 'platform-manager-dsh-home'), join(workspace, 'dsh-platform-plugins')]) {
    mkdirSync(directory, { recursive: true })
    git(directory, 'init', '-q')
  }
  for (const directory of [manager, join(workspace, '.hep'), join(workspace, 'tools')]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(workspace, 'tools/hep-lab'), 'fixture')
  writeFileSync(join(manager, '.manager-workspace'), 'fixture')
  json(join(workspace, '.hep/sources.json'), { directory_layout_version: 3, repositories: {
    platform_plugins: { url: 'https://example.invalid/platform.git' }, business_plugins: { url: 'https://example.invalid/business.git' },
  } })
  assert.deepEqual([...requireWorkspaceBootstrapSeed(workspace).pending], ['data', 'business', 'businessPlugins'])
  assert.throws(() => requireLayoutIdentity(workspace), /缺少仓库根/)
  const request = { ...f.request, root: data }
  await assert.rejects(previewWorkspace(request, program), /首次引导须选择缺少的仓库.*dsh-business-plugins/)
  await assert.rejects(previewWorkspace({ ...request, root: join(workspace, 'wrong') }, program), /首次引导的数据仓路径/)
  assert.equal(existsSync(data), false)
  assert.equal(existsSync(business), false)
  assert.equal(existsSync(businessPlugins), false)
  const complete = { ...request, businessPluginRepository: plugin.request }
  const invalid = await previewWorkspace(complete, program)
  json(join(f.source, 'release-manifest.yaml'), { invalid: true })
  publish(f.source, 'invalid candidate')
  await assert.rejects(initializeWorkspace(complete, invalid.revision, program), /变化.*重新预览/)
  const badAssets = await previewWorkspace(complete, program)
  await assert.rejects(initializeWorkspace(complete, badAssets.revision, program), /业务资产合同/)
  assert.equal(existsSync(data), false)
  assert.equal(existsSync(business), false)
  assert.equal(existsSync(businessPlugins), false)

  validRelease(f.source)
  const expected = publish(f.source, 'restore valid release')
  const accepted = await previewWorkspace(complete, program)
  await initializeWorkspace(complete, accepted.revision, program)
  assert.equal(requireLayoutIdentity(workspace), workspace)
  assert.equal(git(business, 'rev-parse', 'HEAD'), expected)
  assert.equal(git(businessPlugins, 'rev-parse', 'HEAD'), plugin.commit)
  assert.equal(pendingSourceBootstrap(program), undefined)
  const provisional = sourceBootstrapServicePath(program)
  json(join(provisional, '.hep/state/platform-service/state.json'), {
    phase: 'initializing', bootstrapTarget: data, dataRoot: provisional, programRoot: program, pid: 999999,
  })
  assert.equal(pendingSourceBootstrap(program).root, workspace)
  json(join(data, '.hep/state/platform-service/state.json'), {
    phase: 'initializing', bootstrapTarget: data, dataRoot: data, programRoot: program, pid: 999999,
  })
  rmSync(provisional, { recursive: true })
  assert.equal(pendingSourceBootstrap(program).root, workspace)
  json(join(data, '.hep/state/platform-service/state.json'), {
    phase: 'running', dataRoot: data, programRoot: program, pid: 999999,
  })
  renameSync(business, join(manager, 'old-business'))
  assert.equal(pendingSourceBootstrap(program), undefined)
  assert.throws(() => requireLayoutIdentity(workspace), /business-agents.*缺少仓库根/)
})

test('向导绑定独立业务仓，预览固定远端提交并保留个人分支及上游', async t => {
  const f = await businessGitFixture(t)
  const plan = await previewWorkspace(f.request)
  assert.equal(plan.businessRepository.baseCommit, f.commit)
  assert.equal(plan.businessRepository.branch, baseBranch)
  assert.equal(existsSync(f.workstation), false)
  assert.equal(await initializeWorkspace(f.request, plan.revision), f.root)
  assert.equal(git(f.business, 'branch', '--show-current'), baseBranch)
  assert.equal(git(f.business, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/' + baseBranch)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
  assert.equal(git(f.root, 'rev-parse', '--show-toplevel'), f.root)
  assert.equal(businessAgentsRoot(f.root), f.business)
  assert.equal(businessSources(f.root).repository, f.business)
  const file = join(f.root, 'config/repositories.json')
  const before = readFileSync(file, 'utf8')
  const [registration] = JSON.parse(before).repositories
  assert.deepEqual([registration.path, registration.ref, registration.base_ref, registration.base_commit],
    ['../business-agents', baseBranch, baseBranch, f.commit])
  const existing = { ...f.request, action: 'existing' }
  assert.equal(await initializeWorkspace(existing), f.root)
  assert.equal(readFileSync(file, 'utf8'), before)
  git(f.business, 'branch', '--unset-upstream')
  await assert.rejects(previewWorkspace(existing), /显式设置.*上游/)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('远端漂移、错误来源和无效业务资产在发布前保留目标', async t => {
  const f = await businessGitFixture(t)
  const plan = await previewWorkspace(f.request)
  json(join(f.source, 'revision.json'), { revision: 'updated' })
  publish(f.source, 'changed')
  await assert.rejects(initializeWorkspace(f.request, plan.revision), /变化.*重新预览/)
  assert.equal(existsSync(f.workstation), false)

  mkdirSync(f.business, { recursive: true })
  writeFileSync(join(f.business, 'keep.txt'), 'other checkout')
  await assert.rejects(previewWorkspace(f.request), /独立 Git 工作树/)
  assert.equal(readFileSync(join(f.business, 'keep.txt'), 'utf8'), 'other checkout')
  assert.equal(existsSync(f.root), false)

  json(join(f.source, 'release-manifest.yaml'), { wrong: 'asset' })
  publish(f.source, 'invalid')
  const root = join(f.workstation, 'split', 'harness-engineering-platform-data')
  json(join(dirname(root), '.hep/sources.json'), { directory_layout_version: 3 })
  const split = { ...f.request, root }
  const next = await previewWorkspace(split)
  await assert.rejects(initializeWorkspace(split, next.revision), /release-manifest\.yaml.*业务资产合同/)
  assert.equal(existsSync(root), false)
  const target = join(dirname(root), 'manager-workspace/business-agents')
  assert.equal(existsSync(target), false)
  validRelease(f.source)
  const commit = publish(f.source, 'restore')
  const restored = await previewWorkspace(split)
  assert.equal(await initializeWorkspace(split, restored.revision), root)
  assert.equal(businessAgentsRoot(root), target)
  assert.equal(git(target, 'rev-parse', 'HEAD'), commit)
  const [entry] = JSON.parse(readFileSync(join(root, 'config/repositories.json'), 'utf8')).repositories
  assert.equal(entry.path, '../manager-workspace/business-agents')
})

test('分离布局的向导同时接入两仓，拒绝平台插件源码并保留已有工作树', async t => {
  const f = await businessGitFixture(t)
  const plugins = f.addBusinessPlugins({ scope: '@hep-platform' })
  const root = join(f.workstation, 'harness-engineering-platform-data')
  const pluginPath = 'manager-workspace/dsh-business-plugins'
  const platform = join(f.workstation, 'dsh-platform-plugins')
  json(join(f.workstation, '.hep/sources.json'), { directory_layout_version: 3 })
  json(join(platform, 'keep.json'), { keep: true })
  const request = { ...f.request, root, businessPluginRepository: plugins.request }
  const invalid = await previewWorkspace(request)
  await assert.rejects(initializeWorkspace(request, invalid.revision), /业务插件包名称或依赖锁无效/)
  assert.equal(existsSync(root), false)
  assert.equal(existsSync(f.business), false)
  assert.equal(existsSync(join(f.workstation, pluginPath)), false)

  json(join(plugins.source, plugins.packagePath, 'package.json'), { name: '@hep-business/example', version: '1.0.0', exports: './index.mjs' })
  const commit = publish(plugins.source, 'set business package scope')
  const plan = await previewWorkspace(request)
  assert.equal(plan.businessRepository.baseCommit, f.commit)
  assert.equal(plan.businessPluginRepository.baseCommit, commit)
  await initializeWorkspace(request, plan.revision)
  const [business, plugin] = JSON.parse(readFileSync(join(root, 'config/repositories.json'), 'utf8')).repositories
  assert.equal(business.id, 'business-agents')
  assert.deepEqual([plugin.id, plugin.path, plugin.base_commit], ['dsh-business-plugins', '../' + pluginPath, commit])
  assert.equal(git(join(f.workstation, pluginPath), 'rev-parse', 'HEAD'), commit)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
  assert.equal(workspaceDirectoryLayout(f.workstation).plugins, false)
  assert.equal(isDeclaredDirectory(pluginPath, 'workspace', f.workstation), true)
  assert.deepEqual(JSON.parse(readFileSync(join(platform, 'keep.json'), 'utf8')), { keep: true })

  const checkout = join(f.workstation, pluginPath)
  renameSync(checkout, join(dirname(f.workstation), 'saved-business-plugins'))
  const installed = workspaceDirectoryLayout(f.workstation)
  assert.equal(installed.optionalBusinessPlugin, false)
  assert.equal(Object.hasOwn(installed.repositories, 'businessPlugins'), false)
  mkdirSync(checkout)
  json(join(root, 'config/repositories.json'), { schemaVersion: 1, repositories: [business] })
  assert.equal(isDeclaredDirectory(pluginPath, 'workspace', f.workstation), false)
})
