import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { withGcAudit } from '@harness-engineering-platform/hep-deploy/gc-audit'
import { mentions, postgresRunReferences, releaseLocks, runReferences, runtimeSelections } from '@harness-engineering-platform/hep-deploy/gc-references'
import { postgresRunReferences as persistedRunReferences } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-references'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-gc-contracts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programRoot = join(root, 'program'), dataRoot = join(root, 'data'), controlRoot = join(root, 'control')
  mkdirSync(programRoot)
  mkdirSync(dataRoot)
  mkdirSync(controlRoot)
  return { programRoot, dataRoot, controlRoot }
}

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  return path
}

function receiptRows(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row))
}

test('文件回执先登记清理候选，再记录实际结果和私有权限', async t => {
  const roots = fixture(t), scope = 'workspace-fixture:control-files', candidates = [{ path: 'fixture.json' }]
  const directory = join(roots.dataRoot, '.hep/state/gc-runs')
  const outcome = { mode: 'dry-run', removedBytes: 0, failed: [] }
  const result = await withGcAudit({ ...roots, scope, apply: false, candidates }, async () => {
    const names = readdirSync(directory)
    assert.equal(names.length, 1)
    const path = join(directory, names[0]), rows = receiptRows(path)
    assert.equal(rows.length, 1)
    assert.equal(names[0], rows[0].id + '.jsonl')
    assert.equal(Number.isNaN(Date.parse(rows[0].at)), false)
    assert.deepEqual({ scope: rows[0].scope, dry_run: rows[0].dry_run, candidates: rows[0].candidates }, { scope, dry_run: true, candidates })
    assert.equal(statSync(directory).mode & 0o777, 0o700)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    return outcome
  })
  const [start, finish] = receiptRows(result.audit.path)
  assert.deepEqual(result, { ...outcome, audit: { kind: 'file', id: start.id, path: join(directory, start.id + '.jsonl') } })
  assert.deepEqual(finish, outcome)
})

test('回执追加失败标记，并在数据根的本地目录被链接时阻止清理', async t => {
  const roots = fixture(t), context = { ...roots, scope: 'workspace-fixture:control-files', apply: true, candidates: [] }
  const failure = new Error('合成回收失败')
  await assert.rejects(withGcAudit(context, async () => { throw failure }), error => error === failure)
  const directory = join(roots.dataRoot, '.hep/state/gc-runs')
  const [start, finish] = receiptRows(join(directory, readdirSync(directory)[0]))
  assert.equal(start.dry_run, false)
  assert.deepEqual(finish, { status: 'failed' })

  const linked = join(roots.controlRoot, 'linked-data')
  mkdirSync(join(linked, '.hep'), { recursive: true })
  symlinkSync(join(roots.dataRoot, '.hep/state'), join(linked, '.hep/state'), 'dir')
  await assert.rejects(withGcAudit({ ...context, dataRoot: linked }, async () => assert.fail('回执登记失败时不能执行清理')), /回执路径须为当前数据根下的实体目录/)
  assert.equal(readdirSync(directory).length, 1)
})

test('Run 引用包含登记文本和链接目标，运行镜像保留当前与实例上一版', t => {
  const { dataRoot, controlRoot } = fixture(t)
  const external = write(join(controlRoot, '合成回执.json'), '链接文件正文')
  const run = join(dataRoot, 'evolution/runs/fixture')
  write(join(run, 'run.yaml'), 'image: fixture-run')
  write(join(run, 'ignored.json'), '普通运行文件')
  symlinkSync(external, join(run, 'link.json'))
  write(join(dataRoot, '.hep/state/evaluation-staging/fixture/inputs.lock.json'), 'fixture-staging')
  write(join(dataRoot, '.hep/state/mcp/runs/fixture/manifest.json'), 'fixture-mcp')
  assert.deepEqual(new Set(runReferences(dataRoot)), new Set(['image: fixture-run', external, 'fixture-staging', 'fixture-mcp']))
  assert.equal(mentions([encodeURI(external)], [external]), true)
  assert.equal(mentions(runReferences(dataRoot), ['链接文件正文', '普通运行文件', '']), false)

  write(join(dataRoot, '.hep/state/artifacts/runtime-images/registry.json'), { selected: { id: 'fixture-current', tag: 'current:tag' },
    previousByInstance: { request: { id: 'fixture-previous', tag: 'previous:tag' } } })
  assert.deepEqual(runtimeSelections(dataRoot), ['fixture-current', 'current:tag', 'fixture-previous', 'previous:tag'])
  assert.equal(postgresRunReferences, persistedRunReferences)
})

test('发行引用保留安装、Runtime 来源、当前与上次工作区锁及受保护批次', t => {
  const { programRoot, controlRoot } = fixture(t)
  const locals = ['安装镜像 ID', 'Runtime 来源摘要', '当前工作区锁', '上一版工作区锁']
  write(join(programRoot, '.hep/state/installation.json'), locals[0])
  write(join(programRoot, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), locals[1])
  write(join(controlRoot, '.hep-lab/workspace.lock.yaml'), locals[2])
  write(join(controlRoot, '.hep-lab/workspace.lock.previous.yaml'), locals[3])

  function release(id, day, fields = {}, environment = 'fixture') {
    const directory = join(controlRoot, '.hep-lab/releases', id)
    write(join(directory, 'config.snapshot.json'), { environment })
    write(join(directory, 'release.manifest.yaml'), { status: 'completed', finishedAt: `2026-01-${day}T00:00:00.000Z`, ...fields })
    write(join(directory, 'workspace.lock.yaml'), id + ' 的摘要')
    return directory
  }
  for (const day of ['28', '27', '26', '25']) release('fixture-' + day, day)
  release('fixture-manifest-pin', '12', { pinned: true })
  write(join(release('fixture-file-pin', '11'), '.pin'), '')
  release('fixture-building', '10', { status: 'building' })
  release('fixture-other-environment', '09', {}, 'other')
  const references = releaseLocks(programRoot, controlRoot)
  assert.deepEqual(references.slice(0, 4), locals)
  assert.deepEqual(references.filter(row => row.endsWith(' 的摘要')), ['fixture-28', 'fixture-27', 'fixture-26',
    'fixture-manifest-pin', 'fixture-file-pin', 'fixture-building', 'fixture-other-environment'].map(id => id + ' 的摘要'))
  assert.equal(mentions(references, ['fixture-25']), false)
})
