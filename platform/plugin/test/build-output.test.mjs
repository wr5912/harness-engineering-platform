import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, resolve, join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createRequire } from 'node:module'

const plugin = resolve(import.meta.dirname, '..'), root = resolve(plugin, '../..')
const watched = ['platform/plugin/lib/index.js', 'platform/plugin/lib/client.js', 'platform/plugin/business/runtime.js',
  'runtime/adapters/dsh-web/lib/index.mjs'].map(file => resolve(root, file))
const snapshot = () => watched.map(file => existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null)
test('隔离构建不覆盖平台、业务薄入口或原生 Web 的已装载制品，且输出引用可解析', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-verification-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = snapshot()
  const linkedRoot = join(directory, 'linked-program')
  symlinkSync(root, linkedRoot, 'dir')
  execFileSync(process.execPath, [join(linkedRoot, 'platform/plugin/build.mjs'), '--out-dir', directory], { cwd: plugin, stdio: 'pipe' })
  assert.deepEqual(snapshot(), before)
  for (const file of ['index.js', 'client.js', 'branding.js', 'database-browser.js', 'agent-access-connector.js', 'dsh-web/index.mjs']) assert.ok(existsSync(join(directory, file)), file)
  for (const file of ['business/runtime.js', 'business/mcp-manager.js']) {
    const content = readFileSync(join(directory, file), 'utf8')
    const reference = /from\s+["']([^"']+)["']/.exec(content)?.[1]
    assert.ok(reference)
    assert.ok(existsSync(resolve(directory, 'business', reference)), file)
  }
})
test('非法输出参数在任何构建副作用前拒绝', () => {
  const before = snapshot()
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--out-dir'], { cwd: plugin, stdio: 'pipe' }))
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--unsupported'], { cwd: plugin, stdio: 'pipe' }))
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--management-only'], { cwd: plugin, stdio: 'pipe' }))
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--out-dir', plugin, '--management-only', '--client-only'], { cwd: plugin, stdio: 'pipe' }))
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--out-dir', 'lib', '--management-only'], { cwd: plugin, stdio: 'pipe' }))
  assert.deepEqual(snapshot(), before)
})

test('客户端更新的构建入口只暂存管理客户端', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-client-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = snapshot()
  execFileSync(process.execPath, ['build.mjs', '--out-dir', directory, '--client-only'], { cwd: plugin, stdio: 'pipe' })
  assert.deepEqual(readdirSync(directory), ['client.js'])
  const registered = []
  runInNewContext(readFileSync(join(directory, 'client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => registered.push(entry) } },
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, '@harness-engineering-platform/harness-platform')
  const require = createRequire(import.meta.url)
  const exported = registered[0].factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(id))
  assert.equal(exported.name, 'hep-platform-client')
  assert.equal(typeof exported.apply, 'function')
  assert.deepEqual(snapshot(), before)
})

test('管理平台更新保留完整的服务端共享构建图，仅暂存管理制品', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-management-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = snapshot()
  execFileSync(process.execPath, ['build.mjs', '--out-dir', directory, '--management-only'], { cwd: plugin, stdio: 'pipe' })
  const index = JSON.parse(readFileSync(join(directory, 'composition-source-index.json'), 'utf8'))
  const server = index.artifacts.map(artifact => basename(artifact.path))
  for (const entry of ['index.js', 'context.js', 'assets.js', 'instances.js', 'delivery.js', 'sdk.js', 'feedback.js', 'persistence-postgres.js', 'gateway.js', 'business-control.js', 'evaluation.js', 'assistant-tools.js',
    'mcp.js', 'branding.js', 'database-browser.js']) assert.ok(server.includes(entry), entry)
  assert.ok(server.some(file => file.startsWith('chunk-')))
  assert.deepEqual(readdirSync(directory).sort(), [...server, 'client.js', 'composition-source-index.json'].sort())
  for (const { path, sha256 } of index.artifacts) {
    const digest = createHash('sha256').update(readFileSync(join(directory, basename(path)))).digest('hex')
    assert.equal(digest, sha256, path)
  }
  assert.deepEqual(snapshot(), before)
})
