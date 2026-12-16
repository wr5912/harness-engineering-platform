import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { sha256File } from '../manifest.mts'
import { readUpdateActivity, updatePlatform } from '../update.mts'
import { managedState, processBirth, restoreManagedProcess } from '../../lifecycle.mts'
import { createCompositionExecutionStore } from '../../plugin/src/mcp/execution-receipts.ts'
import { workspaceScratchDirectory } from '../../workspace-scratch.mts'

const sourceProgram = fileURLToPath(new URL('../../../', import.meta.url))

function fixture(t, { target = 'index.js', initialBusy = [], afterBuildBusy = [], failBuild = false, conflict = false, failVerify = false } = {}) {
  const base = workspaceScratchDirectory(sourceProgram)
  const programRoot = mkdtempSync(join(base, 'test-deploy-update-')), dataRoot = join(programRoot, 'data')
  t.after(() => rmSync(programRoot, { recursive: true, force: true }))
  const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, value) }
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-update-test', legacyRoots: [] }))
  write(join(programRoot, 'platform/plugin/src/index.ts'), 'source')
  const live = join(programRoot, 'platform/plugin/lib', target); write(live, 'old-code')
  const state = { pid: 123, birth: 'birth', programRoot, dataRoot, url: 'http://127.0.0.1:18120/hep/', host: '127.0.0.1', port: 18120, log: 'log', phase: 'running', detached: true }
  const events = []; let inspections = 0, verifications = 0
  const observation = busy => ({ state, workspaceId: 'workspace-update-test', environment: {}, busy })
  const services = {
    async inspect() { inspections++; return observation(inspections > 1 ? afterBuildBusy : initialBusy) },
    async build(_options, stage) {
      events.push('build')
      if (failBuild) throw Error('fixture build failed')
      const source = join(stage, 'new.js'); write(source, 'new-code')
      if (conflict) write(live, 'parallel-code')
      return [{ source, target: live }]
    },
    async lifecycle(action) { events.push(action) },
    async verify() { verifications++; events.push('verify'); if (failVerify && verifications === 1) throw Error('fixture verification failed'); return observation([]) },
  }
  return { options: { programRoot, dataRoot }, services, events, live, programRoot, get inspections() { return inspections } }
}

test('更新预览只核对，不创建stage、构建、启停或改制品', async t => {
  const f = fixture(t)
  const report = await updatePlatform({ ...f.options, dryRun: true }, f.services)
  assert.equal(report.status, 'planned'); assert.deepEqual(f.events, []); assert.equal(f.inspections, 1)
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

function stageManagementFixture(f) {
  const build = f.services.build, lib = join(f.programRoot, 'platform/plugin/lib')
  f.services.build = async (options, stage, inspection) => {
    assert.equal(options.managementOnly, true)
    const entries = await build(options, stage, inspection)
    const client = join(stage, 'client.js'), manifest = join(stage, 'composition-source-index.json')
    writeFileSync(client, 'new-client')
    writeFileSync(manifest, JSON.stringify({ artifacts: [{ path: 'platform/plugin/lib/index.js', sha256: sha256File(entries[0].source) }] }))
    return [...entries, { source: client, target: join(lib, 'client.js') }, { source: manifest, target: join(lib, 'composition-source-index.json') }]
  }
}

test('仅管理平台更新在共享制品变化时受管重启，保留业务产物与 Profile', async t => {
  const f = fixture(t)
  stageManagementFixture(f)
  const worker = join(f.programRoot, 'platform/plugin/lib/agent-deployment-worker.js')
  writeFileSync(worker, 'old-worker')
  const profile = join(f.options.dataRoot, '.hep/state/platform-home/profiles/harness-platform')
  mkdirSync(profile, { recursive: true })
  const userPatch = join(profile, 'cordis.patch.yml')
  writeFileSync(userPatch, 'old-profile')
  const report = await updatePlatform({ ...f.options, managementOnly: true }, f.services)
  assert.equal(report.status, 'applied')
  assert.equal(report.activation, 'managed-restart')
  assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  assert.deepEqual(report.changed, ['platform/plugin/lib/index.js', 'platform/plugin/lib/client.js', 'platform/plugin/lib/composition-source-index.json'])
  assert.equal(readFileSync(worker, 'utf8'), 'old-worker')
  assert.equal(readFileSync(userPatch, 'utf8'), 'old-profile')
})

test('仅管理平台更新拒绝清单外制品和不匹配的摘要，不启停平台', async t => {
  for (const unexpected of [true, false]) {
    const f = fixture(t)
    stageManagementFixture(f)
    const build = f.services.build
    f.services.build = async (...args) => {
      const entries = await build(...args)
      if (unexpected) entries.push({ source: entries[0].source, target: join(f.programRoot, 'platform/plugin/lib/agent-deployment-worker.js') })
      else writeFileSync(entries[0].source, 'changed')
      return entries
    }
    await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /管理平台.*制品|管理平台.*其他目标/)
    assert.deepEqual(f.events, ['build'])
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  }
})

test('已有在途对象时构建核对差异，需要重启则拒绝应用，不取消任务', async t => {
  const busy = [{ kind: 'session', id: 'session-running', state: 'running' }]
  const f = fixture(t, { initialBusy: busy, afterBuildBusy: busy })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.status, 'busy'); assert.deepEqual(report.busy, busy); assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.equal(report.activation, 'none')
  const preview = fixture(t, { initialBusy: busy })
  assert.equal((await updatePlatform({ ...preview.options, dryRun: true }, preview.services)).status, 'busy')
  assert.deepEqual(preview.events, [])
})

test('更新从程序仓暂存应用制品，在持久目录保存回执与构建日志', async t => {
  for (const busy of [false, true]) {
    const f = fixture(t, { afterBuildBusy: busy ? [{ kind: 'sdk', id: 'sdk-1', state: 'starting' }] : [] })
    const build = f.services.build
    let stage
    f.services.build = async (...args) => {
      stage = args[1]
      writeFileSync(join(args[3], 'build.log'), 'fixture diagnostics')
      return build(...args)
    }
    const report = await updatePlatform(f.options, f.services)
    assert.equal(report.status, busy ? 'busy' : 'applied')
    assert.deepEqual(f.events, busy ? ['build'] : ['build', 'stop', 'start', 'verify'])
    assert.equal(readFileSync(f.live, 'utf8'), busy ? 'old-code' : 'new-code')
    assert.ok(stage.startsWith(join(f.programRoot, '.tmp/work/operation-platform-update-')))
    assert.ok(report.stage.startsWith(join(f.programRoot, '.hep/state/platform-updates/')))
    assert.equal(readFileSync(join(report.stage, 'build.log'), 'utf8'), 'fixture diagnostics')
    assert.equal(existsSync(join(report.stage, 'new.js')), false)
    assert.equal(existsSync(stage), busy)
    assert.equal(JSON.parse(readFileSync(report.receipt)).scratch, busy ? stage : undefined)
  }
})


test('更新目标父目录是失效的链接时在启停前拒绝应用', async t => {
  const f = fixture(t)
  const parent = dirname(f.live), saved = join(dirname(parent), 'fixture-live')
  renameSync(parent, saved)
  symlinkSync(join(dirname(parent), 'missing-output'), parent, 'dir')
  await assert.rejects(updatePlatform(f.options, f.services), /更新目标的父路径须为实体目录/)
  assert.deepEqual(f.events, ['build'])
  assert.ok(existsSync(join(saved, basename(f.live))))
})

test('明确允许中断会话时重载并保留在途清单，业务任务仍阻止重载', async t => {
  const sessions = [{ kind: 'session', id: 'active', state: 'running' }, { kind: 'assistant', id: 'active', state: 'pending' }]
  const f = fixture(t, { initialBusy: sessions, afterBuildBusy: sessions })
  const report = await updatePlatform({ ...f.options, interruptSessions: true }, f.services)
  assert.equal(report.status, 'applied'); assert.equal(report.activation, 'managed-restart')
  assert.deepEqual(report.busy, sessions); assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  for (const kind of ['sdk', 'evaluation', 'workflow', 'composition']) {
    const busy = [...sessions, { kind, id: 'business', state: 'running' }]
    const blocked = fixture(t, { initialBusy: busy, afterBuildBusy: busy })
    assert.equal((await updatePlatform({ ...blocked.options, interruptSessions: true }, blocked.services)).status, 'busy')
    assert.deepEqual(blocked.events, ['build']); assert.equal(readFileSync(blocked.live, 'utf8'), 'old-code')
  }
})

test('隔离构建失败不影响运行制品，失败回执和目录保留', async t => {
  const f = fixture(t, { failBuild: true })
  await assert.rejects(updatePlatform(f.options, f.services), /fixture build failed/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build'])
  const directory = join(f.programRoot, '.hep/state/platform-updates')
  const stage = readdirSync(directory).find(name => name !== 'update.lock')
  assert.equal(JSON.parse(readFileSync(join(directory, stage, 'receipt.json'))).status, 'failed')
})

test('构建期间并行制品修改保留原样，不被更新覆盖', async t => {
  const f = fixture(t, { conflict: true })
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'parallel-code'); assert.deepEqual(f.events, ['build'])
})

test('已登记扩展的程序源码在构建期间变化时拒绝应用', async t => {
  const f = fixture(t), build = f.services.build
  const entries = join(f.programRoot, 'platform/extensions/entries.json')
  const moduleDirectory = join(f.programRoot, 'platform/mcp/fixture-module')
  const entry = 'platform/mcp/fixture-module/build.mjs'
  const source = join(moduleDirectory, 'implementation.mjs')
  mkdirSync(join(entries, '..'), { recursive: true })
  mkdirSync(moduleDirectory, { recursive: true })
  writeFileSync(entries, JSON.stringify({ 'fixture-module': entry }))
  writeFileSync(join(f.programRoot, entry), 'export {}')
  writeFileSync(source, 'export const value = 1')
  writeFileSync(join(f.options.dataRoot, 'workspace.json'), JSON.stringify({
    schemaVersion: 1, id: 'workspace-update-test', extensions: [{ id: 'fixture-module', path: 'extensions/example' }],
  }))
  f.services.build = async (...args) => {
    const artifacts = await build(...args)
    writeFileSync(source, 'export const value = 2')
    return artifacts
  }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.deepEqual(f.events, ['build'])
})

test('工作区显式扩展入口从所属目录构建并纳入并行变化检查', async t => {
  const f = fixture(t), modulePath = 'extensions/example', entry = modulePath + '/build.mjs'
  const source = join(f.options.dataRoot, modulePath, 'implementation.mjs')
  mkdirSync(join(f.options.dataRoot, modulePath), { recursive: true })
  writeFileSync(join(f.options.dataRoot, entry), 'export {}')
  writeFileSync(source, 'export const value = 1')
  writeFileSync(join(f.options.dataRoot, 'workspace.json'), JSON.stringify({
    schemaVersion: 1, id: 'workspace-update-test', extensions: [{ id: 'fixture-module', path: modulePath, entry }],
  }))
  const build = f.services.build
  f.services.build = async (...args) => {
    const artifacts = await build(...args)
    writeFileSync(source, 'export const value = 2')
    return artifacts
  }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  f.services.build = build
  assert.equal((await updatePlatform(f.options, f.services)).status, 'applied')
})

test('源码或stage在准备期间变化时拒绝应用，不停止平台', async t => {
  const f = fixture(t), build = f.services.build
  f.services.build = async (...args) => { const entries = await build(...args); writeFileSync(join(f.programRoot, 'platform/plugin/src/index.ts'), 'parallel-source'); return entries }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build'])
  const stageCase = fixture(t), stageBuild = stageCase.services.build, inspect = stageCase.services.inspect
  let stageSource
  stageCase.services.build = async (...args) => { const entries = await stageBuild(...args); stageSource = entries[0].source; return entries }
  stageCase.services.inspect = async (...args) => { if (stageSource) writeFileSync(stageSource, 'parallel-stage'); return inspect(...args) }
  await assert.rejects(updatePlatform(stageCase.options, stageCase.services), /应用前来源或制品摘要变化/)
  assert.equal(readFileSync(stageCase.live, 'utf8'), 'old-code'); assert.deepEqual(stageCase.events, ['build'])
})

test('仅客户端变化原子应用并核验，保持原PID且不启停', async t => {
  const f = fixture(t, { target: 'client.js' })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.status, 'applied'); assert.equal(report.activation, 'native-hmr')
  assert.deepEqual(f.events, ['build', 'verify']); assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
  assert.equal(readFileSync(join(report.stage, 'backup/0'), 'utf8'), 'old-code')
})

test('指定客户端制品时核对原摘要并在有会话时只热更新客户端', async t => {
  const busy = [{ kind: 'session', id: 'active', state: 'running' }]
  const f = fixture(t, { target: 'client.js', initialBusy: busy, afterBuildBusy: busy })
  const prepared = join(f.programRoot, 'prepared.js')
  writeFileSync(prepared, 'new-code')
  const preparedArtifact = { scope: 'client', path: prepared, baseSha256: '0'.repeat(64) }
  const options = { ...f.options, preparedArtifact }
  await assert.rejects(updatePlatform(options, f.services), /运行中的客户端摘要与预期不符/)
  assert.deepEqual(f.events, [])
  preparedArtifact.baseSha256 = createHash('sha256').update('old-code').digest('hex')
  const build = f.services.build
  f.services.build = async (options, ...args) => {
    assert.equal(options.clientOnly, true)
    assert.equal(options.preparedArtifact.path, prepared)
    return build(options, ...args)
  }
  const report = await updatePlatform(options, f.services)
  assert.equal(report.activation, 'native-hmr')
  assert.equal(report.pid, 123)
  assert.deepEqual(report.busy, busy)
  assert.deepEqual(report.changed, ['platform/plugin/lib/client.js'])
  assert.deepEqual(f.events, ['build', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
})

test('MCP 管理插件定向热更新校验原制品摘要，失败时重新装载原制品', async t => {
  const f = fixture(t, { target: 'platform-mcp-manager.js', failVerify: true })
  const preparedArtifact = { scope: 'mcp-manager', path: f.live, baseSha256: '0'.repeat(64) }
  const options = { ...f.options, preparedArtifact }
  await assert.rejects(updatePlatform(options, f.services), /运行中的 MCP 管理插件摘要与预期不符/)
  assert.deepEqual(f.events, [])
  preparedArtifact.baseSha256 = createHash('sha256').update('old-code').digest('hex')
  const prepared = join(f.programRoot, 'prepared.js')
  writeFileSync(prepared, 'new-code')
  preparedArtifact.path = prepared
  f.services.prepareMcpManagerReload = async () => async () => { f.events.push(`reload:${readFileSync(f.live, 'utf8')}`) }
  await assert.rejects(updatePlatform(options, f.services), /旧制品已恢复并核验/)
  assert.deepEqual(f.events, ['build', 'reload:new-code', 'verify', 'reload:old-code', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  const report = await updatePlatform(options, f.services)
  assert.equal(report.activation, 'native-hmr')
  assert.equal(report.pid, 123)
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
})

function businessRuntimeFixture(t, overrides) {
  const f = fixture(t, { target: 'business-runtime.js', ...overrides })
  const prepared = join(f.programRoot, 'prepared-business-runtime.js')
  writeFileSync(prepared, 'new-code')
  const sha = value => createHash('sha256').update(value).digest('hex')
  const artifact = { scope: 'business-runtime', path: prepared, baseSha256: sha('old-code') }
  return { ...f, artifact, options: { ...f.options, preparedArtifact: artifact }, sha }
}

test('业务 Runtime 制品预览校验宿主原摘要，应用只写所选制品且不激活', async t => {
  const busy = [{ kind: 'session', id: 'current-management', state: 'running' }]
  const f = businessRuntimeFixture(t, { initialBusy: busy, afterBuildBusy: busy }), inspect = f.services.inspect
  f.services.inspect = async (...args) => ({ ...await inspect(...args), pendingActivation: true })
  const report = await updatePlatform({ ...f.options, dryRun: true }, f.services)
  assert.equal(report.status, 'planned'); assert.equal(report.activityChecked, false); assert.equal(report.pid, 123)
  assert.deepEqual(report.artifact, { target: 'platform/plugin/lib/business-runtime.js', baseSha256: f.artifact.baseSha256, candidateSha256: f.sha('new-code') })
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, [])
  const otherPaths = ['index.js', 'platform-mcp-manager.js', 'mcp-manager.js', 'composition-source-index.json'].map(name => join(f.live, '..', name))
  for (const path of otherPaths) writeFileSync(path, 'preserve-shared-mcp')
  const applied = await updatePlatform(f.options, f.services)
  assert.equal(applied.status, 'applied'); assert.equal(applied.activation, 'next-instance-reload'); assert.equal(applied.activityChecked, false)
  assert.equal(applied.pid, 123); assert.deepEqual(applied.changed, [report.artifact.target])
  assert.equal(applied.artifact.appliedSha256, f.sha('new-code'))
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
  assert.equal(readFileSync(join(applied.stage, 'backup/0'), 'utf8'), 'old-code')
  assert.deepEqual(JSON.parse(readFileSync(applied.receipt, 'utf8')), applied)
  assert.deepEqual(f.events, ['build', 'verify'])
  for (const path of otherPaths) assert.equal(readFileSync(path, 'utf8'), 'preserve-shared-mcp')
})

test('业务 Runtime 拒绝不符摘要、非单一范围、离线安装和重启选项', async t => {
  const f = businessRuntimeFixture(t)
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: { ...f.artifact, baseSha256: 'a'.repeat(64) } }, f.services), /宿主现有业务 Runtime摘要与预期不符/)
  for (const option of ['clientOnly', 'interruptSessions']) await assert.rejects(updatePlatform({ ...f.options, [option]: true }, f.services), /不可与/)
  const link = join(f.programRoot, 'runtime-link.js'); symlinkSync(f.artifact.path, link)
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: { ...f.artifact, path: link } }, f.services), /需要本机常规文件/)
  const install = join(f.programRoot, '.hep/state/installation.json'); mkdirSync(join(install, '..'), { recursive: true }); writeFileSync(install, '{}')
  await assert.rejects(updatePlatform(f.options, f.services), /仅适用于当前本机源码平台/)
  assert.deepEqual(f.events, [])
  const other = businessRuntimeFixture(t), build = other.services.build
  other.services.build = async (...args) => (await build(...args)).map(item => ({ ...item, target: join(item.target, '..', 'index.js') }))
  await assert.rejects(updatePlatform(other.options, other.services), /仅业务 Runtime更新包含其他目标/)
  assert.equal(readFileSync(other.live, 'utf8'), 'old-code'); assert.deepEqual(other.events, ['build'])
})

test('业务 Runtime 应用失败恢复旧字节与原权限，不启停或覆盖并行更新', async t => {
  const f = businessRuntimeFixture(t, { failVerify: true })
  chmodSync(f.live, 0o640)
  await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.equal(statSync(f.live).mode & 0o777, 0o640)
  assert.deepEqual(f.events, ['build', 'verify', 'verify'])
  const concurrent = businessRuntimeFixture(t), verify = concurrent.services.verify
  concurrent.services.verify = async (...args) => { writeFileSync(concurrent.live, 'parallel-code'); return verify(...args) }
  await assert.rejects(updatePlatform(concurrent.options, concurrent.services), /回读摘要不符；旧制品恢复未确认/)
  assert.equal(readFileSync(concurrent.live, 'utf8'), 'parallel-code'); assert.deepEqual(concurrent.events, ['build', 'verify'])
})

function addRuntimeProjection(f) {
  const name = 'business-runtime-dependencies.json'
  const path = join(f.live, '..', name), candidate = join(f.artifact.path, '..', name)
  const mcp = join(f.live, '..', 'mcp-manager.js')
  writeFileSync(mcp, 'preserved-mcp')
  const before = { schemaVersion: 1, artifacts: [
    { artifact: 'mcp-manager.js', sha256: f.sha('preserved-mcp'), imports: ['mcp-package'] },
    { artifact: 'business-runtime.js', sha256: f.artifact.baseSha256, imports: ['runtime-package/subpath'] },
  ] }
  const next = structuredClone(before)
  next.artifacts[1].sha256 = sha256File(f.artifact.path)
  const oldText = JSON.stringify(before, null, 2) + '\n'
  writeFileSync(path, oldText)
  writeFileSync(candidate, JSON.stringify(next))
  return { path, candidate, mcp, before, next, oldText }
}

test('业务 Runtime 从现场投影衍生单摘要更新，保留其他制品、条目与权限', async t => {
  const f = businessRuntimeFixture(t), p = addRuntimeProjection(f)
  chmodSync(p.path, 0o664)
  writeFileSync(p.candidate, JSON.stringify({ ...p.next, artifacts: [...p.next.artifacts].reverse() }))
  const paths = ['platform/plugin/lib/business-runtime.js', 'platform/plugin/lib/business-runtime-dependencies.json']
  const preview = await updatePlatform({ ...f.options, dryRun: true }, f.services)
  assert.deepEqual(preview.changed, paths)
  assert.deepEqual(f.events, [])
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(p.path, 'utf8'), p.oldText)
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.activation, 'next-instance-reload')
  assert.deepEqual(report.changed, paths)
  assert.deepEqual(f.events, ['build', 'verify'])
  assert.equal(readFileSync(join(report.stage, 'backup/0'), 'utf8'), 'old-code')
  assert.equal(readFileSync(join(report.stage, 'backup/1'), 'utf8'), p.oldText)
  assert.deepEqual(JSON.parse(readFileSync(p.path, 'utf8')), p.next)
  for (const entry of p.next.artifacts) assert.equal(sha256File(join(p.path, '..', entry.artifact)), entry.sha256)
  assert.equal(statSync(p.path).mode & 0o777, 0o664)
  f.artifact.baseSha256 = f.sha('new-code')
  const repeat = await updatePlatform(f.options, f.services)
  assert.equal(repeat.status, 'unchanged')
  assert.deepEqual(repeat.changed, [])
})

test('业务 Runtime 拒绝缺少或不匹配的构建投影、失效现场投影及额外目标', async t => {
  for (const mutate of [
    (_f, p) => rmSync(p.candidate),
    (_f, p) => { p.next.artifacts[1].sha256 = p.before.artifacts[1].sha256; writeFileSync(p.candidate, JSON.stringify(p.next)) },
    (_f, p) => { p.next.artifacts[1].imports.push('other-import'); writeFileSync(p.candidate, JSON.stringify(p.next)) },
    (_f, p) => { p.next.artifacts[0].sha256 = '1'.repeat(64); writeFileSync(p.candidate, JSON.stringify(p.next)) },
    (_f, p) => { p.next.artifacts.push(p.next.artifacts[0]); writeFileSync(p.candidate, JSON.stringify(p.next)) },
    (_f, p) => writeFileSync(p.mcp, 'parallel-mcp'),
    (_f, p) => { rmSync(p.path); symlinkSync(join(p.path, '..', 'missing.json'), p.path) },
  ]) {
    const f = businessRuntimeFixture(t), p = addRuntimeProjection(f)
    mutate(f, p)
    await assert.rejects(updatePlatform({ ...f.options, dryRun: true }, f.services), /业务 Runtime.*依赖投影/)
    assert.deepEqual(f.events, [])
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  }
  for (const projected of [false, true]) {
    const f = businessRuntimeFixture(t), build = f.services.build
    const path = projected ? addRuntimeProjection(f).path : join(f.live, '..', 'business-runtime-dependencies.json')
    f.services.build = async (...args) => {
      const entries = await build(...args)
      return [...entries, { source: entries[0].source, target: path }]
    }
    await assert.rejects(updatePlatform(f.options, f.services), /包含其他目标/)
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  }
})

test('业务 Runtime 保留准备期间并行变化，回读失败时恢复自己写入且未被替换的制品', async t => {
  for (const which of ['path', 'candidate', 'mcp', 'newProjection']) {
    const f = businessRuntimeFixture(t), p = addRuntimeProjection(f), build = f.services.build
    if (which === 'newProjection') rmSync(p.path)
    const changed = which === 'newProjection' ? p.path : p[which]
    f.services.build = async (...args) => {
      const entries = await build(...args)
      writeFileSync(changed, 'parallel')
      return entries
    }
    await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
    assert.equal(readFileSync(changed, 'utf8'), 'parallel')
    assert.deepEqual(f.events, ['build'])
  }
  for (const concurrent of [false, true]) {
    const f = businessRuntimeFixture(t, { failVerify: !concurrent }), p = addRuntimeProjection(f), verify = f.services.verify
    chmodSync(p.path, 0o644)
    if (concurrent) f.services.verify = async (...args) => { writeFileSync(p.path, 'parallel-projection'); return verify(...args) }
    await assert.rejects(updatePlatform(f.options, f.services), concurrent ? /依赖投影回读摘要不符；旧制品恢复未确认/ : /旧制品已恢复并核验/)
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
    assert.equal(readFileSync(p.path, 'utf8'), concurrent ? 'parallel-projection' : p.oldText)
    assert.equal(statSync(p.path).mode & 0o777, 0o644)
    assert.deepEqual(f.events, concurrent ? ['build', 'verify'] : ['build', 'verify', 'verify'])
  }
})

test('业务 Runtime CLI 仅在受管源码平台上使用本地文件，不发认证或业务请求', async t => {
  const f = businessRuntimeFixture(t), cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  writeFileSync(f.live, 'export const revision = 1\n')
  writeFileSync(f.artifact.path, 'export const revision = 2\n')
  f.artifact.baseSha256 = f.sha(readFileSync(f.live))
  const home = join(f.programRoot, 'home'), dshHome = join(f.programRoot, 'manager-home')
  mkdirSync(home); mkdirSync(dshHome)
  const stateDir = join(f.options.dataRoot, '.hep/state/platform-service'); mkdirSync(stateDir, { recursive: true })
  const worker = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'node:http'
    const server = createServer((_request, response) => { console.error('unexpected live request'); response.writeHead(500).end() })
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))`,
  ], { env: { HOME: home, DSH_HOME: dshHome, HARNESS_MANAGER_DSH_HOME: dshHome, HARNESS_PROGRAM_ROOT: f.programRoot, HARNESS_ASSET_ROOT: f.options.dataRoot }, stdio: ['ignore', 'pipe', 'pipe'] })
  const received = []; worker.stderr.on('data', chunk => received.push(chunk.toString()))
  const exited = once(worker, 'exit')
  t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); await exited })
  const port = Number((await once(worker.stdout, 'data'))[0].toString().trim())
  const state = { pid: worker.pid, birth: processBirth(worker.pid), host: '127.0.0.1', port,
    programRoot: f.programRoot, dataRoot: f.options.dataRoot, url: `http://127.0.0.1:${port}/hep/`, phase: 'running', detached: true }
  const record = join(stateDir, 'state.json'); writeFileSync(record, JSON.stringify(state))
  const invoke = (...args) => spawnSync(process.execPath, [cli, 'update', '--program-root', f.programRoot, '--data-root', f.options.dataRoot, '--json', ...args], { encoding: 'utf8', timeout: 10_000 })
  const artifact = ['--business-runtime-artifact', f.artifact.path, '--business-runtime-base-sha256', f.artifact.baseSha256]
  for (const [args, message] of [
    [artifact.slice(0, 2), /须同时指定/],
    [[...artifact, '--prefix', f.programRoot, '--remote-data-root', f.options.dataRoot], /仅适用于当前本机源码平台/],
    [[...artifact, '--mcp-manager-artifact', f.artifact.path, '--mcp-manager-base-sha256', f.artifact.baseSha256], /每次只能更新一个指定制品/],
  ]) {
    const rejected = invoke(...args); assert.equal(rejected.status, 1, rejected.stderr); assert.match(rejected.stderr, message)
  }
  writeFileSync(record, JSON.stringify({ ...state, birth: 'different-generation' }))
  const stale = invoke(...artifact, '--dry-run'); assert.equal(stale.status, 1, stale.stderr)
  assert.match(stale.stderr, /只支持当前已启动并受管的本机平台/)
  writeFileSync(record, JSON.stringify(state))
  const preview = invoke(...artifact, '--dry-run'); assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).artifact.candidateSha256, f.sha(readFileSync(f.artifact.path)))
  const stageRoot = join(f.programRoot, '.hep/state/platform-updates')
  assert.equal(existsSync(stageRoot), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'export const revision = 1\n')
  writeFileSync(f.artifact.path, 'invalid (')
  const invalid = invoke(...artifact); assert.equal(invalid.status, 1, invalid.stderr); assert.match(invalid.stderr, /更新步骤未完成/)
  assert.equal(readFileSync(f.live, 'utf8'), 'export const revision = 1\n')
  writeFileSync(f.artifact.path, 'export const revision = 2\n')
  const p = addRuntimeProjection(f)
  const projectedPreview = invoke(...artifact, '--dry-run'); assert.equal(projectedPreview.status, 0, projectedPreview.stderr)
  assert.deepEqual(JSON.parse(projectedPreview.stdout).changed, ['platform/plugin/lib/business-runtime.js', 'platform/plugin/lib/business-runtime-dependencies.json'])
  const apply = invoke(...artifact); assert.equal(apply.status, 0, apply.stderr)
  const report = JSON.parse(apply.stdout)
  assert.deepEqual(JSON.parse(readFileSync(p.path, 'utf8')), p.next)
  assert.equal(report.pid, worker.pid); assert.equal(processBirth(worker.pid), state.birth)
  assert.equal(report.activation, 'next-instance-reload'); assert.equal(report.activityChecked, false)
  assert.equal(report.artifact.appliedSha256, f.sha(readFileSync(f.live)))
  assert.equal(readFileSync(record, 'utf8'), JSON.stringify(state)); assert.deepEqual(received, [])
  assert.equal(existsSync(join(f.options.dataRoot, '.hep/state/credentials')), false)
  const lock = join(stageRoot, 'update.lock'); assert.equal(existsSync(lock), false)
  mkdirSync(lock); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, birth: processBirth(process.pid) }))
  const blocked = invoke(...artifact.slice(0, -1), report.artifact.appliedSha256)
  assert.equal(blocked.status, 1, blocked.stderr); assert.match(blocked.stderr, /另一个平台更新仍在执行/)
  assert.equal(readFileSync(f.live, 'utf8'), 'export const revision = 2\n')
})

test('显式客户端更新保留并行数据扩展与服务端制品，不激活待重载服务端', async t => {
  const busy = [{ kind: 'session', id: 'active', state: 'running' }]
  const f = fixture(t, { target: 'client.js', initialBusy: busy, afterBuildBusy: busy }), build = f.services.build, inspect = f.services.inspect
  const preview = await updatePlatform({ ...f.options, clientOnly: true, dryRun: true }, f.services)
  assert.equal(preview.status, 'planned'); assert.deepEqual(preview.busy, busy); assert.deepEqual(f.events, [])
  const source = join(f.options.dataRoot, 'mcp/src/index.ts'), server = join(f.programRoot, 'platform/plugin/lib/index.js')
  mkdirSync(join(source, '..'), { recursive: true }); writeFileSync(source, 'old-extension'); writeFileSync(server, 'old-server')
  writeFileSync(join(f.options.dataRoot, 'workspace.json'), JSON.stringify({ extensions: [{ path: 'mcp' }] }))
  f.services.inspect = async (...args) => ({ ...await inspect(...args), pendingActivation: true })
  f.services.build = async (...args) => {
    const entries = await build(...args)
    writeFileSync(source, 'parallel-extension'); writeFileSync(server, 'parallel-server')
    return entries
  }
  const report = await updatePlatform({ ...f.options, clientOnly: true }, f.services)
  assert.equal(report.activation, 'native-hmr'); assert.equal(report.pid, 123)
  assert.deepEqual(report.changed, ['platform/plugin/lib/client.js']); assert.deepEqual(f.events, ['build', 'verify'])
  assert.equal(readFileSync(source, 'utf8'), 'parallel-extension'); assert.equal(readFileSync(server, 'utf8'), 'parallel-server')
})

test('显式客户端更新拒绝其他目标，客户端并行冲突仍拒绝应用', async t => {
  const server = fixture(t)
  await assert.rejects(updatePlatform({ ...server.options, clientOnly: true }, server.services), /仅客户端更新包含其他目标/)
  assert.equal(readFileSync(server.live, 'utf8'), 'old-code'); assert.deepEqual(server.events, ['build'])
  const client = fixture(t, { target: 'client.js', conflict: true })
  await assert.rejects(updatePlatform({ ...client.options, clientOnly: true }, client.services), /构建期间变化/)
  assert.equal(readFileSync(client.live, 'utf8'), 'parallel-code'); assert.deepEqual(client.events, ['build'])
})

test('显式客户端更新验证失败时原子回滚，不启停平台', async t => {
  const f = fixture(t, { target: 'client.js', failVerify: true })
  await assert.rejects(updatePlatform({ ...f.options, clientOnly: true }, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build', 'verify', 'verify'])
})

test('在途会话和任务不阻止无需启停的客户端与SDK worker更新', async t => {
  const busy = [{ kind: 'session', id: 'session-running', state: 'running' }, { kind: 'sdk', id: 'sdk-running', state: 'running' }]
  for (const target of ['client.js', 'sdk-worker.js']) {
    const f = fixture(t, { target, initialBusy: busy, afterBuildBusy: busy })
    const report = await updatePlatform(f.options, f.services)
    assert.equal(report.status, 'applied'); assert.equal(report.pid, 123)
    assert.equal(report.activation, target === 'client.js' ? 'native-hmr' : 'next-sdk-operation')
    assert.deepEqual(report.busy, busy); assert.deepEqual(f.events, ['build', 'verify'])
    assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
  }
})

test('独立SDK worker变化作用于下一次操作，不停止平台', async t => {
  const f = fixture(t, { target: 'sdk-worker.js' })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.activation, 'next-sdk-operation'); assert.deepEqual(f.events, ['build', 'verify'])
})

test('服务端变化使用原管理器定向停止启动，再核对在线身份', async t => {
  const f = fixture(t)
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.activation, 'managed-restart'); assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
})

test('渲染后的 Profile 模板随程序更新，核验失败一并恢复', async t => {
  for (const failVerify of [false, true]) {
    const f = fixture(t, { failVerify }), build = f.services.build
    const target = join(f.options.dataRoot, '.hep/state/platform-home/profiles/harness-platform/harness-platform.patch.yml')
    mkdirSync(join(target, '..'), { recursive: true }); writeFileSync(target, 'old-profile')
    f.services.build = async (...args) => {
      const entries = await build(...args), source = join(args[1], 'profile.yml')
      writeFileSync(source, 'new-profile'); return [...entries, { source, target }]
    }
    if (failVerify) await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
    else assert.equal((await updatePlatform(f.options, f.services)).activation, 'managed-restart')
    assert.equal(readFileSync(target, 'utf8'), failVerify ? 'old-profile' : 'new-profile')
  }
})

test('原地构建与stage相同但尚未激活时仍定向重载；在途任务阻止重载', async t => {
  for (const busy of [[], [{ kind: 'session', id: 'inflight', state: 'running' }]]) {
    const f = fixture(t, { initialBusy: busy, afterBuildBusy: busy })
    writeFileSync(f.live, 'new-code')
    const inspect = f.services.inspect
    f.services.inspect = async (...args) => ({ ...await inspect(...args), pendingActivation: true })
    const report = await updatePlatform(f.options, f.services)
    assert.deepEqual(report.changed, [])
    assert.equal(report.status, busy.length ? 'busy' : 'applied')
    assert.equal(report.activation, busy.length ? 'none' : 'managed-restart')
    assert.deepEqual(f.events, busy.length ? ['build'] : ['build', 'stop', 'start', 'verify'])
  }
})

test('应用后核验失败恢复旧制品和原启动参数，不改源码或数据', async t => {
  const f = fixture(t, { failVerify: true })
  const programSource = join(f.programRoot, 'platform/plugin/src/index.ts')
  const sourceDigest = sha256File(programSource)
  const workspace = join(f.options.dataRoot, 'workspace.json')
  const workspaceDigest = sha256File(workspace)
  await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.equal(sha256File(programSource), sourceDigest)
  assert.equal(sha256File(workspace), workspaceDigest)
  assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify', 'stop', 'restore', 'verify'])
})

test('停止命令失败但原进程仍可核验时保持旧制品，不重复启动', async t => {
  const f = fixture(t)
  f.services.lifecycle = async action => { f.events.push(action); throw Error('fixture stop failed') }
  await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build', 'stop', 'verify'])
})

async function activityFixture(t, responses) {
  const f = fixture(t)
  mkdirSync(join(f.options.dataRoot, '.hep/state/credentials'), { recursive: true })
  writeFileSync(join(f.options.dataRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }))
  const requested = []
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.connection, 'close', '启停前后的核验必须使用新连接')
    if (request.url === '/hep/login') {
      const pending = responses.login?.()
      if (pending) { response.writeHead(pending); response.end(); return }
      const name = `dsh-auth-${createHash('sha256').update(request.headers.host).digest('base64url')}`
      response.writeHead(303, { 'set-cookie': [`${name}=fixture; Path=/hep/`, 'harness_platform_session=; Max-Age=0; Path=/'] }); response.end(); return
    }
    assert.match(request.headers.cookie, /^dsh-auth-[A-Za-z0-9_-]+=fixture$/)
    const endpoint = request.url.replace(/^\/hep\/(api|harness-platform)\//, '')
    requested.push(endpoint)
    let value = endpoint === 'inventory' ? { root: f.options.dataRoot, workspace: { id: 'workspace-update-test', root: f.options.dataRoot } } : responses[endpoint]
    if (typeof value === 'function') {
      let body = ''; for await (const chunk of request) body += chunk
      value = await value(JSON.parse(body).payload)
    }
    response.writeHead(value === undefined ? 503 : 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value === undefined ? {} : { result: { ok: true, value } }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const state = { url: `http://127.0.0.1:${server.address().port}/hep/` }
  return { ...f, state, requested }
}

test('启动 bootstrap 尚未装载登录路由时等待装载，错误凭据立即失败', async t => {
  let attempts = 0
  const f = await activityFixture(t, { login: () => ++attempts < 2 ? 404 : undefined,
    'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(attempts, 2)
  const denied = await activityFixture(t, { login: () => 401 })
  await assert.rejects(readUpdateActivity(denied.options, denied.state, 'workspace-update-test'), /HTTP 401/)
})

test('在线只读核对覆盖原生会话、管理提案和评测、SDK任务，不从摘要推断空闲', async t => {
  const f = await activityFixture(t, {
    'session/list': { items: [{ sessionId: 'session-active', running: true }, { sessionId: 'assistant-active', running: false, projections: { values: { harnessPlatformAssistant: { workspace_id: 'workspace-update-test', running_proposals: 1, pending_submissions: 0 } } } }] },
    'agents/eval/list': { jobs: [{ job_id: 'eval-active', status: 'cancelling' }] },
    'agents/sdk/list': [{ id: 'sdk-active', status: 'starting' }],
  })
  const busy = await readUpdateActivity(f.options, f.state, 'workspace-update-test')
  assert.deepEqual(busy.map(item => [item.kind, item.id]), [['session', 'session-active'], ['assistant', 'assistant-active'], ['evaluation', 'eval-active'], ['sdk', 'sdk-active']])
  assert.equal(f.requested.includes('assistant/status'), false)
  assert.ok(f.requested.every(endpoint => ['inventory', 'session/list', 'assistant/status', 'agents/eval/list', 'agents/sdk/list'].includes(endpoint)))
})

test('读取失败或状态缺失不被当作空闲', async t => {
  const f = await activityFixture(t, { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] } })
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /只读核对失败/)
  const malformed = await activityFixture(t, { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [{ job_id: 'broken' }] }, 'agents/sdk/list': [] })
  await assert.rejects(readUpdateActivity(malformed.options, malformed.state, 'workspace-update-test'), /评测运行状态不完整/)
})

test('新版助手在途计数直接取自原生投影，不装载历史管理会话', async t => {
  const sessions = [
    { sessionId: 'idle', running: false, proposals: 0, submissions: 0 },
    { sessionId: 'proposal', running: false, proposals: 1, submissions: 0 },
    { sessionId: 'submission', running: false, proposals: 0, submissions: 1 },
    { sessionId: 'native', running: true, proposals: 0, submissions: 0 },
  ].map(({ proposals, submissions, ...session }) => ({ ...session, projections: { values: { harnessPlatformAssistant: {
    workspace_id: 'workspace-update-test', running_proposals: proposals, pending_submissions: submissions,
  } } } }))
  const f = await activityFixture(t, { 'session/list': { items: sessions }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] })
  assert.deepEqual((await readUpdateActivity(f.options, f.state, 'workspace-update-test')).map(item => [item.kind, item.id]), [
    ['assistant', 'proposal'], ['assistant', 'submission'], ['session', 'native'],
  ])
  assert.equal(f.requested.includes('assistant/status'), false)
  sessions[0].projections.values.harnessPlatformAssistant.running_proposals = -1
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /缺少在途计数/)
  assert.equal(f.requested.includes('assistant/status'), false)
})

test('明确允许中断会话时不枚举历史，仍核对评测和 SDK 任务并标明未枚举', async t => {
  const f = await activityFixture(t, {
    'agents/eval/list': { jobs: [{ job_id: 'eval-active', status: 'running' }] },
    'agents/sdk/list': [{ id: 'sdk-active', status: 'starting' }],
  })
  assert.deepEqual(await readUpdateActivity({ ...f.options, interruptSessions: true }, f.state, 'workspace-update-test'), [
    { kind: 'session', id: '*', state: 'interruption-authorized-not-enumerated' },
    { kind: 'evaluation', id: 'eval-active', state: 'running' },
    { kind: 'sdk', id: 'sdk-active', state: 'starting' },
  ])
  assert.ok(!f.requested.includes('session/list'))
  assert.ok(!f.requested.includes('assistant/status'))
  const failed = await activityFixture(t, { 'agents/eval/list': { jobs: [] } })
  await assert.rejects(readUpdateActivity({ ...failed.options, interruptSessions: true }, failed.state, 'workspace-update-test'), /只读核对失败/)
})

test('仅客户端更新保留会话且不枚举历史，仍核对工作区和业务任务', async t => {
  const f = await activityFixture(t, {
    'agents/eval/list': { jobs: [{ job_id: 'eval-active', status: 'running' }] },
    'agents/sdk/list': [],
  })
  const busy = await readUpdateActivity({ ...f.options, clientOnly: true }, f.state, 'workspace-update-test')
  assert.deepEqual(busy, [
    { kind: 'session', id: '*', state: 'client-update-preserved-not-enumerated' },
    { kind: 'evaluation', id: 'eval-active', state: 'running' },
  ])
  assert.deepEqual(f.requested, ['inventory', 'agents/eval/list', 'agents/sdk/list'])
  await assert.rejects(readUpdateActivity({ ...f.options, clientOnly: true }, f.state, 'wrong-workspace'), /在线工作区身份不符/)
  const failed = await activityFixture(t, { 'agents/eval/list': { jobs: [] } })
  await assert.rejects(readUpdateActivity({ ...failed.options, clientOnly: true }, failed.state, 'workspace-update-test'), /只读核对失败/)
  const update = fixture(t, { target: 'client.js', afterBuildBusy: busy })
  const report = await updatePlatform({ ...update.options, clientOnly: true }, update.services)
  assert.equal(report.status, 'applied')
  assert.equal(report.activation, 'native-hmr')
  assert.deepEqual(update.events, ['build', 'verify'])
})

test('继承助手投影的子会话只核对原生运行状态，不走普通管理会话路由', async t => {
  const sessions = { items: [{ sessionId: 'child', origin: 'subagent', running: false,
    projections: { values: { harnessPlatformAssistant: { workspace_id: 'workspace-update-test' } } } }] }
  const f = await activityFixture(t, { 'session/list': sessions, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(f.requested.includes('assistant/status'), false)
  sessions.items[0].running = true
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [{ kind: 'session', id: 'child', state: 'running' }])
})

test('Run准备中与未知观察均阻止更新，兼容旧评测响应', async t => {
  const f = await activityFixture(t, {
    'session/list': { items: [] },
    'agents/eval/list': { runs: [{ run_id: 'run-created', status: 'completed' }], pending: [{ run_id: 'run-preparing', status: 'preparing' }, { legacy_id: 'old-unknown', status: 'unknown' }], errors: [] },
    'agents/sdk/list': [],
  })
  const busy = await readUpdateActivity(f.options, f.state, 'workspace-update-test')
  assert.deepEqual(busy.map(item => [item.id, item.state]), [['run-preparing', 'preparing'], ['old-unknown', 'unknown']])
})

test('局部损坏的评测控制记录不能被更新器当作空闲', async t => {
  const f = await activityFixture(t, {
    'session/list': { items: [] }, 'agents/sdk/list': [],
    'agents/eval/list': { runs: [], pending: [], errors: [{ path: 'evaluation-jobs/broken.json', message: '无法核对' }] },
  })
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /评测状态存在未核对项/)
  const malformed = await activityFixture(t, {
    'session/list': { items: [] }, 'agents/sdk/list': [],
    'agents/eval/list': { runs: [], pending: [], errors: {} },
  })
  await assert.rejects(readUpdateActivity(malformed.options, malformed.state, 'workspace-update-test'), /在途状态响应不完整/)
})

test('历史证据读取错误只在原任务终态且进程已消失时允许更新，不改写记录', async t => {
  const id = 'f10d4400-ab8b-4cf1-8f27-93660869caf3'
  const f = await activityFixture(t, {
    'session/list': { items: [] }, 'agents/sdk/list': [],
    'agents/eval/list': { runs: [], pending: [], errors: [{ path: `evaluation-jobs/${id}.json`, code: 'run_read_failed' }] },
  })
  const folder = join(f.options.dataRoot, '.hep/state/evaluation-jobs'); mkdirSync(folder, { recursive: true })
  const path = join(folder, `${id}.json`), job = { job_id: id, workspace_id: 'workspace-update-test', asset_root: f.options.dataRoot,
    status: 'failed', pid: 2147483647, process_start: '123' }
  const before = JSON.stringify(job); writeFileSync(path, before)
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(readFileSync(path, 'utf8'), before)
  for (const change of [{ status: 'running' }, { workspace_id: 'other' }, { pid: undefined }, { pid: process.pid, process_start: processBirth(process.pid) }]) {
    writeFileSync(path, JSON.stringify({ ...job, ...change }))
    await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /评测状态存在未核对项/)
  }
})

test('已受理组合阻止更新，完成后可继续；只读核对不重新执行上游', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses), store = createCompositionExecutionStore(f.options.dataRoot)
  let release, calls = 0, queries = 0
  const pending = store.execute('composition-pending', { composition_id: 'fixture', version: 'published', revision: 'fixture', input_sha256: 'fixture', config_sha256: 'fixture', implementation_sha256: 'fixture' }, async () => {
    calls++; await new Promise(resolve => { release = resolve }); return { completed: true }
  })
  t.after(() => release())
  responses['mcp/compositionExecution'] = payload => { queries++; return store.read(payload.execution_id) }
  const inspect = f.services.inspect
  f.services.inspect = async options => ({ ...await inspect(options), busy: await readUpdateActivity(options, f.state, 'workspace-update-test') })
  const busy = await updatePlatform(f.options, f.services)
  assert.equal(busy.status, 'busy'); assert.deepEqual(busy.busy, [{ kind: 'composition', id: 'composition-pending', state: 'running' }]); assert.deepEqual(f.events, ['build'])
  assert.equal(calls, 1); assert.equal(queries, 2)
  release(); await pending
  const applied = await updatePlatform(f.options, f.services)
  assert.equal(applied.status, 'applied'); assert.equal(calls, 1); assert.ok(queries >= 3)
  assert.ok(!f.requested.includes('mcp/executeComposition'))
})

test('旧磁盘running以服务器unknown为准，无回执时兼容没有新端点的版本', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses)
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  const directory = join(f.options.dataRoot, '.hep/state/mcp-composition-executions'); mkdirSync(directory, { recursive: true })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.ok(!f.requested.includes('mcp/compositionExecution'))
  const receipt = { execution_id: 'old-composition', workspace_id: 'workspace-update-test', state: 'running' }
  writeFileSync(join(directory, 'old-composition.json'), JSON.stringify(receipt))
  responses['mcp/compositionExecution'] = payload => ({ ...receipt, execution_id: payload.execution_id, state: 'unknown' })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(JSON.parse(readFileSync(join(directory, 'old-composition.json'), 'utf8')).state, 'running')
})

test('组合回执或只读查询失败时拒绝空闲判断', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses), directory = join(f.options.dataRoot, '.hep/state/mcp-composition-executions')
  mkdirSync(directory, { recursive: true }); const file = join(directory, 'composition-broken.json')
  writeFileSync(file, '{')
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /回执无法读取/)
  writeFileSync(file, JSON.stringify({ execution_id: 'composition-broken', workspace_id: 'workspace-update-test', state: 'running' }))
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /只读核对失败：mcp\/compositionExecution/)
  responses['mcp/compositionExecution'] = { execution_id: 'different', workspace_id: 'workspace-update-test', state: 'responded' }
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /组合执行状态不完整/)
})

test('SDK未知状态仍有属于该操作的worker时保留在途状态', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses)
  const directory = join(f.options.dataRoot, '.hep/state/sdk-operations/sdk-unknown')
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', directory], { stdio: 'ignore' })
  await once(worker, 'spawn'); t.after(() => worker.kill())
  responses['agents/sdk/list'] = [{ id: 'sdk-unknown', instance_id: 'sdk-fixture', status: 'unknown', worker_pid: worker.pid }]
  const busy = await readUpdateActivity(f.options, f.state, 'workspace-update-test')
  assert.deepEqual(busy, [{ kind: 'sdk', id: 'sdk-unknown', state: 'unknown-live' }])
})

test('SDK 未知状态通过登记的物理容器名核对存活状态', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] },
    'agents/sdk/list': [{ id: 'sdk-unknown', instance_id: 'sdk-fixture', status: 'unknown' }] }
  const f = await activityFixture(t, responses)
  const data = f.options.dataRoot, directory = join(data, '.hep/state/instances/sdk-fixture')
  const physicalName = 'hep-workspace-update-test-sdk-fixture-dsh'
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'instance.json'), JSON.stringify({
    name: 'sdk-fixture', source_id: 'business:sdk-fixture', asset_root: data,
    workspace_id: 'workspace-update-test', container_name: physicalName, sdk_operation_id: 'sdk-unknown',
  }))
  const bin = join(data, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
test "$1" = container && test "$2" = inspect && test "$5" = ${physicalName} || exit 9
echo true
`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = bin + ':' + path
  t.after(() => { process.env.PATH = path })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'),
    [{ kind: 'sdk', id: 'sdk-unknown', state: 'unknown-live' }])
})

test('受管恢复直接复用原命令、HOME与地址，不依赖当前源码重新渲染Profile', async t => {
  const f = fixture(t), probe = createServer()
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening')
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve))
  const script = join(f.programRoot, 'previous-runtime.mjs'), service = join(f.options.dataRoot, '.hep/state/platform-service')
  mkdirSync(service, { recursive: true })
  writeFileSync(script, `
    import { createServer } from 'node:http'
    createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      const body = request.url === '/hep/healthz'
        ? { alive: true }
        : { cwd: process.cwd(), home: process.env.HOME, dshHome: process.env.DSH_HOME, args: process.argv.slice(2) }
      response.end(JSON.stringify(body))
    }).listen(Number(process.env.UPDATE_TEST_PORT), '127.0.0.1')
  `)
  const patch = join(f.options.dataRoot, '.hep/state/platform-home/profiles/harness-platform/harness-platform.patch.yml')
  const environment = { ...process.env, HARNESS_PROGRAM_ROOT: f.programRoot, HARNESS_ASSET_ROOT: f.options.dataRoot, HARNESS_MANAGER_DSH_HOME: join(f.options.dataRoot, '.hep/state/platform-home'), HOME: join(f.programRoot, 'original-home'), DSH_HOME: join(f.options.dataRoot, '.hep/state/platform-home'), UPDATE_TEST_PORT: String(port) }
  mkdirSync(environment.HARNESS_MANAGER_DSH_HOME, { recursive: true })
  const state = { pid: 123, birth: 'previous-process', programRoot: f.programRoot, dataRoot: f.options.dataRoot, host: '127.0.0.1', port, url: `http://127.0.0.1:${port}/hep/`, log: join(service, 'platform.log'), phase: 'running', detached: true }
  const command = [process.execPath, script, '--profile', 'harness-platform', '--patch', patch]
  try {
    const restored = await restoreManagedProcess(state, command, environment, 5000)
    const response = await fetch(restored.url), runtime = await response.json()
    assert.equal(runtime.cwd, f.options.dataRoot); assert.equal(runtime.home, environment.HOME); assert.equal(runtime.dshHome, environment.DSH_HOME)
    assert.deepEqual(runtime.args, command.slice(2)); assert.equal(managedState(f.options.dataRoot, f.programRoot).pid, restored.pid)
    assert.equal(existsSync(join(service, 'operation.lock')), false)
    await assert.rejects(restoreManagedProcess(state, command, environment, 5000), /已有受管进程/)
  } finally {
    const child = managedState(f.options.dataRoot, f.programRoot)
    if (child && processBirth(child.pid) === child.birth) {
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
      for (let i = 0; i < 100 && processBirth(child.pid) === child.birth; i++) await delay(20)
    }
  }
})
