import assert from 'node:assert/strict'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const require = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { sql } = require('kysely')
const fs = require('node:fs')

async function failRegistryWrite(file, attempt) {
  const rename = fs.renameSync
  let matched = false
  fs.renameSync = (source, destination) => {
    if (destination === file) {
      matched = true
      throw Object.assign(new Error('fixture registry write failure'), { code: 'EIO' })
    }
    return rename(source, destination)
  }
  syncBuiltinESMExports()
  try {
    const result = await attempt()
    assert.equal(matched, true)
    return result
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
}

export async function verifyExternalSaves({ admin, call, root, workspace, originalId, dataCommand, backup, restore, readOtherWorkspace }) {
  const registry = join(root, 'config/external-instances.json')
  const access = join(root, 'config/business-access.json')
  const list = async () => {
    const response = await call('list', {})
    assert.equal(response.ok, true, JSON.stringify(response.error))
    return response.value
  }
  const revision = async () => (await list()).revision
  const settle = requestId => call('request', { requestId })
  const newSave = async requestId => ({ revision: await revision(), requestId,
    agent: { name: '无害天气样例' }, instance: { framework: 'opencode', endpoint: 'https://forecast.invalid' } })
  const saved = async requestId => {
    const response = await settle(requestId)
    assert.equal(response.ok, true, JSON.stringify(response.error))
    assert.equal(response.value.found, true)
    return response.value.detail
  }
  const reconcile = async (pending, conflict) => {
    const expected = { pending, conflict }
    const failed = pending > 0 || conflict > 0
    const report = await dataCommand('reconcile', 'business-control')
    assert.equal(report.status, failed ? 1 : 0)
    assert.equal(report.body.authority, 'postgres')
    assert.deepEqual(report.body.external.save_intents, expected)
    assert.deepEqual(report.body.issues, [
      ...(pending ? ['外接登记有未结算保存，请在管理页核对原请求'] : []),
      ...(conflict ? ['外接登记有保存冲突，请先核对现有登记和访问策略'] : []),
    ])
    assert.doesNotMatch(JSON.stringify(report.body), /save-lost-receipt|save-third-value|forecast\.invalid/)
    const doctor = await dataCommand('doctor')
    assert.equal(doctor.status, report.status)
    const detail = failed ? doctor.body : doctor.body.value
    assert.deepEqual(detail.domains.business_control, { authority: 'postgres', status: failed ? 'discrepancy' : 'reconciled' })
    assert.deepEqual(detail.business_control, report.body)
  }
  const policyFile = () => JSON.parse(readFileSync(access, 'utf8'))
  const externalFile = () => JSON.parse(readFileSync(registry, 'utf8'))
  const intention = async requestId => (await sql`select instance_id, status
    from hep.external_save_intents where workspace_id = ${workspace} and request_id = ${requestId}`.execute(admin)).rows[0]

  const concurrent = await newSave('save-concurrent')
  const sameRequests = await Promise.all([call('save', concurrent), call('save', concurrent)])
  assert.ok(sameRequests.every(row => row.ok), JSON.stringify(sameRequests.map(row => row.error)))
  assert.equal(sameRequests[0].value.instance.id, sameRequests[1].value.instance.id)
  assert.deepEqual(sameRequests[0].value.policy.subjects, ['platform-owner'])
  assert.equal(sameRequests[0].value.instance.entryState, 'pending')
  assert.equal((await call('save', { ...concurrent, agent: { name: '另一个固定测试值' } })).error?.code, 'conflict')
  const { rows } = await sql`select id from hep.audit_events where detail->>'workspaceId' = ${workspace}
    and request_id = ${concurrent.requestId} and action = 'save'`.execute(admin)
  assert.equal(rows.length, 1)

  const lost = await newSave('save-lost-receipt')
  await sql`revoke insert on hep.audit_events from hep_app`.execute(admin)
  try { assert.equal((await call('save', lost)).error?.code, 'postgres_unavailable') }
  finally { await sql`grant insert on hep.audit_events to hep_app`.execute(admin) }
  const pending = await intention(lost.requestId)
  assert.equal(pending.status, 'pending')
  const raw = externalFile()
  const half = raw.instances.find(row => row.id === pending.instance_id)
  assert.ok(half)
  const suppressed = await list()
  assert.ok(!suppressed.instances.some(row => row.id === half.id))
  assert.ok(!suppressed.agents.some(row => row.id === half.agentId))
  const written = [registry, access].map(file => ({ inode: statSync(file).ino, bytes: readFileSync(file) }))
  await reconcile(1, 0)
  assert.deepEqual(await intention(lost.requestId), pending)
  assert.deepEqual((await readOtherWorkspace()).external.save_intents, { pending: 0, conflict: 0 })
  const archive = backup()
  assert.equal((await saved(lost.requestId)).instance.id, half.id)
  assert.equal(await intention(lost.requestId), undefined)
  await reconcile(0, 0)
  assert.deepEqual(await restore(archive.archive), archive)
  await reconcile(1, 0)
  assert.deepEqual(await intention(lost.requestId), pending)
  assert.equal((await saved(lost.requestId)).instance.id, half.id)
  assert.equal(await intention(lost.requestId), undefined)
  assert.deepEqual([registry, access].map(file => ({ inode: statSync(file).ino, bytes: readFileSync(file) })), written)

  const partial = await newSave('save-between-files')
  assert.equal((await failRegistryWrite(registry, () => call('save', partial))).error?.code, 'external_save_pending')
  const incompletelySaved = await intention(partial.requestId)
  const partialId = incompletelySaved.instance_id
  assert.equal(incompletelySaved.status, 'pending')
  assert.deepEqual(policyFile().externalInstances.find(row => row.instanceId === partialId).subjects, ['platform-owner'])
  assert.ok(!externalFile().instances.some(row => row.id === partialId))
  assert.equal((await saved(partial.requestId)).instance.id, partialId)

  const conflict = await newSave('save-third-value')
  assert.equal((await failRegistryWrite(registry, () => call('save', conflict))).error?.code, 'external_save_pending')
  const changedId = (await intention(conflict.requestId)).instance_id
  const manual = policyFile()
  manual.externalInstances = manual.externalInstances.map(row => row.instanceId === changedId ? { ...row, enabled: false } : row)
  writeFileSync(access, JSON.stringify(manual))
  const changedBytes = readFileSync(access)
  assert.equal((await settle(conflict.requestId)).error?.code, 'external_save_conflict')
  assert.equal((await intention(conflict.requestId)).status, 'conflict')
  await reconcile(0, 1)
  assert.equal((await intention(conflict.requestId)).status, 'conflict')
  assert.deepEqual(readFileSync(access), changedBytes)
  assert.ok(!(await list()).instances.some(row => row.id === changedId))

  const accessBeforeMetadata = readFileSync(access)
  const metadata = { revision: await revision(), requestId: 'save-only-metadata', instance: { id: originalId, name: '天气预报已重命名' } }
  const renamed = await call('save', metadata)
  assert.equal(renamed.value?.instance.entryState, 'enabled', JSON.stringify(renamed.error))
  assert.equal(renamed.value.instance.verification?.ok, true)
  assert.equal(renamed.value.instance.name, metadata.instance.name)
  assert.deepEqual(readFileSync(access), accessBeforeMetadata)
  const registryBeforePolicy = readFileSync(registry)
  const authorization = { revision: await revision(), requestId: 'save-only-authorization', instance: { id: originalId },
    policy: { ...renamed.value.policy, subjects: ['platform-owner'] } }
  await sql`revoke insert on hep.audit_events from hep_app`.execute(admin)
  try { assert.equal((await call('save', authorization)).error?.code, 'postgres_unavailable') }
  finally { await sql`grant insert on hep.audit_events to hep_app`.execute(admin) }
  const policyPending = (await call('detail', { id: originalId })).value.instance
  assert.equal(policyPending.entryState, 'pending')
  assert.equal(policyPending.verification?.ok, true)
  assert.equal((await saved(authorization.requestId)).instance.entryState, 'pending')
  assert.deepEqual(readFileSync(registry), registryBeforePolicy)

  const change = { revision: await revision(), requestId: 'save-old-binding', instance: { id: originalId, endpoint: 'https://changed-forecast.invalid' } }
  assert.equal((await failRegistryWrite(registry, () => call('save', change))).error?.code, 'external_save_pending')
  const guarded = (await call('detail', { id: originalId })).value.instance
  assert.equal(guarded.entryState, 'pending')
  assert.equal(guarded.verification, undefined)
  const other = { ...change, revision: await revision(), requestId: 'save-other-binding' }
  assert.equal((await call('save', other)).error?.code, 'external_other_save_pending')
  assert.equal((await call('verify', { id: originalId, revision: await revision(), requestId: 'verify-guarded' })).error?.code, 'external_save_in_progress')
  assert.equal((await call('disable', { id: originalId, revision: await revision(), requestId: 'disable-wins' })).value.instance.entryState, 'disabled')
  assert.equal((await settle(change.requestId)).error?.code, 'external_save_conflict')
  assert.equal(externalFile().instances.find(row => row.id === originalId).endpoint, 'https://weather.invalid')
  const replacement = { ...other, revision: await revision(), instance: { id: originalId, name: '完成停用后更名' } }
  assert.equal((await call('save', replacement)).value.instance.entryState, 'disabled')
  assert.equal((await settle(change.requestId)).error?.code, 'external_save_conflict')
  assert.equal((await intention(change.requestId)).status, 'superseded')
  await reconcile(0, 1)
}
