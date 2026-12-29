import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { run } from '../fsutil.mts'
import { inspectFrozenBundleRevision, restoreRepository, snapshotRepository, writeRepositorySnapshot } from '../repository.mts'
import { businessSnapshotSelection } from '../business-snapshot.mts'
import { businessAssetHistoryRef, isBusinessAncestor, readBusinessAssetHistory } from '../../../host/hep-assets/contracts/business-git-history.ts'
import { currentHarnessContractPath } from '../../../host/hep-assets/contracts/business-asset-contract.ts'
import { defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'
import { businessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'

test('仓库快照保留原 HEAD 和 origin，排除旧对象及工作树改动', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-repository-'))
  try {
    const source = join(root, 'source'), snapshot = join(root, 'snapshot'), installed = join(root, 'installed')
    mkdirSync(source)
    const git = (...args) => run('git', ['-C', source, ...args]).trim()
    git('init'); git('symbolic-ref', 'HEAD', 'refs/heads/main')
    git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid')
    git('remote', 'add', 'origin', 'https://example.invalid/repository.git')
    writeFileSync(join(source, 'asset'), 'first')
    git('add', '.'); git('commit', '-m', 'first')
    writeFileSync(join(source, 'asset'), 'second')
    git('commit', '-am', 'second')
    writeFileSync(join(source, 'asset'), 'uncommitted')
    writeFileSync(join(source, 'local-cache'), 'excluded')
    const bundle = join(root, 'repository.bundle')
    const previousMask = process.umask(0o077)
    let result
    try {
      result = snapshotRepository(source, snapshot, bundle)
      assert.equal(process.umask(), 0o077)
    } finally { process.umask(previousMask) }
    assert.equal(statSync(snapshot).mode & 0o777, 0o755)
    assert.equal(statSync(join(snapshot, 'asset')).mode & 0o777, 0o644)
    assert.equal(result.dirty, true)
    assert.equal(readFileSync(join(snapshot, 'asset'), 'utf8'), 'second')
    assert.equal(run('git', ['-C', snapshot, 'rev-list', '--count', 'HEAD']).trim(), '1')
    const previous = git('rev-parse', 'HEAD^')
    assert.throws(() => run('git', ['-C', snapshot, 'cat-file', '-e', previous]))
    mkdirSync(installed)
    writeFileSync(join(installed, 'asset'), 'remapped')
    restoreRepository(installed, bundle, result.commit, result.origin)
    assert.equal(readFileSync(join(installed, 'asset'), 'utf8'), 'remapped')
    assert.equal(run('git', ['-C', installed, 'remote', 'get-url', 'origin']).trim(), result.origin)
    assert.equal(run('git', ['-C', installed, 'rev-parse', 'HEAD']).trim(), result.commit)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('业务浅快照保留必要变体、资产修改提交和父版关系', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-business-snapshot-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'business'), checkout = join(root, 'checkout')
  const git = (repository, ...args) => run('git', ['-C', repository, ...args]).trim()
  mkdirSync(source)
  git(source, 'init', '-b', 'main')
  git(source, 'config', 'user.name', 'test fixture')
  git(source, 'config', 'user.email', 'fixture@example.invalid')
  git(source, 'remote', 'add', 'origin', 'https://example.invalid/business')
  const save = (path, body) => {
    const file = join(source, path)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, body)
    git(source, 'add', '-A')
    git(source, 'commit', '-qm', '登记 ' + path)
    return git(source, 'rev-parse', 'HEAD')
  }
  const old = save('retired.md', '仅历史')
  const harness = id => JSON.stringify({ schema_version: '3.0', agent: { id },
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'fixture' } })
  const contractPath = join(businessAgentsRoot(defaultAssetRoot()), currentHarnessContractPath)
  save(currentHarnessContractPath, readFileSync(contractPath))
  const assetCommit = save('agents/unmodified/harness.yaml', harness('unmodified'))
  rmSync(join(source, 'retired.md'))
  const parent = save('agents/demo/harness.yaml', harness('demo'))
  git(source, 'tag', 'old-release', assetCommit)
  const directory = 'agents/demo/variants/VAR-r1-1/'
  const variant = save(directory + 'harness.yaml', harness('demo'))
  save(directory + 'variant.json', JSON.stringify({ schema_version: 1, id: 'VAR-r1-1', agent_id: 'demo',
    variant_name: '验收变体', compute_tier: 'low', source_commit: variant, parent_commit: parent }))
  const head = save('manifest.yaml', JSON.stringify({ agents: ['demo', 'unmodified'].map(id => ({
    agent_id: id, path: `agents/${id}`, status: 'active',
  })) }))
  const selection = businessSnapshotSelection(source, head)
  const bundle = join(root, 'business.bundle')
  const original = snapshotRepository(source, checkout, bundle, selection)
  const legacy = join(root, 'legacy.bundle')
  writeRepositorySnapshot(source, legacy, head, null, [{ ref: businessAssetHistoryRef(head, { id: 'unmodified' }), object: assetCommit }])
  const installed = join(root, 'installed')
  mkdirSync(installed)
  restoreRepository(installed, bundle, original.commit, original.origin, true, original.branch)
  assert.equal(git(installed, 'rev-parse', 'HEAD'), head)
  assert.equal(git(installed, 'tag', '--list'), '')
  assert.equal(readBusinessAssetHistory(installed, { id: 'unmodified' }, head), assetCommit)
  assert.equal(git(installed, 'cat-file', '-t', variant + ':' + directory + 'harness.yaml'), 'blob')
  assert.ok(isBusinessAncestor(installed, parent, variant))
  assert.ok(isBusinessAncestor(installed, parent, head))
  assert.throws(() => git(installed, 'cat-file', '-e', assetCommit))
  assert.throws(() => git(installed, 'cat-file', '-e', old))
  assert.equal(existsSync(join(installed, 'retired.md')), false)

  const historical = join(root, 'historical')
  mkdirSync(historical)
  restoreRepository(historical, legacy, head, original.origin, true, null)
  assert.equal(readBusinessAssetHistory(historical, { id: 'unmodified' }, head), assetCommit)
  assert.equal(readFileSync(join(source, '.git', 'refs/tags/old-release'), 'utf8').trim(), assetCommit)
})

test('当前工作树快照包含增改删、链接和可执行权限，排除忽略文件并保留 Git 基线', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-working-tree-'))
  try {
    const source = join(root, 'source'), target = join(root, 'snapshot')
    mkdirSync(source)
    const git = (...args) => run('git', ['-C', source, ...args]).trim()
    git('init'); git('symbolic-ref', 'HEAD', 'refs/heads/main'); git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid')
    git('remote', 'add', 'origin', 'https://example.invalid/repository.git')
    writeFileSync(join(source, '.gitignore'), '.hep/state/\n*.llm-api-key\n')
    writeFileSync(join(source, 'changed'), 'old'); writeFileSync(join(source, 'deleted'), 'old')
    mkdirSync(join(source, 'replaced-directory')); writeFileSync(join(source, 'replaced-directory/asset'), 'old')
    git('add', '.'); git('commit', '-m', 'baseline')
    const baseline = git('rev-parse', 'HEAD')
    writeFileSync(join(source, 'changed'), 'new'); chmodSync(join(source, 'changed'), 0o600); rmSync(join(source, 'deleted'))
    writeFileSync(join(source, 'added'), 'new'); chmodSync(join(source, 'added'), 0o700)
    writeFileSync(join(source, 'private.json'), '{}', { mode: 0o600 })
    symlinkSync('added', join(source, 'linked'))
    const external = join(root, 'external')
    mkdirSync(external); writeFileSync(join(external, 'asset'), 'external')
    rmSync(join(source, 'replaced-directory'), { recursive: true }); symlinkSync(external, join(source, 'replaced-directory'))
    mkdirSync(join(source, '.hep/state'), { recursive: true }); writeFileSync(join(source, '.hep/state/cache'), 'excluded')
    writeFileSync(join(source, 'model.llm-api-key'), 'fixture-key')
    const result = snapshotRepository(source, target, join(root, 'repository.bundle'), {
      workingTree: true, runtimeFile: file => ['changed', 'added'].includes(file),
    })
    assert.equal(result.commit, baseline); assert.equal(result.dirty, true)
    assert.equal(readFileSync(join(target, 'changed'), 'utf8'), 'new')
    assert.equal(readFileSync(join(target, 'added'), 'utf8'), 'new')
    assert.equal(statSync(join(target, 'added')).mode & 0o777, 0o755)
    assert.equal(statSync(join(target, 'changed')).mode & 0o777, 0o644)
    assert.equal(statSync(join(target, 'private.json')).mode & 0o777, 0o600)
    assert.equal(statSync(join(source, 'added')).mode & 0o777, 0o700)
    assert.equal(readlinkSync(join(target, 'linked')), 'added')
    assert.equal(readlinkSync(join(target, 'replaced-directory')), external)
    assert.equal(readFileSync(join(external, 'asset'), 'utf8'), 'external')
    for (const name of ['deleted', '.hep/state', 'model.llm-api-key']) assert.equal(existsSync(join(target, name)), false)
    assert.equal(run('git', ['-C', target, 'rev-parse', 'HEAD']).trim(), baseline)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('浅克隆离线快照保留提交、标签和历史边界，可在无原仓库时恢复', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-shallow-repository-'))
  try {
    const upstream = join(root, 'upstream'), source = join(root, 'source')
    mkdirSync(upstream)
    const git = (...args) => run('git', ['-C', upstream, ...args]).trim()
    git('init'); git('symbolic-ref', 'HEAD', 'refs/heads/main'); git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid')
    writeFileSync(join(upstream, 'asset'), 'first'); git('add', '.'); git('commit', '-m', 'first')
    writeFileSync(join(upstream, 'asset'), 'second'); git('commit', '-am', 'second'); git('tag', 'v2')
    run('git', ['clone', '--quiet', '--depth', '1', `file://${upstream}`, source])
    const bundle = join(root, 'repository.bundle'), snapshot = join(root, 'snapshot')
    const result = snapshotRepository(source, snapshot, bundle, {
      refs: [{ ref: 'refs/tags/v2', object: git('rev-parse', 'v2') }],
    })
    assert.equal(readFileSync(join(snapshot, 'asset'), 'utf8'), 'second')
    assert.equal(run('git', ['-C', snapshot, 'rev-parse', '--is-shallow-repository']).trim(), 'true')
    rmSync(source, { recursive: true }); rmSync(upstream, { recursive: true })
    const installed = join(root, 'installed'); mkdirSync(installed)
    restoreRepository(installed, bundle, result.commit, result.origin, true)
    assert.equal(run('git', ['-C', installed, 'rev-parse', 'HEAD']).trim(), result.commit)
    assert.equal(run('git', ['-C', installed, 'rev-parse', 'v2']).trim(), result.commit)
    assert.equal(run('git', ['-C', installed, 'rev-list', '--count', 'HEAD']).trim(), '1')
    run('git', ['-C', installed, 'fsck', '--no-reflogs'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('旧 Git 参数下普通浅克隆与 linked worktree 均可打包并脱离来源恢复', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-legacy-git-'))
  const previousPath = process.env.PATH
  const actualGit = run('sh', ['-c', 'command -v git']).trim()
  t.after(() => { process.env.PATH = previousPath; rmSync(root, { recursive: true, force: true }) })
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.some(value => value.startsWith('--path-format')) || args.includes('init') && args.some(value => value === '-b' || value.startsWith('--initial-branch'))) {
  console.error('旧 Git 不支持该参数'); process.exit(129);
}
const result = spawnSync(${JSON.stringify(actualGit)}, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`, { mode: 0o755 })
  process.env.PATH = `${bin}:${previousPath ?? ''}`
  const upstream = join(root, 'upstream'), source = join(root, 'source'), linked = join(root, 'linked')
  mkdirSync(upstream)
  const git = (...args) => run('git', ['-C', upstream, ...args]).trim()
  git('init', '--quiet'); git('symbolic-ref', 'HEAD', 'refs/heads/main')
  git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid')
  for (const value of ['first', 'second']) {
    writeFileSync(join(upstream, 'asset'), value)
    git('add', '.'); git('commit', '-m', value)
  }
  git('tag', 'v2')
  run('git', ['clone', '--quiet', '--depth', '1', `file://${upstream}`, source])
  run('git', ['-C', source, 'worktree', 'add', '--quiet', '--detach', linked, 'HEAD'])
  assert.equal(statSync(join(linked, '.git')).isFile(), true, 'linked worktree 使用 gitfile，不能硬拼 .git/shallow')
  const snapshots = []
  for (const [label, directory] of [['shallow', source], ['linked', linked]]) {
    const bundle = join(root, `${label}.bundle`), snapshot = join(root, `${label}-snapshot`)
    const result = snapshotRepository(relative(process.cwd(), directory), snapshot, bundle, {
      refs: [{ ref: 'refs/tags/v2', object: git('rev-parse', 'v2') }],
    })
    assert.equal(existsSync(`${bundle}.shallow`), true, label)
    assert.equal(run('git', ['-C', snapshot, 'rev-parse', '--symbolic-full-name', 'HEAD']).trim(), label === 'linked' ? 'HEAD' : 'refs/heads/main')
    assert.equal(run('git', ['-C', snapshot, 'rev-parse', '--is-shallow-repository']).trim(), 'true')
    snapshots.push({ label, bundle, ...result })
  }
  for (const directory of [linked, source, upstream]) rmSync(directory, { recursive: true, force: true })
  for (const item of snapshots) {
    const installed = join(root, `${item.label}-installed`)
    mkdirSync(installed)
    restoreRepository(installed, item.bundle, item.commit, item.origin, true, item.branch)
    assert.equal(readFileSync(join(installed, 'asset'), 'utf8'), 'second')
    assert.equal(run('git', ['-C', installed, 'rev-parse', '--symbolic-full-name', 'HEAD']).trim(), item.label === 'linked' ? 'HEAD' : 'refs/heads/main')
    assert.equal(run('git', ['-C', installed, 'rev-parse', 'v2']).trim(), item.commit)
    assert.equal(run('git', ['-C', installed, 'rev-list', '--count', 'HEAD']).trim(), '1')
    run('git', ['-C', installed, 'fsck', '--no-reflogs'])
  }
})

test('离线 Git Bundle 保留开发分支和游离状态，分支声明须与真实提交一致', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-repository-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), origin = 'https://example.invalid/business-agents.git'
  mkdirSync(source)
  const git = (directory, ...args) => run('git', ['-C', directory, ...args]).trim()
  git(source, 'init', '-b', 'feat/platform-pilot')
  git(source, 'remote', 'add', 'origin', origin)
  git(source, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', '初始版本')
  const archive = join(root, 'attached.bundle'), snapshot = join(root, 'attached')
  const selected = snapshotRepository(source, snapshot, archive)
  assert.equal(selected.branch, 'feat/platform-pilot')
  inspectFrozenBundleRevision(archive, selected.commit, selected.branch)
  assert.equal(git(snapshot, 'symbolic-ref', 'HEAD'), 'refs/heads/feat/platform-pilot')
  assert.equal(git(snapshot, 'for-each-ref', '--format=%(upstream)', 'refs/heads'), '')
  const bad = join(root, 'bad')
  mkdirSync(bad)
  assert.throws(() => restoreRepository(bad, archive, selected.commit, origin, false, 'other'), /分支与打包时提交不符/)
  assert.equal(existsSync(join(bad, '.git')), false)
  git(source, 'switch', '--detach')
  const detached = join(root, 'detached'), detachedBundle = join(root, 'detached.bundle')
  assert.equal(snapshotRepository(source, detached, detachedBundle).branch, null)
  inspectFrozenBundleRevision(detachedBundle, selected.commit, null)
  const versionThree = join(root, 'version-three.bundle')
  git(source, 'bundle', 'create', '--version=3', versionThree, 'HEAD')
  inspectFrozenBundleRevision(versionThree, selected.commit, null)
  assert.equal(git(detached, 'rev-parse', '--symbolic-full-name', 'HEAD'), 'HEAD')
  assert.equal(git(detached, 'rev-parse', 'HEAD'), selected.commit)
})
