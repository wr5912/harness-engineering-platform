import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { initInstanceWorkspace } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { runDockerProbe } from '../../../../host/hep-context/contracts/docker-probe.ts'
import { platformEnvPath, setEnvironment } from '../../../../host/hep-context/contracts/environment.ts'
import { workspaceLocalPath } from '../../../../host/hep-context/contracts/paths.ts'
import { planDocker, removeDocker } from '../../gc-docker.mts'
import { runGc, storageReport } from '@harness-engineering-platform/hep-deploy/storage-gc'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres, stopCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { createGitWorkspaceFixture } from '../../../../../tests/support/testkit.mts'

const require = createRequire(new URL('../plugin/package.json', import.meta.url))
const { sql } = require('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const postgres = process.env.HEP_TEST_POSTGRES_IMAGE
const runtime = process.env.HARNESS_TEST_DSH_IMAGE
const hep = fileURLToPath(new URL('../../../../../apps/cli/hep.mts', import.meta.url))

function fixture(t: TestContext, cleanup = true) {
  const root = mkdtempSync(join(tmpdir(), 'hep-gc-runtime-'))
  const { programRoot, dataRoot, controlRoot } = createGitWorkspaceFixture(root)
  const workspace = `workspace-gc-${randomUUID()}`
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  if (cleanup) t.after(() => rmSync(root, { force: true, recursive: true }))
  return { root, programRoot, dataRoot, controlRoot, workspace }
}

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

test('Docker 回收在枚举资源和登记回执前校验工作区目录合同', async t => {
  const roots = fixture(t)
  mkdirSync(join(roots.dataRoot, 'unexpected'))
  await assert.rejects(runGc({ ...roots, apply: true }), /unexpected.*目录未在合同登记/)
  assert.equal(existsSync(workspaceLocalPath(roots.dataRoot, 'gc-runs')), false)
})

test('统一入口按类标注逻辑容量与安装阈值，并保留符号链接和硬链接边界', t => {
  const roots = fixture(t)
  const evidence = put(join(roots.controlRoot, '.hep/evidence/report.json'), 'evidence')
  put(workspaceLocalPath(roots.dataRoot, 'browser-inspections', '470bb12b-aff7-4087-a5a8-62f2ac059704', 'host-result.json'), '{}')
  const run = put(join(roots.dataRoot, 'evolution/runs/run-fixture/run.yaml'), 'run')
  linkSync(run, join(dirname(run), 'second'))
  symlinkSync(evidence, join(dirname(run), 'link'))
  const operation = put(join(roots.controlRoot, '.hep/operations/fixture/install/tmp-copy'), 'copy')
  linkSync(operation, join(dirname(operation), 'duplicate-link'))
  symlinkSync(dirname(run), join(dirname(operation), 'foreign'))
  put(workspaceLocalPath(roots.dataRoot, 'artifacts', 'mcp-contracts', 'contract.json'), 'lkg')
  put(platformEnvPath(roots.programRoot), 'HEP_STORAGE_WARN_BYTES=10\n')
  const report = storageReport(roots)
  assert.deepEqual(report.classes.evidence, { files: 2, bytes: 10 })
  assert.deepEqual(report.classes.run, { files: 1, bytes: 3 })
  assert.deepEqual(report.classes.lkg, { files: 1, bytes: 3 })
  assert.deepEqual(report.classes.operation, { files: 1, bytes: 4 })
  assert.equal(report.totalBytes, 20)
  assert.equal(report.filesystems.length, 1)
  assert.deepEqual(report.filesystems[0].paths, [roots.programRoot, roots.dataRoot, roots.controlRoot,
    join(roots.controlRoot, '.hep/operations')])
  assert.ok(report.filesystems[0].availableBytes >= 0)
  assert.equal(report.warnBytes, 10)
  assert.match(report.warnings[0], /超过阈值/)
  const output = execFileSync(process.execPath, [hep, 'doctor', 'storage', '--root', roots.programRoot, '--data-root', roots.dataRoot,
    '--control-root', roots.controlRoot, '--warn-bytes', '21', '--json'], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(output).warnings, [])
})

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('探针客户端超时清理已创建的容器，遗留容器进入工作区 GC', { skip: !runtime, timeout: 90_000 }, t => {
  const { dataRoot, workspace } = fixture(t)
  const containers: string[] = []
  const inspect = (id: string) => spawnSync('docker', ['container', 'inspect', id], { stdio: 'ignore', timeout: 20_000 })
  t.after(() => {
    for (const id of containers) if (inspect(id).status === 0) docker('container', 'rm', '--volumes', id)
  })
  const args = ['--pull', 'never', '--network', 'none', '--read-only', '--entrypoint', '/bin/true', runtime!]
  const create = (runArgs: string[]) => {
    const id = docker('create', ...runArgs.slice(1))
    containers.push(id)
    return id
  }
  const timeout = new Error('ETIMEDOUT')
  assert.throws(() => runDockerProbe(dataRoot, args, runArgs => {
    create(runArgs)
    throw timeout
  }), error => error === timeout)
  assert.notEqual(inspect(containers[0]).status, 0)

  const orphan = runDockerProbe(dataRoot, args, create)
  const plan = { dataRoot, workspace, registrations: new Set<string>(), references: [], now: Date.now() }
  assert.deepEqual(planDocker(plan).candidates, [])
  plan.now += 2 * 86_400_000
  assert.deepEqual(planDocker({ ...plan, references: [orphan] }).candidates, [])
  const { candidates } = planDocker(plan)
  assert.deepEqual(candidates.map(({ kind, id }) => [kind, id]), [['container', orphan]])
  removeDocker(candidates[0], workspace)
  assert.notEqual(inspect(orphan).status, 0)
})

test('GC 展示未归属容器和共享镜像，保留停止容器引用的镜像和网络', t => {
  const roots = fixture(t)
  const created = '2026-01-01T00:00:00.000Z'
  const label = { 'io.hep.workspace': roots.workspace, 'io.hep.retention': 'ephemeral' }
  const network = (name: string, id: string, flags = {}) => ({ name, id: id.repeat(64), created, labels: { ...label, ...flags }, endpoints: {} })
  const byId = network('by-id', 'a')
  const byName = network('by-name', 'b')
  const detached = network('detached', 'c')
  const pinned = network('pinned', 'd', { 'io.hep.pin': 'true' })
  const postgres = network('postgres', 'e', { 'io.hep.component': 'postgres' })
  const byMode = network('by-mode', '1')
  const networks = [byId, byName, detached, pinned, postgres, byMode]
  const stopped = 'f'.repeat(64)
  const usedImage = { id: 'sha256:' + '8'.repeat(64), created, labels: label, tags: null, digests: null }
  const sharedImage = { ...usedImage, id: 'sha256:' + '9'.repeat(64), labels: null,
    tags: ['hep-runtime-reference:test-' + '9'.repeat(64)] }
  const expiredImage = { ...usedImage, id: 'sha256:' + 'a'.repeat(64) }
  const images = [usedImage, sharedImage, expiredImage]
  const mock = t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
    assert.equal(file, 'docker')
    const [kind, command, ...options] = args
    if (command === 'ls' && kind === 'network') return networks.map(row => row.id).join('\n')
    if (command === 'ls' && kind === 'image') {
      assert.ok(!options.includes('--filter'))
      return images.map(row => row.id).join('\n')
    }
    if (command === 'ls' && kind === 'container' && !options.includes('--filter')) {
      assert.ok(options.includes('--all'))
      return stopped
    }
    if (command === 'ls') return ''
    if (kind === 'network' && command === 'inspect') return networks.map(row => JSON.stringify(row)).join('\n')
    if (kind === 'image' && command === 'inspect') return images.map(row => JSON.stringify(row)).join('\n')
    if (kind === 'container' && command === 'inspect' && options.includes(stopped)) {
      return JSON.stringify({ id: stopped, name: '/stopped', image: usedImage.id, created, finished: created, labels: null, state: 'exited', networkMode: byMode.id,
        networks: { renamed: { NetworkID: byId.id }, 'by-name': { NetworkID: '' } } })
    }
    assert.fail(`unexpected Docker call: ${args.join(' ')}`)
  })
  syncBuiltinESMExports()
  try {
    const { candidates, retained } = planDocker({ workspace: roots.workspace, dataRoot: roots.dataRoot, registrations: new Set(), references: [],
      now: Date.parse('2026-01-10T00:00:00.000Z') })
    assert.deepEqual(candidates.map(row => [row.kind, row.id]), [['network', detached.id], ['image', expiredImage.id]])
    assert.deepEqual(retained.map(({ id, reason }) => [id, reason]), [
      [stopped, '未登记工作区归属'], [usedImage.id, '仍被运行或已停止的容器引用'], [sharedImage.id, '仍有 Runtime 工作区引用标签'],
    ])
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('真实 Docker 与 PG 回执只清理私有工作区的过期无引用资源', { skip: !postgres || !runtime, timeout: 150_000 }, async t => {
  const roots = fixture(t, false)
  const pg = corePostgresPaths(roots.dataRoot, roots.workspace)
  const suffix = roots.workspace.slice(-12), foreign = `${roots.workspace}-other`
  const containers: string[] = [], volumes: string[] = [], tags: string[] = []
  t.after(() => {
    try {
      for (const [kind, items] of [['container', containers], ['volume', volumes], ['image', tags]] as const) {
        for (const item of items) {
          if (spawnSync('docker', [kind, 'inspect', item], { stdio: 'ignore' }).status === 0) {
            docker(kind, 'rm', ...(kind === 'container' ? ['--force'] : []), item)
          }
        }
      }
    } finally {
      purgeCorePostgres(pg, postgres!)
      assert.deepEqual(corePostgresResources(pg), { containers: [], volumes: [] })
      rmSync(roots.root, { force: true, recursive: true })
    }
  })
  const makeContainer = (owner: string, name: string) => {
    const id = docker('create', '--pull', 'never', '--network', 'none', '--name', `${name}-${suffix}`,
      '--label', `io.hep.workspace=${owner}`, '--label', `io.hep.instance=${name}`, '--entrypoint', '/bin/true', runtime!)
    containers.push(id)
    return id
  }
  const stale = makeContainer(roots.workspace, 'fixture-expired')
  const linked = makeContainer(roots.workspace, 'fixture-linked')
  const registered = makeContainer(roots.workspace, 'fixture-registered')
  const sibling = makeContainer(foreign, 'fixture-sibling')
  const volume = docker('volume', 'create', '--label', `io.hep.workspace=${roots.workspace}`, '--label', 'io.hep.retention=ephemeral', `hep-gc-${suffix}`)
  volumes.push(volume)
  const makeImage = (purpose: string) => {
    const tag = `hep-gc-fixture:${suffix}-${purpose}`
    tags.push(tag)
    const id = execFileSync('docker', ['import', '--change', `LABEL io.hep.workspace=${roots.workspace} purpose=${purpose}`, '-', tag], {
      encoding: 'utf8', timeout: 20_000, input: Buffer.alloc(1024),
    }).trim()
    return { tag, id }
  }
  const locked = makeImage('protected')
  const oldImage = makeImage('expired')
  const registeredImage = makeImage('registered')
  const databaseImage = makeImage('database-run')
  const pinnedReleaseImage = makeImage('pinned-release')
  const pinnedDirectoryImage = makeImage('pinned-directory')
  const releasedImage = makeImage('recent-release-manifest')
  put(join(roots.controlRoot, '.hep/workspace.lock.previous.yaml'), JSON.stringify({ image: { id: locked.id } }))
  function release(name: string, ageDays: number, image: string, pinned = false) {
    const directory = join(roots.controlRoot, '.hep/releases', name)
    put(join(directory, 'release.manifest.yaml'), JSON.stringify({
      status: 'completed', finishedAt: new Date(Date.now() - ageDays * 86_400_000).toISOString(), pinned, image: { id: image },
    }))
    put(join(directory, 'config.snapshot.json'), JSON.stringify({ environment: 'lab' }))
    return directory
  }
  release('current', 1, releasedImage.id)
  release('previous', 2, locked.id)
  release('older', 3, locked.id)
  const byManifest = release('old-retained', 4, pinnedReleaseImage.id, true)
  const byDirectory = release('old-pin-file', 5, pinnedDirectoryImage.id)
  put(join(byManifest, 'workspace.lock.yaml'), JSON.stringify({ image: { id: pinnedReleaseImage.id } }))
  put(join(byDirectory, 'workspace.lock.yaml'), JSON.stringify({ image: { id: pinnedDirectoryImage.id } }))
  put(join(byDirectory, '.pin'), '')
  release('old-unpinned', 6, oldImage.id)
  put(join(roots.dataRoot, 'evolution/runs/run-fixture/run.yaml'), `container: fixture-linked-${suffix}\n`)
  const { instanceRoot } = initInstanceWorkspace(roots.controlRoot, 'fixture-registered')
  put(join(instanceRoot, 'instance.json'), JSON.stringify({ name: 'fixture-registered', image_id: registeredImage.id }))
  assert.equal((await initializeCorePostgres(roots.programRoot, roots.dataRoot, postgres!)).status.state, 'ready')
  const seed = createStore(readDatabaseUrl(pg.appUrlFile))
  try {
    await sql`insert into hep.workspaces (id, root, host) values (${roots.workspace}, ${roots.dataRoot}, ${hostname()})`.execute(seed)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${roots.workspace}, 'evaluation', ${'a'.repeat(64)}, 1, now())`.execute(seed)
    await sql`insert into hep.runs (id, agent_id, dataset_ref, status, workspace_id, run_key, manifest)
      values ('gc-run-row', 'fixture-agent', '{}'::jsonb, 'complete', ${roots.workspace}, 'run-only-in-db',
        ${JSON.stringify({ image_id: databaseImage.id })}::jsonb)`.execute(seed)
  } finally { await seed.destroy() }
  setEnvironment({ root: roots.programRoot, entries: ['HEP_EVALUATION_PG_ENABLED=true'] })

  const defaultPreview = JSON.parse(execFileSync(process.execPath, [hep, 'gc', '--root', roots.programRoot, '--data-root', roots.dataRoot], { encoding: 'utf8' }))
  assert.equal(defaultPreview.mode, 'dry-run')
  assert.deepEqual(defaultPreview.deleted, [])
  const now = Date.now() + 8 * 86_400_000
  const preview = await runGc({ ...roots, now })
  assert.equal(preview.audit.kind, 'postgres')
  const expected = [['container', stale], ['volume', volume], ['image', oldImage.id]]
  assert.deepEqual(preview.candidates.map(item => [item.kind, item.id]), expected)
  assert.equal(docker('container', 'inspect', '--format', '{{.Id}}', stale), stale)
  const cleaned = await runGc({ ...roots, now, apply: true })
  assert.deepEqual(cleaned.failed, [])
  assert.deepEqual(cleaned.deleted.map(item => [item.kind, item.id]), expected)
  assert.notEqual(spawnSync('docker', ['container', 'inspect', stale], { stdio: 'ignore' }).status, 0)
  assert.notEqual(spawnSync('docker', ['volume', 'inspect', volume], { stdio: 'ignore' }).status, 0)
  for (const id of [linked, registered, sibling]) assert.equal(docker('container', 'inspect', '--format', '{{.Id}}', id), id)
  assert.equal(docker('image', 'inspect', '--format', '{{.Id}}', locked.tag), locked.id)
  assert.equal(docker('image', 'inspect', '--format', '{{.Id}}', registeredImage.tag), registeredImage.id)
  assert.equal(docker('image', 'inspect', '--format', '{{.Id}}', databaseImage.tag), databaseImage.id)
  for (const kept of [pinnedReleaseImage, pinnedDirectoryImage, releasedImage]) {
    assert.equal(docker('image', 'inspect', '--format', '{{.Id}}', kept.tag), kept.id)
  }
  assert.notEqual(spawnSync('docker', ['image', 'inspect', oldImage.tag], { stdio: 'ignore' }).status, 0)

  const db = createStore(readDatabaseUrl(pg.appUrlFile))
  try {
    const outcomes = await sql`select dry_run, freed_bytes from hep.gc_runs where scope = ${roots.workspace + ':docker'} order by at`.execute(db)
    assert.deepEqual(outcomes.rows, [{ dry_run: true, freed_bytes: '0' }, { dry_run: true, freed_bytes: '0' }, { dry_run: false, freed_bytes: '0' }])
    const events = await sql`select outcome from hep.audit_events where object_id = ${roots.workspace} and action = 'gc'`.execute(db)
    assert.deepEqual(events.rows, [{ outcome: 'success' }, { outcome: 'success' }, { outcome: 'success' }])
  } finally { await db.destroy() }
  const second = makeContainer(roots.workspace, 'fixture-unaudited')
  stopCorePostgres(pg, postgres!)
  await assert.rejects(runGc({ ...roots, now, apply: true }), /无法登记 GC 回执/)
  assert.equal(docker('container', 'inspect', '--format', '{{.Id}}', second), second)
})
