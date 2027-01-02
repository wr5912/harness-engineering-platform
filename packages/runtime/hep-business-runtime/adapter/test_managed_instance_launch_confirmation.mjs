import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { confirmManagedInstanceLaunch } from './managed-instance-launch-confirmation.mts'
import { publicFixture } from './fixtures/managed-public-up.mjs'

const key = '1'.repeat(64)
const digest = char => 'sha256:' + char.repeat(64)
const legacyDigest = 'sha256:6a4a6c22928006a9cbcbc3cc1a7c38716e24a3bb03758c25d1956041aa061f38'
const currentDigest = 'sha256:f0e8fe92a14bcac4e16a0c21265a40f878556f3219c64d9042fbec6ae295b093'

function fixture() {
  return {
    options: { name: 'confirmation-fixture', port: 31890, mode: 'verification', replace: true,
      expected_asset_digest: digest('3'), expected_generation_digest: digest('4'), apply_source_mcp: true },
    contract: { source_id: 'business:fixture', source_ref: 'labels/中🚀\u007f',
      business_control: { source_digest: digest('5'), access_mode: 'anonymous', identity_mode: 'development', feedback_mode: false,
        provider_bindings: { riskAssessment: 'fixture-risk', authentication: null } },
      image: { image_id: digest('6'), build_fingerprint: 'fingerprint', platform: 'linux/amd64' },
      runtime_environment_values: { Z_LAST: 'a\n中🚀\u007f', A_FIRST: 'literal "back\\slash"' },
      runtime_environment_sources: { Z_LAST: 'deployment', A_FIRST: 'instance-override' },
      model_policy: { sha256: digest('7') } },
    current: { instance_id: 'a'.repeat(32), source_id: 'business:fixture', created_at: '2026-12-09T00:00:00Z',
      business_control: { runtime_generation: 'runtime-previous' },
      asset_load: { container_id: 'b'.repeat(64), started_at: '2026-12-09T00:00:01Z' } },
  }
}

test('启动确认按现行字段处理空白、Unicode、缺失字段与对象顺序', () => {
  const state = fixture()
  assert.equal(confirmManagedInstanceLaunch(state, ''), undefined)
  assert.equal(confirmManagedInstanceLaunch(state, key), currentDigest)
  state.contract.runtime_environment_values = { A_FIRST: 'literal "back\\slash"', Z_LAST: 'a\n中🚀\u007f' }
  state.options.expected_launch_digest = legacyDigest
  assert.throws(() => confirmManagedInstanceLaunch(state, key), /启动输入与预览不一致/)
  state.options.expected_launch_digest = currentDigest
  assert.equal(confirmManagedInstanceLaunch(state, key), currentDigest)
  assert.throws(() => confirmManagedInstanceLaunch(state, ''), /启动预览已失效/)
  assert.throws(() => confirmManagedInstanceLaunch(state, key + '\n'), /启动预览已失效/)
  state.options.expected_launch_digest += '\n'
  assert.throws(() => confirmManagedInstanceLaunch(state, key), /启动预览已失效/)
})

test('启动确认对来源、代次、镜像、环境和重载输入的变化统一拒绝', () => {
  for (const change of [
    state => { state.options.port++ },
    state => { state.options.apply_source_mcp = false },
    state => { state.contract.workspace_mode = 'read-only' },
    state => { state.contract.source_ref = 'different' },
    state => { state.contract.business_control.access_protocol = 'different' },
    state => { state.contract.business_control.provider_config_sha256 = digest('1') },
    state => { state.contract.business_control.expected_runtime_bundle = digest('2') },
    state => { state.contract.image.image_id = digest('8') },
    state => { state.contract.runtime_environment_values.A_FIRST = 'changed' },
    state => { state.contract.runtime_environment_sources.A_FIRST = 'deployment' },
    state => { state.current.business_control.runtime_generation = 'changed' },
    state => { state.current.asset_load.started_at = '2026-12-09T00:01:00Z' },
  ]) {
    const state = fixture()
    state.options.expected_launch_digest = confirmManagedInstanceLaunch(state, key)
    change(state)
    assert.throws(() => confirmManagedInstanceLaunch(state, key), /启动输入与预览不一致，请重新预览；本次未执行/)
  }
})

test('受控 stdin 只返回签名或固定失败文案', () => {
  const path = fileURLToPath(new URL('./managed-instance-launch-confirmation.mts', import.meta.url))
  const call = input => spawnSync(process.execPath, [path], { env: { HEP_INSTANCE_PREVIEW_KEY: key }, encoding: 'utf8', input })
  const ok = call(JSON.stringify(fixture()))
  assert.equal(ok.status, 0, ok.stderr)
  assert.deepEqual(JSON.parse(ok.stdout), { launch_digest: currentDigest })
  const changed = fixture()
  changed.options.expected_launch_digest = currentDigest
  changed.contract.runtime_environment_values.A_FIRST = 'fixture-sensitive-value'
  const error = call(JSON.stringify(changed))
  assert.equal(error.status, 1)
  assert.equal(error.stdout, '')
  assert.equal(error.stderr, '启动输入与预览不一致，请重新预览；本次未执行\n')
  const malformed = call('{"fixture-sensitive-value"')
  assert.equal(malformed.status, 1)
  assert.equal(malformed.stderr, '无法核对启动预览；本次未执行\n')
})

test('TypeScript up 与公开 CLI 产生等价的直连和受控只读预览', t => {
  const fx = publicFixture(t), { config } = fx.businessLaunch()
  const verify = flags => {
    const values = [fx.call, fx.callNative].map(run => {
      const result = run('--dry-run', ...flags)
      assert.equal(result.status, 0, result.stderr)
      const value = JSON.parse(result.stdout)
      if (value.business_control) {
        assert.match(value.business_control.runtime_generation, /^[a-f0-9]{32}$/)
        value.business_control.runtime_generation = '<new-runtime-generation>'
      }
      return value
    })
    assert.deepEqual(values[0], values[1])
    assert.equal(existsSync(fx.instance), false)
  }
  verify(['--workspace-mode', 'read-only'])
  verify(['--business-control', config, '--business-access-mode', 'anonymous', '--business-identity-mode', 'development',
    '--business-provider-bindings', '{}', '--workspace-mode', 'workspace-write'])
})

test('公开 up 只读预览业务来源和访问模式，保持登记和 HOME 原样', t => {
  const fx = publicFixture(t), business = fx.businessLaunch(), other = readFileSync(fx.existing)
  const home = join(dirname(fx.instance), 'dsh-home'), session = join(home, 'session.v4.jsonl')
  mkdirSync(home, { recursive: true })
  writeFileSync(session, 'fixture-session')
  const options = ['--business-control', business.config, '--business-identity-mode', 'development', '--dry-run']
  const approved = fx.call(...options, '--business-access-mode', 'anonymous', '--business-provider-bindings', '{}')
  assert.equal(approved.status, 0, approved.stderr)
  const plan = JSON.parse(approved.stdout)
  assert.match(plan.business_control.source_digest, /^sha256:[a-f0-9]{64}$/)
  assert.deepEqual(plan.business_control.provider_bindings, {})
  assert.equal(plan.lan_access, false)
  const refused = fx.call(...options, '--business-access-mode', 'authenticated')
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /只有无需认证的实例可以复用/)
  assert.equal(readFileSync(session, 'utf8'), 'fixture-session')
  assert.equal(existsSync(fx.instance), false)
  assert.equal(existsSync(join(business.data, '.hep/state/artifacts/managed-runtime')), false)
  assert.deepEqual(readFileSync(fx.existing), other)
  assert.ok(fx.dockerCalls().every(([command]) => ['image', 'ps', 'run', 'volume'].includes(command)))
})

test('公开 up 预览完成后更换环境，过期确认拒绝写入实例和维护无关镜像引用', t => {
  const fx = publicFixture(t), original = readFileSync(fx.existing)
  fx.setEnvironment('synthetic-secret-before')
  const preview = fx.call('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  const { launch_digest: expected } = JSON.parse(preview.stdout)
  assert.match(expected, /^sha256:[a-f0-9]{64}$/)
  assert.ok(!preview.stdout.includes('synthetic-secret-before'))
  fx.setEnvironment('synthetic-secret-after')
  const fresh = fx.call('--dry-run')
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.notEqual(JSON.parse(fresh.stdout).launch_digest, expected)
  const rejected = fx.call('--expected-launch-digest', expected)
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /启动输入与预览不一致，请重新预览；本次未执行/)
  assert.ok(!rejected.stderr.includes('synthetic-secret-after'))
  assert.equal(existsSync(fx.instance), false)
  assert.deepEqual(readFileSync(fx.existing), original)
  assert.ok(fx.dockerCalls().every(([command, verb, ...args]) => command === 'ps' || command === 'volume' && verb === 'ls'
    || command === 'image' && verb === 'inspect' || command === 'run' && args.includes('--version')))
})

test('公开 up 预览确认拒绝替换后的实际镜像，缺席的容器保持缺席', t => {
  const fx = publicFixture(t)
  fx.setEnvironment('synthetic-unchanged')
  const preview = fx.call('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  fx.setImage(digest('8'))
  const rejected = fx.call('--expected-launch-digest', JSON.parse(preview.stdout).launch_digest)
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /启动输入与预览不一致，请重新预览；本次未执行/)
  assert.match(rejected.stderr, /ID 记录不同/)
  assert.equal(existsSync(fx.instance), false)
  assert.ok(!fx.dockerCalls().some(args => args[0] === 'compose' || args[1] === 'tag' || args[1] === 'rm'))
})

test('公开 up 使用同份预览执行，经过实际 Compose 预检和 Node 装载并保持凭据隔离', t => {
  const fx = publicFixture(t, { apply: true })
  fx.setEnvironment('synthetic-isolated-runtime-secret')
  const preview = fx.call('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  const launched = fx.call('--expected-launch-digest', JSON.parse(preview.stdout).launch_digest, '--startup-progress')
  assert.equal(launched.status, 0, launched.stderr)
  const reply = JSON.parse(launched.stdout), registration = JSON.parse(readFileSync(fx.instance, 'utf8'))
  assert.equal(reply.dsh_running, true)
  assert.equal(reply.listener_verified, true)
  assert.equal(reply.asset_status.status, 'current')
  assert.deepEqual(reply.asset_status.loaded, registration.asset_load)
  assert.equal(reply.image_id, registration.image_id)
  assert.ok(!launched.stdout.includes('synthetic-isolated-runtime-secret'))
  assert.ok(!launched.stderr.includes('synthetic-isolated-runtime-secret'))
  assert.match(launched.stderr, /dsh-dev startup stage: compose-up/)
  assert.match(launched.stderr, /dsh-dev startup stage: asset-verification/)
  const compose = fx.dockerCalls().filter(([command]) => command === 'compose')
  assert.equal(compose.filter(args => args.includes('config')).length, 2)
  assert.equal(compose.filter(args => args.includes('up')).length, 1)
})

test('公开 up 拒绝没有本地登记的同名 Docker 容器，保留无关登记', t => {
  const fx = publicFixture(t, { occupied: true }), original = readFileSync(fx.existing)
  fx.setEnvironment('synthetic-isolated-runtime-secret')
  const preview = fx.call('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  const launched = fx.call('--expected-launch-digest', JSON.parse(preview.stdout).launch_digest)
  assert.equal(launched.status, 1, launched.stderr)
  assert.match(launched.stderr, /Docker 中已存在同名项目或容器/)
  assert.equal(launched.stdout, '')
  assert.equal(existsSync(fx.instance), false)
  assert.deepEqual(readFileSync(fx.existing), original)
  assert.ok(!fx.dockerCalls().some(args => args[0] === 'compose'))
})
