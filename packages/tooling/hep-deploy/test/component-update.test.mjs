import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { bundlePaths } from '../bundle-layout.mts'
import { packComponent, readAppliedComponents, updateComponent, validateAppliedDataExtensions } from '../component-update.mts'
import { activateFreshDatabase } from '../fresh-database.mts'
import { run, zipExtract, zipCreate } from '../fsutil.mts'
import { sha256Text } from '../manifest.mts'
import { postgresImage } from '../postgres-archive.mts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '../postgres-core.mts'
import { assetContractPath, currentHarnessContractPath } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { verifyBusinessCatalog, verifyBusinessImports } from '@harness-engineering-platform/hep-assets/source'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { listInstanceRegistrations } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'
import { installPostgresContracts } from '../../../../tests/support/postgres-program-contracts.mjs'
import { businessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'
import { defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'
import { contract as directoryContract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'

const businessId = 'business-agents'
const dataId = 'harness-engineering-platform-data'
const programRoot = fileURLToPath(new URL('../../../..', import.meta.url))
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? postgresImage
const put = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value) }
const json = (file, value) => put(file, JSON.stringify(value) + '\n')
const git = (root, ...args) => run('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args]).trim()
const commit = (root, message) => {
  git(root, 'add', '.')
  git(root, 'commit', '-m', message)
  return git(root, 'rev-parse', 'HEAD')
}

const descriptor = { schemaVersion: 1, extensions: [
  { id: 'fixture', entry: 'mcp/extensions/fixture/build.mjs', path: 'mcp' },
] }
const build = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.env.HARNESS_ASSET_ROOT
const output = join(root, '.hep/state/build-cache/fixture')
mkdirSync(output, { recursive: true })
writeFileSync(join(output, 'plugin.js'), 'export default ' + JSON.stringify(readFileSync(join(root, 'mcp/revision.txt'), 'utf8')) + '\\n')
process.stdout.write(output)
`
function fixture(t, { delivery, dataBranch, businessBranch, postgres = false, agent } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-component-test-'))
  const source = join(root, 'source'), install = join(root, 'installed')
  const dataPath = directoryContract.splitWorkspace.data
  const workspace = { ...descriptor, id: 'workspace-' + randomUUID() }
  const dataTarget = join(install, dataPath), businessTarget = join(install, bundlePaths.business)
  const database = postgres ? corePostgresPaths(dataTarget, workspace.id) : undefined
  t.after(() => {
    if (database) {
      purgeCorePostgres(database, image)
      assert.deepEqual(corePostgresResources(database), { containers: [], volumes: [] })
    }
    rmSync(root, { recursive: true, force: true })
  })
  const program = join(source, bundlePaths.program), data = join(source, dataPath), business = join(source, bundlePaths.business)
  json(join(source, '.hep/sources.json'), { directory_layout_version: directoryContract.splitWorkspace.version })
  for (const [path, name, branch] of [[program, 'platform'], [data, dataId, dataBranch], [business, businessId, businessBranch]]) {
    mkdirSync(path, { recursive: true })
    git(path, 'init', '-b', branch ?? 'main')
    git(path, 'config', 'user.name', 'Fixture')
    git(path, 'config', 'user.email', 'fixture@example.invalid')
    git(path, 'remote', 'add', 'origin', 'https://example.invalid/' + name + '.git')
    put(join(path, '.gitignore'), '**/.hep/state/\n')
  }
  put(join(program, 'program.txt'), 'immutable program')
  const programCommit = commit(program, 'program')
  json(join(data, 'workspace.json'), workspace)
  put(join(data, 'config/deployment.yaml'), 'schemaVersion: 1\nenvironments:\n  fixture-amd64:\n    arch: amd64\n')
  json(join(data, 'config/sites.json'), { original: true })
  json(join(data, 'mcp/manager.json'), { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } })
  json(join(data, 'mcp/compositions.json'), { schema_version: '1.0', compositions: [] })
  put(join(data, 'mcp/extensions/fixture/build.mjs'), build)
  put(join(data, 'mcp/revision.txt'), 'old')
  put(join(data, 'README.md'), 'original')
  const contract = join(businessAgentsRoot(defaultAssetRoot()), assetContractPath)
  put(join(business, assetContractPath), readFileSync(contract))
  const agents = agent ? [{ agent_id: agent, status: 'active', path: `agents/${agent}`,
    evaluation_path: `agents/${agent}/evaluation.md` }] : []
  json(join(business, 'manifest.yaml'), { schema_version: 1, agents })
  if (agent) {
    const root = join(business, 'agents', agent)
    writeNativeHarnessFixture(business, root, agent)
    put(join(root, 'evaluation.md'), '# 业务来源验收\n')
  }
  json(join(business, 'release-manifest.yaml'), { schema_version: 2, kind: 'BusinessAgentReleaseManifest',
    source_contract: 'business:<agent-id>@<commit>', })
  put(join(business, 'README.md'), 'old')
  const businessCommit = commit(business, 'current business')
  const businessRef = businessBranch === null ? businessCommit : businessBranch ?? 'main'
  json(join(data, 'config/repositories.json'), { repositories: [{ id: businessId, path: relative(data, business), ref: businessRef }] })
  const dataCommit = commit(data, 'current data')
  const prefix = join(install, bundlePaths.program)
  for (const [from, to, branch] of [[data, dataTarget, dataBranch], [business, businessTarget, businessBranch]]) {
    mkdirSync(dirname(to), { recursive: true })
    run('git', ['clone', '--quiet', '--', from, to])
    git(to, 'remote', 'set-url', 'origin', git(from, 'remote', 'get-url', 'origin'))
    if (branch === null) git(to, 'switch', '--detach')
  }
  const installation = join(prefix, '.hep/state/installation.json')
  const installRepositories = [{ name: 'business', path: bundlePaths.business, commit: businessCommit, branch: businessBranch,
    origin: git(business, 'remote', 'get-url', 'origin') },
  { name: 'control', path: '.', commit: programCommit, origin: 'https://example.invalid/control.git' },
  { name: 'manager-home', path: bundlePaths.managerHome, commit: programCommit, origin: 'https://example.invalid/manager-home.git' }]
  json(installation, { schemaVersion: 1, installationGeneration: platformInstallationGeneration,
    package: { commit: programCommit, arch: 'amd64' }, files: [],
    source: { programOrigin: git(program, 'remote', 'get-url', 'origin'), dataOrigin: git(data, 'remote', 'get-url', 'origin') },
    data: { commit: dataCommit, branch: dataBranch, workspaceId: workspace.id },
    workspace: { repositories: installRepositories, directoryLayoutVersion: directoryContract.splitWorkspace.version } })
  const bootFile = join(prefix, '.hep/state/applied-platform.json')
  json(bootFile, { boot: 'original' })
  const localState = join(dataTarget, '.hep/state/fixture/runtime')
  put(localState, 'runtime state')
  put(join(dataTarget, 'README.md'), 'local tracked change')
  const pack = (component, selectedCommit, name = component) => packComponent({
    component, commit: selectedCommit, environment: 'fixture-amd64', out: join(delivery ?? root, name + '.zip'), programRoot: program, dataRoot: data,
  })
  return { root, data, business, prefix, dataTarget, businessTarget, dataCommit, businessCommit, pack, installation, bootFile,
    workspace, database, localState }
}

async function databaseFixture(t, options) {
  const f = fixture(t, { ...options, postgres: true })
  installPostgresContracts(f.prefix, ['./instance-database'])
  assert.equal((await initializeCorePostgres(f.prefix, f.dataTarget, image)).status.state, 'ready')
  assert.equal((await activateFreshDatabase(f.prefix, f.dataTarget, image)).status, 'activated')
  return f
}

test('分离数据根按安装目录合同更新和回滚固定提交的业务组件', async t => {
  const otherDevice = lstatSync('/dev/shm', { throwIfNoEntry: false })
  const delivery = otherDevice?.isDirectory() && otherDevice.dev !== statSync(tmpdir()).dev
    ? mkdtempSync('/dev/shm/hep-split-component-') : undefined
  if (delivery) t.after(() => rmSync(delivery, { recursive: true, force: true }))
  const f = await databaseFixture(t, { delivery, businessBranch: null })
  put(join(f.business, 'README.md'), 'split workspace business update')
  const selected = commit(f.business, 'split workspace business update')
  const archive = await f.pack(businessId, selected)
  if (delivery) {
    assert.equal(statSync(archive.archive).dev, otherDevice.dev)
    assert.deepEqual(readdirSync(join(delivery, '.tmp/work')), [])
  }
  await updateComponent({ component: businessId, prefix: f.prefix, bundle: archive.archive })
  assert.equal(git(f.businessTarget, 'rev-parse', '--symbolic-full-name', 'HEAD'), 'HEAD')
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), selected)
  assert.equal(readFileSync(join(f.businessTarget, 'README.md'), 'utf8'), 'split workspace business update')
  assert.equal(readFileSync(f.localState, 'utf8'), 'runtime state')
  await updateComponent({ component: businessId, prefix: f.prefix, rollback: true })
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), f.businessCommit)
  assert.equal(git(f.businessTarget, 'rev-parse', '--symbolic-full-name', 'HEAD'), 'HEAD')
  assert.equal(git(f.businessTarget, 'rev-parse', 'refs/heads/main'), f.businessCommit)
})

test('分离数据仓在安装清单所列发布分支应用回滚，拒绝其他分支和错仓路径', async t => {
  const dataBranch = 'feat/PLATFORM-release-candidate'
  const f = fixture(t, { dataBranch, businessBranch: dataBranch })
  put(join(f.data, 'mcp/revision.txt'), 'split data update')
  const selected = commit(f.data, 'split workspace data update')
  const archive = await f.pack(dataId, selected)
  const input = { prefix: f.prefix, component: dataId, bundle: archive.archive }
  git(f.dataTarget, 'switch', '-c', 'developer/topic')
  await assert.rejects(updateComponent({ ...input, dryRun: true }), /分支或提交偏离/)
  assert.equal(git(f.dataTarget, 'rev-parse', 'HEAD'), f.dataCommit)
  git(f.dataTarget, 'switch', dataBranch)
  assert.equal((await updateComponent({ ...input, dryRun: true })).status, 'planned')
  assert.equal((await updateComponent(input)).applied_commit, selected)
  assert.equal(git(f.dataTarget, 'branch', '--show-current'), dataBranch)
  assert.ok(validateAppliedDataExtensions(f.prefix, f.dataTarget))
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), f.businessCommit)
  assert.equal(readFileSync(f.localState, 'utf8'), 'runtime state')
  assert.equal((await updateComponent({ prefix: f.prefix, component: dataId, rollback: true })).applied_commit, f.dataCommit)
  assert.equal(git(f.dataTarget, 'branch', '--show-current'), dataBranch)
  json(join(f.data, 'config/repositories.json'), { repositories: [{ id: businessId, path: '../business-agents', ref: dataBranch }] })
  await assert.rejects(f.pack(dataId, commit(f.data, 'wrong data binding'), 'wrong-binding'), /独立业务 Git 仓/)
  assert.equal(existsSync(join(f.root, 'wrong-binding.zip')), false)
})

test('分离布局中的业务候选核对读取候选 Harness 和导出', t => {
  const f = fixture(t)
  const agent = 'fixture-agent', packagePath = 'dsh-home/profiles/web/harness-bundle/plugins/fixture-export', exportName = './payload'
  const source = 'business:' + agent, importName = '@hep-extension/fixture-export', payload = '{"candidate":true}\n'
  const harness = { schema_version: '3.0', agent: { id: agent },
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'fixture' } }
  const contract = join(businessAgentsRoot(defaultAssetRoot()), currentHarnessContractPath)
  for (const [repository, content] of [[f.business, '{"candidate":false}\n'], [f.businessTarget, payload]]) {
    const candidate = join(repository, 'agents', agent)
    json(join(candidate, 'harness.yaml'), harness)
    put(join(repository, currentHarnessContractPath), readFileSync(contract))
    const plugin = join(candidate, packagePath)
    json(join(plugin, 'package.json'), { exports: { [exportName]: './payload.json' } })
    put(join(plugin, 'payload.json'), content)
  }
  json(join(f.data, 'workspace.json'), { ...f.workspace, extensions: [{ ...f.workspace.extensions[0],
    imports: { [importName]: { source, package: packagePath, export: exportName, sha256: sha256Text(payload) } },
  }] })
  assert.doesNotThrow(() => verifyBusinessImports(f.data, f.businessTarget))
  assert.throws(() => verifyBusinessImports(f.data, f.business), /登记摘要不符/)

  json(join(f.businessTarget, 'manifest.yaml'), { schema_version: 1, agents: [
    { agent_id: agent, status: 'active', path: `agents/${agent}`, evaluation_path: `agents/${agent}/evaluation.md` },
  ] })
  assert.doesNotThrow(() => verifyBusinessCatalog(f.data, f.businessTarget))
  json(join(f.businessTarget, 'agents', agent, 'harness.yaml'), { ...harness, loadable_assets: { ...harness.loadable_assets, preset_id: 'INVALID' } })
  assert.throws(() => verifyBusinessCatalog(f.data, f.businessTarget), /业务 Harness 校验失败：fixture-agent/)
})

test('离线更新分别切换业务和数据 Git 工作树，保留启动快照、本地不同文件和数据库，再分别回滚', async t => {
  const agent = 'zz-test-component-agent'
  const f = await databaseFixture(t, { agent })
  const instance = { name: 'zz-test-component', agent_id: agent, profile: 'web', port: 17901, status: 'stopped',
    asset_root: f.dataTarget, source_id: `business:${agent}` }
  await createPostgresRegistry(programRoot).createInstance(f.dataTarget, f.database.appUrlFile, instance)
  put(join(f.business, 'README.md'), 'new business')
  const businessCommit = commit(f.business, 'business update')
  put(join(f.business, 'README.md'), 'not committed')
  const business = await f.pack(businessId, businessCommit)
  const options = { prefix: f.prefix, component: businessId, bundle: business.archive }
  assert.equal((await updateComponent({ ...options, dryRun: true })).status, 'planned')
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), f.businessCommit)
  assert.deepEqual(readAppliedComponents(f.prefix).components, {})
  const installedBusiness = await updateComponent(options)
  assert.equal(installedBusiness.status, 'applied')
  assert.equal(installedBusiness.running_version, 'unverified')
  assert.equal(readFileSync(join(f.businessTarget, 'README.md'), 'utf8'), 'new business')
  assert.equal((await updateComponent(options)).status, 'unchanged')
  assert.equal(git(f.dataTarget, 'rev-parse', 'HEAD'), f.dataCommit)

  git(f.business, 'restore', '--', 'README.md')
  git(f.business, 'rm', '-r', `agents/${agent}`)
  json(join(f.business, 'manifest.yaml'), { schema_version: 1, agents: [] })
  const removed = await f.pack(businessId, commit(f.business, 'remove registered agent'), 'removed-agent')
  await assert.rejects(updateComponent({ ...options, bundle: removed.archive }), /业务工作树入口在目标提交中缺失/)
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), businessCommit)
  assert.deepEqual(await listInstanceRegistrations(f.prefix, f.dataTarget), [instance])

  put(join(f.data, 'mcp/revision.txt'), 'new data')
  json(join(f.data, 'workspace.json'), { ...f.workspace, extensions: [{ ...f.workspace.extensions[0], displayName: '更新的扩展' }] })
  const dataCommit = commit(f.data, 'data update')
  const data = await f.pack(dataId, dataCommit)
  const result = await updateComponent({ prefix: f.prefix, component: dataId, bundle: data.archive })
  assert.equal(result.activation, 'pending-offline-prepare')
  assert.equal(result.applied_commit, dataCommit)
  const state = readAppliedComponents(f.prefix).components
  const module = join(f.dataTarget, state[dataId].extensions[0].output, 'plugin.js')
  assert.equal(readFileSync(module, 'utf8'), 'export default "new data"\n')
  assert.deepEqual(validateAppliedDataExtensions(f.prefix, f.dataTarget), { extensions: state[dataId].extensions, generation: state[dataId].generation })
  put(module, 'unexpected extension content')
  assert.throws(() => validateAppliedDataExtensions(f.prefix, f.dataTarget), /扩展内容校验失败/)
  put(module, 'export default "new data"\n')
  assert.equal(state[businessId].commit, businessCommit)
  assert.equal(readFileSync(join(f.dataTarget, 'README.md'), 'utf8'), 'local tracked change')
  assert.equal(readFileSync(f.localState, 'utf8'), 'runtime state')
  assert.deepEqual(await listInstanceRegistrations(f.prefix, f.dataTarget), [instance])
  assert.deepEqual(JSON.parse(readFileSync(f.bootFile)), { boot: 'original' })
  assert.equal(JSON.parse(readFileSync(f.installation)).data.commit, f.dataCommit)

  assert.equal((await updateComponent({ prefix: f.prefix, component: businessId, rollback: true })).status, 'rolled-back')
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), f.businessCommit)
  assert.equal(git(f.dataTarget, 'rev-parse', 'HEAD'), dataCommit)
  assert.equal((await updateComponent({ prefix: f.prefix, component: dataId, rollback: true })).status, 'rolled-back')
  assert.equal(git(f.dataTarget, 'rev-parse', 'HEAD'), f.dataCommit)
  assert.equal(readFileSync(join(f.dataTarget, 'mcp/revision.txt'), 'utf8'), 'old')
  assert.equal(validateAppliedDataExtensions(f.prefix, f.dataTarget), undefined)
  assert.deepEqual(await listInstanceRegistrations(f.prefix, f.dataTarget), [instance])
})

test('拒绝改动启动站点、覆盖现场修改和 ZIP 文件清单篡改', async t => {
  const f = fixture(t)
  put(join(f.data, 'config/sites.json'), '{"original":false}')
  const invalid = await f.pack(dataId, commit(f.data, 'sites update'))
  await assert.rejects(updateComponent({ prefix: f.prefix, component: dataId, bundle: invalid.archive }), /须随整包更新/)
  put(join(f.business, 'README.md'), 'new business')
  const business = await f.pack(businessId, commit(f.business, 'readme update'))
  put(join(f.businessTarget, 'README.md'), 'keep local business')
  await assert.rejects(updateComponent({ prefix: f.prefix, component: businessId, bundle: business.archive }), /覆盖现场文件/)
  assert.equal(readFileSync(join(f.businessTarget, 'README.md'), 'utf8'), 'keep local business')
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), f.businessCommit)
  const unpacked = join(f.root, 'tamper')
  zipExtract(business.archive, unpacked)
  put(join(unpacked, bundlePaths.business, 'README.md'), 'modified archive')
  const archive = join(f.root, 'tamper.zip')
  zipCreate(unpacked, archive)
  await assert.rejects(updateComponent({ prefix: f.prefix, component: businessId, bundle: archive }), /摘要或权限校验失败/)
  assert.equal(existsSync(join(f.prefix, '.hep/state/component-updates')), false)
})

test('Git 已切换但持久化失败时恢复前一工作树和分支，保留同一更新包可重试', async t => {
  const businessBranch = 'feat/PLATFORM-recovery'
  const f = await databaseFixture(t, { businessBranch })
  put(join(f.business, 'README.md'), 'new business')
  const to = commit(f.business, 'business update')
  const business = await f.pack(businessId, to)
  const options = { prefix: f.prefix, component: businessId, bundle: business.archive }
  const command = join(f.root, 'bin/sync')
  const marker = join(f.root, 'injected')
  put(command, `#!/bin/sh
if [ "$3" = '${f.businessTarget}' ] && [ ! -e '${marker}' ]; then
  git -C "$3" rev-parse HEAD > '${marker}'
  exit 1
fi
exec /usr/bin/sync "$@"
`)
  chmodSync(command, 0o755)
  const path = process.env.PATH
  process.env.PATH = dirname(command) + ':' + path
  try { await assert.rejects(updateComponent(options), /组件应用失败，已恢复到/) }
  finally { process.env.PATH = path }
  assert.equal(readFileSync(marker, 'utf8').trim(), to)
  assert.equal(git(f.businessTarget, 'rev-parse', 'HEAD'), f.businessCommit)
  assert.equal(git(f.businessTarget, 'branch', '--show-current'), businessBranch)
  assert.equal(readFileSync(join(f.businessTarget, 'README.md'), 'utf8'), 'old')
  assert.deepEqual(readAppliedComponents(f.prefix).components, {})
  assert.equal(existsSync(join(f.prefix, '.hep/state/component-updates/transaction.json')), false)
  assert.equal((await updateComponent(options)).status, 'applied')
})
