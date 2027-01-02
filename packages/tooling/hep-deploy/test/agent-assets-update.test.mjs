import assert from 'node:assert/strict'
import test from 'node:test'
import { closeSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { refreshAgentAssets } from '../agent/runtime/assets.mts'
import { refreshAgentPreview } from '../agent/runtime/index.mts'
import { readCurrentAgentPackage } from '../agent/runtime/update.mts'
import { write } from './agent-fixture.mjs'
import { agentCandidateDigest } from '../agent/snapshot.mts'
import { harnessDigest, standaloneManifestPaths } from '../agent/layout.mts'
import { authoredHarnessFiles } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { temporaryDirectory } from '../../../../tests/support/testkit.mts'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'

const program = fileURLToPath(new URL('../../../../', import.meta.url))

test('旧 v3 独立包在修改运行器、资产和更新锁前拒绝', t => {
  const root = temporaryDirectory(t, 'hep-retired-standalone-assets-')
  const manifest = JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3,
    source: { paths: { managed: 'harness/dsh/managed' } } })
  const session = join(root, 'state/home/session')
  write(join(root, 'manifest.json'), manifest)
  write(session, '旧现场会话')
  assert.throws(() => readCurrentAgentPackage(root), /重新导出安装原生 dsh-home/)
  assert.throws(() => refreshAgentAssets(root, root, {}, 'amd64', 'test-runtime'), /重新导出安装原生 dsh-home/)
  assert.throws(() => refreshAgentPreview(root, program, {}), /重新导出安装原生 dsh-home/)
  assert.equal(readFileSync(join(root, 'manifest.json'), 'utf8'), manifest)
  assert.equal(readFileSync(session, 'utf8'), '旧现场会话')
  assert.equal(existsSync(join(root, 'state/package-update.lock')), false)
})

test('原生 dsh-home 更新只替换随包资产，保留现场会话和已有任务文件', t => {
  const work = temporaryDirectory(t, 'hep-native-harness-update-')
  const root = join(work, 'installed'), candidate = join(work, 'candidate')
  const harness = join(root, 'harness'), home = join(harness, 'dsh-home')
  const source = { profile: 'web', harness_schema_version: '3.0', preset: 'main.yaml' }
  const assets = new Map([
    ['harness.yaml', "schema_version: '3.0'\n"],
    ['dsh-home/AGENTS.md', '原有资产\n'],
    ['dsh-home/profiles/web/voice-model.data', Buffer.alloc(2 * 1024 * 1024 + 1, 7)],
  ])
  for (const [path, value] of assets) {
    write(join(harness, path), value, 0o644)
    write(join(candidate, path), value, 0o644)
  }
  const files = authoredHarnessFiles(harness)
  const manifest = { schemaVersion: 3, kind: 'standalone-agent',
    package: { name: 'test-agent', arch: 'amd64' }, image: { tag: 'test-runtime' },
    source: { agentId: 'test-agent', experimentId: 'fixed', candidateSha256: agentCandidateDigest(candidate),
      harnessSha256: harnessDigest(harness), profile: 'web', paths: standaloneManifestPaths(source), files }, files: [] }
  write(join(root, 'manifest.json'), JSON.stringify(manifest))
  write(join(root, 'config/deployment.env'), 'AGENT_HARNESS_ROOT=harness\n')
  write(join(root, 'project-workspace', 'work.md'), '任务文件\n')
  write(join(home, 'sessions', 'session.json'), '原生会话\n')
  write(join(candidate, 'dsh-home/AGENTS.md'), '更新资产\n')
  const newPath = 'dsh-home/profiles/web/local/patch.yml'
  write(join(candidate, newPath), '[]\n', 0o644)
  const snapshot = { agentId: 'test-agent', experimentId: 'fixed', candidate, source,
    candidateSha256: agentCandidateDigest(candidate), files: authoredHarnessFiles(candidate), omitted: [],
    dependencies: [], git: { commit: 'a'.repeat(40), dirty: false } }
  const update = () => refreshAgentAssets(root, work, snapshot, 'amd64', 'test-runtime')
  write(join(harness, newPath), '现场配置\n')
  assert.throws(update, /现场修改或冲突/)
  assert.equal(readFileSync(join(harness, newPath), 'utf8'), '现场配置\n')
  rmSync(join(harness, newPath))
  const deployment = readFileSync(join(root, 'config/deployment.env'), 'utf8')
  const lock = openConfigLock(join(root, 'state/package-update.lock'))
  try {
    assert.ok(tryConfigLock(lock))
    assert.throws(update, /独立包正在更新/)
    assert.throws(() => refreshAgentPreview(root, program, manifest.source), /独立包正在更新/)
  } finally { closeSync(lock) }
  write(join(root, 'config/deployment.env'), 'AGENT_HARNESS_ROOT=/external/harness\n')
  assert.throws(update, /外部 Harness/)
  write(join(root, 'config/deployment.env'), deployment)
  const result = update()
  assert.equal(readFileSync(join(root, 'config/deployment.env'), 'utf8'), deployment)
  assert.equal(readCurrentAgentPackage(result.backup).source.harnessSha256, manifest.source.harnessSha256)
  assert.equal(readFileSync(join(result.backup, 'harness/dsh-home/AGENTS.md'), 'utf8'), '原有资产\n')
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '更新资产\n')
  assert.equal(readFileSync(join(home, 'sessions/session.json'), 'utf8'), '原生会话\n')
  assert.equal(readFileSync(join(root, 'project-workspace/work.md'), 'utf8'), '任务文件\n')
  const oldTest = 'dsh-home/profiles/web/harness-bundle/plugins/example/test/old.mjs'
  write(join(harness, oldTest), '原包中的研发文件\n')
  const previous = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  previous.source.files.push(authoredHarnessFiles(harness).find(file => file.sourcePath === oldTest))
  previous.source.harnessSha256 = harnessDigest(harness, previous.source.files)
  write(join(root, 'manifest.json'), JSON.stringify(previous))
  assert.equal(update().changed, 1)
  assert.equal(existsSync(join(harness, oldTest)), false)
  assert.equal(readFileSync(join(home, 'sessions/session.json'), 'utf8'), '原生会话\n')
  assert.equal(update().changed, 0)
})
