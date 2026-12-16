import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { updatePlatform } from '../update.mts'
import * as extensionUpdate from '../security-operations-extension.mts'
import { sha256File } from '../../../host/hep-context/contracts/sha256-file.ts'

const hash = value => createHash('sha256').update(value).digest('hex')
const extension = 'security-operations-compositions'
const ownSession = 'session-11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const priorDigest = 'a'.repeat(64), candidateDigest = 'b'.repeat(64)
const cache = '.hep/state/mcp/build-cache'

test('线上提供方登记与原生装载路径共同核验安全运营扩展，保留历史登记', t => {
  const f = fixture(t), dataRoot = f.options.dataRoot, workspaceId = 'workspace-fixture'
  const provider = { namespace: 'security-operations', id: extension, ownerId: extension, scope: workspaceId,
    sourceDigest: priorDigest, version: `sha256:${priorDigest}`, contractVersion: 1, registrationId: 1, ownerGeneration: 1 }
  const native = { entryId: `include:${extension}`, patchId: extension, enabled: true, fiberPhase: 'active',
    moduleName: pathToFileURL(join(f.oldDir, 'plugin.js')).href }
  const identity = { id: extension, sourceDigest: priorDigest }
  const response = { workspace_id: workspaceId, extension: null, implementation: {}, providers: [provider] }
  const inspect = (view, loaders = [native], output = f.oldDir) => extensionUpdate.activeSecurityOperationsExtension(view, loaders, workspaceId, dataRoot, output)
  assert.deepEqual(inspect(response), identity)
  assert.deepEqual(inspect({ workspace_id: workspaceId, extension: { id: extension }, implementation: { businessExtension: identity } }), identity)
  for (const view of [
    { ...response, workspace_id: 'another-workspace' }, { ...response, providers: [] }, { ...response, providers: {} },
    { ...response, providers: [provider, provider] }, { ...response, providers: [{ ...provider, scope: 'another-workspace' }] },
    { ...response, providers: [{ ...provider, ownerId: 'another-owner' }] },
    { ...response, providers: [{ ...provider, version: `sha256:${candidateDigest}` }] },
    { ...response, providers: [{ ...provider, sourceDigest: candidateDigest, version: `sha256:${candidateDigest}` }] },
    { ...response, implementation: { businessExtension: { ...identity, sourceDigest: candidateDigest } }, extension: { id: extension } },
  ]) assert.throws(() => inspect(view), /在线安全运营扩展/)
  assert.throws(() => inspect(response, [{ ...native, fiberPhase: 'loading' }]), /在线安全运营扩展/)
  assert.throws(() => inspect(response, [native, native]), /在线安全运营扩展/)
  assert.throws(() => inspect(response, [native], f.targetDir), /在线安全运营扩展/)
})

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
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ id: 'workspace-fixture', extensions: [{ id: extension, path: 'mcp', updateOptionAlias: 'security-operations-extension' }] }))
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

test('现用与候选摘要核对后，仅切换安全运营扩展记录，确认新进程真的装载', async t => {
  const f = fixture(t), args = f.options, cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  const preview = await updatePlatform({ ...args, dryRun: true }, f.services)
  assert.equal(preview.status, 'planned'); assert.equal(preview.extensionArtifact.readyTimeoutMs, 600_000)
  assert.equal(preview.changed.length, 2); assert.equal(existsSync(f.targetDir), false); assert.deepEqual(f.events, [])
  for (const flag of ['--security-operations-extension-artifact', '--security-operations-extension-candidate-sha256', '--interrupt-session-id']) {
    const result = spawnSync(process.execPath, [cli, 'update', '--data-root', args.dataRoot, flag, f.candidateDir], { encoding: 'utf8', timeout: 5_000 })
    assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /须同时指定|仅适用于定向扩展更新/)
  }
  const report = await updatePlatform(args, f.services)
  assert.equal(report.status, 'applied'); assert.equal(report.activation, 'managed-restart'); assert.equal(report.pid, 200)
  assert.equal(report.extensionArtifact.loadedDigest, candidateDigest); assert.deepEqual(f.events, ['stop', 'start', 'verify'])
  const state = JSON.parse(readFileSync(f.sources, 'utf8'))
  assert.equal(state.overlaySha256, hash(readFileSync(f.overlay))); assert.deepEqual(state.extensions[1], f.other)
  assert.deepEqual(state.inputs, { lock: 'unchanged' })
  assert.equal(sha256File(join(f.targetDir, 'plugin.js')), hash(f.newCode))
  assert.equal(readlinkSync(join(f.targetDir, 'node_modules')), f.dependencies)
  assert.equal(sha256File(join(f.oldDir, 'plugin.js')), hash(f.oldCode))
  for (const [path, text] of [[f.main, 'unchanged main'], [f.access, 'unchanged access'], [f.userPatch, '[]\n']]) assert.equal(readFileSync(path, 'utf8'), text)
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
  assert.equal(sha256File(join(f.oldDir, 'plugin.js')), hash(f.oldCode))
  assert.equal(sha256File(join(f.targetDir, 'plugin.js')), hash(f.newCode))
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
