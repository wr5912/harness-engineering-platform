import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import test from 'node:test'
import { updateAgentRuntime } from '../agent/runtime/update.mts'
import { writeCompactRuntime } from '../agent/runtime/compact.mts'

const programRoot = fileURLToPath(new URL('../../../', import.meta.url))
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const image = { tag: 'dsh:current', id: 'sha256:' + 'a'.repeat(64), fingerprint: 'sha256:' + 'b'.repeat(64) }

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'agent-runtime-update-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'installed')
  mkdirSync(join(root, 'state/home'), { recursive: true })
  writeFileSync(join(root, 'state/home/session'), '原始会话')
  return root
}

test('没有原始归档摘要的已安装 v3 包只更新执行制品，保留已登记镜像和会话', async t => {
  const root = fixture(t)
  const previous = { tag: 'dsh:previous', id: 'sha256:' + 'c'.repeat(64), fingerprint: 'sha256:' + 'd'.repeat(64), archive: 'images/dsh-runtime.tar' }
  mkdirSync(join(root, 'harness'))
  await writeCompactRuntime(root, { programRoot, arch, agentId: 'alpha', imageTag: previous.tag,
    imageId: previous.id, imageFingerprint: previous.fingerprint, experimentId: 'business:alpha', presetId: 'alpha', profilePatch: 'alpha.yml' })
  mkdirSync(join(root, 'images'))
  writeFileSync(join(root, previous.archive), '上一个标准镜像归档')
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image: previous }))
  const configuration = join(root, 'config/deployment.env')
  writeFileSync(configuration, readFileSync(configuration, 'utf8') + '\nAGENT_PORT=18506\n')
  const savedConfiguration = readFileSync(configuration, 'utf8')
  const savedManifest = readFileSync(manifest, 'utf8')
  assert.throws(() => updateAgentRuntime(root, programRoot, image), /保留已安装.*平台标准 Runtime/)
  assert.throws(() => updateAgentRuntime(root, programRoot, { ...image, id: previous.id }), /保留已安装.*平台标准 Runtime/)
  assert.equal(readFileSync(configuration, 'utf8'), savedConfiguration)
  assert.equal(readFileSync(manifest, 'utf8'), savedManifest)
  assert.equal(readFileSync(join(root, previous.archive), 'utf8'), '上一个标准镜像归档')
  const observed = { tag: image.tag, id: previous.id, fingerprint: previous.fingerprint }
  const result = await updateAgentRuntime(root, programRoot, observed)
  const config = parseEnv(readFileSync(configuration, 'utf8'))
  assert.equal(config.IMAGE_ID, previous.id)
  assert.equal(config.IMAGE_TAG, observed.tag)
  assert.equal(config.AGENT_PORT, '18506')
  assert.equal(result.restartRequired, true)
  assert.equal(readFileSync(join(root, previous.archive), 'utf8'), '上一个标准镜像归档')
  assert.equal(existsSync(join(result.backup, previous.archive)), false)
  assert.equal(readFileSync(join(root, 'state/home/session'), 'utf8'), '原始会话')
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).image, { ...observed, arch, archive: previous.archive })
  assert.equal(parseEnv(readFileSync(join(result.backup, 'config/deployment.env'), 'utf8')).IMAGE_ID, previous.id)
  execFileSync(join(root, 'dsh-dev'), ['help'])
})

test('旧独立包继续使用原安装介质，刷新入口明确要求重新导出', t => {
  const root = fixture(t)
  const path = join(root, 'manifest.json')
  writeFileSync(path, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 2 }))
  assert.throws(() => updateAgentRuntime(root, programRoot, image), /重新导出安装/)
  assert.equal(readFileSync(join(root, 'state/home/session'), 'utf8'), '原始会话')
  assert.equal(existsSync(join(root, 'dsh-dev')), false)
})
