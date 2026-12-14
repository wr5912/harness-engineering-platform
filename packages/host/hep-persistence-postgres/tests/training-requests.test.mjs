import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { createStore, readDatabaseUrl, sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { trainingRequestRepository } from '@harness-engineering-platform/hep-persistence-postgres/training-requests'

const postgresFixture = process.env.HEP_TEST_PERSISTENCE_PG_DIR

test('训练请求由 H14 的公开源装载，缺少连接时先拒绝', () => {
  assert.throws(() => trainingRequestRepository('/does-not-exist', ''), {
    code: 'postgres_unconfigured',
  })
})

async function fixtureCredentials(directory) {
  const fixture = await realpath(directory)
  const read = async (name, user) => {
    const path = join(fixture, name)
    assert.equal(await realpath(path), path)
    const address = new URL(readDatabaseUrl(path))
    if (user) assert.equal(address.username, user)
    assert.ok(['', 'localhost', '127.0.0.1'].includes(address.hostname))
    assert.ok([...address.searchParams.keys()].every(key => ['host', 'port'].includes(key)))
    const sockets = address.searchParams.getAll('host')
    assert.equal(sockets.length, 1)
    const socket = await realpath(sockets[0])
    assert.ok(socket.startsWith(fixture + sep), '测试只连接同批临时目录的 Unix socket')
    return { path, address, socket }
  }
  const admin = await read('admin.url')
  const app = await read('app.url', 'hep_runtime')
  assert.equal(app.socket, admin.socket)
  assert.equal(app.address.pathname, admin.address.pathname)
  assert.equal(app.address.searchParams.get('port') ?? app.address.port, admin.address.searchParams.get('port') ?? admin.address.port)
  return { admin: admin.path, app: app.path }
}

test('训练请求并发仅认领一次，重放保持任务 ID 和产物回执', { skip: !postgresFixture, timeout: 20_000 }, async t => {
  const credentials = await fixtureCredentials(postgresFixture)
  const root = await mkdtemp(join(tmpdir(), 'hep-training-requests-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = 'workspace-training-fixture-' + randomUUID()
  const moved = join(root, 'moved')
  await mkdir(moved)
  const descriptor = JSON.stringify({ schemaVersion: 1, id })
  await writeFile(join(root, 'workspace.json'), descriptor)
  await writeFile(join(moved, 'workspace.json'), descriptor)
  const db = createStore(readDatabaseUrl(credentials.admin))
  t.after(async () => {
    try {
      await sql`delete from hep.compute_training_artifacts where workspace_id = ${id}`.execute(db)
      await sql`delete from hep.compute_training_requests where workspace_id = ${id}`.execute(db)
      await sql`delete from hep.workspaces where id = ${id}`.execute(db)
    } finally { await db.destroy() }
  })
  await sql`insert into hep.workspaces(id, root, host) values (${id}, ${root}, ${hostname()})`.execute(db)

  const repo = trainingRequestRepository(root, credentials.app)
  const request = 'fixture-operation', binding = '{"input":"sample"}'
  assert.equal(await repo.get(request), undefined)
  const parallel = await Promise.all(Array.from({ length: 4 }, () => repo.prepare(request, binding)))
  const original = parallel[0]
  for (const row of parallel) assert.deepEqual(row, original)
  assert.equal(original.admitted_at, null)
  await assert.rejects(repo.prepare(request, '{"input":"changed"}'), /TRAINING_REQUEST_INPUT_CONFLICT/)

  const receipt = { job_id: original.job_id, fixture: 'result-v1' }
  await assert.rejects(repo.freezeArtifact(request, 'receipt.json', receipt), /TRAINING_ARTIFACT_CHANGED/)
  assert.equal(await repo.admit(request, '0'.repeat(64)), false)
  const claims = await Promise.all(Array.from({ length: 4 }, () => repo.admit(request, original.binding_sha256)))
  assert.equal(claims.filter(Boolean).length, 1)
  assert.equal(await repo.admit(request, original.binding_sha256), false)
  await Promise.all(Array.from({ length: 4 }, () => repo.freezeArtifact(request, 'receipt.json', receipt)))
  await assert.rejects(repo.freezeArtifact(request, 'receipt.json', { ...receipt, fixture: 'changed' }), /TRAINING_ARTIFACT_CHANGED/)
  await assert.rejects(repo.freezeArtifact(request, 'another.json', { ...receipt, job_id: randomUUID() }), /TRAINING_ARTIFACT_CHANGED/)

  const reopened = trainingRequestRepository(root, credentials.app)
  const replay = await reopened.prepare(request, binding)
  assert.equal(replay.job_id, original.job_id)
  assert.ok(replay.admitted_at instanceof Date)
  assert.equal(await reopened.admit(request, replay.binding_sha256), false)
  await reopened.freezeArtifact(request, 'receipt.json', receipt)
  const saved = await sql`select receipt from hep.compute_training_artifacts where workspace_id = ${id}`.execute(db)
  assert.deepEqual(saved.rows, [{ receipt }])

  const unregistered = trainingRequestRepository(moved, credentials.app)
  assert.equal(await unregistered.get(request), undefined)
  assert.equal(await unregistered.admit(request, replay.binding_sha256), false)
  await assert.rejects(unregistered.prepare(request, binding), /TRAINING_WORKSPACE_NOT_REGISTERED/)
  await assert.rejects(unregistered.freezeArtifact(request, 'receipt.json', receipt), /TRAINING_ARTIFACT_CHANGED/)
})
