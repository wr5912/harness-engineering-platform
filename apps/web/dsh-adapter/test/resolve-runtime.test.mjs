import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { loadMcpClientRuntime } from '@harness-engineering-platform/hep-mcp/native-client-loader'
import { runtimeRequire } from '../../../../packages/host/hep-context/contracts/dsh-runtime.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'runtime-dependencies-'))
  const previous = process.env.HARNESS_DSH_ENTRY
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_DSH_ENTRY
    else process.env.HARNESS_DSH_ENTRY = previous
    rmSync(root, { recursive: true, force: true })
  })
  const module = (directory, name) => {
    const path = join(directory, 'node_modules', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
    writeFileSync(join(path, 'index.js'), '')
    return join(path, 'index.js')
  }
  const entry = join(root, 'bin.js')
  writeFileSync(entry, '')
  process.env.HARNESS_DSH_ENTRY = entry
  return { root, entry, module }
}

test('从同一 CLI 的原生 bundle/Agent 解析服务并保留启动来源', t => {
  const f = fixture(t)
  for (const [owner, dependency] of [
    ['dsh-base', 'dsh-session-query-sqlite'], ['dsh-web-app', 'dsh-client-connection'],
    ['dsh-sdk-app', 'dsh-sdk-client'], ['dsh-agent', 'dsh-scope'],
  ]) {
    const anchor = f.module(f.root, '@deepseek-ai/' + owner)
    const target = f.module(dirname(anchor), '@deepseek-ai/' + dependency)
    assert.equal(runtimeRequire('@deepseek-ai/' + dependency).resolve('@deepseek-ai/' + dependency), target)
    assert.equal(process.env.HARNESS_DSH_ENTRY, realpathSync(f.entry))
  }
})

test('显式容器依赖锚点不替换平台 Runtime 来源', t => {
  const f = fixture(t)
  const anchor = f.module(f.root, '@deepseek-ai/dsh-agent')
  const target = f.module(dirname(anchor), '@deepseek-ai/dsh-scope')
  assert.equal(runtimeRequire('@deepseek-ai/dsh-scope', anchor).resolve('@deepseek-ai/dsh-scope'), target)
  assert.equal(process.env.HARNESS_DSH_ENTRY, f.entry)
})

test('显式 Runtime 缺少模块时不混入其他安装的同名模块', t => {
  const f = fixture(t)
  assert.throws(() => runtimeRequire('@deepseek-ai/dsh-tools'), error =>
    error.message.includes(f.entry) && error.message.includes('同一锁定 Runtime'))
  assert.equal(process.env.HARNESS_DSH_ENTRY, f.entry)
})

test('H01 Runtime 和来源锁公开出口无需构建或旧适配器源码', t => {
  const f = fixture(t)
  const program = join(f.root, 'program space'), host = join(program, 'packages/host/hep-context')
  const packageFiles = new URL('../../../../packages/host/hep-context/', import.meta.url)
  mkdirSync(join(host, 'contracts'), { recursive: true })
  cpSync(new URL('package.json', packageFiles), join(host, 'package.json'))
  for (const name of ['dsh-runtime.ts', 'source-lock.ts']) cpSync(new URL(`contracts/${name}`, packageFiles), join(host, 'contracts', name))
  const lockPath = join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')
  mkdirSync(dirname(lockPath), { recursive: true })
  const locked = { cli_version: '0.3.0-rc.1', package_manager: 'pnpm@11.28.5' }
  writeFileSync(lockPath, JSON.stringify(locked))
  const dependency = f.module(f.root, '@deepseek-ai/runtime-fixture')
  writeFileSync(dependency, 'exports.verified = true')
  const testEntry = join(host, 'cold.mjs')
  writeFileSync(testEntry, `import assert from 'node:assert/strict'
    import { existsSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { runtimeModule, runtimePackageManifest, runtimeRequire } from '@harness-engineering-platform/hep-context/dsh-runtime'
    import { dshSourceLockPath, readDshSourceLock } from '@harness-engineering-platform/hep-context/source-lock'
    const [program, anchor] = process.argv.slice(2)
    const name = '@deepseek-ai/runtime-fixture'
    assert.equal(dshSourceLockPath(program), ${JSON.stringify(lockPath)})
    assert.deepEqual(readDshSourceLock(program), ${JSON.stringify(locked)})
    assert.equal(runtimeRequire(name, anchor).resolve(name), ${JSON.stringify(dependency)})
    assert.equal(runtimePackageManifest(name, anchor), ${JSON.stringify(join(dirname(dependency), 'package.json'))})
    assert.equal((await runtimeModule(name, anchor)).verified, true)
    for (const path of ['apps/web/dsh-adapter/src/resolve-runtime.ts', 'packages/runtime/hep-business-runtime/adapter/source-lock.mts', 'packages/host/hep-context/lib']) {
      assert.equal(existsSync(join(program, path)), false)
    }
    writeFileSync(dshSourceLockPath(program), '[]')
    assert.throws(() => readDshSourceLock(program), /DSH 来源锁必须是 JSON 对象/)
  `)
  const result = spawnSync(process.execPath, [testEntry, program, f.entry], { encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
})

test('MCP 只绑定选定原生客户端闭包中的 Schema、作用域和工具函数', async t => {
  const f = fixture(t)
  const client = f.module(f.root, '@deepseek-ai/dsh-mcp-client')
  const schema = f.module(dirname(client), '@deepseek-ai/schemastery')
  const scope = f.module(dirname(client), '@deepseek-ai/dsh-scope')
  const tools = f.module(dirname(client), '@deepseek-ai/dsh-tools')
  const foreignScope = f.module(f.root, '@deepseek-ai/dsh-scope')
  for (const [path, source] of [
    [client, 'exports.createMcpToolDefinition = () => 1'],
    [schema, 'module.exports = { variant: "client" }'],
    [scope, 'exports.createScope = () => 2; exports.scopeParentOf = () => 3'],
    [tools, 'exports.validateJsonSchemaValue = () => 4'],
    [foreignScope, 'exports.createScope = () => 5; exports.scopeParentOf = () => 6'],
  ]) writeFileSync(path, source)
  const [nativeClient, { default: z }, nativeScope, nativeTools, foreign] = await Promise.all(
    [client, schema, scope, tools, foreignScope].map(path => import(pathToFileURL(path).href)),
  )
  assert.deepEqual(await loadMcpClientRuntime(), {
    z, createScope: nativeScope.createScope, scopeParentOf: nativeScope.scopeParentOf,
    createMcpToolDefinition: nativeClient.createMcpToolDefinition, validateJsonSchemaValue: nativeTools.validateJsonSchemaValue,
  })
  assert.notEqual(nativeScope.createScope, foreign.createScope)
  assert.equal(process.env.HARNESS_DSH_ENTRY, f.entry)
})
