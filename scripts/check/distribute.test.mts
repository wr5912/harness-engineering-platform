import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { pluginCatalogSourcePath } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { dependencyGraph } from './distribute.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))
const fixturePackage = '@harness-engineering-platform/hep-assets'
const fixtureDirectory = 'packages/host/hep-assets'
const supportPackage = '@harness-engineering-platform/harness-platform'

function call(executable: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 15_000 })
  assert.ifError(result.error)
  return result
}

function git(root: string, args: string[]) {
  const result = call('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Checker Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], root,
  { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function write(root: string, path: string, content: string) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function fixture(t: TestContext) {
  const temporary = mkdtempSync(join(tmpdir(), 'zz-test-checker-release-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const source = join(temporary, 'source'), cwd = join(temporary, 'unrelated-cwd')
  mkdirSync(source)
  mkdirSync(cwd)
  for (const path of ['scripts/check/distribute.mts', 'packages/tooling/hep-deploy/platform-support/interpreters.sh', 'packages/tooling/hep-deploy/build/pnpm-lock.mts', 'packages/host/hep-context/contracts/paths.ts',
    'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml', 'packages/host/hep-context/contracts/source-lock.ts', 'packages/host/hep-mcp/contracts/lfx-runtime-layout.ts',
    'packages/host/hep-context/contracts/plugin-catalog.ts', 'packages/host/hep-context/contracts/program-io.ts',
    'packages/host/hep-context/contracts/strict-json.ts']) {
    const target = join(source, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(program, path), target)
  }
  write(source, '.gitignore', 'node_modules/\nlib/\n')
  write(source, 'scripts/check/package.json', '{"version":"1.0.0","type":"module"}\n')
  write(source, 'scripts/check/pnpm-lock.yaml', '{}\n')
  write(source, 'scripts/check/node_modules/.pnpm/lock.yaml', '{}\n')
  write(source, 'scripts/check/runner.mts', `import { publicSource } from '../../packages/tooling/hep-deploy/read-source.mts'
    import { fixtureFlag } from '${fixturePackage}/fixture-contract'
    console.log(publicSource() + ':' + fixtureFlag)\n`)
  write(source, 'packages/tooling/hep-deploy/read-source.mts', `export { publicSource } from '${fixturePackage}/source'\n`)
  write(source, 'packages/tooling/hep-deploy/platform-support/plugin/package.json', JSON.stringify({ name: supportPackage, version: '0.1.0', type: 'module',
    exports: { './asset-foundation': './lib/support-asset-foundation.js' } }))
  write(source, 'packages/tooling/hep-deploy/platform-support/plugin/src/support/asset-foundation.ts', `import { load } from 'js-yaml'
    export const result = load('value: ready') as { value: string }\n`)
  write(source, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json', JSON.stringify({ packages: { [supportPackage]: 'packages/tooling/hep-deploy/platform-support/plugin', [fixturePackage]: fixtureDirectory },
    nodes: [{ id: 'H02', name: 'hep-assets', package: fixturePackage, source: `${fixtureDirectory}/src/index.ts`, output: `${fixtureDirectory}/lib/index.js` }] }))
  write(source, `${fixtureDirectory}/package.json`, JSON.stringify({ name: fixturePackage, version: '0.1.0', type: 'module',
    exports: { '.': './lib/index.js', './source': './lib/source.js', './fixture-contract': './contracts/fixture-contract.ts' } }))
  write(source, `${fixtureDirectory}/src/index.ts`, 'export {}\n')
  write(source, `${fixtureDirectory}/src/source.ts`, `import { result } from '${supportPackage}/asset-foundation'
    export function publicSource() { return result.value }\n`)
  write(source, `${fixtureDirectory}/contracts/fixture-contract.ts`, "export { fixtureFlag } from './fixture-values.ts'\n")
  write(source, `${fixtureDirectory}/contracts/fixture-values.ts`, 'export const fixtureFlag = true\n')
  symlinkSync(realpathSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')), join(source, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  git(source, ['init', '-q'])
  git(source, ['add', '-A'])
  git(source, ['commit', '-m', '冻结公开检查器源码'])
  const sourceCommit = git(source, ['rev-parse', 'HEAD'])
  const publish = (destination: string, archive?: string) => call(process.execPath,
    [join(source, 'scripts/check/distribute.mts'), '--out-dir', destination, ...(archive ? ['--archive', archive] : [])], cwd)
  return { temporary, source, cwd, sourceCommit, publish }
}

function currentCatalog(source: string) {
  const previous = join(source, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const catalog = join(source, pluginCatalogSourcePath)
  mkdirSync(dirname(catalog), { recursive: true })
  renameSync(previous, catalog)
  symlinkSync('../../' + pluginCatalogSourcePath, previous)
  write(source, 'packages/host/hep-context/package.json', JSON.stringify({ exports: { './plugin-catalog-data': './resources/plugin-catalog.json' } }))
  const aggregate = JSON.parse(readFileSync(join(source, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), 'utf8'))
  aggregate.compatibilitySources = { './asset-foundation': { from: fixturePackage + '/source', exports: ['publicSource'] } }
  write(source, 'packages/tooling/hep-deploy/platform-support/plugin/package.json', JSON.stringify(aggregate))
}

const { build } = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('esbuild') as { build: Parameters<typeof dependencyGraph>[1] }

test('检查器依赖图选择当前实体资源与声明并保留历史目录', async t => {
  const { source } = fixture(t)
  const historical = await dependencyGraph(source, build)
  assert.ok(historical.files.has('packages/tooling/hep-deploy/platform-support/plugin/catalog.json'))
  assert.ok(!historical.files.has(pluginCatalogSourcePath))
  assert.ok(historical.outputs.has('packages/tooling/hep-deploy/platform-support/plugin/lib/support-asset-foundation.js'))

  currentCatalog(source)
  write(source, `${fixtureDirectory}/src/source.ts`, "export function publicSource() { return 'ready' }\n")
  const current = await dependencyGraph(source, build)
  assert.ok(current.files.has(pluginCatalogSourcePath))
  assert.ok(current.files.has('packages/host/hep-context/package.json'))
  assert.ok(!current.files.has('packages/tooling/hep-deploy/platform-support/plugin/catalog.json'))
  assert.ok(current.outputs.has(`${fixtureDirectory}/lib/source.js`))
  assert.ok(!current.outputs.has('packages/tooling/hep-deploy/platform-support/plugin/lib/support-asset-foundation.js'))
  assert.ok(!existsSync(join(source, '.hep-check-build')))
})

test('检查器依赖图拒绝清单声明的兼容转发入口', async t => {
  const { source } = fixture(t)
  currentCatalog(source)
  await assert.rejects(dependencyGraph(source, build), {
    message: `检查器只能依赖工作区包的公开 Node 入口：${fixtureDirectory}/src/source.ts → ${supportPackage}/asset-foundation`,
  })
  assert.ok(!existsSync(join(source, '.hep-check-build')))
})

test('独立发布从冻结源码构建公开包与锁定依赖，制品搬迁后仍可执行', t => {
  const test = fixture(t), output = join(test.temporary, 'release')
  const archive = join(test.temporary, 'release.tar.gz')
  const published = test.publish(output, archive)
  assert.equal(published.status, 0, published.stderr)
  assert.equal(JSON.parse(published.stdout).sourceCommit, test.sourceCommit)
  assert.deepEqual(readdirSync(join(test.source, '.tmp/work')), [])
  const archiveIndex = call('tar', ['-tzf', archive], test.cwd)
  assert.equal(archiveIndex.status, 0, archiveIndex.stderr)
  assert.ok(archiveIndex.stdout.split('\n').includes('./bin/hep-check'))
  assert.ok(existsSync(join(output, fixtureDirectory, 'lib/source.js')))
  assert.ok(!existsSync(join(output, fixtureDirectory, 'lib/index.js')))
  for (const name of ['fixture-contract.ts', 'fixture-values.ts']) {
    const path = join(fixtureDirectory, 'contracts', name)
    assert.deepEqual(readFileSync(join(output, path)), readFileSync(join(test.source, path)))
  }
  assert.equal(realpathSync(join(output, 'node_modules/js-yaml/package.json')).startsWith(output + '/'), true)

  const rejectedPath = join(test.temporary, 'unpublished')
  for (const path of [`${fixtureDirectory}/src/source.ts`, 'packages/host/hep-context/contracts/plugin-catalog.ts']) {
    const frozen = readFileSync(join(test.source, path), 'utf8')
    write(test.source, path, frozen + '\nexport const dirtySource = true\n')
    const rejected = test.publish(rejectedPath)
    assert.equal(rejected.status, 1, path)
    assert.match(rejected.stderr, /检查器输入有未提交改动/)
    assert.ok(!existsSync(rejectedPath))
    write(test.source, path, frozen)
  }

  rmSync(test.source, { recursive: true, force: true })
  const relocated = join(test.temporary, 'relocated')
  renameSync(output, relocated)
  const checker = call(join(relocated, 'bin/hep-check'), [], test.cwd,
    { HOME: test.cwd, PATH: '/usr/bin:/bin', HEP_NODE: process.execPath, LC_ALL: 'C.UTF-8' })
  assert.equal(checker.status, 0, checker.stderr)
  assert.equal(checker.stdout.trim(), 'ready:true')
})

test('工作区未公开的源码子路径不会进入检查器制品', t => {
  const test = fixture(t), importer = 'packages/tooling/hep-deploy/read-source.mts'
  const original = readFileSync(join(test.source, importer), 'utf8')
  write(test.source, importer, original.replace('/source', '/private'))
  git(test.source, ['add', importer])
  git(test.source, ['commit', '-m', '登记私有依赖反例'])
  const output = join(test.temporary, 'unpublished')
  const rejected = test.publish(output)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /检查器只能依赖工作区包的公开 Node 入口/)
  assert.ok(!existsSync(output))
})
