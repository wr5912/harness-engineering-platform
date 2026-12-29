import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { defaultAssetRoot, localBusinessPaths, workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { contract } from '@harness-engineering-platform/hep-context/directory-layout'
import { sha256File as contextFileSha256 } from '@harness-engineering-platform/hep-context/sha256-file'
import { collectEntries, readManifest, sha256File, verifyEntries, writeChecksums } from '../manifest.mts'
import { bundlePaths, platformKnowledgeDirectory } from '../bundle-layout.mts'
import { dockerResourceVersions } from '../docker-resources.mts'
import { copyTree, run, tarCreate, zipCreate, zipExtract } from '../fsutil.mts'
import { rewriteKnownPaths, scanKnownOldPaths } from '../paths.mts'
import { initializeBusinessAccess } from '../../../host/hep-business-control/contracts/configuration.ts'
import { ensureDshScopeLink } from '../runtime.mts'
import { inspectDataRoot } from '../data.mts'
import { copyProgram, pack } from '../pack.mts'
import { verifyFrozenCompositionSources } from '../frozen-compositions.mts'
import { verifyDeployment } from '../verify.mts'
import { install } from '../install.mts'
import { copyDataState, platformHostStatePaths } from '../state.mts'
import { migrateSdkOperationHistory, prepareSdkOperationHistory } from '../layout/sdk-operation-history.mts'
import { legacySdkOperationsRelative, sdkOperationPath } from '@harness-engineering-platform/hep-instances/sdk-operation-paths'
import { compileProgramArtifacts } from '../compiled-artifacts.mts'
import { copyRuntimeInspectionModules, writePlatformPnpmFixture, writeRuntimeProjection } from './agent-fixture.mjs'
import { loadFrozenLfxBundle } from '../../../host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { publishCompositionVersion, readCompositions, versionConfig } from '../../../host/hep-mcp/contracts/composition-catalog.ts'

test('链接发布目录中的扩展编译使用一致的真实程序和数据根', async () => {
  const { root, close } = workspace()
  try {
    const staging = join(root, 'real'), linked = join(root, 'linked')
    const program = join(staging, 'harness-engineering-platform')
    const data = join(staging, 'manager-workspace/harness-engineering-platform-data')
    const write = (path, content) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content) }
    write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), '{"nodes":[]}')
    write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), '{}')
    write(join(program, 'packages/tooling/hep-deploy/package.json'), JSON.stringify({
      exports: { './platform-bundles': './build/platform-bundles.mts' },
    }))
    write(join(program, 'packages/tooling/hep-deploy/build/platform-bundles.mts'), `import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
const plugin = new URL('../platform-support/plugin/', import.meta.url);
for(const file of ['lib/composition-source-index.json', 'lib/native-mcp/index.mjs', 'lib/native-mcp/client.js', 'lib/native-mcp/package.json',
  'business/mcp-manager.js', '../../../../../apps/web/dsh-adapter/lib/platform-webserver.mjs']) {
 const path=new URL(file,plugin);mkdirSync(dirname(path.pathname),{recursive:true});writeFileSync(path,'built');
}`)
    write(join(data, 'workspace.json'), JSON.stringify({ extensions: [{ id: 'example', path: 'extensions/example' }] }))
    write(join(program, 'platform/extensions/entries.json'), '{}')
    write(join(data, 'extensions/example/input.ts'), 'export default true')
    const digestModule = import.meta.resolve('@harness-engineering-platform/hep-context/source-tree-digest')
    write(join(program, 'platform/extensions/example/build.mjs'), `import {mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {sourceTreeDigest} from ${JSON.stringify(digestModule)};
const data=process.env.HARNESS_ASSET_ROOT;
sourceTreeDigest({data},[realpathSync(join(data,'extensions/example/input.ts'))]);
const output=join(data,'.hep/state/build-cache/example');mkdirSync(output,{recursive:true});writeFileSync(join(output,'plugin.js'),'export default "built";');console.log(output);`)
    symlinkSync(staging, linked, 'dir')
    const extensions = compileProgramArtifacts(join(linked, 'harness-engineering-platform'), join(linked, 'manager-workspace/harness-engineering-platform-data'))
    assert.deepEqual(extensions, [{ id: 'example', output: '.hep/state/build-cache/example' }])
    const extension = await import(pathToFileURL(join(data, extensions[0].output, 'plugin.js')).href)
    assert.equal(extension.default, 'built')
  } finally { close() }
})

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'hep-deploy-test-'))
  mkdirSync(join(root, 'platform-manager-dsh-home'))
  return { root, close: () => rmSync(root, { recursive: true, force: true }) }
}

function pathMappingWorkspace() {
  const { root, close } = workspace()
  const data = join(root, contract.repositories.data), home = join(root, contract.repositories.managerHome)
  mkdirSync(data, { recursive: true })
  return { root: data, home, close }
}

test('升级副本按旧工作区归属迁移 SDK 回执，暂存不随数据复制', t => {
  const { root, close } = workspace()
  t.after(close)
  const source = join(root, 'source'), target = join(root, 'target'), id = 'sdk-history-one'
  const old = join(source, legacySdkOperationsRelative, id)
  mkdirSync(old, { recursive: true })
  mkdirSync(target)
  writeFileSync(join(source, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-sdk-history-source"}')
  writeFileSync(join(target, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-sdk-history-target"}')
  const record = { id, workspace_id: 'workspace-sdk-history-source', status: 'running', worker_pid: 123 }
  writeFileSync(join(old, 'operation.json'), JSON.stringify(record))
  writeFileSync(join(old, 'worker.log'), '历史诊断')
  writeFileSync(join(old, 'control-ack.json'), '{}')
  writeFileSync(join(old, 'input.json'), '{"input":"本次临时输入"}')
  writeFileSync(join(old, 'control-result.json'), '{"finalResponse":"待审结果"}')

  copyDataState(source, target)
  const migrated = sdkOperationPath(target, id)
  assert.deepEqual(readdirSync(migrated).sort(), ['control-ack.json', 'operation.json', 'worker.log'])
  const saved = JSON.parse(readFileSync(join(migrated, 'operation.json'), 'utf8'))
  assert.deepEqual([saved.id, saved.workspace_id, saved.status, saved.worker_pid], [id, record.workspace_id, 'unknown', undefined])
  assert.equal(readFileSync(join(migrated, 'worker.log'), 'utf8'), '历史诊断')
  assert.equal(existsSync(join(target, legacySdkOperationsRelative)), false)
  assert.equal(existsSync(join(old, 'input.json')), true)

  migrateSdkOperationHistory(target, { sourceRoot: source })
  writeFileSync(join(migrated, 'worker.log'), '不同回执')
  assert.throws(() => migrateSdkOperationHistory(target, { sourceRoot: source }), /不同的同名记录/u)
  assert.equal(readFileSync(join(migrated, 'worker.log'), 'utf8'), '不同回执')
  assert.deepEqual(JSON.parse(readFileSync(join(old, 'operation.json'), 'utf8')), record)
})

test('现场迁移等待旧 SDK Worker 退出，保留持久历史并退役通道目录', async t => {
  const { root, close } = workspace()
  const program = join(root, 'program'), data = join(root, 'data'), id = 'sdk-legacy-worker'
  const old = join(data, legacySdkOperationsRelative, id), channel = join(program, '.hep/state/sdk-control/c-fixture')
  mkdirSync(old, { recursive: true })
  mkdirSync(channel, { recursive: true })
  writeFileSync(join(channel, 'capability'), '已废止的测试凭据')
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-sdk-migrate-worker"}')
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', old])
  const exited = once(worker, 'exit')
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM')
    await exited
    close()
  })
  await once(worker, 'spawn')
  writeFileSync(join(old, 'operation.json'), JSON.stringify({
    id, workspace_id: 'workspace-sdk-migrate-worker', status: 'running', worker_pid: worker.pid,
  }))
  assert.throws(() => prepareSdkOperationHistory(program, data), /旧 SDK Worker 仍在运行/u)
  assert.ok(existsSync(old) && existsSync(channel))
  worker.kill('SIGTERM')
  await exited
  prepareSdkOperationHistory(program, data)
  assert.equal(existsSync(old), false)
  assert.equal(existsSync(join(program, '.hep/state/sdk-control')), false)
  assert.equal(JSON.parse(readFileSync(join(sdkOperationPath(data, id), 'operation.json'))).status, 'unknown')
})

test('程序离线快照保留标准镜像采用的完整 Web 编译输入，不混入未提交源码', () => {
  const { root, close } = workspace()
  try {
    const source = join(root, 'source'), staging = join(root, 'staging')
    mkdirSync(source)
    const git = (...args) => run('git', ['-C', source, ...args])
    git('init', '-b', 'main'); git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid')
    git('remote', 'add', 'origin', 'https://example.invalid/program.git')
    writeFileSync(join(source, '.gitignore'), 'apps/web/dsh-adapter/lib/\n')
    writeFileSync(join(source, 'source.mjs'), 'committed')
    const committedDigest = sha256File(join(source, 'source.mjs'))
    git('add', '.'); git('commit', '-m', 'fixture')
    writeFileSync(join(source, 'source.mjs'), 'uncommitted')
    const web = join(source, 'apps/web/dsh-adapter/lib')
    mkdirSync(web, { recursive: true })
    writeFileSync(join(web, 'index.mjs'), 'entry')
    writeFileSync(join(web, 'chunk-existing.mjs'), 'existing image input')
    copyProgram(source, staging)
    assert.equal(sha256File(join(staging, 'harness-engineering-platform/source.mjs')), committedDigest)
    assert.deepEqual(collectEntries(join(staging, 'harness-engineering-platform/apps/web/dsh-adapter/lib')), collectEntries(web))
    assert.equal(existsSync(join(staging, 'harness-engineering-platform/.git')), false)
    assert.ok(existsSync(join(staging, 'install/repositories/program.bundle')))

    const directory = 'packages/host/hep-branding', brandSource = directory + '/src/index.ts', brandOutput = directory + '/lib/index.js'
    const pkg = '@harness-engineering-platform/hep-branding'
    const context = 'packages/host/hep-context', contextPackage = '@harness-engineering-platform/hep-context'
    const tooling = 'packages/tooling/hep-deploy', tool = '@harness-engineering-platform/hep-deploy'
    const toolSources = {
      'pnpm-workspace.yaml': 'packages: [packages/tooling/*]\n',
      [`${tooling}/package.json`]: JSON.stringify({ name: tool, private: true, type: 'module', exports: { './agent-pack': './agent/pack.mts' } }),
      [`${tooling}/agent/pack.mts`]: 'export default "frozen-agent-pack"\n',
    }
    mkdirSync(join(source, 'packages/tooling/hep-deploy/platform-support/plugin'), { recursive: true })
    mkdirSync(join(source, brandSource, '..'), { recursive: true })
    mkdirSync(join(source, brandOutput, '..'), { recursive: true })
    writeFileSync(join(source, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({
      packages: { [contextPackage]: context, [pkg]: directory, [tool]: tooling },
      nodes: [
        { id: 'H01', name: 'hep-context', package: contextPackage, source: `${context}/src/index.ts`, output: `${context}/lib/index.js` },
        { id: 'H13', name: 'hep-branding', package: pkg, source: brandSource, output: brandOutput },
      ],
    }))
    writeFileSync(join(source, brandSource), 'branding-source', { mode: 0o600 })
    writeFileSync(join(source, brandOutput), 'old-generated-artifact')
    for (const [file, contents] of Object.entries(toolSources)) {
      mkdirSync(dirname(join(source, file)), { recursive: true })
      writeFileSync(join(source, file), contents, { mode: 0o600 })
    }
    const toolingIgnored = [`${tooling}/lib`, `${tooling}/node_modules`, `${tooling}/.local`]
    for (const path of toolingIgnored) {
      mkdirSync(join(source, path), { recursive: true })
      writeFileSync(join(source, path, 'local-only.mjs'), 'local state')
    }
    const platformRuntimeFiles = [`${tooling}/profile/rendered-profile.mts`, `${tooling}/profile/program-links.mts`, `${tooling}/profile/runtime-dsh.mts`,
      `${tooling}/profile/codex-retirement.mts`, 'packages/host/hep-context/contracts/profile-files.ts',
      'packages/host/hep-context/contracts/migration-file.ts',
      `${tooling}/profile/native-store.mts`, `${tooling}/profile/native-store-system.mts`,
      `${tooling}/profile/manager-context.mts`, `${tooling}/profile/prepare.mts`,
      'packages/host/hep-context/contracts/applied-platform.ts', `${tooling}/profile/applied-platform-prepare.mts`,
      'packages/host/hep-context/contracts/runtime-environment.ts',
      'apps/cli/manager-start.mts', 'apps/cli/manager-process.mts', 'apps/cli/manager-initialize.mts',
      `${tooling}/bootstrap-preflight.mts`,
      `${tooling}/bootstrap/server.mts`, `${tooling}/bootstrap/workspace.ts`, `${tooling}/bootstrap/client.ts`, `${tooling}/bootstrap/business-repository.ts`,
      'packages/host/hep-context/contracts/listen-address.ts',
      'packages/runtime/hep-business-runtime/adapter/instance-startup.json',
      'packages/runtime/hep-business-runtime/adapter/managed-instance-runtime-image-audit.mts']
    for (const tool of platformRuntimeFiles) {
      mkdirSync(join(source, tool, '..'), { recursive: true })
      writeFileSync(join(source, tool), tool, { mode: 0o600 })
      assert.equal(existsSync(join(staging, 'harness-engineering-platform', tool)), false)
    }
    writeFileSync(join(source, '.gitignore'), 'lib/\nnode_modules/\n.local/\n')
    const current = join(root, 'current')
    copyProgram(source, current, undefined, true)
    const program = join(current, 'harness-engineering-platform')
    assert.equal(readFileSync(join(program, brandSource), 'utf8'), 'branding-source')
    assert.equal(statSync(join(program, brandSource)).mode & 0o777, 0o644)
    assert.equal(existsSync(join(program, brandOutput)), false)
    for (const [file, contents] of Object.entries(toolSources)) {
      assert.equal(readFileSync(join(program, file), 'utf8'), contents)
      assert.equal(statSync(join(program, file)).mode & 0o777, 0o644, file)
      assert.equal(existsSync(join(staging, 'harness-engineering-platform', file)), false)
    }
    for (const path of toolingIgnored) assert.equal(existsSync(join(program, path)), false)
    assert.equal(run(process.execPath, ['--input-type=module', '--eval', `import pack from '${tool}/agent-pack'; console.log(pack)`],
      { cwd: join(program, tooling) }).trim(), 'frozen-agent-pack')
    for (const tool of platformRuntimeFiles) {
      assert.equal(readFileSync(join(program, tool), 'utf8'), tool)
      assert.equal(statSync(join(program, tool)).mode & 0o777, 0o644, tool)
    }
  } finally { close() }
})

test('程序封包使用冻结源码核对离线依赖，拒绝陈旧锁和缺失的顶层链接', t => {
  const { root, close } = workspace()
  t.after(close)
  const program = join(root, 'program'), assets = join(root, 'assets')
  const write = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content) }
  const plugin = 'packages/tooling/hep-deploy/platform-support/plugin', web = 'apps/web/dsh-adapter'
  const pkg = '{"dependencies":{"ajv":"8.20.0"}}\n', lock = 'lockfileVersion: 9\n'
  for (const [directory, manifest] of [[plugin, pkg], [web, '{}\n']]) {
    write(join(program, directory, 'package.json'), manifest)
    write(join(program, directory, 'pnpm-lock.yaml'), lock)
    write(join(assets, 'program', directory, 'package.json'), manifest)
    write(join(assets, 'program', directory, 'pnpm-lock.yaml'), lock)
    write(join(assets, 'program', directory, 'node_modules/.pnpm/lock.yaml'), lock)
  }
  const git = (...args) => run('git', ['-C', program, ...args])
  git('init', '-b', 'main'); git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid')
  git('remote', 'add', 'origin', 'https://example.invalid/program.git')
  git('add', '.'); git('commit', '-m', 'fixture')
  // 工作树上的依赖合同发生修改时，默认包仍依据 Git 快照。
  write(join(program, plugin, 'package.json'), '{"dependencies":{"ajv":"9.0.0"}}\n')
  const modules = join(assets, 'program', plugin, 'node_modules')
  const store = '.pnpm/ajv@8.20.0/node_modules/ajv'
  write(join(modules, store, 'package.json'), '{"name":"ajv","version":"8.20.0"}\n')
  const cachedLock = join(assets, 'program', plugin, 'pnpm-lock.yaml')
  write(cachedLock, 'old lock\n')
  assert.throws(() => copyProgram(program, join(root, 'old-lock'), assets), /platform-support\/plugin.*pnpm-lock.yaml/)
  write(cachedLock, lock)
  assert.throws(() => copyProgram(program, join(root, 'missing-direct'), assets), /platform-support\/plugin.*node_modules\/ajv/)
  symlinkSync(store, join(modules, 'ajv'))
  const staged = join(root, 'valid')
  copyProgram(program, staged, assets)
  const packaged = join(staged, 'harness-engineering-platform', plugin)
  assert.equal(readFileSync(join(packaged, 'package.json'), 'utf8'), pkg)
  assert.equal(readlinkSync(join(packaged, 'node_modules/ajv')), store)
  rmSync(join(modules, 'ajv'))
  write(join(modules, 'ajv/package.json'), '{"name":"ajv","version":"8.20.0"}\n')
  copyProgram(program, join(root, 'physical-direct'), assets)
  const external = join(root, 'external-modules')
  renameSync(modules, external)
  symlinkSync(external, modules)
  assert.throws(() => copyProgram(program, join(root, 'absolute-modules'), assets), /node_modules 目录指向离线项目之外/)
  rmSync(modules)
  symlinkSync(relative(dirname(modules), external), modules)
  assert.throws(() => copyProgram(program, join(root, 'external-modules-link'), assets), /node_modules 目录指向离线项目之外/)
})

test('文件 SHA 保留空文件、二进制、跨块末尾和连续调用的完整摘要', () => {
  assert.equal(sha256File, contextFileSha256)
  const { root, close } = workspace()
  try {
    for (const size of [0, 1, 65535, 65536, 65537, 131089]) {
      const bytes = Buffer.alloc(size)
      for (let index = 0; index < size; index++) bytes[index] = index % 251
      const file = join(root, `binary ${size}.bin`)
      writeFileSync(file, bytes)
      const expected = createHash('sha256').update(bytes).digest('hex')
      assert.equal(sha256File(file), expected)
      assert.equal(sha256File(file), expected)
    }
    symlinkSync('binary 65537.bin', join(root, 'linked.bin'))
    assert.equal(sha256File(join(root, 'linked.bin')), sha256File(join(root, 'binary 65537.bin')))
    assert.throws(() => sha256File(join(root, 'missing.bin')), error => error.code === 'ENOENT')
    assert.throws(() => sha256File(root), error => error.code === 'EISDIR')
  } finally { close() }
})

test('256MiB 文件散列不增加整文件大小的进程峰值内存', () => {
  const { root, close } = workspace()
  try {
    const file = join(root, 'sparse.bin')
    writeFileSync(file, '')
    truncateSync(file, 256 * 1024 * 1024)
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const {sha256File}=await import(process.argv[1]);
      const before=process.resourceUsage().maxRSS;
      const digest=sha256File(process.argv[2]);
      console.log(JSON.stringify({digest,extraPeakKiB:process.resourceUsage().maxRSS-before}));
    `, new URL('../manifest.mts', import.meta.url).href, file], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const observed = JSON.parse(result.stdout)
    assert.equal(observed.digest, 'a6d72ac7690f53be6ae46ba88506bd97302a093f7108472bd9efc3cefda06484')
    assert.ok(observed.extraPeakKiB < 32 * 1024, `散列额外峰值 ${observed.extraPeakKiB} KiB 超过固定缓冲预算`)
  } finally { close() }
})

test('超过2GiB的稀疏文件仍包含最后不足一块的全部字节', () => {
  const { root, close } = workspace()
  try {
    const file = join(root, 'large.bin')
    writeFileSync(file, '')
    truncateSync(file, 2 * 1024 * 1024 * 1024 + 17)
    assert.equal(sha256File(file), 'd9378e43c0e666027848e63668ba0a821b4726843e366626946e3823b477299e')
  } finally { close() }
})

test('部署核对检查唯一绑定的原生工作区，不要求首次使用标记', async () => {
  const { root, close } = workspace()
  try {
    const dataRoot = join(root, 'data')
    const storage = join(root, contract.repositories.managerHome, 'storages/workspace.json')
    mkdirSync(join(storage, '..'), { recursive: true })
    const check = async (ids, workspaces, defaultWorkspaceId) => {
      writeFileSync(storage, JSON.stringify({ global: { workspaceIds: ids, defaultWorkspaceId }, tables: { workspaces } }))
      const result = await verifyDeployment({ prefix: join(root, 'program'), dataRoot })
      return result.checks.find(check => check.id === 'default-workspace')
    }
    assert.equal((await check(['bound'], { bound: { path: dataRoot } })).status, 'ok')
    assert.equal((await check(['bound'], { bound: { path: dataRoot } }, 'bound')).status, 'ok')
    assert.equal((await check(['bound'], { bound: { path: root } })).status, 'mismatch')
    assert.equal((await check(['bound'], {})).status, 'mismatch')
    assert.equal((await check(['bound', 'other'], { bound: { path: dataRoot }, other: { path: root } })).status, 'mismatch')
    mkdirSync(join(dataRoot, 'config'), { recursive: true })
    writeFileSync(join(dataRoot, 'config/assistant-workspace.json'), JSON.stringify({ workspaceRoot: '..' }))
    assert.equal((await check(['bound'], { bound: { path: root } })).status, 'ok')
    assert.equal((await check(['bound'], { bound: { path: dataRoot } })).status, 'mismatch')
    const profile = join(root, contract.repositories.managerHome, 'profiles/harness-platform/harness-platform.patch.yml')
    mkdirSync(join(profile, '..'), { recursive: true })
    const skills = join(root, contract.repositories.managerHome, 'skills/task')
    mkdirSync(skills, { recursive: true })
    writeFileSync(join(skills, 'SKILL.md'), '# 代表任务')
    const profileCheck = async text => {
      writeFileSync(profile, text)
      return (await verifyDeployment({ prefix: join(root, 'program'), dataRoot })).checks.find(check => check.id === 'profile-skills')
    }
    assert.equal((await profileCheck('- id: skill-filesystem\n  disabled: false\n')).status, 'ok')
    assert.equal((await profileCheck('- id: skill-filesystem\n  config: {includeDefaultRoots: false}\n')).status, 'mismatch')
    assert.equal((await profileCheck('- id: skill-filesystem\n  config: false\n')).status, 'mismatch')
    assert.equal((await profileCheck('- id: example\n  config: {note: {id: skill-filesystem, config: {includeDefaultRoots: false}}}\n')).status, 'ok')
    assert.equal((await profileCheck('- id: preset-standard\n  config: {plugins: [{name: "@deepseek-ai/dsh-skill-filesystem", config: {customSkillDirs: ["/extra"]}}]}\n')).status, 'mismatch')
  } finally { close() }
})

test('部署验证支持显式指定程序和数据目录', () => {
  const { root, close } = workspace()
  try {
    const cli = new URL('../cli.mts', import.meta.url).pathname
    const expectedProgram = join(root, 'custom-program')
    const expectedData = join(root, 'custom-data')
    const verified = spawnSync(process.execPath, [cli, 'verify', '--prefix', expectedProgram, '--data-root', expectedData, '--json'], { encoding: 'utf8' })
    assert.equal(verified.status, 0, verified.stderr)
    const checks = JSON.parse(verified.stdout).checks
    assert(checks.find(check => check.id === 'program-integrity').detail.includes(expectedProgram))
    assert(checks.find(check => check.id === 'profile').detail.startsWith(join(root, contract.repositories.managerHome) + '/'))
  } finally { close() }
})

test('manifest 校验文件、符号链接与额外文件', () => {
  const { root, close } = workspace()
  try {
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(join(root, 'bin', 'node'), 'node')
    symlinkSync('bin/node', join(root, 'node-link'))
    const entries = collectEntries(root)
    assert.equal(verifyEntries(root, entries).length, 0)
    writeFileSync(join(root, 'extra'), 'x')
    assert.match(verifyEntries(root, entries).join('\n'), /清单外文件：extra/)
  } finally { close() }
})

test('无过滤目录复制保留符号链接，已有目标仍复制目录内容', () => {
  const { root, close } = workspace()
  try {
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'file'), 'value')
    symlinkSync('file', join(source, 'link'))
    const fresh = join(root, 'fresh')
    copyTree(source, fresh)
    assert.equal(readFileSync(join(fresh, 'link'), 'utf8'), 'value')
    const existing = join(root, 'existing')
    mkdirSync(existing)
    copyTree(source, existing)
    assert.equal(readFileSync(join(existing, 'file'), 'utf8'), 'value')
  } finally { close() }
})

test('安装时只保存显式的业务网关端口，网关可独立指定监听和公开入口', () => {
  const { root, close } = workspace()
  try {
    const file = join(root, 'config/business-access.json')
    mkdirSync(join(root, 'config'))
    const gateway = { host: '127.0.0.1', port: 53105, publicOrigin: 'https://business.example',
      publicOriginMode: 'explicit', sharedSecretFile: join(root, 'secret'), instances: [] }
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway }))
    assert.equal(initializeBusinessAccess(root, 53106), true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).gateway, { ...gateway, port: 53106 })
    const before = readFileSync(file, 'utf8')
    assert.equal(initializeBusinessAccess(root), false)
    assert.equal(readFileSync(file, 'utf8'), before)
  } finally { close() }
})

test('敏感安装包归档仅允许打包用户读取，覆盖旧归档也保持权限', () => {
  const { root, close } = workspace()
  try {
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'credential'), 'secret')
    const archive = join(root, 'bundle.zip')
    writeFileSync(archive, '', { mode: 0o644 })
    zipCreate(source, archive)
    assert.equal(statSync(archive).mode & 0o777, 0o600)
  } finally { close() }
})

test('manifest 允许显式忽略清单自身', () => {
  const { root, close } = workspace()
  try {
    writeFileSync(join(root, 'a'), 'a')
    writeFileSync(join(root, 'manifest.json'), '{}')
    const entries = collectEntries(root)
    assert.deepEqual(verifyEntries(root, entries, ['manifest.json']), [])
  } finally { close() }
})

test('真实数据工作区不要求持有管理助手的 Skill', () => {
  const { root: base, close } = workspace()
  const root = join(base, contract.repositories.data), home = join(base, contract.repositories.managerHome)
  mkdirSync(root, { recursive: true })
  try {
    assert.ok(inspectDataRoot(root).missing.includes('AGENTS.md'))
    mkdirSync(join(root, 'config'), { recursive: true })
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-test', legacyRoots: [] }))
    writeFileSync(join(root, 'AGENTS.md'), '# test\n')
    assert.deepEqual(inspectDataRoot(root).missing, [])
    assert.equal(inspectDataRoot(root).skills, 0)
    mkdirSync(join(root, '.agents', 'skills', 'demo'), { recursive: true })
    writeFileSync(join(root, '.agents', 'skills', 'demo', 'SKILL.md'), '# demo\n')
    assert.equal(inspectDataRoot(root).skills, 0)
    mkdirSync(join(home, 'skills/manage'), { recursive: true })
    writeFileSync(join(home, 'skills/manage/SKILL.md'), '# manage\n')
    const check = inspectDataRoot(root)
    assert.deepEqual(check.missing, [])
    assert.equal(check.skills, 1)
    assert.equal(existsSync(join(root, 'agents')), false)
    assert.equal(existsSync(join(root, 'evolution')), false)
  } finally { close() }
})

test('安装器为 DSH 构建树补齐 dsh-scope 链接', () => {
  const { root, close } = workspace()
  try {
    mkdirSync(join(root, 'packages', 'core', 'scope'), { recursive: true })
    ensureDshScopeLink(root)
    assert.equal(realpathSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-scope')), join(root, 'packages', 'core', 'scope'))
  } finally { close() }
})

test('打包时拒绝未构建的 DSH 和缺少二进制的 Git 资源', () => {
  const { root, close } = workspace()
  try {
    const program = join(root, 'program'), assets = join(root, 'assets')
    for (const name of ['platform', 'runtime', 'plugins']) mkdirSync(join(program, name), { recursive: true })
    mkdirSync(join(program, 'platform', 'deploy'), { recursive: true })
    writeFileSync(join(program, 'platform', 'deploy', 'install.sh'), '#!/bin/sh\n')
    for (const path of ['program/packages/tooling/hep-deploy/platform-support/plugin/node_modules', 'program/apps/web/dsh-adapter/node_modules', 'node', 'pnpm', 'git/root']) {
      mkdirSync(join(assets, path), { recursive: true })
    }
    const options = { programRoot: program, assetsDir: assets, out: join(root, 'out'), arch: 'arm64',
      includeImage: false, includeData: false, allowDirty: true, keepStaging: false }
    assert.throws(() => pack(options), /缺少已构建的 DSH CLI/)
    mkdirSync(join(assets, 'dsh', 'apps', 'cli', 'lib'), { recursive: true })
    writeFileSync(join(assets, 'dsh', 'apps', 'cli', 'lib', 'bin.js'), '')
    writeFileSync(join(assets, 'git', 'git'), '#!/bin/sh\n')
    assert.throws(() => pack(options), /Git 离线资源缺少可执行入口或包内二进制/)
  } finally { close() }
})

test('路径映射重写实例登记、Compose 与配置', () => {
  const { root, home, close } = pathMappingWorkspace()
  try {
    mkdirSync(join(root, '.hep/state', 'instances', 'agent-1'), { recursive: true })
    mkdirSync(join(root, 'config'), { recursive: true })
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-test', legacyRoots: ['/home/old/data'] }))
    writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify({ gateway: { sharedSecretFile: '/home/old/data/.hep/state/secret' } }))
    writeFileSync(join(root, '.hep/state', 'instances', 'agent-1', 'instance.json'), JSON.stringify({
      asset_root: '/home/old/data',
      home_directory: '/home/old/data/.hep/state/instances/agent-1/dsh-home',
      mounts: { managed: '/home/old/data/evolution/x/candidate/dsh/managed' },
    }))
    writeFileSync(join(root, '.hep/state', 'instances', 'agent-1', 'compose.yaml'), 'source: /home/old/data\n')
    const userPatch = join(home, 'profiles/harness-platform/cordis.patch.yml')
    mkdirSync(join(userPatch, '..'), { recursive: true })
    writeFileSync(userPatch, 'baseURL: /home/old/data/provider\n')
    const report = rewriteKnownPaths(root, [
      { from: '/home/old', to: '/home/new' },
      { from: '/home/old/data', to: '/home/new/data' },
    ])
    assert.ok(report.changed.length >= 4)
    assert.equal(scanKnownOldPaths(root, ['/home/old']).length, 0)
    const instance = JSON.parse(readFileSync(join(root, '.hep/state', 'instances', 'agent-1', 'instance.json'), 'utf8'))
    assert.equal(instance.asset_root, '/home/new/data')
    assert.match(instance.home_directory, /^\/home\/new\/data\//)
    assert.match(readFileSync(userPatch, 'utf8'), /\/home\/new\/data\/provider/)
  } finally { close() }
})

test('完整包携带原生设置和目标插件依赖，排除源主机会话及历史数据', async () => {
  const { root, close } = workspace()
  try {
    const source = join(root, 'source')
    const program = join(source, contract.repositories.program), data = join(source, contract.splitWorkspace.data)
    const home = join(source, contract.repositories.managerHome), business = join(source, contract.repositories.business)
    const assets = join(root, 'assets')
    const write = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content) }
    const commitRepository = repo => {
      const git = (...args) => run('git', ['-C', repo, ...args])
      git('init', '-b', 'main')
      git('config', 'user.name', 'fixture')
      git('config', 'user.email', 'fixture@example.invalid')
      git('remote', 'add', 'origin', 'https://example.invalid/' + repo.split('/').at(-1) + '.git')
      git('add', '.')
      git('commit', '-m', 'fixture')
    }
    write(join(source, '.hep/sources.json'), JSON.stringify({ directory_layout_version: contract.splitWorkspace.version }))
    write(join(source, 'tools/hep-lab'), 'fixture')
    write(join(source, '.gitignore'), 'harness-engineering-platform/\nharness-engineering-platform-data/\nmanager-workspace/*\n!manager-workspace/.manager-workspace\nplatform-manager-dsh-home/\n')
    write(join(source, 'manager-workspace/.manager-workspace'), '')
    const assetContract = 'contract/asset-contract.v3.schema.json'
    write(join(business, assetContract), readFileSync(join(businessAgentsRoot(defaultAssetRoot()), assetContract)))
    write(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: fixture, path: agents/fixture, status: active}\n')
    const agent = join(business, 'agents/fixture')
    const dshHome = join(agent, 'dsh-home')
    const bundle = join(dshHome, 'profiles/web/harness-bundle')
    write(join(agent, 'harness.yaml'), JSON.stringify({ schema_version: '3.0', agent: { id: 'fixture' },
      loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'fixture' } }))
    write(join(dshHome, 'AGENTS.md'), '测试角色')
    write(join(dshHome, 'profiles/web/package.json'), JSON.stringify({
      dependencies: { '@hep-business/fixture': 'link:./harness-bundle' },
      dsh: { profile: { bundles: ['@hep-business/fixture'] } },
    }))
    write(join(dshHome, 'profiles/web/cordis.patch.yml'), '- {id: fixture-harness, name: "link:./harness-bundle"}\n')
    write(join(bundle, 'package.json'), '{"name":"@hep-business/fixture","dsh":{"bundle":{"patch":"cordis.patch.yml"}}}')
    write(join(bundle, 'cordis.patch.yml'), '[]\n')
    write(join(bundle, 'presets/fixture/agent.cordis.yml'), '[]\n')
    write(join(home, 'AGENTS.md'), 'fixture manager')
    write(join(home, '.gitignore'), 'sessions/\nplugins/subscriptions/\n')
    for (const repo of [source, home, business]) commitRepository(repo)
    const legacy = '.hep/state/artifacts/retained/fixture-history'
    const plugin = legacy + '/candidate/dsh/managed/voice'
    const oldModule = plugin + '/node_modules/fixture-runtime/index.js'
    const oldRun = legacy + '/runs/run-archived/observations.md'
    const identityA = { tag: 'hep:frozen-a', fingerprint: `sha256:${'a'.repeat(64)}` }
    const identityB = { tag: 'hep:advanced-b', fingerprint: `sha256:${'b'.repeat(64)}` }
    const manager = { schemaVersion: 2,
      servers: [{ id: 'fixture-source', enabled: false, tools: { mode: 'all', names: [] }, auth: { type: 'none' } }],
      groups: [{ id: 'fixture-group', members: [
        { serverId: 'fixture-source', names: ['read_fixture'], resourceUris: [], resourceTemplates: [] },
        { serverId: 'platform-compositions', names: ['fixture-flow-0'], resourceUris: [], resourceTemplates: [] },
      ] }], publicationAuth: { bearerToken: 'same-batch-mcp-token' } }
    const sourceAccess = { enabled: true, policy: 'keep-policy', gateway: { host: '127.0.0.1', port: 53105,
      sharedSecretFile: '.hep/state/credentials/business-shared.key', instances: [{ agentId: 'agent', instanceId: 'source-instance' }] } }
    const fixtureFlow = { data: { edges: [], nodes: [{ id: 'fixed', position: { x: 0, y: 0 },
      data: { id: 'fixed', node: { is_output: true, template: { code: { value: '# 固定结果' } } } } }] } }
    const frozenFixtures = [0, 1024 * 1024].map((size, index) => {
      const bundle = { engine: 'lfx==1.13.1', flow: fixtureFlow, children: {}, modules: { 'fixed.py': '#' + ' '.repeat(size) } }
      const entry = { id: `fixture-flow-${index}` }, flowDigest = lfxDigest(bundle)
      publishCompositionVersion(entry, { workflow: entry.id, kind: 'workflow', engine: 'lfx', flowDigest,
        toolName: entry.id, title: '固定流程', description: '离线测试流程', connectionId: 'platform-compositions' })
      const path = `mcp/compositions/${entry.id}/versions/${flowDigest}/bundle.json`
      return { entry, path, bytes: JSON.stringify(bundle, null, 2) + '\n', flowDigest }
    })
    const controlState = { schemaVersion: 1, restrictionVersion: 7, instances: { source: {} }, sessions: { session: {} },
      resources: { report: {} }, riskFacts: { risk: { scope: { instanceId: 'source-instance' } }, portable: { scope: { agentId: 'agent' } } },
      localRiskFacts: { local: { scope: { runtimeGeneration: 'source-generation' } } }, restrictions: {
        instance: { scope: { instanceId: 'source-instance' } }, generation: { scope: { runtimeGeneration: 'source-generation' } },
        agent: { scope: { agentId: 'agent' }, reason: 'portable-agent-policy' }, subject: { scope: { subjectId: 'user' }, reason: 'portable-subject-policy' },
      },
      events: [{ id: 'historical-event' }], additionalHistory: 'keep-history' }
    const deployDirectory = 'packages/tooling/hep-deploy'
    const platformBuilder = deployDirectory + '/build/platform-bundles.mts'
    const platformProject = deployDirectory + '/platform-support/plugin'
    const dependencyNames = ['semver', 'js-yaml', 'esbuild']
    const fromFixture = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))
    const packageOf = (name, from = fromFixture) => from.resolve(name + '/package.json')
    const dependencies = Object.fromEntries(dependencyNames.map(name => [name, JSON.parse(readFileSync(packageOf(name), 'utf8')).version]))
    for (const [repo, file] of [[program, deployDirectory + '/install.sh'], [data, 'workspace.json']]) {
      write(join(repo, file), '{}')
      write(join(repo, '.gitignore'), '.hep/state/\nnode_modules\n')
      if (repo === data) {
        write(join(data, 'AGENTS.md'), '打包测试数据')
        write(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-pack-fixture', extensions: [] }))
        write(join(data, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: relative(data, business) }] }))
        write(join(data, 'config/assistant-workspace.json'), JSON.stringify({ schemaVersion: 1, defaultRepositoryId: 'manager-workspace',
          workspaceRoot: '../manager-workspace', allowedRepositoryIds: ['business-agents'], excludedRepositoryIds: ['data'] }))
        write(join(data, 'config/business-access.json'), JSON.stringify(sourceAccess))
        write(join(data, 'mcp/manager.json'), JSON.stringify(manager))
        write(join(data, 'mcp/compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: frozenFixtures.map(row => row.entry) }))
        for (const row of frozenFixtures) write(join(data, row.path), row.bytes)
        write(join(data, legacy, 'change.yaml'), 'experiment_id: EXP-fixture-001\nagent_id: fixture\n')
        write(join(data, legacy, 'candidate/harness.yaml'), 'loadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: fixture\n  profile_patch: dsh/managed/fixture.patch.yml\n')
        write(join(data, plugin, 'package.json'), '{"dependencies":{"fixture-runtime":"1.0.0"}}')
        write(join(data, oldRun), '固定历史运行\n')
      } else {
        const deployPackage = '@harness-engineering-platform/hep-deploy'
        const buildTools = ['build-env', 'build-npm', 'pnpm-lock', 'source-build']
        const exports = Object.fromEntries([...buildTools, 'platform-bundles'].map(name => [`./${name}`, `./build/${name}.mts`]))
        for (const name of buildTools) write(join(join(program, deployDirectory), 'build', `${name}.mts`), 'export {}\n')
        write(join(join(program, deployDirectory), 'package.json'), JSON.stringify({ name: deployPackage, private: true, exports }))
        write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({
          nodes: [], packages: { [deployPackage]: deployDirectory },
        }))
        for (const [directory, name] of [['packages/host/hep-context', 'hep-context'], ['packages/runtime/hep-business-runtime', 'hep-business-runtime']]) {
          write(join(program, directory, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/' + name }))
        }
        write(join(program, deployDirectory, 'cli.mts'), 'export {}\n')
        const frozen = new URL('../frozen-compositions.mts', import.meta.url).href
        write(join(program, deployDirectory, 'frozen-compositions.mts'),
          `export { materializeFrozenCompositionSources, publishFrozenCompositions } from ${JSON.stringify(frozen)}\n`)
        const standalone = join(program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps')
        write(join(standalone, '../source.lock.json'), '{"package_manager":"pnpm@11.28.5","cli_version":"0.3.0-rc.1"}')
        write(join(standalone, 'package.json'), '{"dependencies":{}}')
        write(join(standalone, 'package-lock.json'), '{"packages":{"":{"dependencies":{}}}}')
        write(join(standalone, 'requirements.txt'), '')
        for (const directory of [platformProject, 'apps/web/dsh-adapter']) {
          write(join(program, directory, 'package.json'), directory === platformProject ? JSON.stringify({ type: 'module', dependencies }) : '{}')
          write(join(program, directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        }
        write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp-manager.js'), 'export default true\n')
        writeRuntimeProjection(program)
        write(join(program, 'runtime-identity.json'), JSON.stringify(identityA))
        write(join(program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'), 'import { readFileSync } from "node:fs"\nconsole.log(readFileSync(new URL("../../../../runtime-identity.json", import.meta.url), "utf8"))\n')
        write(join(program, platformBuilder), `import {existsSync,mkdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {dirname,join} from 'node:path';
import {writeRuntimeProjection} from ${JSON.stringify(new URL('./agent-fixture.mjs', import.meta.url).href)};
const program = process.env.HARNESS_PROGRAM_ROOT;
const plugin = join(program, 'packages/tooling/hep-deploy/platform-support/plugin');
const root=process.env.HARNESS_ASSET_ROOT, asset=join(root,${JSON.stringify(frozenFixtures[1].path)});
if(!existsSync(asset))throw new Error('构建前未物化固定源版本');
if (existsSync(join(dirname(asset),'bundle.asset.json'))) {
 const {loadFrozenLfxBundle}=await import(${JSON.stringify(new URL('../../../host/hep-mcp/contracts/lfx-frozen-assets.ts', import.meta.url).href)});
 const {lfxDigest}=await import(${JSON.stringify(new URL('../../../host/hep-mcp/contracts/lfx-bundle-digest.ts', import.meta.url).href)});
 const config=${JSON.stringify(frozenFixtures[1].entry.published)};
 if(lfxDigest(loadFrozenLfxBundle(root,config.workflow,config.flowDigest))!==config.flowDigest)throw new Error('构建前未准备冻结源制品');
}
const source=readFileSync(join(program,'packages/tooling/hep-deploy/install.sh'),'utf8');
for(const file of ['lib/composition-source-index.json', 'lib/native-mcp/index.mjs', 'lib/native-mcp/client.js', 'lib/native-mcp/package.json',
  'business/mcp-manager.js', '../../../../../apps/web/dsh-adapter/lib/platform-webserver.mjs']) {
 const target=join(plugin,file);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,'export default '+JSON.stringify(source)+';\\n');
}
writeRuntimeProjection(program);
const advance=${JSON.stringify(join(program, '.hep/state/advance-source'))};
if(existsSync(advance)) {
 unlinkSync(advance);writeFileSync(${JSON.stringify(join(program, 'runtime-identity.json'))},${JSON.stringify(JSON.stringify(identityB))});
 execFileSync('git',['-C',${JSON.stringify(program)},'add','runtime-identity.json']);
 execFileSync('git',['-C',${JSON.stringify(program)},'commit','-m','Advance live image source'],{stdio:'ignore'});
}
`)
      }
      commitRepository(repo)
    }
    symlinkSync(new URL('../platform-support/plugin/node_modules/', import.meta.url), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
    write(join(data, '.hep/state/mcp/cache/host/manager.json'), 'generated catalog')
    const patch = 'profiles/harness-platform/cordis.patch.yml'
    const hostResources = join(program, '.hep/state/docker-resources/amd64')
    write(join(assets, 'standard-node/node_modules/zod/package.json'), '{"name":"zod","version":"4.6.5"}')
    write(join(hostResources, `docker-${dockerResourceVersions.docker}.tgz`), 'fixture')
    write(join(hostResources, 'docker-compose'), 'fixture')
    const hostFiles = collectEntries(hostResources)
    write(join(hostResources, 'manifest.json'), JSON.stringify({ schemaVersion: 1, arch: 'amd64', version: dockerResourceVersions.docker, composeVersion: dockerResourceVersions.compose, files: hostFiles, sources: { docker: {}, compose: {} } }))
    writeChecksums(hostResources, hostFiles)
    write(join(home, patch), '- id: llm-pi-ai\n  config: {}\n')
    const homeCredential = '.credentials.yaml'
    write(join(home, homeCredential), 'fixture-secret')
    chmodSync(join(home, homeCredential), 0o644)
    write(join(home, 'sessions/private'), 'session-state')
    write(join(home, 'plugins/subscriptions/auth.json'), 'subscription-state')
    write(join(data, '.hep/state/credentials/models.llm-api-key'), '{}')
    write(join(data, '.hep/state/credentials/business-shared.key'), 'gateway-credential')
    write(join(data, '.hep/state/postgres/app.url'), 'fixture-source-postgres')
    write(join(data, '.hep/state/instances/source-instance/instance.json'), '{"name":"source-instance"}')
    write(join(data, '.hep/state/instances/source-instance/dsh-home/sessions/saved'), 'source-business-session')
    mkdirSync(join(data, '.hep/state/instances/source-instance/project-workspace'))
    write(join(data, '.hep/state/business-control/state.json'), JSON.stringify(controlState))
    write(join(data, '.hep/state/artifacts/research/report.md'), 'historical-report')
    write(join(data, '.hep/state/artifacts/business-sources/managed-projections/fixture/runtime.wasm'), 'source-host projection')
    write(join(data, '.hep/state/artifacts/business-sources/retained/source.txt'), 'other source state')
    for (const path of ['node/stub', 'pnpm/stub', 'python/stub', 'dsh/apps/cli/lib/bin.js']) write(join(assets, path), '')
    for (const directory of [platformProject, 'apps/web/dsh-adapter']) {
      write(join(assets, 'program', directory, 'package.json'), readFileSync(join(program, directory, 'package.json')))
      write(join(assets, 'program', directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      write(join(assets, 'program', directory, 'node_modules/.pnpm/lock.yaml'), 'lockfileVersion: 9\n')
    }
    const offlineModules = join(assets, 'program', platformProject, 'node_modules')
    copyRuntimeInspectionModules(offlineModules)
    for (const path of ['node/bin/node', 'python/bin/python3']) {
      write(join(assets, path), '#!/bin/sh\nprintf "%s\\n" fixture-runtime\n')
      chmodSync(join(assets, path), 0o755)
    }
    const gitExecutable = run('/bin/sh', ['-c', 'command -v git']).trim()
    write(join(assets, 'git/git'), `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const result = spawnSync(${JSON.stringify(gitExecutable)}, process.argv.slice(2), { stdio: 'inherit' })
process.exit(result.status ?? 1)
`)
    chmodSync(join(assets, 'git/git'), 0o755)
    const profile = 'profiles/harness-platform'
    const manifest = JSON.stringify({ optionalDependencies: { 'dsh-example': '1.0.0' }, dsh: { profile: { bundles: ['dsh-example'] } } })
    write(join(home, profile, 'package.json'), manifest)
    write(join(home, profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    run('git', ['-C', home, 'add', profile])
    run('git', ['-C', home, 'commit', '-m', 'management profile fixture'])
    const options = { programRoot: program, dataRoot: data, assetsDir: assets, out: join(root, 'out'), arch: 'amd64',
      includeImage: false, includeData: true, allowDirty: true, keepStaging: false }
    mkdirSync(join(assets, contract.repositories.managerHome, profile, 'node_modules'), { recursive: true })
    writePlatformPnpmFixture(assets, '10.30.3')
    assert.throws(() => pack({ ...options, out: join(root, 'old-pnpm-out') }), /与来源锁 pnpm@11\.28\.5 不一致/)
    const sourceLock = join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')
    const originalDshLock = readFileSync(sourceLock)
    write(sourceLock, '{"package_manager":"pnpm@10.30.3"}')
    assert.throws(() => pack({ ...options, out: join(root, 'old-pnpm-live-lock-out') }), /与来源锁 pnpm@11\.28\.5 不一致/)
    write(sourceLock, originalDshLock)
    writePlatformPnpmFixture(assets, '11.28.5')
    const withoutMatchingMetadata = pack({ ...options, out: join(root, 'metadata-warning-out') })
    const warningRoot = join(root, 'metadata-warning-unpacked')
    zipExtract(withoutMatchingMetadata.archive, warningRoot)
    assert.equal(readFileSync(join(warningRoot, contract.repositories.managerHome, profile, 'package.json'), 'utf8'), manifest)
    assert.equal(existsSync(join(warningRoot, contract.repositories.managerHome, profile, 'node_modules/dsh-example')), false)
    write(join(assets, contract.repositories.managerHome, profile, 'package.json'), manifest)
    write(join(assets, contract.repositories.managerHome, profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    write(join(assets, contract.repositories.managerHome, profile, 'node_modules/dsh-example/package.json'), '{"name":"dsh-example","version":"1.0.0"}\n')
    write(join(assets, contract.repositories.managerHome, profile, 'node_modules/dsh-example/index.js'), 'export default true\n')
    const profileInstallLock = join(assets, contract.repositories.managerHome, profile, 'node_modules/.pnpm/lock.yaml')
    write(profileInstallLock, 'stale lock\n')
    const invalidProfileOutput = join(root, 'invalid-profile-out')
    assert.throws(() => pack({ ...options, out: invalidProfileOutput }), /管理.*Profile.*\.pnpm\/lock\.yaml/)
    assert.ok(readdirSync(invalidProfileOutput).every(file => !file.endsWith('.zip')))
    write(profileInstallLock, 'lockfileVersion: 9\n')
    write(join(assets, 'data', oldModule), 'export default "retired-runtime"\n')
    const platformLink = join(assets, contract.repositories.managerHome, profile, 'node_modules/@harness-engineering-platform/harness-platform')
    mkdirSync(join(platformLink, '..'), { recursive: true }); symlinkSync(program, platformLink)
    const managerFile = join(data, 'mcp/manager.json')
    const missingSource = { id: 'missing-source-group', members: [{ serverId: 'missing-source', names: ['read_fixture'] }] }
    write(managerFile, JSON.stringify({ ...manager, groups: [...manager.groups, missingSource] }))
    const invalidMcpOutput = join(root, 'invalid-mcp-out')
    assert.throws(() => pack({ ...options, out: invalidMcpOutput }),
      /mcp\/manager\.json 中分组 missing-source-group 引用了缺失的服务器 missing-source/)
    assert.ok(readdirSync(invalidMcpOutput).every(file => !file.endsWith('.zip')))
    write(managerFile, JSON.stringify(manager))
    const hostState = platformHostStatePaths.map(path => `${path}/fixture.json`)
    for (const path of hostState) write(join(data, path), '{}')
    const result = pack(options)
    const unpacked = join(root, 'unpacked')
    zipExtract(result.archive, unpacked)
    const [small, large] = frozenFixtures
    const bundleData = join(unpacked, 'manager-workspace/harness-engineering-platform-data')
    const packedManifest = JSON.parse(readFileSync(join(unpacked, 'install/manifest.json'), 'utf8'))
    assert.equal(existsSync(join(bundleData, '.hep/state/postgres')), false)
    for (const path of hostState) {
      assert.equal(existsSync(join(bundleData, path)), false)
      assert.equal(readFileSync(join(data, path), 'utf8'), '{}')
    }
    assert.equal(readFileSync(join(data, '.hep/state/postgres/app.url'), 'utf8'), 'fixture-source-postgres')
    assert.equal(existsSync(join(bundleData, oldModule)), false)
    assert.equal(existsSync(join(bundleData, oldRun)), false)
    assert.equal(existsSync(join(bundleData, plugin, 'package.json')), false)
    assert.equal(readFileSync(join(data, oldRun), 'utf8'), '固定历史运行\n')
    assert.match(run('git', ['bundle', 'list-heads', join(unpacked, 'install/repositories/data.bundle')]), /[a-f0-9]{40} HEAD/)
    assert.equal(existsSync(join(bundleData, '.hep/state/artifacts/business-sources/managed-projections')), false)
    const cachedSource = '.hep/state/artifacts/business-sources/retained/source.txt'
    assert.equal(existsSync(join(bundleData, cachedSource)), false)
    assert.equal(readFileSync(join(data, cachedSource), 'utf8'), 'other source state')
    const fileData = Buffer.from(large.bytes), rawDigest = createHash('sha256').update(fileData).digest('hex')
    assert.deepEqual(packedManifest.frozenCompositions, [{ id: large.entry.id, publishedVersionId: large.entry.publishedVersionId,
      flowDigest: large.flowDigest, sha256: rawDigest, bytes: fileData.length }])
    assert.equal(existsSync(join(bundleData, large.path)), false)
    assert.equal(readFileSync(join(bundleData, small.path), 'utf8'), small.bytes)
    const objectPath = `install/offline/lfx-artifacts/${rawDigest}.json`
    assert.equal(packedManifest.files.find(entry => entry.path === objectPath).sha256, rawDigest)
    assert.equal(readFileSync(join(data, large.path), 'utf8'), large.bytes)
    const installed = join(root, 'installed')
    const installation = { bundleRoot: unpacked, prefix: join(installed, contract.repositories.program), dataRoot: join(installed, contract.splitWorkspace.data),
      port: 18120, skipImage: true, skipPrepare: true, start: false, dryRun: false, json: true, deferLocator: true }
    const artifact = join(unpacked, objectPath)
    const manifestFile = join(unpacked, 'install/manifest.json')
    const unmodifiedManifest = readFileSync(manifestFile)
    packedManifest.frozenCompositions[0].publishedVersionId = '0'.repeat(64)
    writeFileSync(manifestFile, JSON.stringify(packedManifest))
    assert.throws(() => install(installation), /冻结组合制品与当前发布版本不符/)
    writeFileSync(manifestFile, unmodifiedManifest)
    writeFileSync(artifact, large.bytes + '\n')
    assert.throws(() => install(installation), /冻结组合制品校验失败：摘要不符/)
    assert.equal(existsSync(installation.prefix), false)
    assert.equal(existsSync(installation.dataRoot), false)
    writeFileSync(artifact, large.bytes)
    assert.equal(install(installation).status, 'installed')
    assert.equal(readFileSync(join(installation.dataRoot, large.path), 'utf8'), large.bytes)
    assert.equal(statSync(join(installation.dataRoot, large.path)).mode, statSync(artifact).mode)
    const { catalog } = readCompositions(join(installation.dataRoot, 'mcp/compositions.json'))
    const deployed = versionConfig(catalog, large.entry.id, large.entry.publishedVersionId)
    assert.equal(lfxDigest(loadFrozenLfxBundle(installation.dataRoot, large.entry.id, deployed.flowDigest, catalog)), large.flowDigest)

    const stagedSource = join(root, 'artifact-source')
    const originalCheckout = join(root, 'original-checkout')
    const durableStore = join(root, 'durable-artifacts')
    run('git', ['clone', '--quiet', '--no-local', data, stagedSource])
    const exportArgs = ['lfx-artifact-export', '--composition', large.entry.id, '--data-root', stagedSource, '--artifacts-dir', durableStore]
    const deployCli = new URL('../cli.mts', import.meta.url).pathname
    const exported = JSON.parse(run(process.execPath, [deployCli, ...exportArgs]))
    assert.deepEqual(JSON.parse(run(process.execPath, [deployCli, ...exportArgs])), exported)
    assert.equal(exported.asset.sha256, rawDigest)
    assert.equal(sha256File(exported.object), rawDigest)
    assert.equal(statSync(exported.object).mode & 0o777, 0o400)
    const oldBlob = run('git', ['-C', stagedSource, 'rev-parse', `HEAD:${large.path}`]).trim()
    run('git', ['-C', stagedSource, 'add', exported.lock])
    run('git', ['-C', stagedSource, 'rm', large.path])
    run('git', ['-C', stagedSource, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '锁定源制品'])
    const cleanCheckout = data
    const pointerMedia = join(root, 'pointer-unpacked')
    renameSync(data, originalCheckout)
    try {
      run('git', ['clone', '--quiet', '--no-tags', '--depth', '1', pathToFileURL(stagedSource).href, cleanCheckout])
      assert.notEqual(spawnSync('git', ['-C', cleanCheckout, 'cat-file', '-e', oldBlob]).status, 0)
      const cleanOptions = { ...options, artifactsDir: durableStore }
      mkdirSync(join(cleanCheckout, '.hep/state/artifacts/lfx-compositions'), { recursive: true })
      const checkoutObject = join(cleanCheckout, '.hep/state/artifacts/lfx-compositions', rawDigest + '.json')
      write(checkoutObject, large.bytes)
      const checkoutCatalog = readCompositions(join(cleanCheckout, 'mcp/compositions.json')).catalog
      assert.equal(lfxDigest(loadFrozenLfxBundle(cleanCheckout, large.entry.id,
        versionConfig(checkoutCatalog, large.entry.id, large.entry.publishedVersionId).flowDigest, checkoutCatalog)), large.flowDigest)
      assert.doesNotThrow(() => verifyFrozenCompositionSources(cleanCheckout))
      rmSync(checkoutObject)
      assert.throws(() => verifyFrozenCompositionSources(cleanCheckout), /冻结组合源制品缺失或字节摘要不符/)
      const movedObject = exported.object + '.moved'
      renameSync(exported.object, movedObject)
      try {
        assert.throws(() => pack({ ...cleanOptions, out: join(root, 'missing-source-out') }), /冻结组合源制品缺失或字节摘要不符/)
        write(exported.object, large.bytes + '\n')
        assert.throws(() => pack({ ...cleanOptions, out: join(root, 'bad-source-out') }), /冻结组合源制品缺失或字节摘要不符/)
      } finally { renameSync(movedObject, exported.object) }
      const pointerArchive = pack({ ...cleanOptions, out: join(root, 'pointer-out') })
      zipExtract(pointerArchive.archive, pointerMedia)
      assert.equal(run('git', ['-C', cleanCheckout, 'status', '--porcelain']).trim(), '')
      assert.equal(existsSync(join(cleanCheckout, large.path)), false)
    } finally {
      rmSync(cleanCheckout, { recursive: true, force: true })
      renameSync(originalCheckout, data)
    }
    const pointerWorkspace = join(root, 'pointer-install')
    const pointerInstall = { ...installation, bundleRoot: pointerMedia,
      prefix: join(pointerWorkspace, contract.repositories.program), dataRoot: join(pointerWorkspace, contract.splitWorkspace.data) }
    const mediaLock = join(pointerMedia, 'manager-workspace/harness-engineering-platform-data', dirname(large.path), 'bundle.asset.json')
    const originalLock = readFileSync(mediaLock)
    writeFileSync(mediaLock, Buffer.concat([originalLock, Buffer.from('\n')]))
    assert.throws(() => install(pointerInstall), /安装包冻结组合源制品锁缺失或摘要不符/)
    assert.equal(existsSync(pointerInstall.prefix), false)
    writeFileSync(mediaLock, originalLock)
    assert.equal(install(pointerInstall).status, 'installed')
    const installedCatalog = readCompositions(join(pointerInstall.dataRoot, 'mcp/compositions.json')).catalog
    assert.equal(lfxDigest(loadFrozenLfxBundle(pointerInstall.dataRoot, large.entry.id,
      versionConfig(installedCatalog, large.entry.id, large.entry.publishedVersionId).flowDigest, installedCatalog)), large.flowDigest)
    const installedObject = join(pointerInstall.dataRoot, '.hep/state/artifacts/lfx-compositions', rawDigest + '.json')
    assert.equal(sha256File(installedObject), rawDigest)
    copyTree(hostResources, workspaceLocalPath(pointerInstall.prefix, 'docker-resources', options.arch))
    // 补齐打包机的宿主资源后，重打包复用安装时登记的组合源制品。
    const packagedAgain = pack({ ...options, programRoot: pointerInstall.prefix, dataRoot: pointerInstall.dataRoot, out: join(root, 'repack') })
    const repacked = join(root, 'repack-unpacked')
    zipExtract(packagedAgain.archive, repacked)
    assert.equal(sha256File(join(repacked, objectPath)), rawDigest)
    assert.equal(existsSync(join(repacked, 'manager-workspace/harness-engineering-platform-data/.hep/state/artifacts/lfx-compositions')), false)
    const frozenManager = await import(pathToFileURL(join(unpacked, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.js')).href)
    assert.equal(frozenManager.default, run('git', ['-C', program, 'show', 'HEAD:packages/tooling/hep-deploy/install.sh']))
    assert.equal(existsSync(join(unpacked, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/business/runtime.js')), false)
    assert.equal(readFileSync(join(unpacked, contract.repositories.managerHome, patch), 'utf8'), readFileSync(join(home, patch), 'utf8'))
    assert.equal(existsSync(join(unpacked, 'platform-manager-dsh-home/sessions')), false)
    assert.equal(readFileSync(join(home, 'sessions/private'), 'utf8'), 'session-state')
    const bundledCredential = join(unpacked, contract.repositories.managerHome, homeCredential)
    assert.equal(existsSync(bundledCredential), false)
    assert.equal(readFileSync(join(home, homeCredential), 'utf8'), 'fixture-secret')
    assert.equal(statSync(join(home, homeCredential)).mode & 0o777, 0o644)
    assert.equal(existsSync(join(unpacked, 'platform-manager-dsh-home/plugins/subscriptions')), false)
    assert.equal(existsSync(join(unpacked, 'manager-workspace/harness-engineering-platform-data/.hep/state/credentials/models.llm-api-key')), true)
    assert.deepEqual(JSON.parse(readFileSync(join(unpacked, 'manager-workspace/harness-engineering-platform-data/config/business-access.json'))), { ...sourceAccess, gateway: { ...sourceAccess.gateway, instances: [] } })
    assert.equal(existsSync(join(unpacked, 'manager-workspace/harness-engineering-platform-data/.hep/state/instances')), false)
    const archivedManager = join(unpacked, 'manager-workspace/harness-engineering-platform-data/mcp/manager.json')
    assert.deepEqual(JSON.parse(readFileSync(archivedManager)), manager)
    assert.equal(statSync(archivedManager).mode & 0o777, 0o600)
    assert.equal(existsSync(join(archivedManager, '../.hep/state/runtime')), false)
    assert.equal(readFileSync(join(unpacked, 'manager-workspace/harness-engineering-platform-data/.hep/state/credentials/business-shared.key'), 'utf8'), 'gateway-credential')
    const control = JSON.parse(readFileSync(join(unpacked, 'manager-workspace/harness-engineering-platform-data/.hep/state/business-control/state.json')))
    assert.deepEqual(control, { ...controlState, instances: {}, sessions: {}, resources: {}, riskFacts: { portable: controlState.riskFacts.portable }, localRiskFacts: {},
      restrictions: { agent: controlState.restrictions.agent, subject: controlState.restrictions.subject } })
    assert.equal(existsSync(join(bundleData, '.hep/state/artifacts/research/report.md')), false)
    assert.equal(readFileSync(join(data, '.hep/state/artifacts/research/report.md'), 'utf8'), 'historical-report')
    assert.equal(readFileSync(join(unpacked, contract.repositories.managerHome, profile, 'package.json'), 'utf8'), manifest)
    assert.equal(existsSync(join(unpacked, contract.repositories.managerHome, profile, 'node_modules/dsh-example/index.js')), true)
    assert.equal(existsSync(join(unpacked, contract.repositories.managerHome, profile, 'node_modules/@harness-engineering-platform/harness-platform')), false)
    const currentInstaller = '# current installer\n'
    const currentTool = join(program, deployDirectory)
    write(join(currentTool, 'install.sh'), currentInstaller)
    write(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-current-fixture', extensions: [] }))
    write(join(data, 'mcp/new-package-note.txt'), 'uncommitted-agent')
    const current = pack({ ...options, out: join(root, 'working-tree-out'), includeWorkingTree: true })
    const currentRoot = join(root, 'working-tree-unpacked')
    zipExtract(current.archive, currentRoot)
    assert.equal(sha256File(join(currentRoot, 'harness-engineering-platform/packages/tooling/hep-deploy/install.sh')),
      sha256File(join(currentTool, 'install.sh')))
    assert.equal(existsSync(join(currentRoot, 'harness-engineering-platform/platform/deploy')), false)
    assert.equal(sha256File(join(currentRoot, 'harness-engineering-platform', platformBuilder)), sha256File(join(program, platformBuilder)))
    assert.equal(readManifest(join(currentRoot, 'install/manifest.json')).package.deployLayout, 'tooling-deploy-v1')
    const currentManager = await import(pathToFileURL(join(currentRoot, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.js')).href)
    assert.equal(currentManager.default, currentInstaller)
    assert.equal(readFileSync(join(currentRoot, bundlePaths.data, 'mcp/new-package-note.txt'), 'utf8'), 'uncommitted-agent')
    assert.equal(JSON.parse(readFileSync(join(currentRoot, bundlePaths.data, 'workspace.json'), 'utf8')).id, 'workspace-current-fixture')
    assert.equal(existsSync(join(currentRoot, 'platform-manager-dsh-home/sessions')), false)
    assert.equal(existsSync(join(currentRoot, 'platform-manager-dsh-home/plugins/subscriptions')), false)
    assert.equal(readFileSync(join(home, 'plugins/subscriptions/auth.json'), 'utf8'), 'subscription-state')
    assert.deepEqual(JSON.parse(readFileSync(join(currentRoot, 'manager-workspace/harness-engineering-platform-data/config/business-access.json'))).gateway.instances, [])
    assert.equal(existsSync(join(currentRoot, 'manager-workspace/harness-engineering-platform-data/.hep/state/instances')), false)
    assert.deepEqual(JSON.parse(readFileSync(join(data, 'config/business-access.json'))), sourceAccess)
    assert.deepEqual(JSON.parse(readFileSync(join(data, '.hep/state/business-control/state.json'))), controlState)
    assert.equal(readFileSync(join(data, '.hep/state/instances/source-instance/dsh-home/sessions/saved'), 'utf8'), 'source-business-session')
    const currentManifest = JSON.parse(readFileSync(join(currentRoot, 'install/manifest.json'), 'utf8'))
    assert.ok(existsSync(join(currentRoot, 'install/install.sh')))
    for (const path of ['program', 'data', 'workspace', 'offline', 'images', 'host-resources', 'repositories', 'manifest.json', 'install.sh']) {
      assert.equal(existsSync(join(currentRoot, path)), false, `ZIP 根不应保留旧别名或散落材料：${path}`)
    }
    assert.ok(currentManifest.files.every(file => !/^(program|data|workspace|offline|images|host-resources|repositories)\//.test(file.path)))
    for (const [name, runtime] of Object.entries(currentManifest.runtime)) {
      if (name === 'knowledge') assert.equal(runtime.path, join(bundlePaths.data, platformKnowledgeDirectory, 'index.json'))
      else assert.ok(runtime.path.startsWith(bundlePaths.offline + '/'), runtime.path)
    }
    assert.equal(currentManifest.package.snapshot, 'working-tree')
    assert.equal(currentManifest.data.dirty, true)
    const image = join(root, 'image-archive'), archive = join(root, 'frozen-image.tar')
    const config = JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: {
      'org.harness-engineering-platform.dsh.image-build-fingerprint': identityA.fingerprint,
    } } })
    const digest = createHash('sha256').update(config).digest('hex')
    write(join(image, `${digest}.json`), config)
    write(join(image, 'manifest.json'), JSON.stringify([{ Config: `${digest}.json`, RepoTags: [identityA.tag], Layers: [] }]))
    run('tar', ['-C', image, '-cf', archive, 'manifest.json', `${digest}.json`])
    const archiveLink = join(root, 'dsh-runtime.tar')
    symlinkSync(archive, archiveLink)
    symlinkSync('stub', join(assets, 'node/node-link'))
    const docker = join(root, 'audit-bin/docker')
    write(docker, `#!${process.execPath}
const [command, subcommand] = process.argv.slice(2)
if (command === 'image' && subcommand === 'inspect') console.log(${JSON.stringify(JSON.stringify([
  { Id: `sha256:${digest}`, Architecture: 'amd64', Os: 'linux', Config: { Labels: JSON.parse(config).config.Labels }, RepoTags: [identityA.tag] },
]))})
else if (command === 'run') console.log(JSON.stringify({ status: 'passed' }))
else process.exit(91)
`)
    chmodSync(docker, 0o755)
    const originalPath = process.env.PATH
    const imageOptions = { ...options, out: join(root, 'linked-image-out'), includeImage: true,
      imageArchive: archiveLink, imageId: `sha256:${digest}` }
    let linkedImagePackage
    try {
      process.env.PATH = join(root, 'audit-bin') + ':' + originalPath
      linkedImagePackage = pack(imageOptions)
    } finally { process.env.PATH = originalPath }
    const imageRoot = join(root, 'linked-image-unpacked')
    zipExtract(linkedImagePackage.archive, imageRoot)
    const imagePath = 'install/images/dsh-runtime.tar'
    const packedImage = join(imageRoot, imagePath)
    const imageManifest = JSON.parse(readFileSync(join(imageRoot, 'install/manifest.json'), 'utf8'))
    assert.equal(imageManifest.image.archive, imagePath)
    assert.ok(lstatSync(packedImage).isFile(), '平台 ZIP 的 Runtime 归档必须为普通文件')
    assert.deepEqual(readFileSync(packedImage), readFileSync(archive))
    assert.equal(imageManifest.files.find(entry => entry.path === imagePath).sha256, sha256File(archive))
    assert.equal(readlinkSync(join(imageRoot, 'install/offline/node/node-link')), 'stub')
    const frozenCommit = run('git', ['-C', program, 'rev-parse', 'HEAD']).trim()
    write(join(program, '.hep/state/advance-source'), 'advance after snapshot')
    let frozen
    try {
      process.env.PATH = join(root, 'audit-bin') + ':' + originalPath
      frozen = pack({ ...imageOptions, imageArchive: archive, imageArchiveSha256: sha256File(archive),
        out: join(root, 'source-advanced-out'), includeWorkingTree: true })
    } finally { process.env.PATH = originalPath }
    assert.notEqual(run('git', ['-C', program, 'rev-parse', 'HEAD']).trim(), frozenCommit)
    assert.deepEqual(JSON.parse(readFileSync(join(program, 'runtime-identity.json'), 'utf8')), identityB)
    const frozenRoot = join(root, 'source-advanced-unpacked')
    zipExtract(frozen.archive, frozenRoot)
    const frozenManifest = JSON.parse(readFileSync(join(frozenRoot, 'install/manifest.json'), 'utf8'))
    assert.equal(frozenManifest.package.commit, frozenCommit)
    assert.equal(frozenManifest.image.id, `sha256:${digest}`)
    assert.equal(frozenManifest.image.archive, imagePath)
    assert.ok(frozenManifest.package.warnings.some(message => message.includes('程序来源在打包期间') && message.includes(frozenCommit)))
    assert.deepEqual(JSON.parse(readFileSync(join(frozenRoot, 'harness-engineering-platform/runtime-identity.json'), 'utf8')), identityA)
    assert.throws(() => pack({ ...options, out: join(root, 'different-source-out'), includeWorkingTree: true,
      includeImage: true, imageArchive: archive, imageId: `sha256:${digest}` }), /镜像构建指纹不符/)
    write(join(program, platformBuilder), 'throw new Error("fixture-frozen-build-failed")\n')
    const failedOutput = join(root, 'build-failed-out')
    assert.throws(() => pack({ ...options, out: failedOutput, includeWorkingTree: true }), /打包端编译程序快照失败.*fixture-frozen-build-failed/s)
    assert.equal(existsSync(join(failedOutput, result.archive.split('/').at(-1))), false)
  } finally { close() }
})

test('安装到新数据根时初始化业务接入，已有配置保留主动关闭和登记', () => {
  const { root, close } = workspace()
  try {
    initializeBusinessAccess(root, 53107)
    const file = join(root, 'config/business-access.json')
    const access = JSON.parse(readFileSync(file))
    assert.equal(access.enabled, true)
    assert.deepEqual(access.gateway, { port: 53107, publicOriginMode: 'auto' })
    access.enabled = false
    access.gateway.instances = [{ agentId: 'test', instanceId: 'existing', accessMode: 'anonymous' }]
    writeFileSync(file, JSON.stringify(access))
    assert.equal(initializeBusinessAccess(root), false)
    assert.deepEqual(JSON.parse(readFileSync(file)), access)
  } finally { close() }
})

test('重叠路径只替换原文一次，合法目标和同值映射不被旧HOME扫描误拒绝', () => {
  const { root, close } = pathMappingWorkspace()
  try {
    const file = join(root, 'workspace.json')
    writeFileSync(file, JSON.stringify({ data: '/home/old/data/agents', unchanged: '/home/old/kept/file', home: '/home/old/other', boundary: '/home/old/data-extra' }))
    const mappings = [{ from: '/home/old', to: '/home/new' }, { from: '/home/old/data', to: '/home/old/restored-$&' }, { from: '/home/old/kept', to: '/home/old/kept' }]
    const report = rewriteKnownPaths(root, mappings)
    const value = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(value, { data: '/home/old/restored-$&/agents', unchanged: '/home/old/kept/file', home: '/home/new/other', boundary: '/home/new/data-extra' })
    assert.deepEqual(report.oldReferences, [])
    assert.deepEqual(scanKnownOldPaths(root, ['/home/old', '/home/old/data'], mappings.map(item => item.to)), [])
    value.leftover = '/home/old/forgotten'
    writeFileSync(file, JSON.stringify(value))
    assert.deepEqual(scanKnownOldPaths(root, ['/home/old'], mappings.map(item => item.to)), [{ file, pattern: '/home/old' }])
    assert.throws(() => rewriteKnownPaths(root, [{ from: '/same', to: '/a' }, { from: '/same', to: '/b' }]), /不同目标/)
  } finally { close() }
})

test('安装迁移按配置值处理，保留 YAML 注释、锚点和原生标签', () => {
  const { root, close } = pathMappingWorkspace()
  try {
    const directory = join(root, '.hep/state', 'instances', 'agent-1')
    mkdirSync(directory, { recursive: true })
    const compose = join(directory, 'compose.yaml')
    const instance = join(directory, 'instance.json')
    writeFileSync(compose, [
      '# 保留历史路径说明 /home/old',
      'x-source: &source /home/old/space here # 保留挂载说明',
      'x-ref: *source',
      'x-script: !!js process.env.HEP_ROOT',
      'x-command: |',
      '  cd /home/old/space here',
      'x-unrelated: /srv/home/old/copy',
      '',
    ].join('\n'))
    writeFileSync(instance, '{"mount":"\/home\/old\/private","/home/old":"label"}'.replaceAll('/', '\\/'))
    const report = rewriteKnownPaths(root, [{ from: '/home/old', to: '/srv/new "data"' }])
    assert.deepEqual(report.oldReferences, [])
    assert.equal(readFileSync(compose, 'utf8'), [
      '# 保留历史路径说明 /home/old',
      'x-source: &source "/srv/new \\"data\\"/space here" # 保留挂载说明',
      'x-ref: *source',
      'x-script: !!js process.env.HEP_ROOT',
      'x-command: "cd /srv/new \\"data\\"/space here\\n"',
      'x-unrelated: /srv/home/old/copy',
      '',
    ].join('\n'))
    assert.deepEqual(JSON.parse(readFileSync(instance, 'utf8')), { mount: '/srv/new "data"/private', '/home/old': 'label' })
  } finally { close() }
})

test('安装接受仍位于旧HOME中的完整目标路径，保留字面特殊字符', () => {
  const { root, close } = workspace()
  try {
    const bundle = join(root, 'bundle'), prefix = join(root, 'program-$&'), dataRoot = join(root, 'data-$&')
    const write = (path, content, mode = 0o600) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content, { mode }) }
    write(join(bundle, 'harness-engineering-platform/packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ peerDependencies: { '@deepseek-ai/dsh-client-connection': 'fixture-runtime' } }))
    const deploy = join(bundle, 'harness-engineering-platform/packages/tooling/hep-deploy')
    write(join(deploy, 'package.json'), '{"name":"@harness-engineering-platform/hep-deploy"}')
    write(join(deploy, 'cli.mts'), 'export const main = () => 0\n')
    write(join(deploy, 'install.sh'), '#!/bin/sh\n', 0o755)
    write(join(deploy, 'platform-support/dsh-platform'), '#!/bin/sh\n', 0o755)
    write(join(deploy, 'platform-support/hep'), '#!/bin/sh\n', 0o755)
    const oldHome = tmpdir(), oldProgram = join(oldHome, 'source-program'), oldData = join(oldHome, 'source-data')
    write(join(bundle, 'manager-workspace/harness-engineering-platform-data/workspace.json'), JSON.stringify({ id: 'workspace-path-test', program: oldProgram, data: join(oldData, 'agents/item'), home: join(oldHome, 'other') }))
    for (const path of ['node/bin/node', 'pnpm/bin/pnpm', 'git/git', 'python/bin/python3']) write(join(bundle, 'install/offline', path), '#!/bin/sh\nprintf "%s\\n" fixture-runtime\n', 0o755)
    write(join(bundle, 'install/offline/dsh/apps/cli/lib/bin.js'), '')
    write(join(bundle, 'install/manifest.json'), JSON.stringify({ schemaVersion: 1,
      package: { name: 'fixture', version: '1', commit: 'fixture', dirty: false, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', createdAt: 'fixture', deployLayout: 'tooling-deploy-v1' },
      source: { home: oldHome, programRoot: oldProgram, dataRoot: oldData }, runtime: {}, data: { sensitive: false }, files: collectEntries(bundle) }))
    const report = install({ bundleRoot: bundle, prefix, dataRoot, port: 18120, skipImage: true, skipPrepare: true, start: false, dryRun: false, json: true })
    assert.equal(report.status, 'installed'); assert.deepEqual(report.oldReferences, [])
    const actual = JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8'))
    assert.equal(actual.program, prefix); assert.equal(actual.data, join(dataRoot, 'agents/item'))
    assert.ok(!actual.home.startsWith(oldHome + '/'))
  } finally { close() }
})


test('在候选副本迁移旧 Runtime 登记和原始归档，保留原位置与文件摘要', () => {
  const { root, close } = workspace()
  try {
    const source = join(root, 'source'), target = join(root, 'target')
    const legacy = join(source, '.hep/state/runtime-images')
    const current = join(target, '.hep/state/artifacts/runtime-images')
    const image = 'a'.repeat(64), archive = 'fixture original archive'
    const sha256 = createHash('sha256').update(archive).digest('hex')
    const registration = JSON.stringify({ schemaVersion: 1, environment: 'fixture', previousByInstance: {} })
    const archiveDirectory = join(legacy, 'archives', image)
    mkdirSync(archiveDirectory, { recursive: true })
    writeFileSync(join(legacy, 'registry.json'), registration)
    writeFileSync(join(archiveDirectory, 'archive.json'), JSON.stringify({
      id: `sha256:${image}`, arch: 'amd64', fingerprint: `sha256:${'b'.repeat(64)}`, sha256,
    }))
    writeFileSync(join(archiveDirectory, 'archive.lock'), '')
    writeFileSync(join(archiveDirectory, sha256 + '.tar'), archive)

    copyDataState(source, target)
    assert.equal(readFileSync(join(current, 'registry.json'), 'utf8'), registration)
    assert.equal(sha256File(join(current, 'archives', image, sha256 + '.tar')), sha256)
    assert.equal(sha256File(join(archiveDirectory, sha256 + '.tar')), sha256)
    assert.equal(existsSync(join(target, '.hep/state/runtime-images')), false)

    copyDataState(source, target, ['.hep/state/artifacts/runtime-images/archives'])
    assert.equal(existsSync(join(current, 'archives')), false)
    assert.equal(readFileSync(join(current, 'registry.json'), 'utf8'), registration)

    writeFileSync(join(archiveDirectory, sha256 + '.tar'), 'changed archive')
    assert.throws(() => copyDataState(source, target), /旧 Runtime 归档文件或摘要无效/)
    assert.equal(existsSync(join(current, 'registry.json')), false)
    assert.equal(readFileSync(join(target, '.hep/state/runtime-images/registry.json'), 'utf8'), registration)
  } finally { close() }
})

test('迁移仍被配置引用的网关凭据与镜像构建回执，旧源码缓存按需重建', () => {
  const { root, close } = workspace()
  try {
    const source = join(root, 'source'), target = join(root, 'target')
    const oldSecret = '.hep/state/business-control-mock/gateway-secret.bin'
    const newSecret = '.hep/state/credentials/business-gateway-mock.bin'
    const evidence = 'dsh-image-build-20261215T062059Z-389468.json'
    const write = (path, value) => {
      mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), value)
    }
    const signature = Buffer.alloc(40, 23)
    const access = JSON.stringify({ gateway: { sharedSecretFile: oldSecret }, retained: true })
    write('config/business-access.json', access)
    write(oldSecret, signature)
    write('.hep/state/image-build/' + evidence, '{"build_status":"pass"}')
    write('.hep/state/business-sources/example/ignored', 'rebuildable source')

    copyDataState(source, target)
    assert.deepEqual(readFileSync(join(target, newSecret)), signature)
    assert.deepEqual(readFileSync(join(source, oldSecret)), signature)
    assert.equal(readFileSync(join(source, 'config/business-access.json'), 'utf8'), access)
    assert.deepEqual(JSON.parse(readFileSync(join(target, 'config/business-access.json'), 'utf8')), {
      gateway: { sharedSecretFile: newSecret }, retained: true,
    })
    assert.equal(readFileSync(join(target, '.hep/state/artifacts/runtime-images/build-evidence', evidence), 'utf8'), '{"build_status":"pass"}')
    for (const retired of ['business-control-mock', 'image-build', 'business-sources']) {
      assert.equal(existsSync(join(target, '.hep/state', retired)), false)
    }
  } finally { close() }
})

test('迁移保留数据身份、MCP 配置及外置原生 HOME 文件，缓存与进程文件重新生成', () => {
  const { root, close } = workspace()
  const previous = process.env.HARNESS_MANAGER_DSH_HOME
  const previousAssetRoot = process.env.HARNESS_ASSET_ROOT
  try {
    const source = join(root, 'source'), target = join(root, 'target'), home = join(root, 'manager')
    const write = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, value) }
    const retained = ['config/mcp-manager.json', '.hep/state/credentials/models.llm-api-key',
      'mcp/manager.json', '.hep/state/mcp/runs/one.json']
    const migratedBusiness = [
      ['.hep/state/agent-access/state.json', localBusinessPaths.machineState],
      ['.hep/state/agent-access/records/2026-12-15.jsonl', localBusinessPaths.machineRecords + '/2026-12-15.jsonl'],
      ['.hep/state/external-instances/records/2026-12-15.jsonl', localBusinessPaths.externalRecords + '/2026-12-15.jsonl'],
    ]
    for (const path of retained) write(join(source, path), path)
    for (const [from] of migratedBusiness) write(join(source, from), from)
    const imageFiles = ['proofs/' + 'a'.repeat(64) + '.json', 'evidence/' + 'b'.repeat(64) + '.json', 'proofs/.registry-migrated']
    for (const path of imageFiles) write(join(source, '.hep/state/runtime-images', path), path)
    for (const path of ['.hep/state/build-cache/obsolete', '.hep/state/mcp/cache/source/obsolete', '.hep/state/platform-service/status.json',
      '.hep/state/mcp/cache/host/manager.json', 'mcp/manager.json.lock']) write(join(source, path), 'transient')
    for (const path of ['AGENTS.md', 'skills/sample/SKILL.md', 'profiles/harness-platform/cordis.patch.yml', 'sessions/private', 'storages/workspace.json']) write(join(home, path), path)
    write(join(home, 'profiles/harness-platform/node_modules/obsolete'), 'regenerate')
    const subscriptionsAuth = 'plugins/subscriptions/auth.json'
    write(join(home, subscriptionsAuth), 'fixture-subscription')
    process.env.HARNESS_MANAGER_DSH_HOME = home
    process.env.HARNESS_ASSET_ROOT = source
    copyDataState(source, target)
    for (const path of retained) assert.equal(readFileSync(join(target, path), 'utf8'), path)
    for (const [from, to] of migratedBusiness) {
      assert.equal(readFileSync(workspaceLocalPath(target, to), 'utf8'), from)
      assert.equal(readFileSync(join(source, from), 'utf8'), from)
      assert.equal(existsSync(join(target, from)), false)
    }
    for (const path of imageFiles) {
      assert.equal(readFileSync(join(target, '.hep/state/artifacts/runtime-images', path), 'utf8'), path)
      assert.equal(readFileSync(join(source, '.hep/state/runtime-images', path), 'utf8'), path)
    }
    assert.equal(existsSync(join(target, '.hep/state/runtime-images')), false)
    assert.equal(existsSync(join(target, '.hep/state/platform-home')), false)
    for (const path of ['.hep/state/build-cache', '.hep/state/mcp/cache', '.hep/state/platform-service',
      '.hep/state/mcp/runtime', 'mcp/manager.json.lock']) assert.equal(existsSync(join(target, path)), false)
    assert.equal(readFileSync(join(home, subscriptionsAuth), 'utf8'), 'fixture-subscription')
    assert.equal(readFileSync(join(home, 'sessions/private'), 'utf8'), 'sessions/private')
    write(join(source, '.hep/state/artifacts/agent-deployments/export.zip'), 'installation archive')
    write(join(source, '.hep/state/asset-dependencies/old/node_modules/cache'), 'dependency cache')
    const installed = '.hep/state/acceptance/custom-name/installed'
    write(join(source, installed, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', schemaVersion: 2 }))
    write(join(source, installed, 'state/home/sessions/private'), 'standalone session')
    symlinkSync('/opt/standalone/harness/dsh/managed/runtime.mjs', join(source, installed, 'state/home/runtime.mjs'))
    write(join(source, '.hep/state/records/manifest.json'), '{"kind":"evaluation"}')
    copyDataState(source, target, ['.hep/state/artifacts/agent-deployments', '.hep/state/asset-dependencies'], true)
    assert.equal(existsSync(join(target, '.hep/state/artifacts/agent-deployments')), false)
    assert.equal(existsSync(join(target, '.hep/state/asset-dependencies')), false)
    assert.equal(existsSync(join(target, installed)), false)
    assert.equal(readFileSync(join(source, installed, 'state/home/sessions/private'), 'utf8'), 'standalone session')
    assert.equal(readFileSync(join(target, '.hep/state/records/manifest.json'), 'utf8'), '{"kind":"evaluation"}')
    assert.equal(readFileSync(join(target, '.hep/state/mcp/runs/one.json'), 'utf8'), '.hep/state/mcp/runs/one.json')
    // 更新保留现场状态时，不套用打包的介质排除项。
    copyDataState(source, target)
    assert.equal(readFileSync(join(target, '.hep/state/artifacts/agent-deployments/export.zip'), 'utf8'), 'installation archive')
    assert.equal(readFileSync(join(target, installed, 'state/home/sessions/private'), 'utf8'), 'standalone session')
    assert.equal(readlinkSync(join(target, installed, 'state/home/runtime.mjs')), '/opt/standalone/harness/dsh/managed/runtime.mjs')
  } finally {
    if (previous === undefined) delete process.env.HARNESS_MANAGER_DSH_HOME; else process.env.HARNESS_MANAGER_DSH_HOME = previous
    if (previousAssetRoot === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previousAssetRoot
    close()
  }
})
