import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { load as loadYaml } from 'js-yaml'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))
const plugin = fileURLToPath(new URL('../', import.meta.url))
const hash = value => createHash('sha256').update(value).digest('hex')

function write(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

async function rpc(handler, action, input) {
  const result = await handler(action, input, new AbortController().signal)
  assert.equal(result.ok, true, JSON.stringify(result.error))
  return result.value
}

function assertLocalLinks(workspace, file) {
  for (const [, link] of readFileSync(file, 'utf8').matchAll(/\]\(([^)]+)\)/g)) {
    const [path, anchor] = link.split('#')
    const target = resolve(dirname(file), path)
    assert.ok(target.startsWith(workspace + sep), `引用应位于自身工作区：${link}`)
    assert.ok(existsSync(target), `缺少本地引用：${link}`)
    assert.equal(lstatSync(target).isSymbolicLink(), false)
    if (anchor) assert.ok(readFileSync(target, 'utf8').includes(`## ${anchor}`), `缺少段落定位：${link}`)
  }
}

test('Wiki经真实business资产接口形成独立副本，Git tag与其他Agent不随管理资料更新', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wiki-integration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = createBusinessRepository(root, { id: 'agent-one' })
  const other = join(business.business, 'agents/agent-two')
  cpSync(business.agent, other, { recursive: true })
  write(join(other, 'harness.yaml'), readFileSync(join(other, 'harness.yaml'), 'utf8').replaceAll('agent-one', 'agent-two'))
  renameSync(join(other, 'dsh/presets/agent-one'), join(other, 'dsh/presets/agent-two'))
  write(join(business.business, 'manifest.yaml'), readFileSync(join(business.business, 'manifest.yaml'), 'utf8') + '- {agent_id: agent-two, path: agents/agent-two, status: active}\n')
  const outfile = join(root, '.hep/state', 'agents.mjs')
  mkdirSync(join(root, 'plugin'))
  symlinkSync(join(plugin, 'node_modules'), join(root, 'plugin', 'node_modules'), 'dir')
  await build({ entryPoints: [new URL('../../../../../../apps/cli/agent-management.mts', import.meta.url).pathname], outfile, bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
  const { createBusinessAgentsHandler } = await import(pathToFileURL(outfile).href)
  const handler = createBusinessAgentsHandler(root)
  const targets = [{ id: business.source, agent: 'agent-one', candidate: business.agent }, { id: 'business:agent-two', agent: 'agent-two', candidate: other }]
  const management = join(root, 'knowledge/maintenance')
  const original = '检修前确认设备停机，等待 30 分钟。\n', originalSha = hash(original)
  write(join(management, 'raw/guide.txt'), original)
  const documents = {
    'index.md': '# 检修知识\n\n[操作规程](wiki/guide.md)；[来源登记](sources.md)。\n',
    'sources.md': `# 来源登记\n\n原件：guide.txt；SHA-256：${originalSha}。原件由管理库保存，未随业务副本部署。\n`,
    'wiki/guide.md': '# 检修规则\n\n检修前确认设备停机，等待 30 分钟。\n\n[资料段落](../readable/guide.md#paragraph-1)；[来源登记](../sources.md)。\n',
    'readable/guide.md': `# 文本阅读副本\n\n## paragraph-1\n\n${original}`,
  }
  for (const [path, content] of Object.entries(documents)) write(join(management, path), content)
  for (const target of targets) {
    const detail = await rpc(handler, 'detail', { agent_id: target.agent, experiment_id: target.id })
    assert.equal(detail.experiment.id, target.id)
    assert.equal(detail.path, target.candidate)
    assert.equal(detail.harness.agent.id, target.agent)
    const harness = loadYaml((await rpc(handler, 'edit/read', { experiment_id: target.id, path: 'harness.yaml' })).content)
    target.workspace = resolve(target.candidate, harness.loadable_assets.workspace)
    const edits = []
    for (const path of Object.keys(documents)) {
      const file = `dsh/workspace/knowledge/maintenance/${path}`
      const before = await rpc(handler, 'edit/read', { experiment_id: target.id, path: file })
      assert.equal(before.exists, false); assert.equal(before.sha256, null)
      edits.push({ path: file, content: readFileSync(join(management, path), 'utf8'), expected_sha256: null })
    }
    const emptyHash = await handler('edit/apply', { experiment_id: target.id, edits: [{ ...edits[0], expected_sha256: '' }] }, new AbortController().signal)
    assert.equal(emptyHash.ok, false); assert.equal(emptyHash.error.code, 'conflict')
    const role = await rpc(handler, 'edit/read', { experiment_id: target.id, path: 'dsh/workspace/AGENTS.md' })
    edits.push({ path: 'dsh/workspace/AGENTS.md', content: `${role.content}\n检修相关问题先读取[检修知识](knowledge/maintenance/index.md)，再按需读取有关主题；资料不改变现有权限。\n`, expected_sha256: role.sha256 })
    const preview = await rpc(handler, 'edit/preview', { experiment_id: target.id, edits })
    assert.equal(preview.dry_run, true)
    const saved = await rpc(handler, 'edit/apply', { experiment_id: target.id, edits })
    target.snapshot = new Map()
    for (const edit of edits) {
      const after = await rpc(handler, 'edit/read', { experiment_id: target.id, path: edit.path })
      assert.equal(after.content, edit.content); assert.equal(after.sha256, hash(edit.content))
      assert.equal(saved.written.find(item => item.path === after.path).sha256, after.sha256)
      target.snapshot.set(edit.path, after.sha256)
      assertLocalLinks(target.workspace, join(target.candidate, edit.path))
    }
  }
  business.git(['add', '.']); business.git(['commit', '-m', '固定业务知识副本']); business.git(['tag', 'wiki-v1'])
  const fixed = { ...targets[0], id: `${business.source}@wiki-v1` }
  const readonly = await rpc(handler, 'detail', { agent_id: fixed.agent, experiment_id: fixed.id })
  assert.equal(readonly.tag, 'wiki-v1')
  const rejected = await handler('edit/apply', { experiment_id: fixed.id, edits: [{ path: 'dsh/workspace/knowledge/maintenance/wiki/guide.md', content: '# 不能覆盖固定来源', expected_sha256: fixed.snapshot.get('dsh/workspace/knowledge/maintenance/wiki/guide.md') }] }, new AbortController().signal)
  assert.equal(rejected.ok, false); assert.equal(rejected.error.code, 'read_only')
  const planResult = spawnSync(process.execPath, [join(repo, 'packages/runtime/hep-business-runtime/adapter/source-contract.mts'),
    '--source', targets[0].id, '--repo', root, '--mount-plan', 'subject'], { cwd: root, encoding: 'utf8' })
  assert.equal(planResult.status, 0, planResult.stderr)
  const workspaceMount = JSON.parse(planResult.stdout).mounts.find(item => item.purpose === 'harness-workspace')
  assert.deepEqual(workspaceMount, { host: targets[0].workspace, container: '/work/harness/workspace', mode: 'ro', purpose: 'harness-workspace' })
  const revised = original.replace('30 分钟', '60 分钟')
  write(join(management, 'raw/guide-v2.txt'), revised)
  write(join(management, 'sources.md'), documents['sources.md'] + `\n新版原件：guide-v2.txt；SHA-256：${hash(revised)}。\n`)
  write(join(management, 'wiki/guide.md'), documents['wiki/guide.md'].replace('30 分钟', '60 分钟'))
  write(join(management, 'readable/guide.md'), documents['readable/guide.md'].replace('30 分钟', '60 分钟'))
  assert.equal(hash(readFileSync(join(management, 'raw/guide.txt'))), originalSha)
  for (const target of [...targets, fixed]) {
    for (const [path, expected] of target.snapshot) assert.equal((await rpc(handler, 'edit/read', { experiment_id: target.id, path })).sha256, expected)
  }
  const selected = targets[0], path = 'dsh/workspace/knowledge/maintenance/wiki/guide.md'
  const before = await rpc(handler, 'edit/read', { experiment_id: selected.id, path })
  await rpc(handler, 'edit/apply', { experiment_id: selected.id, edits: [{ path, content: before.content.replace('30 分钟', '60 分钟'), expected_sha256: before.sha256 }] })
  assert.notEqual((await rpc(handler, 'edit/read', { experiment_id: selected.id, path })).sha256, before.sha256)
  for (const target of [fixed, targets[1]]) {
    for (const [path, expected] of target.snapshot) assert.equal((await rpc(handler, 'edit/read', { experiment_id: target.id, path })).sha256, expected)
  }
})
