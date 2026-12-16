import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION } from '@harness-engineering-platform/hep-business-control/contract'

const run = promisify(execFile)
const program = fileURLToPath(new URL('../../../../', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-url-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state/fixture')
  const trace = join(root, 'docker.jsonl')
  const log = join(root, 'fixture-url-log')
  const foreign = join(root, 'fixture-foreign')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-fixture"}')
  const save = values => writeFileSync(join(state, 'instance.json'), JSON.stringify({
    name: 'fixture', source_id: 'business:neutral', asset_root: root, workspace_id: 'workspace-fixture', ...values,
  }))
  const id = 'a'.repeat(12)
  const since = '2020-02-01T00:00:00.000000000Z'
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2)
const captured = args[0] === 'logs' ? fs.readFileSync(${JSON.stringify(log)}, 'utf8') : ''
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n')
const own = ${JSON.stringify(state)}
const selected = fs.existsSync(${JSON.stringify(foreign)}) ? own + '-another' : own
if (args[0] === 'ps' && args.includes('-a')) console.log(JSON.stringify({ ConfigFiles: selected + '/compose.yaml', WorkingDir: selected }))
else if (args[0] === 'ps') {
  if (args.at(-1).includes('ConfigFiles')) console.log(JSON.stringify({ ID: ${JSON.stringify(id)}, ConfigFiles: selected + '/compose.yaml', WorkingDir: selected }))
  else console.log(${JSON.stringify(id)})
} else if (args[0] === 'inspect') console.log(${JSON.stringify(since)})
else if (args[0] === 'logs') process.stdout.write(captured)
else process.exit(82)
`, { mode: 0o700 })
  const environment = {
    ...process.env, PATH: root + ':' + process.env.PATH, HOME: root, HEP_NODE: process.execPath,
    HARNESS_PLATFORM_SERVICE_ROOT: '', HEP_DATA_ROOT: '', HARNESS_ASSET_ROOT: root,
    HARNESS_INSTANCE_STATE_ROOT: join(root, 'state'), HEP_TEST_INSTANCE_REGISTRY: 'file',
    HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python'),
  }
  const command = (args, entry = 'packages/tooling/hep-deploy/platform-support/hep') => run(join(program, entry), ['instance', ...args], {
    env: environment, cwd: root, encoding: 'utf8', timeout: 15_000,
  })
  const direct = args => run(process.execPath, [join(program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-url.mts'), ...args], {
    env: { ...environment, HEP_ROOT: root, HARNESS_PROGRAM_ROOT: root }, cwd: root, encoding: 'utf8', timeout: 15_000,
  })
  const calls = () => readFileSync(trace, 'utf8').trim().split('\n').map(value => JSON.parse(value))
  return { root, trace, log, foreign, since, id, environment, save, command, direct, calls }
}

async function listener(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return server.address().port
}

test('托管 SDK 地址提示只读登记且未安装 Python 也可用', async t => {
  const fx = fixture(t)
  fx.save({ profile: 'sdk', port: null })
  const result = await fx.command(['--repo=~/', 'url', 'fixture'])
  assert.deepEqual(JSON.parse(result.stdout), { name: 'fixture', profile: 'sdk', url: null,
    note: '此实例通过官方 TypeScript SDK 的本地 stdio 调用，请查看 SDK 接入文档。' })
  assert.equal(existsSync(fx.trace), false)
})

test('无认证和密码模式返回干净的登记 URL，保持路径且不读取 Docker 日志', async t => {
  const fx = fixture(t)
  const requests = []
  const port = await listener(t, (req, res) => {
    requests.push(req.url)
    if (req.url === '/login-test/') res.writeHead(302, { location: '/login-test/auth/login' })
    else if (req.url === '/login-test/auth/login') res.write('<form action="/login-test/auth/login"><input name="username"></form>')
    else if (req.url === '/public-test/' || req.url === '/') res.write('<script>window.__DSH_BOOT__ = {}</script>')
    else res.statusCode = 404
    res.end()
  })
  fx.save({ profile: 'web', unsafe_no_auth: true, port, web_base_path: '/public-test/' })
  assert.equal((await fx.command(['url', 'fixture'])).stdout, `http://127.0.0.1:${port}/public-test/\n`)
  fx.save({ profile: 'web-lan', port, web_base_path: '/login-test/' })
  assert.equal((await fx.command(['url', 'fixture'], 'apps/cli/hep')).stdout, `http://127.0.0.1:${port}/login-test/\n`)
  fx.save({ profile: 'web', unsafe_no_auth: true, port })
  assert.equal((await fx.command(['url', 'fixture'])).stdout, `http://127.0.0.1:${port}/\n`)
  assert.deepEqual(requests, ['/public-test/', '/login-test/', '/login-test/auth/login', '/'])
  assert.equal(fx.calls().some(row => row[0] === 'logs'), false)
})

test('Token 模式拒绝无授权管道，只核对当前进程日志、同源 Cookie 和原生页面', async t => {
  const fx = fixture(t)
  const requests = []
  const port = await listener(t, (req, res) => {
    requests.push({ url: req.url, cookie: req.headers.cookie })
    if (req.url === '/sample/?token=neutral-fixture') res.writeHead(303, { location: '/not-requested',
      'set-cookie': 'fixture-session=local; Path=/sample/; HttpOnly' })
    else if (req.url === '/sample/' && req.headers.cookie === 'fixture-session=local') res.write('<script>window.__DSH_BOOT__ = {}</script>')
    else res.statusCode = 403
    res.end()
  })
  const url = `http://127.0.0.1:${port}/sample/?token=neutral-fixture`
  fx.save({ profile: 'web', port, web_base_path: '/sample/', lan_access: true })
  writeFileSync(fx.log, `dsh web: http://127.0.0.1:${port}/old/?token=wrong-path\ndsh web: ${url}\ndsh web: ${url}\n`)
  await assert.rejects(fx.command(['url', 'fixture']), failed => {
    assert.equal(failed.code, 1)
    assert.equal(failed.stdout, '')
    assert.match(failed.stderr, /标准输出不是交互终端/)
    assert.doesNotMatch(failed.stderr, /neutral-fixture/)
    return true
  })
  assert.equal(fx.calls().some(row => row[0] === 'logs'), false)
  const allowed = await fx.command(['url', '--non-interactive', 'fixture'])
  assert.equal(allowed.stdout, url + '\n')
  assert.match(allowed.stderr, /标准输出含本次进程认证 URL/)
  assert.doesNotMatch(allowed.stderr, /neutral-fixture/)
  assert.deepEqual(requests, [{ url: '/sample/?token=neutral-fixture', cookie: undefined }, { url: '/sample/', cookie: 'fixture-session=local' }])
  assert.deepEqual(fx.calls().find(row => row[0] === 'logs'), ['logs', '--since', fx.since, fx.id])
  writeFileSync(fx.foreign, '')
  await assert.rejects(fx.command(['url', 'fixture', '--non-interactive']), failed => {
    assert.equal(failed.code, 1)
    assert.match(failed.stderr, /同名 Docker 项目.*不属于当前实例登记/)
    assert.doesNotMatch(failed.stderr, /neutral-fixture/)
    return true
  })
  assert.equal(requests.length, 2)
})

test('回环探针拒绝跨来源重定向、缺 Cookie 和站点外 Cookie', async t => {
  const { probeManagedPasswordEntry, probeManagedPublicEntry, probeManagedTokenEntry, uniqueManagedTokenUrl } = await import('./managed-instance-web-entry.mts')
  let external = 0
  const portOther = await listener(t, (_req, res) => { external++; res.end() })
  let condition = 'missing'
  const port = await listener(t, (req, res) => {
    if (req.url === '/password/') res.writeHead(302, { location: `http://127.0.0.1:${portOther}/password/auth/login` })
    else if (req.url === '/public/') res.writeHead(302, { location: '/another' })
    else if (req.url === '/token/?token=neutral') {
      const variants = {
        missing: {}, domain: { 'set-cookie': 'fixture=neutral; Domain=wrong.test; Path=/' },
        path: { 'set-cookie': 'fixture=neutral; Path=/another' }, expired: { 'set-cookie': 'fixture=neutral; Max-Age=0; Path=/' },
        valid: { 'set-cookie': 'fixture=neutral; Path=/token/' },
      }
      res.writeHead(303, { location: `http://127.0.0.1:${portOther}/elsewhere`, ...variants[condition] })
    } else if (req.url === '/token/') res.write('不是原生容器入口')
    else res.statusCode = 404
    res.end()
  })
  const local = path => new URL(path, `http://127.0.0.1:${port}`)
  const signal = new AbortController().signal
  assert.equal((await probeManagedPasswordEntry(local('/password/'), signal)).ok, false)
  assert.equal((await probeManagedPublicEntry(local('/public/'), signal)).ok, false)
  for (condition of ['missing', 'domain', 'path', 'expired']) {
    const failed = await probeManagedTokenEntry(local('/token/'), local('/token/?token=neutral'), signal)
    assert.equal(failed.ok, false)
    assert.match(failed.reason, /Cookie/)
  }
  condition = 'valid'
  assert.match((await probeManagedTokenEntry(local('/token/'), local('/token/?token=neutral'), signal)).reason, /__DSH_BOOT__/)
  assert.equal(external, 0)
  const raw = local('/token/?token=neutral').href
  const raw2 = local('/token/?token=second').href
  const wrong = `http://127.0.0.1:${portOther}/token/?token=unrelated`
  assert.equal(uniqueManagedTokenUrl(`dsh web: ${wrong}\ndsh web: ${raw} (LAN: ignored)\ndsh web: ${raw}\n`, local('/token/')), raw)
  assert.equal(uniqueManagedTokenUrl(`dsh web: ${raw}\ndsh web: ${raw2}\n`, local('/token/')), undefined)
})

test('业务 URL 通过正式网关探针核对匿名、认证和未登记入口，零所有者日志读取', async t => {
  const fx = fixture(t)
  const path = '/agents/neutral/instances/fixture/'
  const seen = []
  let gatewayStatus = 200
  const gateway = await listener(t, (req, res) => {
    seen.push(['gateway', req.url])
    res.writeHead(gatewayStatus, { 'content-type': 'text/html', [BUSINESS_TRANSPORT_HEADER]: BUSINESS_TRANSPORT_VERSION })
    res.end('neutral fixture')
  })
  const runtime = await listener(t, (req, res) => {
    seen.push(['runtime', req.url])
    res.writeHead(200, { 'content-type': 'text/html', [BUSINESS_TRANSPORT_HEADER]: BUSINESS_TRANSPORT_VERSION })
    res.end('neutral runtime fixture')
  })
  const origin = `http://127.0.0.1:${gateway}`
  const config = join(fx.root, 'config')
  mkdirSync(config, { recursive: true })
  const settings = accessMode => {
    const instances = accessMode ? [{ agentId: 'neutral', instanceId: 'fixture', accessMode }] : []
    writeFileSync(join(config, 'business-access.json'), JSON.stringify({ enabled: true, gateway: { publicOrigin: origin, instances } }))
    fx.save({ profile: 'web', agent_id: 'neutral', port: runtime, web_base_path: path,
      business_control: { origin: `http://127.0.0.1:${runtime}`, runtime_generation: 'fixture-generation', source_digest: 'sha256:' + '1'.repeat(64) } })
  }
  settings('anonymous')
  assert.equal((await fx.direct(['url', 'fixture'])).stdout, origin + path + '\n')
  gatewayStatus = 401
  settings('authenticated')
  assert.equal((await fx.direct(['url', 'fixture'])).stdout, origin + path + '\n')
  assert.deepEqual(seen, [['gateway', path], ['gateway', path], ['runtime', path]])
  gatewayStatus = 403
  await assert.rejects(fx.direct(['url', 'fixture']), failed => {
    assert.equal(failed.stdout, '')
    assert.match(failed.stderr, /业务网关入口返回 HTTP 403/)
    return true
  })
  settings()
  await assert.rejects(fx.direct(['url', 'fixture']), failed => {
    assert.equal(failed.stdout, '')
    assert.match(failed.stderr, /实例未向业务网关开放/)
    assert.doesNotMatch(failed.stderr, /Warning/)
    return true
  })
  assert.equal(fx.calls().some(command => command[0] === 'logs'), false)
})

test('交互终端可读取启动后稍晚写入的当次 URL，不添加管道告警', async t => {
  if (!existsSync('/usr/bin/script')) return t.skip('伪终端夹具需要 util-linux script')
  const fx = fixture(t)
  const port = await listener(t, (req, res) => {
    if (req.url === '/?token=terminal-fixture') res.writeHead(303, { 'set-cookie': 'fixture=tty; Path=/' })
    else if (req.headers.cookie === 'fixture=tty') res.write('<script>window.__DSH_BOOT__ = {}</script>')
    else res.statusCode = 401
    res.end()
  })
  const url = `http://127.0.0.1:${port}/?token=terminal-fixture`
  fx.save({ profile: 'web', port })
  writeFileSync(fx.log, '')
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const command = [join(program, 'apps/cli/hep'), 'instance', 'url', 'fixture'].map(quote).join(' ')
  const execution = run('/usr/bin/script', ['--quiet', '--return', '--command', command, '/dev/null'],
    { env: fx.environment, cwd: fx.root, encoding: 'utf8', timeout: 12_000 })
  try {
    for (let attempts = 0; attempts < 180; attempts++) {
      if (existsSync(fx.trace) && fx.calls().some(row => row[0] === 'logs')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(fx.calls().some(row => row[0] === 'logs'))
  } finally { writeFileSync(fx.log, `dsh web: ${url}\n`) }
  const result = await execution
  assert.equal(result.stdout.trim(), url)
  assert.doesNotMatch(result.stderr, /标准输出含本次进程/)
  assert.ok(fx.calls().filter(row => row[0] === 'logs').length >= 2)
})
