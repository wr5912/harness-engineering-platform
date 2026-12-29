import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { test, type TestContext } from 'node:test'
import { imageInputDigests, standardImage } from './image-identity.mts'
import { standardRuntimeCheck } from '../../../../scripts/check/standard-runtime.mts'

const source = import.meta.dirname
const lockName = 'source.lock.json'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hep-standard-runtime-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const adapter = join(root, 'packages/runtime/hep-business-runtime/adapter')
  const names = ['build-image.sh', 'image-identity.mts', 'build-download-preflight.sh', 'build-download-preflight.mts',
    lockName, ...Object.keys(imageInputDigests(source))]
  for (const name of names) {
    mkdirSync(dirname(join(adapter, name)), { recursive: true })
    copyFileSync(join(source, name), join(adapter, name))
  }
  for (const path of ['packages/runtime/hep-business-runtime/adapter/standard-dependencies.mts', 'packages/tooling/hep-deploy/agent/dependencies.mts',
    'scripts/check/standard-runtime-inputs.json']) {
    put(root, path, readFileSync(join(source, '../../../..', path), 'utf8'))
  }
  const lock = JSON.parse(readFileSync(join(adapter, lockName), 'utf8'))
  const fingerprint = (platform = 'linux/amd64', override = lock) => standardImage({ adapter, lock: override, platform }).build_fingerprint
  return { root, adapter, lock, fingerprint }
}

function put(root: string, path: string, data: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), data)
}

test('宿主路径、业务代码、Web 输出、运行方式和标签保持同一标准镜像指纹', t => {
  const { root, adapter, lock, fingerprint } = fixture(t)
  const original = fingerprint()
  for (const file of [
    'platform-manager-dsh-home/skills/example/SKILL.md',
    'manager-workspace/dsh-business-plugins/packages/report/summary/index.mjs',
    'manager-workspace/harness-engineering-platform-data/mcp/compositions/local-report/src/report_tools.py',
    'packages/host/hep-mcp/src/manager-assembly.ts',
    '.hep/workspace.lock.yaml', 'config/deployment.yaml', 'manager-workspace/business-agents/agents/alpha/index.py',
    'packages/host/hep-context/contracts/paths.ts', 'apps/web/dsh-adapter/lib/build.outputs.json',
    'packages/tooling/hep-deploy/platform-support/plugin/lib/standalone-plugin.js', 'packages/runtime/hep-business-runtime/adapter/runtime-environment.mts']) {
    put(root, file, '变更挂载文件')
    assert.equal(fingerprint(), original, file)
  }
  assert.equal(fingerprint('linux/amd64', { ...lock, local_image_tag: 'another:tag', repository: 'another-source', runtime_role: 'standalone' }), original)
  put(adapter, lockName, JSON.stringify({ ...lock, runtime_role: 'managed' }))
  assert.equal(standardImage({ adapter, platform: 'linux/amd64' }).build_fingerprint, original)
  const dockerfile = join(adapter, 'Dockerfile')
  writeFileSync(dockerfile, '# 说明\n' + readFileSync(dockerfile, 'utf8'))
  assert.equal(fingerprint(), original)
  const aptSources = join(adapter, 'apt-snapshot.sources')
  const apt = readFileSync(aptSources, 'utf8')
  writeFileSync(aptSources, apt.replace('\n\n', '\n\n# 说明\n'))
  assert.equal(fingerprint(), original)
  writeFileSync(aptSources, apt.replace('\n\n', '\n'))
  assert.notEqual(fingerprint(), original, 'Debian 软件源分段属于实际构建输入')
})

test('DSH 源码、目标架构、基础镜像和每项依赖锁都进入指纹', t => {
  const { adapter, lock, fingerprint } = fixture(t)
  const original = fingerprint()
  assert.notEqual(fingerprint('linux/arm64'), original)
  for (const key of ['commit', 'tree', 'pnpm_lock_sha256']) {
    assert.notEqual(fingerprint('linux/amd64', { ...lock, [key]: 'a'.repeat(lock[key].length) }), original, key)
  }
  assert.notEqual(fingerprint('linux/amd64', { ...lock, cli_version: '0.0.1' }), original)
  assert.notEqual(fingerprint('linux/amd64', { ...lock, package_manager: 'pnpm@11.0.1' }), original)
  assert.notEqual(fingerprint('linux/amd64', { ...lock, node_base: 'node:test@sha256:' + 'a'.repeat(64) }), original)
  for (const name of ['standalone-deps/package.json', 'standalone-deps/package-lock.json', 'standalone-deps/requirements.txt', 'apt-snapshot.sha256', 'dsh-cli.sh']) {
    const path = join(adapter, name)
    const before = readFileSync(path)
    const changed = name.endsWith('.json') ? '{}' : 'different locked input\n'
    writeFileSync(path, changed)
    assert.notEqual(fingerprint(), original, name)
    writeFileSync(path, before)
  }
  unlinkSync(join(adapter, 'standalone-deps/package-lock.json'))
  assert.throws(fingerprint, /构建输入必须是普通文件.*package-lock.json/)
})

test('镜像身份与实际 Docker 上下文取自同一文件集合，私有 umask 不改变文件权限', t => {
  const { root, adapter, fingerprint } = fixture(t)
  const target = join(root, 'context')
  const image = JSON.parse(execFileSync('bash', ['-c', 'umask 077; exec "$@"', 'stage-context',
    process.execPath, join(source, 'image-identity.mts'), '--adapter', adapter,
    '--image-identity-for', 'linux/amd64', '--image-metadata', '--stage-context', target], { encoding: 'utf8' }))
  assert.equal(image.build_fingerprint, fingerprint())
  const files = readdirSync(target, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath.slice(target.length + 1), entry.name)).sort()
  assert.deepEqual(files, Object.keys(image.image_input_digests).sort())
  for (const name of files) assert.equal(statSync(join(target, name)).mode & 0o777, 0o644, name)
})

test('C-DEP-07 阻断镜像角色分叉、配方新增业务文件和部署双轨', t => {
  const { root, adapter } = fixture(t)
  const check = () => standardRuntimeCheck.run({ root, read: path => {
    try { return readFileSync(join(root, path)) } catch { return undefined }
  } } as Parameters<typeof standardRuntimeCheck.run>[0])
  const messages = () => (check() as {message: string}[]).map(finding => finding.message).join('\n')
  assert.deepEqual(check(), [])
  const dockerfile = readFileSync(join(adapter, 'Dockerfile'), 'utf8')
  put(adapter, 'Dockerfile', dockerfile + '\nFROM runtime AS standalone\n')
  assert.match(messages(), /一个最终目标/)
  put(adapter, 'Dockerfile', dockerfile + '\nCOPY business.ts /opt/business.ts\n')
  assert.match(messages(), /构建输入一致/)
  put(adapter, 'Dockerfile', dockerfile + '\nRUN --mount=type=bind,target=/opt/business,from=business_bundle,ro true\n')
  assert.match(messages(), /锁定的 DSH 和本地依赖配方/)
  put(adapter, 'Dockerfile', dockerfile.replace(' --require-hashes', ''))
  assert.match(messages(), /按锁定的 pnpm、npm 与 Python 依赖安装/)
  put(adapter, 'Dockerfile', dockerfile)
  put(adapter, 'standard-dependencies.mts', 'export const catalog = (role: RuntimeRole) => role;')
  assert.match(messages(), /依赖锁和依赖校验须由托管与独立入口共用/)
  rmSync(adapter, { recursive: true })
  put(root, 'config/deployment.yaml', 'environments:\n  lab:\n    platform: {runtimeRole: managed}\n    agent: {imageArchive: program:standalone.tar}\n')
  const report = messages()
  assert.match(report, /platform.runtimeRole/)
  assert.match(report, /agent.imageArchive/)
})
