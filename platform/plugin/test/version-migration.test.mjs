import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyVersion027Migration, VERSION_027_MAPPING, version027MigrationPreview } from '../src/agents/version-migration.ts'
import { instanceDesiredSource, versionSource } from '../src/agents/version-source.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'version-migration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, content) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  const git = args => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(['init']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid'])
  const [main, partial, absent] = VERSION_027_MAPPING
  const source = `evolution/experiments/${main.from}`
  write(`${source}/change.yaml`, `agent_id: security-operations-expert\nexperiment_id: ${main.from}\n`)
  write(`${source}/candidate/harness.yaml`, 'loadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: test-agent\n  profile_patch: dsh/managed/test.patch.yml\n')
  write(`${source}/candidate/dsh/workspace/AGENTS.md`, 'fixture rules\n')
  write(`${source}/runs/run-historical/observations.md`, `historical ${main.from}\n`)
  write(`evolution/experiments/${partial.from}/candidate/fragment.txt`, 'partial source\n')
  write('agents/security-operations-expert/manifest.yaml', `agent_id: security-operations-expert\nactive_experiment: ${main.from}\n`)
  write('config/sources.json', JSON.stringify({ sources: { [main.from]: { path: `${source}/candidate` }, [partial.from]: { path: 'historical' } } }))
  git(['add', '.']); git(['commit', '-m', 'fixed source'])
  return { root, write, git, main, partial, absent, source }
}

test('迁移只包含完整固定资产，残片和缺失版本不阻塞或被补造；历史可读且重试无写入', async t => {
  const { root, main, partial, absent, source } = fixture(t)
  const preview = await version027MigrationPreview(root)
  assert.equal(preview.ready, true)
  assert.deepEqual(preview.mapping, [main])
  assert.deepEqual(preview.inventory.map(row => row.status), ['ready', 'partial', 'absent'])
  assert.ok(preview.writes.every(row => !('after' in row)))
  assert.ok(existsSync(join(root, source, 'candidate')))
  const result = await applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: preview.plan_sha256 })
  assert.equal(result.migrated, true)
  assert.equal(existsSync(join(root, source, 'candidate')), false)
  assert.equal(existsSync(join(root, `evolution/experiments/${partial.to}`)), false)
  assert.equal(existsSync(join(root, `evolution/experiments/${absent.to}`)), false)
  assert.equal(versionSource(root, main.from, preview.source_ref.slice(4)).agent_id, 'security-operations-expert')
  assert.equal(versionSource(root, main.to).agent_id, 'security-operations-expert')
  assert.equal(instanceDesiredSource(root, { source_id: `experiment:${main.from}` }), 'business:security-operations-expert')
  assert.equal(instanceDesiredSource(root, { source_id: `experiment:${main.from}`, source_ref: preview.source_ref }), 'business:security-operations-expert')
  assert.equal(readFileSync(join(root, source, 'runs/run-historical/observations.md'), 'utf8'), `historical ${main.from}\n`)
  const config = JSON.parse(readFileSync(join(root, 'config/sources.json'), 'utf8'))
  assert.equal(config.sources[main.to].path, `evolution/experiments/${main.to}/candidate`)
  assert.deepEqual(config.sources[partial.from], { path: 'historical' })
  const repeated = await version027MigrationPreview(root)
  assert.equal(repeated.ready, true)
  assert.deepEqual(repeated.moves, [])
  assert.deepEqual(repeated.writes, [])
  assert.equal((await applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: repeated.plan_sha256 })).migrated, false)
})

test('迁移保留工作稿及未跟踪源码，固定历史不受影响，也不继承验收结论', async t => {
  const { root, write, main, source } = fixture(t)
  write(`${source}/candidate/dsh/workspace/AGENTS.md`, 'parallel draft\n')
  write(`${source}/candidate/dsh/managed/new.ts`, 'export const draft = true\n')
  const plan = await version027MigrationPreview(root)
  assert.equal(plan.ready, true)
  assert.equal(plan.moves[0].candidate_dirty, true)
  assert.notEqual(plan.moves[0].candidate_sha256, plan.moves[0].archived_candidate_sha256)
  await applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: plan.plan_sha256 })
  const target = `evolution/experiments/${main.to}`
  assert.equal(readFileSync(join(root, target, 'candidate/dsh/workspace/AGENTS.md'), 'utf8'), 'parallel draft\n')
  assert.equal(readFileSync(join(root, target, 'candidate/dsh/managed/new.ts'), 'utf8'), 'export const draft = true\n')
  assert.match(readFileSync(join(root, target, 'change.yaml'), 'utf8'), /outcome: inconclusive/)
  assert.equal(spawnSync('git', ['show', `${plan.source_ref.slice(4)}:${source}/candidate/dsh/workspace/AGENTS.md`], { cwd: root, encoding: 'utf8' }).stdout, 'fixture rules\n')
})

test('dirty研究说明只提醒并继续迁移，目标冲突仍阻止迁移', async t => {
  const { root, write, main, source } = fixture(t)
  write(`${source}/change.yaml`, `agent_id: security-operations-expert\nexperiment_id: ${main.from}\nstatus: draft\n`)
  const warnings = [], originalError = console.error
  console.error = (...args) => warnings.push(args.join(' '))
  let plan
  try { plan = await version027MigrationPreview(root) } finally { console.error = originalError }
  assert.equal(plan.ready, true)
  assert.equal(plan.inventory[0].status, 'ready')
  assert.ok(warnings.some(item => /研究说明存在未提交修改/.test(item)), warnings.join('\n'))
  const result = await applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: plan.plan_sha256 })
  assert.equal(result.migrated, true)
  assert.equal(existsSync(join(root, source, 'candidate')), false)
  assert.equal(existsSync(join(root, `evolution/experiments/${main.to}/candidate`)), true)

  const conflict = fixture(t)
  conflict.write(`evolution/experiments/${conflict.main.to}/existing.txt`, 'existing target\n')
  const blocked = await version027MigrationPreview(conflict.root)
  assert.equal(blocked.ready, false)
  assert.equal(blocked.inventory[0].status, 'blocked')
  assert.match(blocked.inventory[0].reason, /目标已存在/)
  await assert.rejects(applyVersion027Migration(conflict.root, { confirmed: true, expected_plan_sha256: blocked.plan_sha256 }), /预检未通过/)
  assert.ok(existsSync(join(conflict.root, conflict.source, 'candidate/dsh/workspace/AGENTS.md')))
})

test('预览后工作稿变化拒绝迁移，保留新修改', async t => {
  const { root, write, source } = fixture(t)
  const plan = await version027MigrationPreview(root)
  write(`${source}/candidate/dsh/workspace/AGENTS.md`, 'later draft\n')
  await assert.rejects(applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: plan.plan_sha256 }), /重新预览/)
  assert.equal(readFileSync(join(root, source, 'candidate/dsh/workspace/AGENTS.md'), 'utf8'), 'later draft\n')
})

test('预览后引用变化拒绝执行，不移动 Candidate', async t => {
  const { root, write, source } = fixture(t)
  const plan = await version027MigrationPreview(root)
  write('config/sources.json', '{}')
  await assert.rejects(applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: plan.plan_sha256 }), /重新预览/)
  assert.ok(existsSync(join(root, source, 'candidate')))
})

test('迁移拒绝同号不同后缀的已有 m，预览后的主线占用也不能产生第二个 m', async t => {
  const { root, write, source } = fixture(t)
  const preview = await version027MigrationPreview(root)
  const duplicate = 'EXP-security-operations-expert-027-m-raaaaaaaaaaaa'
  write(`evolution/experiments/${duplicate}/change.yaml`, `agent_id: security-operations-expert\nexperiment_id: ${duplicate}\n`)
  const blocked = await version027MigrationPreview(root)
  assert.equal(blocked.ready, false)
  assert.match(blocked.inventory[0].reason, /不能迁移出第二个 m/)
  assert.ok(blocked.inventory[0].reason.includes(duplicate))
  await assert.rejects(applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: preview.plan_sha256 }), /重新预览/)
  await assert.rejects(applyVersion027Migration(root, { confirmed: true, expected_plan_sha256: blocked.plan_sha256 }), /预检未通过/)
  assert.ok(existsSync(join(root, source, 'candidate')))
})
