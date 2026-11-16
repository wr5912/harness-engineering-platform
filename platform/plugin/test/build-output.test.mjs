import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import test from 'node:test'

const plugin = resolve(import.meta.dirname, '..'), root = resolve(plugin, '../..')
const watched = ['platform/plugin/lib/index.js', 'platform/plugin/lib/client.js', 'platform/plugin/business/runtime.js',
  'runtime/adapters/dsh-web/lib/index.mjs'].map(file => resolve(root, file))
const snapshot = () => watched.map(file => existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null)
for (const linked of [false, true]) test(`隔离构建${linked ? '经工作区软链接' : '经真实路径'}不覆盖已装载制品，且输出引用可解析`, t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-verification-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const output = join(directory, 'artifacts')
  const entry = linked ? join(directory, 'workspace/platform/plugin/build.mjs') : join(plugin, 'build.mjs')
  if (linked) symlinkSync(root, join(directory, 'workspace'), 'dir')
  const before = snapshot()
  execFileSync(process.execPath, [entry, '--out-dir', output], { cwd: plugin, stdio: 'pipe' })
  assert.deepEqual(snapshot(), before)
  for (const file of ['index.js', 'client.js', 'agent-access-connector.js', 'dsh-web/index.mjs']) assert.ok(existsSync(join(output, file)), file)
  for (const file of ['business/runtime.js', 'business/mcp-manager.js']) {
    const content = readFileSync(join(output, file), 'utf8')
    const reference = /from\s+["']([^"']+)["']/.exec(content)?.[1]
    assert.ok(reference)
    assert.ok(existsSync(resolve(output, 'business', reference)), file)
  }
})
test('非法输出参数在任何构建副作用前拒绝', () => {
  const before = snapshot()
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--out-dir'], { cwd: plugin, stdio: 'pipe' }))
  assert.throws(() => execFileSync(process.execPath, ['build.mjs', '--unsupported'], { cwd: plugin, stdio: 'pipe' }))
  assert.deepEqual(snapshot(), before)
})
