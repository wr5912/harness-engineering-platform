import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { updatePlatform } from '../update.mts'
import { activeWorkspaceExtension, installWorkspaceExtension, planWorkspaceExtension } from '../workspace-extension-artifact.mts'

const hash = value => createHash('sha256').update(value).digest('hex')
const extension = 'fixture-compositions'
const ownSession = 'session-11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const priorDigest = 'a'.repeat(64), candidateDigest = 'b'.repeat(64)
const cache = '.hep/state/mcp/build-cache'
function fixture(t, { activity = [], staleLoad = false } = {}) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'hep-extension-update-')))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const dataRoot = join(folder, 'data'), programRoot = join(folder, 'program')
  const home = join(folder, 'platform-manager-dsh-home'), profile = join(home, 'profiles/harness-platform')
  const oldDir = join(dataRoot, cache, priorDigest), targetDir = join(dataRoot, cache, candidateDigest), candidateDir = join(folder, candidateDigest)
  const overlay = join(profile, 'harness-platform.patch.yml'), sources = join(profile, 'harness-platform.sources.json')
  const dependencies = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  const main = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/index.js'), access = join(dataRoot, 'config/business-access.json')
  const userPatch = join(profile, 'cordis.patch.yml')
  function write(path, text) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
  const oldOverlay = `- insert:\n    - id: "${extension}"\n      name: ${JSON.stringify(join(oldDir, 'plugin.js'))}\n      disabled: false\n`
  const other = { id: 'another-extension', output: 'untouched' }
  const oldSources = JSON.stringify({ schemaVersion: 1, extensions: [{ id: extension, output: `${cache}/${priorDigest}` }, other], overlaySha256: hash(oldOverlay), inputs: { lock: 'unchanged' } }, null, 2) + '\n'
  const oldCode = 'export const revision = 1\n', newCode = 'export const revision = 2\n', manifest = '{"type":"module"}\n'
  for (const [path, text] of [[overlay, oldOverlay], [sources, oldSources], [userPatch, '[]\n'], [main, 'unchanged main'], [access, 'unchanged access'], [join(oldDir, 'plugin.js'), oldCode], [join(oldDir, 'package.json'), manifest], [join(candidateDir, 'plugin.js'), newCode], [join(candidateDir, 'package.json'), manifest]]) write(path, text)
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ id: 'workspace-fixture', extensions: [{ id: extension, path: 'mcp', updateOptionAlias: 'fixture-extension' }] }))
  mkdirSync(dependencies, { recursive: true }); symlinkSync(dependencies, join(oldDir, 'node_modules'), 'dir')
  const options = { programRoot, dataRoot, preparedArtifact: { scope: 'extension', extensionId: extension, path: candidateDir, baseSha256: hash(oldCode), candidateSha256: hash(newCode) } }
  const events = []; let phase = 'original'
  const observe = busy => ({ state: { pid: phase === 'original' ? 100 : phase === 'started' ? 200 : 300, birth: phase, url: 'http://127.0.0.1:18121/hep/', host: '127.0.0.1', port: 18121 }, environment: { HOME: folder, DSH_HOME: home, HARNESS_MANAGER_DSH_HOME: home }, workspaceId: 'workspace-fixture', busy,
    loadedExtension: { id: extension, sourceDigest: phase === 'started' && !staleLoad ? candidateDigest : priorDigest } })
  const services = { async inspect() { return observe(activity) }, async build() { assert.fail('不得调用全量 build') },
    async lifecycle(action) {
      events.push(action)
      if (action === 'stop' && phase === 'original') assert.equal(readFileSync(overlay, 'utf8'), oldOverlay)
      if (action === 'start') { assert.match(readFileSync(overlay, 'utf8'), new RegExp(candidateDigest)); phase = 'started' }
      if (action === 'restore') { assert.equal(readFileSync(sources, 'utf8'), oldSources); phase = 'restored' }
    },
    async verify() { events.push('verify'); return observe([]) },
  }
  return { options, services, events, oldOverlay, oldSources, oldDir, targetDir, candidateDir, sources, overlay, dependencies, main, userPatch, access, other, oldCode, newCode }
}

test('按工作区、扩展 ID、实际入口核对原生装载', t => {
  const f = fixture(t), workspaceId = 'workspace-fixture'
  const native = { entryId: 'fixture-entry', patchId: extension, enabled: true, fiberPhase: 'active',
    moduleName: pathToFileURL(join(f.oldDir, 'plugin.js')).href }
  const state = { workspace_id: workspaceId }
  const inspect = (rows, output = f.oldDir, view = state) => activeWorkspaceExtension(view, rows, workspaceId, f.options.dataRoot, extension, output)
  assert.deepEqual(inspect([native]), { id: extension, sourceDigest: priorDigest })
  assert.throws(() => inspect([native, native]), /未唯一装载/)
  assert.throws(() => inspect([{ ...native, patchId: 'another-extension' }]), /未唯一装载/)
  assert.throws(() => inspect([native], f.targetDir), /入口与装载记录不符/)
  assert.throws(() => inspect([native], f.oldDir, { workspace_id: 'another-workspace' }), /身份不符/)
})

test('扩展缓存先在数据仓暂存，重复安装核对已发布制品', async t => {
  const f = fixture(t), { programRoot, dataRoot, preparedArtifact } = f.options
  const { environment } = await f.services.inspect()
  const plan = planWorkspaceExtension(programRoot, dataRoot, environment, preparedArtifact)
  const redirected = join(dataRoot, 'redirected')
  mkdirSync(redirected)
  symlinkSync(redirected, join(dataRoot, '.tmp'), 'dir')
  assert.throws(() => installWorkspaceExtension(plan), /存储位置须为实体目录/)
  await assert.rejects(updatePlatform(f.options, f.services), /存储位置须为实体目录/)
  assert.deepEqual(f.events, [])
  assert.equal(readFileSync(f.overlay, 'utf8'), f.oldOverlay)
  assert.equal(existsSync(f.targetDir), false)
  assert.deepEqual(readdirSync(redirected), [])
  rmSync(join(dataRoot, '.tmp'))
  installWorkspaceExtension(plan)
  installWorkspaceExtension(plan)
  assert.deepEqual(readdirSync(join(dataRoot, '.tmp/work')), [])
  assert.equal((await import(pathToFileURL(join(f.targetDir, 'plugin.js')).href)).revision, 2)
})

test('现用与候选摘要核对后，仅切换工作区扩展记录，确认新进程真的装载', async t => {
  const f = fixture(t), args = f.options, cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  const preview = await updatePlatform({ ...args, dryRun: true }, f.services)
  assert.equal(preview.status, 'planned'); assert.equal(preview.extensionArtifact.readyTimeoutMs, 600_000)
  assert.equal(preview.changed.length, 2); assert.equal(existsSync(f.targetDir), false); assert.deepEqual(f.events, [])
  for (const flag of ['--extension-artifact', '--fixture-extension-candidate-sha256', '--interrupt-session-id']) {
    const result = spawnSync(process.execPath, [cli, 'update', '--data-root', args.dataRoot, flag, f.candidateDir], { encoding: 'utf8', timeout: 5_000 })
    assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /须同时指定|仅适用于定向扩展更新/)
  }
  const report = await updatePlatform(args, f.services)
  assert.equal(report.status, 'applied'); assert.equal(report.activation, 'managed-restart'); assert.equal(report.pid, 200)
  assert.equal(report.extensionArtifact.loadedDigest, candidateDigest); assert.deepEqual(f.events, ['stop', 'start', 'verify'])
  const state = JSON.parse(readFileSync(f.sources, 'utf8'))
  assert.equal(state.overlaySha256, hash(readFileSync(f.overlay))); assert.deepEqual(state.extensions[1], f.other)
  assert.deepEqual(state.inputs, { lock: 'unchanged' }); assert.equal((await import(pathToFileURL(join(f.targetDir, 'plugin.js')).href)).revision, 2)
  assert.equal(readlinkSync(join(f.targetDir, 'node_modules')), f.dependencies)
  assert.equal((await import(pathToFileURL(join(f.oldDir, 'plugin.js')).href)).revision, 1)
  assert.deepEqual(readdirSync(join(args.dataRoot, '.tmp/work')), [])
  for (const [path, text] of [[f.main, 'unchanged main'], [f.access, 'unchanged access'], [f.userPatch, '[]\n']]) assert.equal(readFileSync(path, 'utf8'), text)
})

test('数据仓暂存目录不符时，保留现用记录也不启停平台', async t => {
  const f = fixture(t), redirected = join(f.options.programRoot, 'redirected')
  mkdirSync(redirected)
  symlinkSync(redirected, join(f.options.dataRoot, '.tmp'), 'dir')
  await assert.rejects(updatePlatform(f.options, f.services), /存储位置须为实体目录/)
  assert.deepEqual(f.events, [])
  assert.deepEqual(readdirSync(redirected), [])
  assert.equal(existsSync(f.targetDir), false)
  assert.equal(readFileSync(f.overlay, 'utf8'), f.oldOverlay)
  assert.equal(readFileSync(f.sources, 'utf8'), f.oldSources)
})

test('允许点名唯一当前原生会话；其他会话、提案和组合均阻止定向切换', async t => {
  const current = { kind: 'session', id: ownSession, state: 'running' }
  const f = fixture(t, { activity: [current] })
  assert.equal((await updatePlatform({ ...f.options, dryRun: true }, f.services)).status, 'busy')
  assert.equal((await updatePlatform({ ...f.options, dryRun: true, interruptSessionId: ownSession }, f.services)).status, 'planned')
  assert.equal((await updatePlatform({ ...f.options, interruptSessionId: ownSession }, f.services)).status, 'applied')
  for (const extra of [{ kind: 'session', id: 'another', state: 'running' }, { kind: 'assistant', id: ownSession, state: 'pending' }, { kind: 'composition', id: 'execution', state: 'running' }]) {
    const blocked = fixture(t, { activity: [current, extra] })
    assert.equal((await updatePlatform({ ...blocked.options, interruptSessionId: ownSession }, blocked.services)).status, 'busy')
    assert.deepEqual(blocked.events, []); assert.equal(existsSync(blocked.targetDir), false)
  }
})

test('HTTP可用却加载旧扩展时恢复两项原记录，核验原版本并保留两个制品', async t => {
  const f = fixture(t, { staleLoad: true })
  await assert.rejects(updatePlatform(f.options, f.services), /在线装载的工作区扩展与预期摘要不符；旧制品已恢复并核验/)
  assert.deepEqual(f.events, ['stop', 'start', 'verify', 'stop', 'restore', 'verify'])
  assert.equal(readFileSync(f.overlay, 'utf8'), f.oldOverlay); assert.equal(readFileSync(f.sources, 'utf8'), f.oldSources)
  assert.equal((await import(pathToFileURL(join(f.oldDir, 'plugin.js')).href)).revision, 1)
  assert.equal((await import(pathToFileURL(join(f.targetDir, 'plugin.js')).href)).revision, 2)
})

test('错误制品摘要、损坏语法及并行装载记录变化一律不启停', async t => {
  const f = fixture(t), args = f.options
  await assert.rejects(updatePlatform({ ...args, preparedArtifact: { ...args.preparedArtifact, candidateSha256: 'c'.repeat(64) } }, f.services), /候选扩展制品摘要/)
  const broken = 'bad ('; writeFileSync(join(f.candidateDir, 'plugin.js'), broken)
  await assert.rejects(updatePlatform({ ...args, preparedArtifact: { ...args.preparedArtifact, candidateSha256: hash(broken) } }, f.services), /JavaScript 静态校验失败/)
  writeFileSync(join(f.candidateDir, 'plugin.js'), f.newCode)
  const inspect = f.services.inspect; let runs = 0
  f.services.inspect = async (...args) => { if (++runs === 2) writeFileSync(f.overlay, '# concurrent\n'); return inspect(...args) }
  await assert.rejects(updatePlatform(args, f.services), /应用前来源或制品摘要变化/)
  assert.deepEqual(f.events, []); assert.equal(readFileSync(f.overlay, 'utf8'), '# concurrent\n')
  assert.equal(readFileSync(f.sources, 'utf8'), f.oldSources)
})
