import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const workspaceId = 'workspace-instance-import-source'
const contract = '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-import-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), legacy = join(root, 'former'), foreign = join(root, 'foreign')
  const program = join(root, 'program'), instances = join(data, '.hep/state/instances')
  mkdirSync(instances, { recursive: true })
  t.mock.property(process, 'env', { ...process.env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program,
    HARNESS_INSTANCE_STATE_ROOT: '', XDG_STATE_HOME: '' })
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId, legacyRoots: [legacy] }))
  const record = (name, change) => ({ name, asset_root: data, agent_id: 'fixture-agent', port: 18501, ...change })
  const write = (name, bytes) => {
    const path = join(instances, name, 'instance.json')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
    return path
  }
  return { data, legacy, foreign, instances, record, write }
}

test('实例预览只读当前目录，接受已登记的旧根并对原始字节排序摘要', async t => {
  const hook = registerHooks({ resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:kysely|pg)(?:\/|$)|(?:^|\/)postgres-store(?:\.ts)?$/u)
    return next(specifier, context)
  } })
  t.after(() => hook.deregister())
  const { legacyInstances, planInstanceImport, registrationRecord } = await import(contract)
  const f = fixture(t)
  const bytes = {
    'z-stopped': JSON.stringify(f.record('z-stopped', { status: 'stopping' })),
    'a-current': JSON.stringify(f.record('a-current', { status: 'running', port: 29999 }), null, 2) + '\n',
    'a-deleted': JSON.stringify(f.record('a-deleted', { status: 'deleted' })),
    'b-legacy': JSON.stringify(f.record('b-legacy', { asset_root: f.legacy, profile: 'sdk', port: null })),
  }
  const files = Object.entries(bytes).map(([name, body]) => [f.write(name, body), body])
  const source = legacyInstances(f.data)
  assert.equal(source.workspace.id, workspaceId)
  assert.deepEqual(source.workspace.legacyRoots, [f.legacy])
  const expected = createHash('sha256').update(workspaceId + '\0')
  for (const name of Object.keys(bytes).sort()) {
    expected.update(name + '\0').update(createHash('sha256').update(bytes[name]).digest()).update('\0')
  }
  const sourceDigest = expected.digest('hex')
  assert.equal(source.digest, sourceDigest)
  assert.deepEqual(planInstanceImport(f.data), {
    workspace_id: workspaceId, source_digest: sourceDigest, issues: [],
    instances: [
      { name: 'a-current', port: 29999, mode: 'explicit', status: 'running' },
      { name: 'a-deleted', port: 18501, mode: 'managed', status: 'deleted' },
      { name: 'b-legacy', port: null, mode: 'sdk', status: 'unknown' },
      { name: 'z-stopped', port: 18501, mode: 'managed', status: 'stopping' },
    ],
  })
  assert.equal(registrationRecord(f.record('b-legacy', { asset_root: f.legacy, port: 1 }), 'b-legacy', source.workspace).mode, 'explicit')
  for (const [path, body] of files) assert.equal(readFileSync(path, 'utf8'), body)
  writeFileSync(files[0][0], files[0][1] + '\n')
  assert.notEqual(planInstanceImport(f.data).source_digest, sourceDigest)
})

test('实例来源跳过无效行并保留工作区、端口以及链接错误', async t => {
  const { planInstanceImport } = await import(contract)
  const f = fixture(t)
  const accepted = f.write('a-accepted', JSON.stringify(f.record('a-accepted')))
  const duplicate = f.write('b-duplicate', JSON.stringify(f.record('b-duplicate')))
  const foreign = f.write('c-foreign', JSON.stringify(f.record('c-foreign', { asset_root: f.foreign })))
  const authority = f.write('d-owner', JSON.stringify(f.record('d-owner', { workspace_id: 'workspace-other' })))
  const invalidJson = f.write('e-json', '{missing')
  const linkedDir = join(f.instances, 'f-linked-directory')
  const linkedFile = join(f.instances, 'g-linked-file/instance.json')
  symlinkSync(dirname(accepted), linkedDir, 'dir')
  mkdirSync(dirname(linkedFile))
  symlinkSync(accepted, linkedFile)
  mkdirSync(join(f.instances, 'h-missing'))
  const plan = planInstanceImport(f.data)
  assert.deepEqual(plan.instances, [{ name: 'a-accepted', port: 18501, mode: 'managed', status: 'unknown' }])
  assert.deepEqual(plan.issues, [
    { path: duplicate, reason: '端口与实例 a-accepted 重复' },
    { path: foreign, reason: '实例名称或工作区归属与现场文件不一致' },
    { path: authority, reason: '实例名称或工作区归属与现场文件不一致' },
    { path: invalidJson, reason: '实例 JSON 无效' },
    { path: linkedDir, reason: '实例目录是符号链接' },
    { path: linkedFile, reason: '实例登记须为普通文件' },
  ])
  assert.equal(readFileSync(invalidJson, 'utf8'), '{missing')
})

test('H14 写入、切换和封存入口从本包及其基础依赖冷装载', async t => {
  const forbidden = /(?:^|\/)(?:hep-instances|hep-business-control|hep-deploy|hep-assets|platform\/store)(?:\/|$)/u
  const hook = registerHooks({ resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, forbidden)
    const result = next(specifier, context)
    assert.doesNotMatch(result.url, forbidden)
    return result
  } })
  t.after(() => hook.deregister())
  const mutations = await import('@harness-engineering-platform/hep-persistence-postgres/instance-mutations')
  for (const name of ['saveInstance', 'confirmInstanceLifecycle', 'deleteInstanceRegistration',
    'refreshInstanceGatewayProjection', 'projectInstanceGateway']) {
    assert.equal(typeof mutations[name], 'function', name)
  }
  const cutover = await import('@harness-engineering-platform/hep-persistence-postgres/instance-cutover')
  const sealing = await import('@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing')
  assert.equal(typeof cutover.importInstances, 'function')
  assert.equal(typeof cutover.activateInstanceDatabase, 'function')
  assert.equal(typeof sealing.saveSealedEvaluation, 'function')
})
