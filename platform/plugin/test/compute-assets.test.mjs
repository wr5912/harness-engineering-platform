import assert from 'node:assert/strict'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { createBusinessRepository, isolateBusinessEnvironment, workspaceSnapshot } from './fixtures/business-workspace.mjs'

isolateBusinessEnvironment(test)
const built = mkdtempSync(join(tmpdir(), 'business-assets-module-'))
await build({ stdin: { contents: "export { createAgentsHandler } from './src/agents/index.ts'; export { sha256 } from './src/tasks/files.ts'", resolveDir: new URL('../', import.meta.url).pathname, loader: 'ts' }, outfile: join(built, 'module.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
const { createAgentsHandler, sha256 } = await import(`file://${join(built, 'module.mjs')}`)
test.after(() => rmSync(built, { recursive: true, force: true }))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'business-assets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = createBusinessRepository(root)
  const put = (path, text) => { const file = join(business.agent, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
  const read = path => readFileSync(join(business.agent, path), 'utf8')
  put('dsh/managed/compute-workflow/index.ts', "import { value } from '../adapter.ts'; export { value }\n")
  put('dsh/managed/adapter.ts', "import { common } from './common/value.ts'; export const value = common; export const mode = 'shared'\n")
  put('dsh/managed/common/value.ts', 'export const common = 1\n')
  put('dsh/managed/common/skill.ts', "export const skillPath = '.agents/skills/required/SKILL.md'\n")
  put('dsh/managed/main.patch.yml', 'plugin: /opt/dsh-managed/adapter.ts\n')
  put('dsh/managed/guide.md', '[适配器](adapter.ts)\n')
  put('dsh/managed/binary.bin', Buffer.from([0xff, 0x00, 0xfd]))
  chmodSync(join(business.agent, 'dsh/managed/binary.bin'), 0o640)
  put('dsh/workspace/.agents/skills/required/SKILL.md', '# 保留的业务能力\n')
  put('dsh/workspace/.agents/skills/replaced/SKILL.md', '# 明确替代的业务能力\n')
  const handler = createAgentsHandler(root)
  const call = (action, payload, signal = new AbortController().signal) => handler(action, { source_id: business.source, ...payload }, signal)
  const rpc = async (action, payload, signal) => {
    const result = await call(action, payload, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  const edit = (path, rest = {}) => ({ path, expected_sha256: sha256(readFileSync(join(business.agent, path))), ...rest })
  const request = { edits: [
    edit('dsh/managed/adapter.ts', { move_to: 'dsh/managed/compute-workflow/models/adapter.ts', content: "import { common } from '../../common/value.ts'; export const value = common; export const mode = 'shared'\n" }),
    edit('dsh/workspace/.agents/skills/replaced/SKILL.md', { content: null }),
    edit('dsh/managed/compute-workflow/index.ts', { content: "import { value } from './models/adapter.ts'; export { value }\n" }),
    edit('dsh/managed/main.patch.yml', { content: 'plugin: /opt/dsh-managed/compute-workflow/models/adapter.ts\n' }),
    edit('dsh/managed/guide.md', { content: '[适配器](compute-workflow/models/adapter.ts)\n' }),
  ] }
  return { root, ...business, put, read, edit, request, rpc, call, snapshot: () => workspaceSnapshot(business.agent) }
}

test('当前business批次显式移动实现与更新引用，预览不写入，应用后原生编译可读取依赖', async t => {
  const f = fixture(t), before = f.snapshot()
  const preview = await f.rpc('edit/preview', f.request)
  assert.equal(preview.dry_run, true)
  assert.deepEqual(f.snapshot(), before)
  const applied = await f.rpc('edit/apply', f.request)
  assert.equal(applied.dry_run, false)
  assert.equal(applied.written.length, f.request.edits.length)
  assert.equal(existsSync(join(f.agent, 'dsh/managed/adapter.ts')), false)
  assert.equal(existsSync(join(f.agent, 'dsh/workspace/.agents/skills/replaced/SKILL.md')), false)
  assert.match(f.read('dsh/managed/compute-workflow/models/adapter.ts'), /\.\.\/\.\.\/common\/value/)
  assert.match(f.read('dsh/managed/main.patch.yml'), /compute-workflow\/models\/adapter/)
  assert.ok(f.read('dsh/workspace/.agents/skills/required/SKILL.md'))
  const compiled = await build({ entryPoints: [join(f.agent, 'dsh/managed/compute-workflow/index.ts')], bundle: true, write: false, platform: 'node', format: 'esm' })
  assert.match(compiled.outputFiles[0].text, /common = 1/)
  const after = f.snapshot(), repeated = await f.call('edit/apply', f.request)
  assert.equal(repeated.ok, false); assert.equal(repeated.error.code, 'conflict')
  assert.deepEqual(f.snapshot(), after, '旧摘要重放不得覆盖已保存文件')
})

test('当前资产来源摘要、目标冲突、越界、交叉路径及二进制覆盖均拒绝且零写入', async t => {
  const f = fixture(t), before = f.snapshot()
  const invalid = [
    [{ ...f.request.edits[0], expected_sha256: '0'.repeat(64) }],
    [{ ...f.request.edits[0], move_to: 'dsh/managed/compute-workflow/index.ts' }],
    [{ ...f.request.edits[0], move_to: '../outside.ts' }],
    [f.request.edits[0], f.edit('dsh/managed/compute-workflow/index.ts', { move_to: 'dsh/managed/adapter.ts', content: 'export const value = 1\n' })],
    [f.edit('harness.yaml', { content: null })],
    [f.edit('dsh/managed/binary.bin', { content: '伪造文本\n' })],
  ]
  for (const edits of invalid) {
    const result = await f.call('edit/apply', { edits })
    assert.equal(result.ok, false, JSON.stringify(edits))
    assert.deepEqual(f.snapshot(), before)
  }
  const binary = await f.rpc('edit/read', { path: 'dsh/managed/binary.bin' })
  assert.equal(binary.editable, false)
  assert.equal(binary.sha256, sha256(Buffer.from([0xff, 0x00, 0xfd])))
})

test('统一agents CLI可直接预览和保存business资产，帮助只展示当前功能', t => {
  const f = fixture(t), cli = new URL('../src/agents/cli.ts', import.meta.url).pathname
  const requestPath = join(f.root, 'request.json')
  writeFileSync(requestPath, JSON.stringify({ source_id: f.source, ...f.request }))
  const run = action => {
    const result = spawnSync(process.execPath, ['--experimental-transform-types', cli, action, '--asset-root', f.root, '--input', requestPath], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const receipt = JSON.parse(result.stdout); assert.equal(receipt.ok, true, result.stdout)
    return receipt.value
  }
  const before = f.snapshot()
  assert.equal(run('edit/preview').dry_run, true); assert.deepEqual(f.snapshot(), before)
  assert.equal(run('edit/apply').written.length, f.request.edits.length)
  assert.equal(existsSync(join(f.agent, 'dsh/managed/adapter.ts')), false)
  const help = spawnSync(process.execPath, ['--experimental-transform-types', cli, '--help'], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /business\/list/)
  assert.doesNotMatch(help.stdout, /compute-variants|migrations|fusion|features|new\/create/)
})

test('预览后来源或移动目标并行变化时拒绝保存并保留最新字节', async t => {
  for (const target of ['source', 'destination']) {
    const f = fixture(t)
    await f.rpc('edit/preview', f.request)
    const path = target === 'source' ? 'dsh/managed/adapter.ts' : 'dsh/managed/compute-workflow/models/adapter.ts'
    f.put(path, '// 并行写入\n')
    const before = f.snapshot(), result = await f.call('edit/apply', f.request)
    assert.equal(result.ok, false); assert.equal(result.error.code, 'conflict')
    assert.deepEqual(f.snapshot(), before)
    assert.equal(f.read(path), '// 并行写入\n')
  }
})

test('异步草稿检查期间发生编辑或取消时整批不写入', async t => {
  for (const cancel of [false, true]) {
    const f = fixture(t), controller = new AbortController()
    const pending = f.call('edit/apply', f.request, controller.signal)
    if (cancel) controller.abort()
    else f.put('dsh/managed/adapter.ts', '// 并行源码\n')
    const before = f.snapshot(), result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error.code, cancel ? 'aborted' : 'conflict')
    assert.deepEqual(f.snapshot(), before)
  }
})

test('批次中途写入失败恢复移动、删除、二进制原始字节和引用，原请求可重新执行', async t => {
  const f = fixture(t)
  const request = { edits: [f.request.edits[0], f.edit('dsh/managed/binary.bin', { content: null }), ...f.request.edits.slice(1)] }
  const before = f.snapshot(), original = fs.renameSync
  fs.renameSync = (from, to) => {
    if (String(to) === join(f.agent, 'dsh/managed/main.patch.yml')) throw Object.assign(Error('fixture-write-failure'), { code: 'EACCES' })
    return original(from, to)
  }
  syncBuiltinESMExports()
  try {
    const result = await f.call('edit/apply', request)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'asset_operation_failed')
    assert.equal(result.error.details.filesystem_code, 'EACCES')
  } finally { fs.renameSync = original; syncBuiltinESMExports() }
  assert.deepEqual(f.snapshot(), before)
  assert.equal((await f.rpc('edit/apply', request)).written.length, request.edits.length)
  assert.equal(existsSync(join(f.agent, 'dsh/managed/binary.bin')), false)
})
