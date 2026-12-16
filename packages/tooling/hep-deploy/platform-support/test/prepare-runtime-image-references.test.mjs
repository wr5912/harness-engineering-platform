import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { prepareContext, synchronizeRuntimeImageReferences } from '../../profile/prepare.mts'

const repository = fileURLToPath(new URL('../../../../../', import.meta.url))
const lockPath = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
const dockerInfo = ['info', '--format', '{{.ServerVersion}}']
const deployEntry = 'packages/tooling/hep-deploy/cli.mts'

function write(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
}

function executable(path, javascript) {
  write(path, `#!${process.execPath}\n${javascript}\n`, 0o700)
}

function readTrace(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-prepare-runtime-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, '程序根'), data = join(root, '数据根'), bin = join(root, 'bin')
  const home = join(data, '.hep/state/platform-home'), cwd = join(root, '其他工作目录')
  const docker = join(bin, 'docker'), dockerTrace = join(root, 'docker.jsonl')
  const credentials = join(data, '.hep/state/credentials/models.llm-api-key')
  mkdirSync(cwd)
  mkdirSync(home, { recursive: true })
  write(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-runtime-image' }))
  write(join(data, 'config/sites.json'), '{"platform":"/hep/","assistant":"/assistant/"}\n')
  const env = { HOME: join(root, '用户目录'), PATH: bin, HEP_ROOT: program, HEP_DATA_ROOT: data,
    HEP_NODE: process.execPath, HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: home,
    HEP_OFFLINE: '1', FIXTURE_DOCKER_TRACE: dockerTrace }
  return { root, program, data, bin, home, cwd, env, docker, dockerTrace, credentials }
}

test('准备阶段的 Runtime 镜像同步使用工作区环境，坏回执和凭据不会泄露', t => {
  const f = fixture(t), command = join(f.program, deployEntry), toolTrace = join(f.root, 'synchronize.jsonl')
  const selectedPython = join(f.root, 'fixture-python')
  f.env.HARNESS_PYTHON = selectedPython
  const fixtureKey = 'fixture-sync-key'
  const original = JSON.stringify({ LOCAL_LLM_API_KEY: fixtureKey })
  write(f.credentials, original, 0o600)
  executable(f.docker, `
const { appendFileSync } = require('node:fs')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
assert.deepEqual(args, ${JSON.stringify(dockerInfo)})
appendFileSync(process.env.FIXTURE_DOCKER_TRACE, JSON.stringify(args) + '\\n')
console.log('fixture-docker')`)
  write(command, `import { appendFileSync } from 'node:fs'
const { HARNESS_PYTHON, HARNESS_ASSET_ROOT, LOCAL_LLM_API_KEY } = process.env
appendFileSync(${JSON.stringify(toolTrace)}, JSON.stringify({ args: process.argv.slice(2),
  HARNESS_PYTHON, HARNESS_ASSET_ROOT, LOCAL_LLM_API_KEY }) + '\\n')
console.log(process.env.FIXTURE_SYNC_REPLY ?? '{"warnings":[]}')\n`)
  const sync = () => synchronizeRuntimeImageReferences(prepareContext(f.program, f.data, f.env))
  const warnings = t.mock.method(console, 'error', () => {})
  sync()
  assert.deepEqual(readTrace(toolTrace), [{ args: ['runtime-image-sync', '--program-root', f.program, '--data-root', f.data],
    HARNESS_PYTHON: selectedPython, HARNESS_ASSET_ROOT: f.data, LOCAL_LLM_API_KEY: fixtureKey }])
  assert.equal(f.env.LOCAL_LLM_API_KEY, undefined)
  assert.equal(readFileSync(f.credentials, 'utf8'), original)
  assert.equal(warnings.mock.callCount(), 0)

  f.env.FIXTURE_SYNC_REPLY = 'fixture-private-value'
  sync()
  assert.equal(warnings.mock.callCount(), 1)
  const report = String(warnings.mock.calls[0].arguments[0])
  assert.match(report, /回执格式无效/u)
  assert.doesNotMatch(report, /fixture-private-value/u)
  assert.equal(readTrace(toolTrace).length, 2)

  const malformed = '{"LOCAL_LLM_API_KEY":"fixture-invalid"'
  writeFileSync(f.credentials, malformed)
  assert.throws(sync, error => /无法读取本地模型凭据 JSON 文件/u.test(error.message) && !error.message.includes('fixture-invalid'))
  assert.equal(readTrace(toolTrace).length, 2)
  assert.deepEqual(readTrace(f.dockerTrace), [dockerInfo, dockerInfo, dockerInfo])
  assert.equal(readFileSync(f.credentials, 'utf8'), malformed)
})

function stagePrebuiltProfile(f) {
  for (const path of ['packages/tooling/hep-deploy/platform-support/dsh-platform', 'packages/tooling/hep-deploy/platform-support/hep', 'packages/tooling/hep-deploy/platform-support/tool-env.sh', 'packages/tooling/hep-deploy/platform-support/interpreters.sh',
    'packages/tooling/hep-deploy/platform-support/runtime-env.sh', 'apps/cli/platform.mts', 'packages/tooling/hep-deploy/platform-lifecycle.mts', 'packages/tooling/hep-deploy/profile/prepare.mts',
    'packages/tooling/hep-deploy/profile/native-store.mts', 'packages/tooling/hep-deploy/mcp-store-prepare.mts', 'apps/cli/hep', 'apps/cli/retired-instance.mts',
    'packages/tooling/hep-deploy/platform-support/profile/package.json', 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml', 'packages/tooling/hep-deploy/platform-support/profile/pnpm-workspace.yaml',
    lockPath, deployEntry]) {
    const target = join(f.program, path)
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(join(repository, path), target)
  }
  for (const path of ['apps/cli/hep.mts', 'apps/cli/package.json', 'apps/cli/paths.mts', 'packages/host/hep-context/contracts/paths.ts',
    'apps/cli/management-host/package.json', 'apps/cli/management-host/cordis.patch.yml']) {
    const target = join(f.program, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(repository, path), target)
  }
  const source = JSON.parse(readFileSync(join(f.program, lockPath), 'utf8'))
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), '{"nodes":[],"packages":{}}\n')
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ peerDependencies: { '@deepseek-ai/dsh-base': source.cli_version } }))
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n')
  const modules = 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'
  mkdirSync(join(f.program, modules), { recursive: true })
  for (const name of ['js-yaml', 'yaml', 'zod']) symlinkSync(join(repository, modules, name), join(f.program, modules, name))
  write(join(f.program, 'apps/web/dsh-adapter/lib/platform-webserver.mjs'), 'export {}\n')
  write(join(f.program, 'packages/host/hep-mcp/resources/lfx/requirements.txt'), 'fixture-only\n')
  write(join(f.program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=false\nHEP_MCP_PG_ENABLED=false\n')
  mkdirSync(f.bin, { recursive: true })
  for (const command of ['bash', 'dirname', 'flock', 'uname']) symlinkSync(`/usr/bin/${command}`, join(f.bin, command))
  const pnpm = join(f.bin, 'pnpm'), dsh = join(f.bin, 'dsh')
  executable(pnpm, `const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['--version']); console.log(${JSON.stringify(source.package_manager.slice('pnpm@'.length))})`)
  executable(dsh, `const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['--version']); console.log(${JSON.stringify(source.cli_version)})`)
  return { pnpm, dsh }
}

test('两条公开离线准备命令保留镜像登记，仅 LFX 收到专属 Python', { skip: process.platform !== 'linux' }, t => {
  const f = fixture(t), { pnpm, dsh } = stagePrebuiltProfile(f)
  const dockerTrace = f.dockerTrace, lfxTrace = join(f.root, 'lfx.jsonl')
  const launcher = join(f.bin, 'node'), lfxPython = join(f.bin, 'python-lfx-fixture')
  const missingPython = join(f.root, 'missing-python')
  executable(lfxPython, `throw Error('LFX 安装由专用夹具处理')`)
  // 只替换 LFX 环境准备。镜像同步继续执行真实部署 CLI。
  executable(launcher, `
const { appendFileSync, realpathSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const argv = process.argv.slice(2)
if (argv[0] === ${JSON.stringify(join(f.program, deployEntry))} && argv[1] === 'lfx-prepare') {
  const { HEP_LFX_PYTHON, HEP_PYTHON, HARNESS_PYTHON } = process.env
  appendFileSync(${JSON.stringify(lfxTrace)}, JSON.stringify({ args: argv.slice(1), python: [HEP_LFX_PYTHON, HEP_PYTHON, HARNESS_PYTHON] }) + '\\n')
  console.log(JSON.stringify({ python: HEP_LFX_PYTHON }))
} else {
  if (argv[0]?.endsWith('.mts')) argv[0] = realpathSync(argv[0])
  const result = spawnSync(process.execPath, argv, { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}`)
  Object.assign(f.env, { HEP_NODE: launcher, HEP_PNPM: pnpm, HEP_DSH: dsh,
    HEP_PYTHON: missingPython, HARNESS_PYTHON: missingPython, HEP_LFX_PYTHON: lfxPython })
  executable(f.docker, `
const { appendFileSync } = require('node:fs')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
assert.ok(!process.env.HEP_PYTHON && !process.env.HARNESS_PYTHON)
appendFileSync(process.env.FIXTURE_DOCKER_TRACE, JSON.stringify(args) + '\\n')
if (args[0] === 'info') {
  assert.deepEqual(args, ${JSON.stringify(dockerInfo)})
  console.log('fixture-docker')
} else assert.ok(args[0] === 'image' && ['tag', 'ls'].includes(args[1]), JSON.stringify(args))`)

  const reference = 'sha256:' + 'a'.repeat(64)
  const registry = join(f.data, '.hep/state/artifacts/runtime-images/registry.json')
  write(registry, JSON.stringify({ schemaVersion: 1, environment: 'lab', previousByInstance: {}, selected: { id: reference } }) + '\n', 0o600)
  const original = readFileSync(registry)
  const { ino, mode, mtimeNs } = lstatSync(registry, { bigint: true })
  for (const [entry, ...prefix] of [['packages/tooling/hep-deploy/platform-support/dsh-platform'], ['packages/tooling/hep-deploy/platform-support/hep', 'platform']]) {
    rmSync(dockerTrace, { force: true })
    rmSync(lfxTrace, { force: true })
    const result = spawnSync(join(f.program, entry), [...prefix, 'prepare', '--offline', '--use-prebuilt'], {
      cwd: f.cwd, env: f.env, encoding: 'utf8', timeout: 30_000,
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.match(result.stdout, /平台准备完成/u, result.stderr)
    assert.doesNotMatch(result.stderr, /Runtime 镜像引用登记未完成|Runtime 镜像引用未更新/u)
    assert.deepEqual(readTrace(lfxTrace), [{ args: ['lfx-prepare', '--program-root', f.program, '--offline'],
      python: [lfxPython, null, null] }])
    const calls = readTrace(dockerTrace)
    assert.equal(calls.length, 3)
    const [info, tag, listing] = calls
    assert.deepEqual(info, dockerInfo)
    assert.deepEqual(tag.slice(0, 3), ['image', 'tag', reference])
    assert.match(tag[3], new RegExp(`^hep-runtime-reference:.*-${reference.slice(7)}$`, 'u'))
    assert.deepEqual(listing.slice(0, 2), ['image', 'ls'])
    assert.deepEqual(readFileSync(registry), original)
    const retained = lstatSync(registry, { bigint: true })
    assert.deepEqual({ ino: retained.ino, mode: retained.mode, mtimeNs: retained.mtimeNs }, { ino, mode, mtimeNs })
  }
})
