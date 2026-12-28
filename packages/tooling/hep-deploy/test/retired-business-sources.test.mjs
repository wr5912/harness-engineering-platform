import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { createStore, readDatabaseUrl, sql } from '../../../host/hep-persistence-postgres/contracts/postgres-store.ts'
import { scopedManagedProject } from '../../../runtime/hep-business-runtime/adapter/managed-instance-target.mts'
import { installRegistryPackages } from '../../../../tests/support/postgres-program-contracts.mjs'
import { compareBusinessSources } from '../business-source-impact.mts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '../postgres-core.mts'
import { run } from '../fsutil.mts'
import { sha256Text } from '../manifest.mts'
import { confirmRetiredBusinessSources, finishSourceRetirement, pendingSourceRetirement, planRetiredBusinessSources,
  purgeRetiredBusinessSources } from '../retired-business-sources.mts'

test('全量替换判定离线固定版本，单仓追加保留本机对象', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-retired-source-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (p, ...args) => run('git', ['-C', p, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args]).trim()
  function repo(name, text) {
    const path = join(root, name), assets = join(path, 'agents/alpha')
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, 'harness.yaml'), text)
    git(path, 'init', '-b', 'main')
    git(path, 'config', 'user.email', 'test@example.invalid')
    git(path, 'config', 'user.name', 'fixture')
    git(path, 'add', '.')
    git(path, 'commit', '-m', 'fixtures')
    return path
  }
  const before = repo('before', '旧版本'), after = repo('after', '当前版本')
  const commit = git(before, 'rev-parse', 'HEAD'), sourceId = `business:alpha@${commit}`
  const registration = { name: 'zz-test-alpha', agent_id: 'alpha', source_id: sourceId, instance_id: 'd'.repeat(32), source_ref: `git:${commit}` }
  const selections = [{ sourceId, identity: { id: 'alpha', tag: commit }, registration },
    { sourceId: 'business:alpha', identity: { id: 'alpha' }, registration: { name: 'worktree-instance' } }]
  assert.deepEqual(compareBusinessSources(before, after, selections, true), { retired: [], blocked: [] })
  assert.deepEqual(compareBusinessSources(before, after, selections).retired, [
    { name: registration.name, instanceId: registration.instance_id, agent: 'alpha', source: sourceId, fixedSource: sourceId, commit },
  ])
  assert.equal(compareBusinessSources(after, before, selections).blocked.length, 1)
})

const docker = (...args) => run('docker', args).trim()
function isolatedRetirement(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-retired-source-postgres-'))
  const prefix = join(root, 'program'), data = join(root, 'data')
  mkdirSync(prefix)
  mkdirSync(data)
  const workspace = 'workspace-zz-test-' + randomUUID()
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const source = { workspaceId: workspace, prefix, dataRoot: data, home: join(root, 'home'), roots: [{ id: 'workspace', path: root }] }
  const local = corePostgresPaths(data)
  installRegistryPackages(prefix)
  const image = 'postgres:17-alpine'
  const resources = { volumes: [], containers: [] }
  let db
  t.after(async () => {
    await db?.destroy()
    for (const id of resources.containers) spawnSync('docker', ['container', 'rm', '--force', id], { stdio: 'ignore' })
    for (const name of resources.volumes) spawnSync('docker', ['volume', 'rm', name], { stdio: 'ignore' })
    try {
      purgeCorePostgres(local, image)
      assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  return { root, data, workspace, source, local, image, resources, async connect() {
    setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + local.appUrlFile, 'HEP_INSTANCE_PG_ENABLED=true'] })
    assert.equal((await initializeCorePostgres(prefix, data, image)).status.state, 'ready')
    db = createStore(readDatabaseUrl(local.adminUrlFile))
    await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${data}, ${hostname()})`.execute(db)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${workspace}, 'instances', ${'1'.repeat(64)}, 0, now())`.execute(db)
    return db
  } }
}

async function addInstance(fixture, db, name, instanceId, commit) {
  const { data, workspace } = fixture
  const directory = workspaceLocalPath(data, 'instances', name)
  const home = join(directory, 'dsh-home'), project = scopedManagedProject(name, workspace)
  const selector = 'business:alpha@' + commit
  const payload = { name, project, workspace_id: workspace, asset_root: data, agent_id: 'alpha', instance_id: instanceId, profile: 'web',
    source_id: selector, source_ref: 'git:' + commit, home_directory: home }
  await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
    values (${instanceId}, ${workspace}, ${name}, 'alpha', 'managed', 'stopped', ${JSON.stringify(payload)}::jsonb)`.execute(db)
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'session.json'), '会话 fixture')
  return { target: { name, instanceId, agent: 'alpha', source: selector, fixedSource: selector, commit }, directory, home, project }
}

async function addEvidence(fixture, db, retired, kept) {
  const { data, workspace } = fixture
  const runId = () => 'run-' + randomUUID()
  const [first, second, variant] = [runId(), runId(), runId()]
  const sources = [[first, retired.target.commit, retired.target.source], [second, kept.target.commit, kept.target.source],
    [variant, retired.target.commit, 'business:alpha/variants/variant-sibling@' + retired.target.commit]]
  for (const [id, commit, source] of sources) {
    const manifest = JSON.stringify({ source_id: source })
    await sql`insert into hep.runs (id, workspace_id, run_key, agent_id, harness_commit, dataset_ref, status, manifest)
      values (${id}, ${workspace}, ${id}, 'alpha', ${commit}, '{}'::jsonb, 'completed', ${manifest}::jsonb)`.execute(db)
  }
  const artifacts = ['单 Run 原件', '共用原件'].map(content => {
    const sha = sha256Text(content), path = `evaluation/${workspace}/${sha}`
    const absolute = workspaceLocalPath(data, 'artifacts', path)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, content)
    return { path, sha, absolute, bytes: Buffer.byteLength(content) }
  })
  for (const artifact of artifacts) {
    await sql`insert into hep.artifacts (id, sha256, rel_path, bytes, retention_class, owner_kind, owner_id)
      values (${artifact.sha}, ${artifact.sha}, ${artifact.path}, ${artifact.bytes}, 'evaluation', 'evaluation_workspace', ${workspace})`.execute(db)
    await sql`insert into hep.evaluation_run_files (run_id, path, artifact_id, mode)
      values (${first}, ${artifact.sha}, ${artifact.sha}, 420)`.execute(db)
  }
  await sql`insert into hep.evaluation_run_files (run_id, path, artifact_id, mode)
    values (${second}, 'shared', ${artifacts[1].sha}, 420)`.execute(db)
  return { first, second, variant, artifacts }
}

test('真实 PostgreSQL 和专属卷永久清除可续跑并保留共用证据', { timeout: 120_000 }, async t => {
  if (spawnSync('docker', ['image', 'inspect', 'postgres:17-alpine'], { stdio: 'ignore' }).status !== 0) return t.skip('缺少隔离用 PostgreSQL 镜像')
  const fixture = isolatedRetirement(t)
  const db = await fixture.connect()
  const retired = await addInstance(fixture, db, 'zz-test-retired', '1'.repeat(32), 'a'.repeat(40))
  const kept = await addInstance(fixture, db, 'zz-test-kept', '2'.repeat(32), 'b'.repeat(40))
  const evidence = await addEvidence(fixture, db, retired, kept)
  const labels = ['--label', 'io.hep.workspace=' + fixture.workspace, '--label', 'io.hep.instance=' + retired.target.name,
    '--label', 'com.docker.compose.project=' + retired.project]
  const volume = docker('volume', 'create', ...labels, retired.project + '-test-volume')
  fixture.resources.volumes.push(volume)
  const container = docker('create', ...labels, '--mount', `type=volume,source=${volume},target=/fixture`,
    '--entrypoint', '/bin/true', fixture.image)
  fixture.resources.containers.push(container)
  const scope = { source: fixture.source, targetRoot: fixture.root, packageSha256: '3'.repeat(64) }
  const unverified = join(fixture.data, 'evolution/runs/run-' + randomUUID())
  mkdirSync(unverified, { recursive: true })
  await assert.rejects(planRetiredBusinessSources(scope, [retired.target]), /未完成对账/)
  assert.equal(existsSync(retired.directory), true)
  rmSync(unverified, { recursive: true })
  const plan = await planRetiredBusinessSources(scope, [retired.target])
  assert.deepEqual(plan.database.artifacts.map(row => row.sha256), [evidence.artifacts[0].sha])
  await assert.rejects(confirmRetiredBusinessSources(plan, 'different-digest'), /与本次预览一致/)
  assert.equal(pendingSourceRetirement(scope), undefined)
  assert.equal(existsSync(retired.directory), true)

  await assert.rejects(purgeRetiredBusinessSources(scope, plan, { quiesce() { throw Error('模拟中断') } }), /模拟中断/)
  assert.equal(pendingSourceRetirement(scope).phase, 'confirmed')
  assert.equal(docker('inspect', '--format', '{{.Id}}', container), container)
  assert.equal(existsSync(evidence.artifacts[0].absolute), true)
  await purgeRetiredBusinessSources(scope, plan, { resume: true, quiesce() {} })
  await purgeRetiredBusinessSources(scope, plan, { resume: true, quiesce() {} })
  assert.equal(pendingSourceRetirement(scope).phase, 'complete')
  assert.equal(existsSync(retired.directory), false)
  assert.equal(existsSync(kept.directory), true)
  assert.equal(existsSync(evidence.artifacts[0].absolute), false)
  assert.equal(existsSync(evidence.artifacts[1].absolute), true)
  assert.ok(!docker('volume', 'ls', '-q').split('\n').includes(volume))
  assert.ok(!docker('ps', '-aq', '--no-trunc').split('\n').includes(container))
  assert.deepEqual((await sql`select name from hep.instances`.execute(db)).rows, [{ name: kept.target.name }])
  assert.deepEqual(new Set((await sql`select run_key from hep.runs`.execute(db)).rows.map(row => row.run_key)),
    new Set([evidence.second, evidence.variant]))
  assert.equal((await sql`select count(*)::int as count from hep.audit_events where action = 'purge_retired_source'`.execute(db)).rows[0].count, 1)
  finishSourceRetirement(scope)
  assert.equal(pendingSourceRetirement(scope), undefined)
})
