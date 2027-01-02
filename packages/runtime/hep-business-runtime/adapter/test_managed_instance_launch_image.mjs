import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { platformEnvPath } from '../../../host/hep-context/contracts/environment.ts'
import { IMAGE_LABEL_KEY } from './source-contract.mts'

const locked = JSON.parse(readFileSync(new URL('./source.lock.json', import.meta.url), 'utf8'))
const tool = fileURLToPath(new URL('./managed-instance-launch-image.mts', import.meta.url))
const sdkTool = `import { readFileSync } from 'node:fs';
import { verifyManagedSdkImage } from ${JSON.stringify(new URL('./managed-sdk-target.mts', import.meta.url).href)};
const fixture = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify(verifyManagedSdkImage(${JSON.stringify(fileURLToPath(new URL('../../../..', import.meta.url)))},
  fixture.dataRoot, fixture.contract, undefined, AbortSignal.timeout(10000))));`
const id = 'sha256:' + 'a'.repeat(64), otherId = 'sha256:' + 'b'.repeat(64), fingerprint = 'sha256:' + 'c'.repeat(64)
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64', otherArch = arch === 'amd64' ? 'arm64' : 'amd64'
const image = { local_image_tag: 'fixture-runtime:moving', build_fingerprint: fingerprint, platform: `linux/${arch}` }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-launch-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin'), state = join(root, 'docker.json'), log = join(root, 'docker.jsonl')
  const dataRoot = join(root, 'data'), registry = join(dataRoot, '.hep/state/artifacts/runtime-images/registry.json'), authority = join(root, 'program')
  mkdirSync(bin)
  mkdirSync(join(dataRoot, '.hep/state/artifacts/runtime-images'), { recursive: true })
  mkdirSync(dirname(platformEnvPath(authority)), { recursive: true })
  writeFileSync(platformEnvPath(authority), 'HEP_INSTANCE_PG_ENABLED=false\n')
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-launch-image' }))
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2), state = JSON.parse(readFileSync(${JSON.stringify(state)}, 'utf8'))
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
if (args[0] === 'image' && ['tag','ls','rm'].includes(args[1])) process.exit(0)
else if (args[0] === 'image' && args[1] === 'inspect') {
  if (state.error) { console.error(state.error); process.exit(1) }
  console.log(state.invalid ?? JSON.stringify(args.includes('--format') ? state.metadata : [state.metadata]))
} else if (args[0] === 'run') {
  if (!args.includes('--network') || !args.includes('--pull') || !args.includes('--read-only')) process.exit(98)
  console.log(state.version ?? ${JSON.stringify(locked.cli_version)})
  process.exit(state.versionExit ?? 0)
} else if (args[0] === 'ps' && state.activeImage) console.log('1'.repeat(64))
else if (args[0] === 'inspect' && state.activeImage) console.log(state.activeImage)
else process.exit(99)
`, { mode: 0o755 })
  const metadata = { Id: id, Os: 'linux', Architecture: arch, Config: { Labels: { [IMAGE_LABEL_KEY]: fingerprint } } }
  let observation = { metadata }
  writeFileSync(state, JSON.stringify(observation))
  const call = (payload, descriptor, args = [tool]) => {
    const result = spawnSync(process.execPath, args, { input: JSON.stringify({ dataRoot, ...payload }), encoding: 'utf8',
      env: { PATH: bin + ':' + process.env.PATH, HOME: root, DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock'), HARNESS_PLATFORM_SERVICE_ROOT: authority },
      stdio: ['pipe', 'pipe', 'pipe', ...(descriptor === undefined ? [] : [descriptor])], timeout: 10_000 })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() ? JSON.parse(result.stdout) : undefined }
  }
  return { dataRoot, registry, call, sdk: () => call({ contract: { image } }, undefined, ['--input-type=module', '-e', sdkTool]),
    update(value) { observation = { ...observation, ...value }; writeFileSync(state, JSON.stringify(observation)) },
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] }
}

test('启动镜像按登记、来源夹具与显式不可变 ID 决定，忽略后来移动的 tag', t => {
  const f = fixture(t)
  writeFileSync(f.registry, JSON.stringify({ schemaVersion: 1, selected: { id, arch, fingerprint } }))
  const selection = f.call({ action: 'select' })
  assert.equal(selection.status, 0, selection.stderr)
  assert.deepEqual(selection.value, { local_image_tag: id, image_id: id, build_fingerprint: fingerprint, platform: `linux/${arch}`, workspace_default: true })
  const existing = f.call({ action: 'select', current: { image_id: otherId } })
  assert.deepEqual(existing.value, { local_image_tag: otherId, image_id: otherId, build_fingerprint: '' })
  assert.deepEqual(f.call({ action: 'select', contract: { mcp_fixture: true }, explicit: { local_image_tag: 'fixture-runtime:standalone' } }).value,
    { local_image_tag: 'fixture-runtime:standalone' })
  const explicit = f.call({ action: 'select', explicit: { image_id: otherId } })
  assert.equal(explicit.value.workspace_default, undefined)
  assert.equal(explicit.value.image_id, otherId)
  const verified = f.call({ action: 'verify', contract: { image }, override: { image_id: id } })
  assert.equal(verified.status, 0, verified.stderr)
  assert.deepEqual(f.calls()[0], ['image', 'inspect', id, '--format', '{{json .}}'])
  assert.equal(verified.value.image_tag, image.local_image_tag)
  assert.equal(verified.value.image_ref, id)
  assert.ok(f.calls()[1].includes('--version'))
  writeFileSync(f.registry, '{')
  const invalid = f.call({ action: 'select' })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /无法读取工作区 Runtime 镜像登记/)
})

test('启动检查区分默认镜像架构、MCP 角色、普通历史指纹和实际运行镜像', t => {
  const f = fixture(t), defaultImage = { image_id: id, workspace_default: true }
  f.update({ metadata: { Id: id, Os: 'linux', Architecture: otherArch, Config: { Labels: { 'io.hep.runtime-role': 'managed' } } } })
  const different = f.call({ action: 'verify', contract: { image }, override: defaultImage })
  assert.equal(different.status, 1)
  assert.match(different.stderr, /平台默认 Runtime 镜像架构不符/)
  assert.equal(f.calls().length, 1)
  const standalone = f.call({ action: 'verify', contract: { image, native_mcp: true } })
  assert.equal(standalone.status, 1)
  assert.match(standalone.stderr, /需要 standalone Runtime/)
  const portable = f.call({ action: 'verify', contract: { image } })
  assert.equal(portable.status, 0, portable.stderr)
  assert.equal(portable.value.platform, `linux/${otherArch}`)
  assert.match(portable.stderr, /平台记录不同/)
  assert.match(portable.stderr, /构建指纹不匹配/)
  f.update({ activeImage: otherId, metadata: { Id: id, Os: 'linux', Architecture: arch,
    Config: { Labels: { 'org.ai-agent-harness.dsh.image-build-fingerprint': fingerprint } } } })
  const records = f.calls().length
  const mismatched = f.call({ action: 'verify', contract: { image }, override: defaultImage })
  assert.equal(mismatched.status, 1)
  assert.match(mismatched.stderr, /构建指纹与工作区登记不符/)
  assert.deepEqual(f.calls().slice(records), [['image', 'inspect', id, '--format', '{{json .}}']])
  const executing = f.call({ action: 'verify', contract: { image }, override: { image_id: id },
    current: { name: 'current', asset_root: f.dataRoot, source_id: 'business:current-fixture', image_id: otherId } })
  assert.equal(executing.status, 0, executing.stderr)
  assert.match(executing.stderr, /镜像记录使用 org.ai-agent-harness/)
  assert.match(executing.stderr, /当前运行镜像为 sha256:/)
  assert.equal(f.calls().at(-3).at(-1), '--version')
  f.update({ metadata: { Id: id, Os: 'linux', Architecture: arch, Config: { Labels: { [IMAGE_LABEL_KEY]: fingerprint } } } })
  const approved = f.call({ action: 'verify', contract: { image }, override: defaultImage })
  assert.equal(approved.status, 0, approved.stderr)
  assert.equal(f.calls().at(-1).at(-1), 'standard')
  writeFileSync(f.registry, JSON.stringify({ schemaVersion: 1, selected: { id, arch, fingerprint: otherId } }))
  const beforeSdk = f.calls().length
  const incompatibleSdk = f.sdk()
  assert.equal(incompatibleSdk.status, 1)
  assert.match(incompatibleSdk.stderr, /构建指纹与工作区登记不符/)
  assert.deepEqual(f.calls().slice(beforeSdk).map(args => args.slice(0, 2)), [['image', 'inspect']])
  writeFileSync(f.registry, JSON.stringify({ schemaVersion: 1, selected: { id, arch, fingerprint } }))
  const approvedSdk = f.sdk()
  assert.equal(approvedSdk.status, 0, approvedSdk.stderr)
  assert.equal(approvedSdk.value.image_id, id)
  assert.equal(f.calls().at(-1).at(-1), 'standard')
})

test('镜像下线、Docker 失败、无效 ID 和不匹配的 DSH 版本均阻止启动', async t => {
  const cases = [
    [{ error: 'Error response from daemon: No such image: ' + id }, /docker image inspect 退出码 1.*No such image/],
    [{ error: 'permission denied connecting to Docker socket' }, /permission denied connecting to Docker socket/],
    [{ invalid: '{}' }, /不可变 Image ID/],
    [{ version: '0.2.1-rc.5' }, /实际 0.2.1-rc.5/],
    [{ version: '', versionExit: 1 }, /实际 无法确认/],
  ]
  for (const [state, expected] of cases) await t.test(expected.source, t => {
    const f = fixture(t)
    f.update(state)
    const result = f.call({ action: 'verify', contract: { image }, override: { image_id: id } })
    assert.equal(result.status, 1)
    assert.match(result.stderr, expected)
    assert.equal(result.stdout, '')
    assert.deepEqual(f.calls()[0], ['image', 'inspect', id, '--format', '{{json .}}'])
  })
})

test('普通启动引用维护只接收同一个已继承的宿主锁并复用工作区登记', async t => {
  const f = fixture(t)
  writeFileSync(f.registry, JSON.stringify({ schemaVersion: 1, environment: 'lab', selected: { id, arch, fingerprint }, previousByInstance: {} }))
  const request = { action: 'references', lockDescriptor: 3 }
  const foreign = openSync(f.registry, constants.O_RDONLY)
  t.after(() => closeSync(foreign))
  const rejected = f.call(request, foreign)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /继承的实例启动锁归属无法确认/)
  assert.deepEqual(f.calls(), [])
  const lock = openSync('/run/lock/harness-engineering-platform-dsh-dev-startup.lock',
    constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644)
  t.after(() => closeSync(lock))
  const deadline = performance.now() + 15_000
  while (!tryConfigLock(lock)) {
    if (performance.now() >= deadline) throw new Error('夹具等待共享实例启动锁超时')
    await delay(80)
  }
  const result = f.call(request, lock)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.value, { protected_image_ids: [id], warnings: [] })
  const calls = f.calls()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].slice(0, 3), ['image', 'tag', id])
  assert.match(calls[0][3], /^hep-runtime-reference:[a-f0-9]{20}-a{64}$/)
  assert.deepEqual(calls[1].slice(0, 2), ['image', 'ls'])
})
