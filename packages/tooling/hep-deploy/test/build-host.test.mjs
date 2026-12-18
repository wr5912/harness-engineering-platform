import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createWorkspaceOperation } from '../../../host/hep-context/contracts/paths.ts'
import { buildxResource, ensureBuildHost, prepareBuildxResources } from '../build-host.mts'

function fixture(t) {
  const root = createWorkspaceOperation(new URL('../../../..', import.meta.url).pathname, 'test-build-host')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const previous = { config: process.env.DOCKER_CONFIG, hash: buildxResource.sha256[arch] }
  process.env.DOCKER_CONFIG = join(root, 'docker')
  const target = join(process.env.DOCKER_CONFIG, 'cli-plugins/docker-buildx')
  const payload = Buffer.from('本次构建工具的固定分发夹具\n')
  buildxResource.sha256[arch] = createHash('sha256').update(payload).digest('hex')
  t.after(() => {
    buildxResource.sha256[arch] = previous.hash
    if (previous.config === undefined) delete process.env.DOCKER_CONFIG; else process.env.DOCKER_CONFIG = previous.config
    rmSync(root, { recursive: true, force: true })
  })
  return { root, target, payload }
}

test('打包机已有健康Docker、Compose和Buildx时直接复用，不获取或改写资源', async t => {
  const f = fixture(t), calls = []
  await ensureBuildHost(f.root, { command: async (command, args) => { calls.push([command, ...args]); return 'ready' },
    resources: async () => { throw Error('不应下载Docker') } })
  assert.deepEqual(calls, [['docker', 'info'], ['bash', join(f.root, 'packages/tooling/hep-deploy/bootstrap-docker.sh'), '--check-compose'], ['docker', 'buildx', 'version']])
  assert.equal(existsSync(f.target), false)
})

test('全新打包机通过同一静态引导准备Engine/Compose，Buildx验证后原子安装并复用缓存', async t => {
  const f = fixture(t), calls = []; let engine = false, resourceCalls = 0, downloads = 0
  t.mock.method(process, 'getuid', () => 0)
  const hooks = {
    resources: async (arch, root) => { resourceCalls++; assert.ok(root.includes('.hep/state/docker-resources')); return {} },
    command: async (command, args) => {
      calls.push([command, ...args])
      if (command === 'docker') {
        if (!engine || args[0] === 'buildx' && !existsSync(f.target)) throw Error('尚未准备')
      } else if (command === 'bash') {
        assert.equal(args[0], join(f.root, 'packages/tooling/hep-deploy/bootstrap-docker.sh'))
        if (args[1] === '--check-compose') { if (!engine) throw Error('Compose能力未准备') }
        else engine = true
      }
      else if (command === 'curl') { downloads++; const out = args[args.indexOf('--output') + 1]; mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, f.payload) }
      else throw Error(`未知命令 ${command}`)
      return 'ready'
    },
  }
  await ensureBuildHost(f.root, hooks)
  assert.equal(resourceCalls, 1); assert.equal(downloads, 1); assert.ok(existsSync(f.target))
  await ensureBuildHost(f.root, hooks)
  assert.equal(resourceCalls, 1); assert.equal(downloads, 1)
  rmSync(f.target)
  await ensureBuildHost(f.root, hooks)
  assert.equal(downloads, 1, '已校验缓存可重新装载插件，无需网络')
  assert.deepEqual(readdirSync(dirname(f.target)), ['docker-buildx'])
})

test('已有健康Engine但Compose缺必需能力时普通用户自动准备私有插件，不要求重新安装Engine', async t => {
  const f = fixture(t), calls = []; let composeReady = false, resources = 0
  t.mock.method(process, 'getuid', () => 1000)
  await ensureBuildHost(f.root, {
    resources: async () => { resources++; return {} },
    command: async (name, args) => {
      calls.push([name, ...args])
      if (name === 'bash') {
        if (args[1] === '--check-compose') { if (!composeReady) throw Error('旧版无必需参数') }
        else composeReady = true
      }
      return 'ready'
    },
  })
  assert.equal(resources, 1)
  assert.equal(calls.filter(row => row[0] === 'bash' && row[2] !== '--check-compose').length, 1)
  assert.equal(composeReady, true)
  assert.equal(existsSync(f.target), false, '已有Buildx复用，不写入其他插件')
})

test('错误Buildx分发不安装，修正分发后同一入口恢复且不留下半安装插件', async t => {
  const f = fixture(t); let corrupt = true
  const command = async (name, args) => {
    if (name === 'docker' && args[0] === 'buildx' && !existsSync(f.target)) throw Error('missing')
    if (name === 'curl') writeFileSync(args[args.indexOf('--output') + 1], corrupt ? Buffer.from('损坏') : f.payload)
    return 'ready'
  }
  await assert.rejects(ensureBuildHost(f.root, { command }), /SHA256 不匹配/)
  assert.equal(existsSync(f.target), false)
  corrupt = false
  await ensureBuildHost(f.root, { command })
  assert.ok(existsSync(f.target))
})

test('已有不可用Buildx文件原样保留，不覆盖用户配置', async t => {
  const f = fixture(t)
  mkdirSync(dirname(f.target), { recursive: true }); writeFileSync(f.target, '现有用户插件')
  await assert.rejects(ensureBuildHost(f.root, { command: async (name, args) => {
    if (name === 'docker' && args[0] === 'buildx') throw Error('broken')
    if (name === 'curl') writeFileSync(args[args.indexOf('--output') + 1], f.payload)
    return 'ready'
  } }), /原文件保留/)
})

test('Buildx 固定资源可独立离线导入和缓存复用，错误摘要、异架构及缺失资源不发布', async t => {
  const f = fixture(t), arch = process.arch === 'arm64' ? 'arm64' : 'amd64', other = arch === 'amd64' ? 'arm64' : 'amd64'
  const source = join(f.root, 'source'), cache = join(f.root, 'cache')
  mkdirSync(source); writeFileSync(join(source, 'docker-buildx'), f.payload)
  const command = async () => { throw Error('离线资源准备不得启动命令或访问网络') }
  const offline = { offline: true, command, programRoot: f.root }
  const ready = await prepareBuildxResources(arch, cache, { ...offline, sourceDirectory: source })
  assert.equal(ready.sha256, buildxResource.sha256[arch])
  assert.deepEqual(readFileSync(ready.path), f.payload)
  rmSync(source, { recursive: true })
  assert.deepEqual(await prepareBuildxResources(arch, cache, offline), ready)
  assert.deepEqual(readdirSync(cache), ['docker-buildx'])
  await assert.rejects(prepareBuildxResources(other, join(f.root, 'wrong-arch'), { ...offline, sourceDirectory: cache }), /SHA256 不匹配/)
  assert.deepEqual(readdirSync(join(f.root, 'wrong-arch')), [])
  const missing = join(f.root, 'missing')
  await assert.rejects(prepareBuildxResources(arch, missing, offline), /离线准备缺少/)
  assert.equal(existsSync(missing), false)
  const broken = join(f.root, 'broken'); mkdirSync(broken); writeFileSync(join(broken, 'docker-buildx'), '损坏缓存')
  await assert.rejects(prepareBuildxResources(arch, broken, { ...offline, sourceDirectory: broken }), /SHA256 不匹配/)
  assert.equal(readFileSync(join(broken, 'docker-buildx'), 'utf8'), '损坏缓存')
  assert.deepEqual(readdirSync(broken), ['docker-buildx'])
  const controller = new AbortController(); controller.abort()
  await assert.rejects(prepareBuildxResources(arch, cache, { ...offline, signal: controller.signal }), error => error.name === 'AbortError')
})
