import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { DEFAULT_INSTANCE_END, DEFAULT_INSTANCE_START } from '../../env/schema.mts'

const portRange = Array.from({ length: DEFAULT_INSTANCE_END - DEFAULT_INSTANCE_START + 1 }, (_, index) => DEFAULT_INSTANCE_START + index)

function fixture(t, mappings = '') {
  const directory = mkdtempSync(join(tmpdir(), 'agent-install-port-')), source = join(directory, 'source'), prefix = join(directory, 'installed'), bin = join(directory, 'bin'), log = join(directory, 'docker.log')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(source, 'runtime'), { recursive: true }); mkdirSync(bin)
  copyFileSync(new URL('../agent/runtime/install.sh', import.meta.url), join(source, 'install.sh'))
  copyFileSync(new URL('../bootstrap-docker.sh', import.meta.url), join(source, 'runtime/bootstrap-docker.sh'))
  writeFileSync(join(source, 'runtime/bundle.env'), `AGENT_ID=port-fixture\nAGENT_ARCH=${process.arch === 'arm64' ? 'arm64' : 'amd64'}\nAGENT_PORT_START=${DEFAULT_INSTANCE_START}\nAGENT_PORT_END=${DEFAULT_INSTANCE_END}\nIMAGE_TAG=fixture\nIMAGE_ID=sha256:fixture\nIMAGE_FINGERPRINT=fixture\n`)
  writeFileSync(join(source, 'standalone_agent_launcher'), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$PORT_TEST_AGENT_LOG"\nexit "${PORT_TEST_START_EXIT:-0}"\n')
  mkdirSync(join(source, 'images')); mkdirSync(join(source, 'offline'))
  writeFileSync(join(source, 'images/dsh-runtime.tar'), 'fixture-image')
  writeFileSync(join(source, 'offline/docker.tgz'), 'fixture-docker')
  const files = ['install.sh', 'runtime/bootstrap-docker.sh', 'runtime/bundle.env', 'standalone_agent_launcher']
  writeFileSync(join(source, 'SHA256SUMS'), files.map(path => `${createHash('sha256').update(readFileSync(join(source, path))).digest('hex')}  ${path}`).join('\n') + '\n')
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
printf '%s\\n' "$*" >> "$PORT_TEST_DOCKER_LOG"
case "$1" in
  compose) if [ "$2" = up ] && [ "$3" = --help ]; then echo '  --wait  等待服务就绪'; fi; exit 0 ;;
  info|load) exit 0 ;;
  ps) if [ -n "$PORT_TEST_MAPPINGS" ]; then echo fixture-id; fi ;;
  inspect) if [ "$PORT_TEST_INSPECT_FAIL" = 1 ]; then exit 1; fi; printf '%s\\n' "$PORT_TEST_MAPPINGS" ;;
  image) case "$5" in '{{.Architecture}}') echo "$PORT_TEST_ARCH" ;; '{{.Id}}') echo sha256:fixture ;; *) echo fixture ;; esac ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 })
  const execute = (args = [], extra = {}) => spawnSync('/bin/bash', [join(source, 'install.sh'), '--prefix', prefix, '--host', '127.0.0.1', ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, PORT_TEST_DOCKER_LOG: log, PORT_TEST_AGENT_LOG: join(directory, 'agent.log'), PORT_TEST_MAPPINGS: mappings, PORT_TEST_ARCH: process.arch === 'arm64' ? 'arm64' : 'amd64', ...extra },
  })
  return { directory, source, prefix, log, execute }
}
async function listen(t, host, port = 0, ipv6Only = false) {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host, port, ipv6Only }, resolve) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  return server.address().port
}
function tcpPorts() {
  const ports = new Set()
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/)
    if (fields[3] === '0A') ports.add(parseInt(fields[1].split(':')[1], 16))
  }
  return ports
}

test('显式端口识别 LAN 监听只提醒，安装继续由运行器执行', async t => {
  const lan = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address
  if (!lan) return t.skip('当前主机没有 LAN IPv4 地址')
  const port = await listen(t, lan), f = fixture(t), result = f.execute(['--port', String(port)])
  assert.equal(result.status, 0, result.stderr); assert.match(result.stderr, /提醒.*端口已被占用/)
  assert.equal(existsSync(f.prefix), true)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /^load|stop|restart/m)
})

test('显式端口识别 IPv6-only LISTEN只提醒，不依赖IPv4回环连接', async t => {
  let port
  try { port = await listen(t, '::1', 0, true) } catch (error) { if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) return t.skip('当前主机未启用 IPv6'); throw error }
  const f = fixture(t), result = f.execute(['--port', String(port)])
  assert.equal(result.status, 0, result.stderr); assert.match(result.stderr, /提醒.*端口已被占用/)
  assert.equal(existsSync(f.prefix), true)
})

test('Docker TCP 映射诊断只提醒，UDP 映射不影响 TCP', t => {
  const occupied = tcpPorts(), unbound = portRange.find(port => !occupied.has(port))
  const nat = fixture(t, `3080/tcp ${unbound}\n53/udp ${unbound + 1}\n`), result = nat.execute(['--port', String(unbound)])
  assert.equal(result.status, 0, result.stderr); assert.match(result.stderr, /提醒.*端口已被占用/)
  assert.equal(existsSync(nat.prefix), true); assert.match(readFileSync(nat.log, 'utf8'), /inspect --format/)
  const udpPort = unbound
  const udp = fixture(t, `53/udp ${udpPort}\n`), allowed = udp.execute(['--port', String(udpPort)])
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(readFileSync(join(udp.prefix, 'state/deployment.env'), 'utf8'), new RegExp(`AGENT_PORT=${udpPort}\n`))
})

test('自动分配跳过全部监听及 Docker 映射，保留服务并选择下一个空闲端口', async t => {
  const occupied = tcpPorts(), first = portRange.find(port => !occupied.has(port))
  const bound = await listen(t, '0.0.0.0', first), dockerPort = bound + 1
  const all = tcpPorts(); all.add(dockerPort)
  const expected = portRange.find(port => !all.has(port))
  const f = fixture(t, `3080/tcp ${dockerPort}\n`), result = f.execute()
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(join(f.prefix, 'state/deployment.env'), 'utf8'), new RegExp(`AGENT_PORT=${expected}\n`))
  assert.equal(tcpPorts().has(bound), true)
  assert.doesNotMatch(readFileSync(f.log, 'utf8'), /stop|restart|kill|remove|rm /)
})

test('无效端口参数保留错误，Docker端口核对失败只提醒后继续', t => {
  const invalid = fixture(t), result = invalid.execute(['--port', '65536'])
  assert.equal(result.status, 2); assert.match(result.stderr, /端口无效/); assert.equal(existsSync(invalid.prefix), false)
  const unavailable = fixture(t, `3080/tcp ${DEFAULT_INSTANCE_START}\n`), failure = unavailable.execute([], { PORT_TEST_INSPECT_FAIL: '1' })
  assert.equal(failure.status, 0); assert.match(failure.stderr, /提醒.*Docker 已有端口映射/); assert.equal(existsSync(unavailable.prefix), true)
})

test('安装命令支持 -h，参数错误显示帮助且不开始安装', t => {
  const f = fixture(t)
  for (const args of [['-h'], ['--help']]) {
    const r = f.execute(args); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /用法：/)
  }
  for (const args of [['--unknown'], ['--port'], ['--port', '0'], ['--host', 'bad/address']]) {
    const r = f.execute(args); assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /用法：/)
  }
  assert.equal(existsSync(f.prefix), false)
  assert.equal(existsSync(f.log), false)
})

test('安装成功清除目标介质，失败保留恢复材料，源包始终不删除', t => {
  const success = fixture(t), result = success.execute()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(success.prefix, 'images')), false)
  assert.equal(existsSync(join(success.prefix, 'offline')), false)
  assert.ok(existsSync(join(success.source, 'images/dsh-runtime.tar')))
  assert.ok(existsSync(join(success.prefix, 'state/deployment.env')))
  const failed = fixture(t), failure = failed.execute([], { PORT_TEST_START_EXIT: '1' })
  assert.equal(failure.status, 1)
  assert.ok(existsSync(join(failed.prefix, 'images/dsh-runtime.tar')))
  assert.ok(existsSync(join(failed.prefix, 'offline/docker.tgz')))
})

test('解包后修改源码、配置和文件权限仍安装当前字节，清单与架构差异只提醒', t => {
  const f = fixture(t), environment = join(f.source, 'runtime/bundle.env')
  writeFileSync(environment, readFileSync(environment, 'utf8') + '\nAGENT_ARCH=other\n# 现场保存的部署配置\n')
  writeFileSync(join(f.source, 'notes.md'), '现场保存的源码说明\n', { mode: 0o600 })
  const result = f.execute(['--host', '127.0.0.1'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /提醒.*系统或架构记录不同/)
  assert.match(result.stderr, /提醒.*SHA256SUMS 不同/)
  assert.equal(readFileSync(join(f.prefix, 'runtime/bundle.env'), 'utf8'), readFileSync(environment, 'utf8'))
  assert.equal(readFileSync(join(f.prefix, 'notes.md'), 'utf8'), '现场保存的源码说明\n')
  assert.match(readFileSync(join(f.directory, 'agent.log'), 'utf8'), /start/)
})
