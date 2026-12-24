import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

test('冻结程序从实例包公开合同核验工作区、固定业务来源和容器名称', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-registration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'cold program'), data = join(root, 'data')
  const former = join(root, 'previous data')
  const files = [
    'packages/host/hep-instances/package.json',
    'packages/host/hep-instances/contracts/registration-identity.ts',
    'packages/host/hep-assets/contracts/business-identity.ts',
    'packages/host/hep-context/contracts/directory-layout.ts',
    'packages/host/hep-context/contracts/directory-layout-error.ts',
    'packages/host/hep-context/contracts/directory-layout-segments.ts',
    'packages/host/hep-context/contracts/business-plugin-source.ts',
    'packages/host/hep-context/contracts/installed-workspace-identity.ts',
    'packages/host/hep-context/resources/directory-layout.json',
    'packages/host/hep-context/resources/plugin-catalog.json',
    'packages/host/hep-context/contracts/workspace.ts',
    'packages/host/hep-context/contracts/strict-json.ts',
    'packages/host/hep-context/contracts/applied-platform.ts',
    'packages/host/hep-context/contracts/paths.ts',
  ]
  for (const path of files) {
    const target = join(program, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL('../../../../' + path, import.meta.url), target)
  }
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-owned', legacyRoots: [former] }))
  const probe = join(program, 'packages/host/hep-instances/probe.mjs')
  writeFileSync(probe, `
    import assert from 'node:assert/strict'
    import { workspaceOwnsInstance, instanceContainerName } from '@harness-engineering-platform/hep-instances/registration-identity'
    const [data, former] = process.argv.slice(2)
    const fixed = 'a'.repeat(40)
    const record = { asset_root: data, workspace_id: 'workspace-owned', source_id: 'business:fixture', name: 'fixture' }
    assert.equal(workspaceOwnsInstance(data, record), true)
    assert.equal(workspaceOwnsInstance(data, { ...record, asset_root: former }), true)
    assert.equal(workspaceOwnsInstance(data, { ...record, workspace_id: 'workspace-foreign' }), false)
    assert.equal(workspaceOwnsInstance(data, { ...record, asset_root: 'relative' }), false)
    const variant = { ...record, agent_id: 'fixture', source_id: 'business:fixture/variants/VAR-sample@' + fixed, source_ref: 'git:' + fixed }
    assert.equal(workspaceOwnsInstance(data, variant), true)
    assert.equal(workspaceOwnsInstance(data, { ...variant, source_ref: 'git:' + 'b'.repeat(40) }), false)
    assert.equal(workspaceOwnsInstance(data, { ...variant, agent_id: 'another' }), false)
    assert.equal(instanceContainerName(record, 'fixture'), 'fixture')
    assert.equal(instanceContainerName({ ...record, container_name: 'workspace.fixture-1' }, 'fixture'), 'workspace.fixture-1')
    assert.throws(() => instanceContainerName({ ...record, name: 'another' }, 'fixture'), /登记无效/)
    assert.throws(() => instanceContainerName({ ...record, container_name: 'group/fixture' }, 'fixture'), /登记无效/)
  `)
  const env = { ...process.env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program }
  const result = spawnSync(process.execPath, [probe, data, former], { cwd: root, env, encoding: 'utf8', timeout: 5000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr || result.stdout)
})
