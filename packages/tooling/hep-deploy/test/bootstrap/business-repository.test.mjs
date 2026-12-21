import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { initializeWorkspace, previewWorkspace } from '../../bootstrap/workspace.ts'
import { businessSources } from '@harness-engineering-platform/hep-assets/source'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { baseBranch, branch, businessGitFixture, git, json, publish, validRelease } from './business-repository.fixture.mjs'

test('向导绑定独立业务仓，预览固定远端提交并保留个人分支及上游', async t => {
  const f = await businessGitFixture(t)
  const plan = await previewWorkspace(f.request)
  assert.equal(plan.businessRepository.baseCommit, f.commit)
  assert.equal(plan.businessRepository.branch, branch)
  assert.equal(existsSync(f.workstation), false)
  assert.equal(await initializeWorkspace(f.request, plan.revision), f.root)
  assert.equal(git(f.business, 'branch', '--show-current'), branch)
  assert.equal(git(f.business, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/' + baseBranch)
  assert.equal(git(f.business, 'rev-parse', 'HEAD'), f.commit)
  assert.equal(git(f.root, 'rev-parse', '--show-toplevel'), f.root)
  assert.equal(businessAgentsRoot(f.root), f.business)
  assert.equal(businessSources(f.root).repository, f.business)
  const file = join(f.root, 'config/repositories.json')
  const before = readFileSync(file, 'utf8')
  const [registration] = JSON.parse(before).repositories
  assert.deepEqual([registration.path, registration.ref, registration.base_ref, registration.base_commit],
    ['../business-agents', branch, baseBranch, f.commit])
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
