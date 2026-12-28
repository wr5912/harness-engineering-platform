import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once, EventEmitter } from 'node:events'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { expectedImage } from '../../deploy/image.mts'
import { inspectRuntimeImage, listRuntimeImages } from '../../deploy/runtime-image.mts'
import { parseBrowserInput, platformAuthCookie, createBrowserInspector } from '../src/assistant/browser.ts'
import { assistantActionContract } from '../src/assistant/tool-contracts.ts'

test('页面核验输入只允许登记目标和受限定位器', () => {
  const value = parseBrowserInput({
    target: { kind: 'platform', page: 'mcp' },
    actions: [{ action: 'click', locator: { kind: 'role', value: 'button', name: '发现工具', exact: true } }],
    screenshot: { scope: 'viewport' },
  })
  assert.equal(value.target.kind, 'platform')
  assert.throws(() => parseBrowserInput({
    target: { kind: 'platform', page: 'mcp' },
    actions: [{ action: 'click', locator: { kind: 'css', value: '.danger' } }],
  }))
  assert.throws(() => parseBrowserInput({
    target: { kind: 'url', url: 'http://127.0.0.1:18120' },
  }))
  const contract = assistantActionContract('browser', 'inspect')
  assert.equal(contract.input_schema.$defs.locator.properties.kind.enum.includes('test_id'), true)
})

test('平台页面登录使用现有账号，只返回有效的原生会话 Cookie，HTTP 失败保留状态码', async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-auth-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.local/credentials'), { recursive: true })
  const account = { username: 'test-owner', password: 'fixture-password' }
  await writeFile(join(root, '.local/credentials/admin.json'), JSON.stringify(account))
  let status = 303, cookies = ['harness_platform_session=; Max-Age=0', 'dsh-auth-fixture=fixture-session; HttpOnly; Max-Age=60']
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'http://platform.test/hep/login')
    assert.equal(options.headers.origin, 'http://platform.test')
    assert.equal(options.redirect, 'manual')
    assert.deepEqual(Object.fromEntries(options.body), account)
    return new Response('private response body', { status, headers: cookies.map(value => ['set-cookie', value]) })
  })
  const target = 'http://platform.test/hep/#/home', signal = new AbortController().signal
  assert.deepEqual(await platformAuthCookie(root, target, signal), { name: 'dsh-auth-fixture', value: 'fixture-session', url: 'http://platform.test' })
  cookies = ['harness_platform_session=; Max-Age=0']
  await assert.rejects(platformAuthCookie(root, target, signal), /未返回有效会话 Cookie/)
  status = 401
  await assert.rejects(platformAuthCookie(root, target, signal), error => /HTTP 401/.test(error.message) && !error.message.includes(account.password) && !error.message.includes('private response'))
})

const program = new URL('../../../', import.meta.url).pathname.replace(/\/$/, '')
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const selectedId = 'sha256:cba3d76d31dbeb0243f1e56d07293c94d7adc7d66269d03d10612b73add7039a'
const selectedTag = `hep_standard_image:ddac96760-${arch}-3c354f270ffa`
const selectedFingerprint = `sha256:${'3'.repeat(64)}`
const imageEnvironmentSecret = 'fixture-private-image-environment'

function runtimePlatform(root, calls = []) {
  return async (action, input, _signal, peer) => {
    calls.push({ action, input })
    assert.equal(peer.principal.kind, 'owner')
    if (action === 'instances/url') return { ok: true, value: { url: 'http://instance.test/agents/alpha/instances/browser-test/' } }
    try {
      if (action === 'instances/runtime-images/list') return { ok: true, value: listRuntimeImages(program, root, 'lab', input.arch) }
      if (action === 'instances/runtime-images/inspect') return { ok: true, value: inspectRuntimeImage(program, root, input.image, 'lab', input.arch) }
      throw new Error(`unexpected platform action: ${action}`)
    } catch (error) { return { ok: false, error: { message: error.message } } }
  }
}

async function browserFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'browser-image-selection-'))
  t.after(async () => {
    assert.equal(await readFile(join(root, '.local/runtime-images/registry.json'), 'utf8'), registryBefore)
    await rm(root, { recursive: true, force: true })
  })
  const previous = { DSH_IMAGE_TAG: process.env.DSH_IMAGE_TAG, HARNESS_PROGRAM_ROOT: process.env.HARNESS_PROGRAM_ROOT }
  delete process.env.DSH_IMAGE_TAG
  process.env.HARNESS_PROGRAM_ROOT = program
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  const expected = expectedImage(program, arch)
  const image = (id, tag, fingerprint, architecture = arch) => ({
    Id: id, Architecture: architecture, Os: 'linux', RepoTags: [tag],
    Config: { Env: [`PRIVATE_KEY=${imageEnvironmentSecret}`], Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } },
  })
  const images = options.images ?? [image(selectedId, selectedTag, selectedFingerprint)]
  const selected = options.selected === false ? null : { id: selectedId, tag: selectedTag, arch, fingerprint: selectedFingerprint }
  await mkdir(join(root, '.local/runtime-images/proofs'), { recursive: true })
  await writeFile(join(root, '.local/runtime-images/registry.json'), JSON.stringify({ schemaVersion: 1, environment: 'lab', selected, previousByInstance: {} }))
  if (options.proof !== false) await writeFile(join(root, `.local/runtime-images/proofs/${selectedId.slice(7)}.json`), JSON.stringify({
    id: selectedId, arch, fingerprint: selectedFingerprint, source: { kind: 'build-evidence', commit: '1'.repeat(40), tree: '2'.repeat(40) },
  }))
  const registryBefore = await readFile(join(root, '.local/runtime-images/registry.json'), 'utf8')
  const commands = [], platformCalls = []
  let driver = async args => {
    const mount = args.find(value => value.startsWith('type=bind,src=') && value.endsWith(',dst=/work/evidence'))
    const evidenceRoot = mount.slice('type=bind,src='.length, -',dst=/work/evidence'.length)
    await writeFile(join(evidenceRoot, 'screenshot.png'), Buffer.from('fixture-screenshot'))
    return { code: 0, stdout: JSON.stringify({ ok: true, stage: 'completed', screenshot_file: 'screenshot.png', evidence: { files: ['screenshot.png'] } }) + '\n' }
  }
  const docker = args => {
    if (args[0] === 'rm' && args[1] === '-f') return { code: 0, stdout: args[2] }
    if (args[0] === 'image' && args[1] === 'ls') return { code: 0, stdout: images.map(value => JSON.stringify({ ID: value.Id, Repository: value.RepoTags[0].split(':')[0], Tag: value.RepoTags[0].split(':')[1] })).join('\n') }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const value = images.find(value => value.Id === args[2] || value.RepoTags.includes(args[2]))
      return value ? { code: 0, stdout: JSON.stringify([value]) } : { code: 1, stderr: `Error response from daemon: No such image: ${args[2]}` }
    }
    throw new Error(`unexpected Docker command: ${args.join(' ')}`)
  }
  const originalSync = childProcess.spawnSync, originalSpawn = childProcess.spawn
  t.mock.method(childProcess, 'spawnSync', (command, args, settings) => {
    if (command !== 'docker') return originalSync(command, args, settings)
    commands.push(args)
    const result = docker(args)
    return { status: result.code, signal: null, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  })
  t.mock.method(childProcess, 'spawn', (command, args, settings) => {
    assert.equal(command, 'docker', '只隔离 Docker 外部边界，不替换浏览器主逻辑或来源校验')
    commands.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    let payload = ''
    child.stdin = settings.stdio[0] === 'pipe' ? new Writable({ write(chunk, _encoding, done) { payload += chunk.toString(); done() } }) : null
    child.kill = signal => {
      child.stdout.end(); child.stderr.end()
      child.emit('close', null, signal)
      return true
    }
    const onAbort = () => child.kill(settings.killSignal ?? 'SIGTERM')
    settings.signal?.addEventListener('abort', onAbort, { once: true })
    child.once('close', () => settings.signal?.removeEventListener('abort', onAbort))
    setImmediate(async () => {
      try {
        const result = args[0] === 'run' ? await driver(args, payload) : docker(args)
        if (result.error) child.emit('error', result.error)
        child.stdout.end(result.stdout ?? ''); child.stderr.end(result.stderr ?? '')
        child.emit('close', result.code ?? null, result.signal ?? null)
      } catch (error) { child.emit('error', error); child.emit('close', null, null) }
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => { childProcess.spawnSync = originalSync; childProcess.spawn = originalSpawn; syncBuiltinESMExports() })
  const inspect = createBrowserInspector(root, runtimePlatform(root, platformCalls))
  return { root, expected, image, images, commands, platformCalls, inspect, setDriver(value) { driver = value },
    run: input => inspect({ target: { kind: 'instance', name: 'browser-test' }, ...input }, new AbortController().signal) }
}

async function failureEvidence(result, code, stage) {
  assert.equal(result.ok, false)
  assert.equal(result.stage, stage)
  assert.equal(result.error.code, code)
  assert.ok(result.evidence.files.includes('host-result.json'))
  const saved = JSON.parse(await readFile(join(result.evidence.path, 'host-result.json'), 'utf8'))
  assert.deepEqual(saved, result)
  const process = JSON.parse(await readFile(join(result.evidence.path, 'process.json'), 'utf8'))
  assert.ok(!JSON.stringify(process).includes(imageEnvironmentSecret), '镜像 inspect 的 Env 不能进入证据')
  assert.ok(process.processes.every(value => !Object.hasOwn(value, 'stdout')), '不持久化完整 inspect stdout 或驱动输出')
  return process
}

test('页面核验总时限从已登记入口解析开始计时并保留超时阶段', async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-target-deadline-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  const inspect = createBrowserInspector(root, async (action, _, signal) => {
    calls.push(action)
    await delay(1300, undefined, { signal })
    return { ok: false, error: { message: '入口暂不可用' } }
  })
  const result = await inspect({ target: { kind: 'instance', name: 'browser-test' }, timeout_ms: 1000 }, new AbortController().signal)
  await failureEvidence(result, 'browser_deadline', 'target_resolution')
  assert.deepEqual(calls, ['instances/url'])
  assert.ok(result.timings_ms.target_resolution >= 900)
})

test('页面操作达到总时限后按本次容器名清理并保留结果未知，页面动作只发出一次', async t => {
  const f = await browserFixture(t)
  f.setDriver(() => delay(1600, { code: 1 }))
  const result = await f.run({ timeout_ms: 1000,
    actions: [{ action: 'click', locator: { kind: 'role', value: 'button', name: '保存' } }] })
  await failureEvidence(result, 'browser_deadline', 'browser_startup')
  assert.equal(result.action_outcome, 'unknown')
  assert.equal(result.cleanup_status, 'removed')
  const runs = f.commands.filter(args => args[0] === 'run')
  assert.equal(runs.length, 1)
  const name = runs[0][runs[0].indexOf('--name') + 1]
  assert.match(name, /^hep-browser-[a-f0-9-]+$/)
  assert.deepEqual(f.commands.filter(args => args[0] === 'rm'), [['rm', '-f', name]])
})

test('浏览器容器先触发截止时，回执定位到驱动最后报告的页面阶段', async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code: 124, stderr: 'hep-browser-stage: navigation\nhep-browser-stage: action\nhep-browser-deadline\n' }))
  const result = await f.run({ actions: [{ action: 'click', locator: { kind: 'role', value: 'button', name: '核对' } }] })
  await failureEvidence(result, 'browser_deadline', 'action')
  assert.equal(result.action_outcome, 'unknown')
  assert.equal(result.cleanup_status, 'removed')
  assert.ok(Number.isInteger(result.timings_ms.browser_driver))
})

test('平台登录沿用页面核验总时限并在超时后阻止启动容器', async t => {
  const f = await browserFixture(t)
  await mkdir(join(f.root, 'config'), { recursive: true })
  await mkdir(join(f.root, '.local/credentials'), { recursive: true })
  await writeFile(join(f.root, 'config/business-access.json'), JSON.stringify({ gateway: { managementUrl: 'http://platform.test/hep/' } }))
  await writeFile(join(f.root, '.local/credentials/admin.json'), JSON.stringify({ username: 'test-owner', password: 'fixture-password' }))
  t.mock.method(globalThis, 'fetch', (_url, options) => delay(1600, null, { signal: options.signal }))
  const result = await f.run({ target: { kind: 'platform', page: 'home' }, timeout_ms: 1000 })
  await failureEvidence(result, 'browser_deadline', 'authentication')
  assert.equal(f.commands.filter(args => args[0] === 'run').length, 0)
})

test('用户取消正在执行的页面检查时停止本次容器，不再执行页面动作', async t => {
  const f = await browserFixture(t)
  const controller = new AbortController()
  f.setDriver(() => {
    setImmediate(() => controller.abort(new Error('user-cancelled')))
    return delay(300, { code: 1 })
  })
  await assert.rejects(f.inspect({ target: { kind: 'instance', name: 'browser-test' } }, controller.signal), /user-cancelled/)
  assert.equal(f.commands.filter(args => args[0] === 'run').length, 1)
  assert.equal(f.commands.filter(args => args[0] === 'rm').length, 1)
})

test('默认未设置 DSH_IMAGE_TAG 时使用本机已验证 selected，expected 缺失也不拉取，截图返回保持原样', async t => {
  const f = await browserFixture(t)
  assert.equal(process.env.DSH_IMAGE_TAG, undefined)
  assert.ok(!f.images.some(image => image.RepoTags.includes(f.expected.tag)))
  const result = await f.run()
  assert.equal(result.ok, true)
  assert.equal(result.image.selection, 'selected')
  assert.equal(result.image.id, selectedId)
  assert.equal(result.image.reference, selectedId)
  assert.deepEqual(result._screenshot.bytes, Buffer.from('fixture-screenshot'))
  assert.equal(result.exit_code, 0)
  assert.equal(f.platformCalls.find(call => call.action.endsWith('/inspect')).input.image, selectedId)
  const run = f.commands.find(args => args[0] === 'run')
  assert.ok(run.includes('--pull=never'))
  assert.doesNotMatch(run.at(-1), /spawnSync\(|\['--version'\]/, '不增加实际浏览器启动之外的超短前置探测')
  assert.equal(run[run.indexOf('--input-type=module') - 1], selectedId)
  assert.ok(!run.includes(selectedTag) && !run.includes(f.expected.tag))
  assert.equal(f.commands.some(args => ['pull', 'build', 'tag', 'load'].includes(args[0])), false)
  const evidence = await readFile(join(result.evidence.path, 'process.json'), 'utf8')
  assert.ok(!evidence.includes(imageEnvironmentSecret))
})

test('没有 selected 时只使用本地存在且通过来源校验的 expected', async t => {
  const f = await browserFixture(t, { selected: false, images: [] })
  const expectedId = `sha256:${'e'.repeat(64)}`
  f.images.push(f.image(expectedId, f.expected.tag, f.expected.fingerprint))
  const result = await f.run()
  assert.equal(result.ok, true)
  assert.equal(result.image.selection, 'expected')
  assert.equal(result.image.id, expectedId)
})

test('默认未设置 DSH_IMAGE_TAG 且没有 selected、expected 本机缺失时返回缺失证据，不运行或拉取', async t => {
  const f = await browserFixture(t, { selected: false, images: [] })
  assert.equal(process.env.DSH_IMAGE_TAG, undefined)
  const result = await f.run()
  const evidence = await failureEvidence(result, 'browser_image_missing', 'image_missing')
  assert.equal(result.exit_code, 1)
  assert.match(result.error.message, /expected.*在本机不存在/)
  assert.equal(evidence.processes.at(-1).exit_code, 1)
  assert.ok(!f.commands.some(args => args[0] === 'run' || args[0] === 'pull'))
})

test('显式 env 优先且按实际 ID 校验，不存在时不回退到可用 selected', async t => {
  const f = await browserFixture(t)
  process.env.DSH_IMAGE_TAG = 'explicit-image:missing'
  const result = await f.run()
  await failureEvidence(result, 'browser_image_missing', 'image_missing')
  assert.equal(result.exit_code, 1)
  assert.match(result.error.message, /environment.*explicit-image:missing/)
  assert.ok(!f.platformCalls.some(call => call.action.endsWith('/list')))
  assert.ok(!f.commands.some(args => args[0] === 'run'))
})

test('显式 env 校验成功后仅使用 immutable image ID 启动', async t => {
  const f = await browserFixture(t)
  process.env.DSH_IMAGE_TAG = selectedTag
  const result = await f.run()
  assert.equal(result.ok, true)
  assert.equal(result.image.selection, 'environment')
  assert.equal(result.image.reference, selectedTag)
  assert.equal(result.image.id, selectedId)
  assert.ok(!f.platformCalls.some(call => call.action.endsWith('/list')))
  assert.equal(f.commands.find(args => args[0] === 'run').includes(selectedTag), false)
})

test('本机 selected 架构错误时明确拒绝，不回退或启动', async t => {
  const f = await browserFixture(t)
  f.images[0].Architecture = arch === 'amd64' ? 'arm64' : 'amd64'
  const result = await f.run()
  await failureEvidence(result, 'browser_image_architecture', 'image_architecture')
  assert.match(result.error.message, /Runtime 镜像架构不符/)
  assert.ok(!f.commands.some(args => args[0] === 'run'))
})

test('登记的 selected 本机已缺失时不改选 expected', async t => {
  const f = await browserFixture(t, { images: [] })
  f.images.push(f.image(`sha256:${'e'.repeat(64)}`, f.expected.tag, f.expected.fingerprint))
  const result = await f.run()
  await failureEvidence(result, 'browser_image_missing', 'image_missing')
  assert.match(result.error.message, /selected.*在本机不存在/)
  assert.ok(!f.commands.some(args => args[0] === 'run'))
})

test('selected 历史镜像缺少来源 proof 时明确返回来源验证失败，不启动', async t => {
  const f = await browserFixture(t, { proof: false })
  const result = await f.run()
  await failureEvidence(result, 'browser_image_verification', 'image_verification')
  assert.match(result.error.message, /来源未通过验证.*构建指纹不符/)
  assert.ok(!f.commands.some(args => args[0] === 'run'))
})

test('启动没有 stdout 时保留阶段、退出码、stderr 与证据位置', async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code: 125, stderr: 'fixture OCI runtime create failed' }))
  const result = await f.run()
  const evidence = await failureEvidence(result, 'browser_startup', 'browser_startup')
  assert.equal(result.exit_code, 125)
  assert.equal(evidence.processes.at(-1).exit_code, 125)
  assert.equal(evidence.processes.at(-1).stdout_bytes, 0)
  assert.equal(evidence.processes.at(-1).stderr, 'fixture OCI runtime create failed')
  assert.match(result.error.message, /请查看进程证据/)
})

test('浏览器依赖不可用与启动错误分开，错误回执保留退出码', async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code: 2, stdout: JSON.stringify({ ok: false, stage: 'browser_dependencies', error: { code: 'browser_dependencies', message: '浏览器依赖不可用：playwright missing' } }) + '\n' }))
  const result = await f.run()
  await failureEvidence(result, 'browser_dependencies', 'browser_dependencies')
  assert.equal(result.exit_code, 2)
  const run = f.commands.find(args => args[0] === 'run')
  assert.match(run.at(-1), /resolve\('playwright'\)/)
  assert.match(run.at(-1), /access\('\/usr\/bin\/chromium', constants.X_OK\)/)
})

test('生成的依赖引导遇到缺包时真实执行错误分支，不启动驱动或浏览器', async t => {
  const f = await browserFixture(t)
  await f.run()
  const bootstrap = f.commands.find(args => args[0] === 'run').at(-1)
    .replace("resolve('playwright')", `resolve(${JSON.stringify(join(f.root, 'absent-playwright.mjs'))})`)
  // 只让外部依赖解析失败；直接执行生成的错误处理，不模拟错误回执。
  const result = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', bootstrap], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  const failure = JSON.parse(result.stdout)
  assert.equal(failure.stage, 'browser_dependencies')
  assert.equal(failure.error.code, 'browser_dependencies')
  assert.match(failure.error.message, /absent-playwright/)
})

for (const code of [0, 125]) test(`驱动无任何输出且退出 ${code} 时仍提供失败证据`, async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code }))
  const result = await f.run()
  const evidence = await failureEvidence(result, 'browser_startup', 'browser_startup')
  assert.equal(result.exit_code, code)
  assert.equal(evidence.processes.at(-1).stderr, '')
  assert.equal(evidence.processes.at(-1).stdout_bytes, 0)
})

test('Docker 启动进程无法执行时保留启动错误与未知退出码', async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ error: new Error('spawn docker ENOENT') }))
  const result = await f.run()
  const evidence = await failureEvidence(result, 'browser_startup', 'browser_startup')
  assert.equal(result.exit_code, null)
  assert.equal(evidence.processes.at(-1).error, 'spawn docker ENOENT')
})

test('浏览器 action 失败保持原阶段与截图驱动证据，不降为启动错误', async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code: 1, stdout: JSON.stringify({ ok: false, stage: 'action', error: { code: 'browser_action', message: 'fixture timeout' }, evidence: { files: ['result.json', 'trace.zip'] } }) + '\n' }))
  const result = await f.run()
  await failureEvidence(result, 'browser_action', 'action')
  assert.ok(result.evidence.files.includes('result.json') && result.evidence.files.includes('trace.zip'))
  assert.equal(result.exit_code, 1)
})

test('驱动输出成功但进程失败时不能认定检查成功', async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code: 137, stdout: JSON.stringify({ ok: true, stage: 'completed' }) + '\n' }))
  const result = await f.run()
  await failureEvidence(result, 'browser_startup', 'browser_startup')
  assert.equal(result.exit_code, 137)
})

test('失败证据不保存 auth cookie、填写原值、镜像 Env 或请求 payload', async t => {
  const f = await browserFixture(t)
  await mkdir(join(f.root, 'config'), { recursive: true })
  await mkdir(join(f.root, '.local/credentials'), { recursive: true })
  await writeFile(join(f.root, 'config/business-access.json'), JSON.stringify({ gateway: { managementUrl: 'http://platform.test/hep/' } }))
  await writeFile(join(f.root, '.local/credentials/admin.json'), JSON.stringify({ username: 'test-owner', password: 'fixture-password' }))
  const cookie = 'private-browser-cookie', fill = 'private-browser-fill'
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 303, headers: { 'set-cookie': `dsh-auth-fixture=${cookie}; HttpOnly` } }))
  f.setDriver(async (_args, payload) => {
    assert.equal(JSON.parse(payload).auth_cookie.value, cookie)
    return { code: 125, stderr: `fixture error ${cookie} ${fill}` }
  })
  const result = await f.run({ target: { kind: 'platform', page: 'home' }, actions: [{ action: 'fill', locator: { kind: 'label', value: '输入' }, value: fill }] })
  await failureEvidence(result, 'browser_startup', 'browser_startup')
  for (const name of ['host-result.json', 'process.json']) {
    const evidence = await readFile(join(result.evidence.path, name), 'utf8')
    for (const secret of [cookie, fill, imageEnvironmentSecret, 'fixture-password', 'auth_cookie']) assert.ok(!evidence.includes(secret))
  }
})

for (const fill of ['a', 'private-"quoted"\nfill']) test(`填写值 ${JSON.stringify(fill)} 的脱敏不破坏阶段、证据路径或字段名`, async t => {
  const f = await browserFixture(t)
  f.setDriver(async () => ({ code: 1, stdout: JSON.stringify({ ok: false, stage: 'action', error: { code: 'browser_action', message: `fixture failure: ${fill}` } }) + '\n' }))
  const result = await f.run({ actions: [{ action: 'fill', locator: { kind: 'label', value: '输入' }, value: fill }] })
  const evidence = await failureEvidence(result, 'browser_action', 'action')
  assert.equal(result.image.id, selectedId)
  assert.ok(result.error.message.includes('<已隐藏>'))
  assert.ok(!result.error.message.includes(fill))
  assert.equal(evidence.processes.at(-1).stage, 'browser_startup')
})

test('iframe 输入与公开合同仅开放精确标题和显式有界索引', () => {
  const selection = { frame_title: ' 资产纳管 ', frame_index: 99 }
  const value = parseBrowserInput({ target: { kind: 'platform', page: 'conversations' }, actions: [
    { action: 'click', locator: { kind: 'role', value: 'button', name: '确认', ...selection } },
    { action: 'fill', locator: { kind: 'label', value: '资产名称', ...selection }, value: 'fixture' },
    { action: 'press', locator: { kind: 'placeholder', value: '请输入资产名称', ...selection }, key: 'Tab' },
    { action: 'wait_for', text: '回传完成', ...selection },
  ], screenshot: { scope: 'element', locator: { kind: 'test_id', value: 'asset-table', ...selection } } })
  assert.equal(value.actions[0].locator.frame_title, '资产纳管')
  assert.equal(value.actions[3].frame_index, 99)
  assert.equal(value.screenshot.locator.frame_index, 99)
  for (const fields of [{ frame_index: 0 }, { frame_title: '' }, { frame_title: ' ' }, { frame_title: 1 },
    ...[-1, 100, 1.5, '1', null].map(frame_index => ({ frame_title: '资产纳管', frame_index })),
    { frame_title: '资产纳管', frame_selector: 'iframe' }, { evaluate: 'document.body.click()' }]) {
    assert.throws(() => parseBrowserInput({ target: { kind: 'platform', page: 'home' }, actions: [{ action: 'click', locator: { kind: 'text', value: '确认', ...fields } }] }))
    assert.throws(() => parseBrowserInput({ target: { kind: 'platform', page: 'home' }, actions: [{ action: 'wait_for', text: '完成', ...fields }] }))
    assert.throws(() => parseBrowserInput({ target: { kind: 'platform', page: 'home' }, screenshot: { scope: 'element', locator: { kind: 'text', value: '确认', ...fields } } }))
  }
  const contract = assistantActionContract('browser', 'inspect')
  const locator = contract.input_schema.$defs.locator
  const wait = contract.input_schema.properties.actions.items.oneOf.find(value => value.properties.action.const === 'wait_for')
  for (const schema of [locator, wait]) {
    assert.deepEqual(schema.dependentRequired, { frame_index: ['frame_title'] })
    assert.equal(schema.properties.frame_title.maxLength, 240)
    assert.equal(schema.properties.frame_index.minimum, 0)
    assert.equal(schema.properties.frame_index.maximum, 99)
  }
  assert.match(contract.instructions, /必须显式提供/)
})

// 执行实际 driver，只替换 Playwright 外部边界；本夹具不会加载或启动真实浏览器。
const browserDriverHarness = String.raw`
  import { registerHooks } from 'node:module';
  import { writeFile } from 'node:fs/promises';
  import { pathToFileURL } from 'node:url';
  const [driver, trace, raw] = process.argv.slice(1), scenario = JSON.parse(raw), calls = [];
  let url = 'about:blank', counted = false;
  const record = (op, fields = {}) => calls.push({ op, ...fields });
  function element(scope, kind, value, options) {
    const detail = { scope, kind, value, options };
    return {
      click: async () => record('click', detail),
      fill: async text => record('fill', { ...detail, text }),
      press: async key => record('press', { ...detail, key }),
      waitFor: async () => record('wait_for', detail),
      screenshot: async options => { record('screenshot', detail); await writeFile(options.path, 'fixture-screenshot'); },
      ariaSnapshot: async () => '- main: fixture page',
      innerText: async () => 'fixture page',
    };
  }
  function scope(id) {
    return {
      getByRole: (value, options) => element(id, 'role', value, options),
      getByLabel: (value, options) => element(id, 'label', value, options),
      getByText: (value, options) => element(id, 'text', value, options),
      getByPlaceholder: (value, options) => element(id, 'placeholder', value, options),
      getByTestId: value => element(id, 'test_id', value),
    };
  }
  const page = { ...scope('page'),
    goto: async target => { url = target; }, url: () => url,
    screenshot: async options => { record('screenshot', { scope: 'page' }); await writeFile(options.path, 'fixture-screenshot'); },
    getByTitle: (title, options) => { record('frame_title', { title, options }); return { title, options }; },
    locator: selector => {
      if (selector !== 'iframe') return element('page', 'fixed', selector);
      return { and: title => {
        const matches = (scenario.frames ?? []).filter(frame => (frame.tag ?? 'iframe') === 'iframe' && frame.title === title.title);
        function frames(index) {
          return {
            count: async () => { if (!counted && scenario.initialCount !== undefined) { counted = true; return scenario.initialCount; } return matches.length; },
            nth: value => { record('nth', { index: value }); return frames(value); },
            waitFor: async () => { if (index === undefined ? matches.length !== 1 : !matches[index]) throw new Error('fixture frame missing or ambiguous'); },
            contentFrame: () => {
              if (index === undefined && matches.length !== 1 || index !== undefined && !matches[index]) throw new Error('fixture strict frame violation');
              return scope(matches[index ?? 0].id);
            },
          };
        }
        return frames();
      } };
    },
  };
  globalThis.__browserDriverFixture = { launch: async () => {
    record('launch');
    return { newContext: async () => ({ newPage: async () => page, addCookies: async () => {},
      tracing: { start: async () => {}, stop: async options => writeFile(options.path, 'fixture-trace') }, close: async () => {} }), close: async () => {} };
  } };
  registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === 'playwright') return { url: 'data:text/javascript,export const chromium = globalThis.__browserDriverFixture', shortCircuit: true };
    return nextResolve(specifier, context);
  } });
  try { await import(pathToFileURL(driver).href); }
  finally { await writeFile(trace, JSON.stringify(calls)); }
`

async function driverFixture(t, input, scenario = {}) {
  const root = await mkdtemp(join(tmpdir(), 'browser-frame-driver-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const trace = join(root, 'fixture-calls.json')
  const payload = { target_url: 'http://fixture.test/instance/', evidence_root: root, actions: [], screenshot: { scope: 'viewport' }, timeout_ms: 1000, ...input }
  const child = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', browserDriverHarness,
    join(program, 'runtime/adapters/dsh-container/dsh-browser-inspect.mjs'), trace, JSON.stringify(scenario)], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 10000 })
  assert.equal(child.error, undefined, child.stderr)
  assert.ok([0, 1, 2].includes(child.status), child.stderr)
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1))
  return { root, result, code: child.status, calls: JSON.parse(await readFile(trace, 'utf8')) }
}

const assetFrame = { frame_title: '资产纳管' }
const duplicateFrames = [{ id: 'history', title: '资产纳管' }, { id: 'current', title: '资产纳管' }]

test('真实 driver 对唯一精确标题 iframe 执行填写、按键、点击、等待和元素截图', async t => {
  const f = await driverFixture(t, { actions: [
    { action: 'fill', locator: { kind: 'label', value: '资产名称', ...assetFrame }, value: 'fixture-private-input' },
    { action: 'press', locator: { kind: 'placeholder', value: '请输入资产名称', ...assetFrame }, key: 'Tab' },
    { action: 'click', locator: { kind: 'role', value: 'button', name: '确认', exact: true, ...assetFrame } },
    { action: 'wait_for', text: '回传完成', ...assetFrame },
  ], screenshot: { scope: 'element', locator: { kind: 'test_id', value: 'asset-table', ...assetFrame } } }, {
    frames: [{ id: 'current', title: '资产纳管' }, { id: 'partial', title: '资产纳管（历史）' }, { id: 'not-a-frame', title: '资产纳管', tag: 'div' }],
  })
  assert.equal(f.code, 0)
  assert.equal(f.result.ok, true)
  const interactions = f.calls.filter(call => ['fill', 'press', 'click', 'wait_for', 'screenshot'].includes(call.op))
  assert.deepEqual(interactions.map(call => call.op), ['fill', 'press', 'click', 'wait_for', 'screenshot'])
  assert.ok(interactions.every(call => call.scope === 'current'))
  assert.ok(f.calls.filter(call => call.op === 'frame_title').every(call => call.options.exact === true))
  assert.ok(!f.calls.some(call => call.op === 'nth'))
  const actions = JSON.parse(await readFile(join(f.root, 'actions.json'), 'utf8'))
  assert.equal(actions[0].value, '<已填入>')
  assert.equal(actions[0].locator.frame_title, '资产纳管')
  assert.equal(await readFile(join(f.root, 'screenshot.png'), 'utf8'), 'fixture-screenshot')
})

test('真实 driver 多个同 title iframe 未指定索引时明确失败，不能隐式选择首尾', async t => {
  const f = await driverFixture(t, { actions: [{ action: 'click', locator: { kind: 'text', value: '确认', ...assetFrame } }] }, { frames: duplicateFrames })
  assert.equal(f.code, 1)
  assert.equal(f.result.stage, 'action')
  assert.equal(f.result.error.code, 'browser_action')
  assert.match(f.result.error.message, /匹配多个对象.*frame_index/)
  assert.ok(!f.calls.some(call => ['click', 'nth'].includes(call.op)))
  assert.ok(f.result.evidence.files.includes('result.json'))
})

test('真实 driver 显式 frame_index 在同标题 iframe 中精确选择，等待与截图使用同一选择', async t => {
  const selected = { ...assetFrame, frame_index: 1 }
  const f = await driverFixture(t, { actions: [
    { action: 'fill', locator: { kind: 'label', value: '资产名称', ...selected }, value: 'fixture-edit' },
    { action: 'wait_for', text: '回传完成', ...selected },
  ], screenshot: { scope: 'element', locator: { kind: 'role', value: 'table', ...selected } } }, { frames: duplicateFrames })
  assert.equal(f.result.ok, true)
  assert.ok(f.calls.filter(call => ['fill', 'wait_for', 'screenshot'].includes(call.op)).every(call => call.scope === 'current'))
  assert.deepEqual(f.calls.filter(call => call.op === 'nth').map(call => call.index), [1, 1, 1])
})

test('真实 driver 元素截图同样拒绝未消歧 iframe，保留 screenshot 失败阶段', async t => {
  const f = await driverFixture(t, { screenshot: { scope: 'element', locator: { kind: 'role', value: 'table', ...assetFrame } } }, { frames: duplicateFrames })
  assert.equal(f.result.ok, false)
  assert.equal(f.result.stage, 'screenshot')
  assert.match(f.result.error.message, /frame_index/)
  assert.ok(!f.calls.some(call => call.op === 'screenshot'))
})

test('真实 driver 对超出实际匹配数量的显式 frame_index 明确失败', async t => {
  const f = await driverFixture(t, { actions: [{ action: 'click', locator: { kind: 'text', value: '确认', ...assetFrame, frame_index: 2 } }] }, { frames: duplicateFrames })
  assert.equal(f.result.ok, false)
  assert.match(f.result.error.message, /仅匹配 2 个对象.*frame_index 2 超出范围/)
  assert.ok(!f.calls.some(call => call.op === 'click'))
})

test('真实 driver 不插值含引号的 iframe title，并保留无 frame 字段的主页面操作', async t => {
  const title = '资产"纳管][title="other'
  const f = await driverFixture(t, { actions: [
    { action: 'click', locator: { kind: 'text', value: '主页面确认' } },
    { action: 'fill', locator: { kind: 'label', value: '资产名称', frame_title: title }, value: 'fixture-edit' },
  ] }, { frames: [{ id: 'literal-title', title }] })
  assert.equal(f.result.ok, true)
  assert.deepEqual(f.calls.filter(call => ['click', 'fill'].includes(call.op)).map(call => call.scope), ['page', 'literal-title'])
  assert.equal(f.calls.find(call => call.op === 'frame_title').title, title)
})

test('真实 driver 等待期间 iframe 从唯一变重名时仍拒绝歧义，不执行控件', async t => {
  const f = await driverFixture(t, { actions: [{ action: 'click', locator: { kind: 'text', value: '确认', ...assetFrame } }] }, { frames: duplicateFrames, initialCount: 1 })
  assert.equal(f.result.ok, false)
  assert.match(f.result.error.message, /frame_index/)
  assert.ok(!f.calls.some(call => call.op === 'click'))
})

for (const fields of [{ frame_index: 0 }, { frame_title: '' }, { frame_title: '资产纳管', frame_index: -1 },
  { frame_title: '资产纳管', frame_index: 100 }, { frame_title: '资产纳管', frame_index: 0.5 }, { frame_title: '资产纳管', frame_index: '1' }]) {
  test(`真实 driver 在启动浏览器前拒绝无效 iframe 合同 ${JSON.stringify(fields)}`, async t => {
    const f = await driverFixture(t, { actions: [{ action: 'wait_for', text: '回传完成', ...fields }] })
    assert.equal(f.code, 2)
    assert.equal(f.result.stage, 'input')
    assert.ok(!f.calls.some(call => call.op === 'launch'))
  })
}

test('真实容器浏览器保留登录、页面操作、截图及失败证据，追踪不保存 Cookie', { skip: !process.env.HEP_BROWSER_TEST_IMAGE }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-driver-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cookie = 'fixture-cookie-browser-not-for-evidence'
  const server = createServer(async (req, res) => {
    if (req.url === '/hep/login' && req.method === 'POST') {
      let body = ''; for await (const chunk of req) body += chunk
      const form = new URLSearchParams(body)
      if (form.get('password') !== 'fixture-password') { res.writeHead(401); res.end(); return }
      res.writeHead(303, { 'set-cookie': `dsh-auth-fixture=${cookie}; Path=/; HttpOnly; SameSite=Strict`, location: '/hep/' }); res.end(); return
    }
    if (!req.headers.cookie?.includes(`dsh-auth-fixture=${cookie}`)) { res.writeHead(401); res.end('登录态缺失'); return }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<main class="harness-platform"><h1>浏览器验收</h1><input aria-label="测试输入"><button onclick="document.querySelector(\'p\').textContent=\'操作完成\'">核对</button><p>待执行</p><h2 style="width:50px;height:50px;margin:0">中</h2><h2 style="width:50px;height:50px;margin:0">文</h2></main>')
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await mkdir(join(root, 'config'), { recursive: true })
  await mkdir(join(root, '.local/credentials'), { recursive: true })
  await writeFile(join(root, 'config/business-access.json'), JSON.stringify({ gateway: { managementUrl: `http://127.0.0.1:${server.address().port}/hep/` } }))
  await writeFile(join(root, '.local/credentials/admin.json'), JSON.stringify({ username: 'test-owner', password: 'fixture-password' }))
  const previous = { DSH_IMAGE_TAG: process.env.DSH_IMAGE_TAG, HARNESS_PROGRAM_ROOT: process.env.HARNESS_PROGRAM_ROOT }
  process.env.DSH_IMAGE_TAG = process.env.HEP_BROWSER_TEST_IMAGE
  process.env.HARNESS_PROGRAM_ROOT = new URL('../../../', import.meta.url).pathname.replace(/\/$/, '')
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  if (process.env.HEP_BROWSER_TEST_IMAGE_PROOF) {
    const source = process.env.HEP_BROWSER_TEST_IMAGE_PROOF
    const proof = JSON.parse(await readFile(source, 'utf8'))
    assert.match(proof.id, /^sha256:[a-f0-9]{64}$/)
    const directory = join(root, '.local/runtime-images/proofs')
    await mkdir(directory, { recursive: true })
    await copyFile(source, join(directory, `${proof.id.slice(7)}.json`))
  }
  const inspect = createBrowserInspector(root, runtimePlatform(root))
  const target = { kind: 'platform', page: 'home' }, signal = new AbortController().signal
  const result = await inspect({ target, actions: [
    { action: 'fill', locator: { kind: 'label', value: '测试输入' }, value: 'fixture-input-value' },
    { action: 'press', locator: { kind: 'label', value: '测试输入' }, key: 'Tab' },
    { action: 'click', locator: { kind: 'role', value: 'button', name: '核对' } },
    { action: 'wait_for', text: '操作完成' },
  ], screenshot: { scope: 'full_page' } }, signal)
  assert.equal(result.ok, true, result.error?.message)
  assert.ok(result._screenshot.bytes.length > 100)
  assert.match(await readFile(join(result.evidence.path, 'snapshot.txt'), 'utf8'), /操作完成/)
  const actions = await readFile(join(result.evidence.path, 'actions.json'), 'utf8')
  assert.ok(!actions.includes('fixture-input-value'))
  const trace = unzipSync(await readFile(join(result.evidence.path, 'trace.zip')))
  const metadata = Object.entries(trace).filter(([name]) => /\.(?:trace|network)$/.test(name)).map(([, bytes]) => strFromU8(bytes)).join('\n')
  assert.ok(!metadata.includes(cookie))
  const element = await inspect({ target, screenshot: { scope: 'element', locator: { kind: 'role', value: 'heading', name: '浏览器验收' } } }, signal)
  assert.equal(element.ok, true)
  const glyphs = []
  for (const name of ['中', '文']) {
    const glyph = await inspect({ target, screenshot: { scope: 'element', locator: { kind: 'role', value: 'heading', name, exact: true } } }, signal)
    assert.equal(glyph.ok, true)
    glyphs.push(glyph._screenshot.bytes)
  }
  assert.notDeepEqual(glyphs[0], glyphs[1], '中文应渲染不同字形，不能全部显示为缺字方框')
  const failure = await inspect({ target, actions: [{ action: 'wait_for', text: '不存在的测试文本' }], timeout_ms: 8000 }, signal)
  await failureEvidence(failure, 'browser_deadline', 'action')
  assert.ok(['removed', 'already_removed'].includes(failure.cleanup_status))
  const name = `hep-browser-${failure.evidence.path.split('/').at(-1)}`
  const remaining = childProcess.spawnSync('docker', ['ps', '-aq', '--filter', `name=^/${name}$`], { encoding: 'utf8' })
  assert.equal(remaining.status, 0, remaining.stderr)
  assert.equal(remaining.stdout.trim(), '', '本次超时容器已停止并清理')
  t.diagnostic(`真实浏览器成功调用分段（毫秒）${JSON.stringify(result.timings_ms)}；8 秒超时分段 ${JSON.stringify(failure.timings_ms)}；清理 ${failure.cleanup_status}`)
})
