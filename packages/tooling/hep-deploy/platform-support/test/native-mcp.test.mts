import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const program = fileURLToPath(new URL('../../../../../', import.meta.url)).replace(/\/$/, '')
const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
const entry = join(program, 'packages/tooling/hep-deploy/platform-support/hep')
const deploy = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
const execute = promisify(execFile)
const yaml = createRequire(new URL('../plugin/package.json', import.meta.url))('js-yaml')

const standaloneImage = process.env.HEP_TEST_NATIVE_MCP_STANDALONE
const managedImage = process.env.HEP_TEST_NATIVE_MCP_MANAGED

test('原生直连 MCP 通过真实 Cordis 装载、保存与重启', {
  skip: !standaloneImage && !managedImage && '设置 HEP_TEST_NATIVE_MCP_STANDALONE 与 HEP_TEST_NATIVE_MCP_MANAGED',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-native-mcp-'))
  const data = join(root, 'data'), business = join(root, 'business-agents'), agentId = 'zz-test-weather'
  const agent = join(business, 'agents', agentId), managed = join(agent, 'dsh/managed')
  const workspace = `workspace-native-mcp-${randomUUID()}`
  const name = 'native-mcp-' + randomUUID().slice(0, 8), legacyName = name + '-legacy'
  const env = { ...process.env, HARNESS_ASSET_ROOT: data, HARNESS_PROGRAM_ROOT: program, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HEP_DATA_ROOT: data, HARNESS_MANAGER_WORKSPACE_ROOT: root, DSH_TELEMETRY_DISABLED: '1' }
  function run(executable: string, args: string[], timeout = 20_000, environment = env) {
    return spawnSync(executable, args, { env: environment, cwd: program, encoding: 'utf8', timeout })
  }
  function checked(result: ReturnType<typeof run>, label: string) {
    assert.equal(result.status, 0, `${label}：${result.error?.message ?? result.stderr}`)
    return result.stdout.trim()
  }
  const instance = (args: string[], timeout?: number) => run(entry, ['instance', '--repo', data, ...args], timeout)
  const live = async (args: string[]) => (await execute(entry, ['instance', '--repo', data, ...args], { env, cwd: program, timeout: 180_000 })).stdout
  const docker = (...args: string[]) => run('docker', args)
  const registration = (instance: string) => join(data, '.hep/state/instances', instance, 'instance.json')
  const workspaceFilter = ['--filter', `label=io.hep.workspace=${workspace}`]
  function scopedContainers(instance: string) {
    return checked(docker('ps', '-aq', ...workspaceFilter, '--filter', `label=io.hep.instance=${instance}`), '查询本次容器')
  }
  let closeUpstream: (() => Promise<void>) | undefined
  t.after(async () => {
    await closeUpstream?.()
    for (const id of [name, legacyName]) {
      if (existsSync(registration(id)) || scopedContainers(id)) await live(['delete', id])
      assert.equal(scopedContainers(id), '', '本次容器必须已清理')
      const volumes = checked(docker('volume', 'ls', '-q', ...workspaceFilter, '--filter', `label=io.hep.instance=${id}`), '查询本次卷')
      for (const volume of volumes.split('\n').filter(Boolean)) {
        assert.equal(checked(docker('ps', '-aq', '--filter', `volume=${volume}`), '确认卷无容器引用'), '')
        checked(docker('volume', 'rm', volume), '清理本次隔离卷')
      }
    }
    if (existsSync(join(data, 'workspace.json'))) {
      rmSync(join(data, '.hep/state/artifacts/runtime-images/registry.json'), { force: true })
      const { stdout } = await execute(deploy, ['runtime-image-sync', '--program-root', program, '--data-root', data], { env, cwd: program, timeout: 180_000 })
      assert.deepEqual(JSON.parse(stdout), { protected_image_ids: [], warnings: [] }, '本次工作区镜像引用已清理')
    }
    rmSync(root, { recursive: true, force: true })
  })
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 })
    writeFileSync(file, content, { mode: 0o644 })
  }
  const json = (file: string, value: unknown) => write(file, JSON.stringify(value) + '\n')
  function commit(path: string, tag?: string) {
    const git = (...args: string[]) => checked(run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', path, ...args]), '写入私有夹具')
    if (!existsSync(join(path, '.git'))) git('init', '-b', 'main')
    git('add', '.')
    git('-c', 'user.name=Resilience fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '更新私有验收夹具')
    if (tag) git('tag', tag)
    return git('rev-parse', 'HEAD')
  }

  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  function imageArguments(reference: string, role: string) {
    const [image] = JSON.parse(checked(docker('image', 'inspect', reference), '本机标准镜像'))
    const labels = image.Config.Labels
    const fingerprint = labels['org.harness-engineering-platform.dsh.image-build-fingerprint']
    assert.ok(fingerprint && image.Os === 'linux' && image.Architecture === arch)
    assert.equal(labels['io.hep.runtime-role'], role)
    return {
      args: ['--image-tag', reference, '--image-id', image.Id,
        '--image-fingerprint', fingerprint, '--image-platform', `${image.Os}/${image.Architecture}`],
      selection: { tag: reference, id: image.Id, fingerprint, arch },
    }
  }
  assert.ok(standaloneImage && managedImage)
  const { args: standalone } = imageArguments(standaloneImage, 'standalone')
  const { args: managedRuntime, selection: managedSelection } = imageArguments(managedImage, 'managed')

  json(join(data, 'workspace.json'), { schemaVersion: 1, id: workspace })
  json(join(data, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: business }] })
  json(join(data, 'config/sites.json'), { platform: '/hep/', assistant: '/assistant/' })
  const gatewayFile = join(data, 'config/business-access.json')
  json(gatewayFile, { schemaVersion: 1, enabled: true, agents: [], gateway: {
    publicOrigin: 'http://host.docker.internal:53190', instances: [],
  } })
  const defaults = yaml.load(readFileSync(join(adapter, 'runtime-model.patch.yml'), 'utf8')).find((row: { id: string }) => row.id === 'agent-default-model').config
  json(join(data, 'config/business-model-default.json'), { schema_version: '1.2', default: defaults })
  write(join(business, 'manifest.yaml'), yaml.dump({ schema_version: 1, agents: [
    { agent_id: agentId, path: `agents/${agentId}`, status: 'active', evaluation_path: `agents/${agentId}/evaluation.md` },
  ] }))
  write(join(agent, 'harness.yaml'), yaml.dump({ schema_version: '1.0', agent: { id: agentId, name: '插件隔离验收', retention: 'ephemeral' },
    loadable_assets: { workspace: 'dsh/workspace', preset_root: 'dsh/presets', managed_root: 'dsh/managed',
      preset_id: agentId, preset_file: `${agentId}/agent.cordis.yml`, profile_patch: 'dsh/managed/main.patch.yml', profile_manifest: 'dsh/managed/web-profile.package.json' }, credential_environment_keys: [] }))
  write(join(agent, 'evaluation.md'), '# 私有验收\n\n#### U-FIXTURE-001 状态\n**用户输入**\n> 读取插件状态。\n**预期**\n显示固定状态。\n')
  write(join(agent, 'dsh/workspace/AGENTS.md'), '# 私有验收\n\n只读取本地固定数据。\n')
  copyFileSync(join(adapter, 'verification-home-controls/locked-bootstrap.env'), join(agent, 'dsh/workspace/.env'))
  write(join(agent, `dsh/presets/${agentId}/agent.cordis.yml`), yaml.dump([
    { id: 'persona', name: '/opt/dsh/packages/preset/persona/lib/index.js', config: { prefix: '只读取本地固定数据。' } },
  ]))
  write(join(managed, 'web-profile.package.json'), readFileSync(join(adapter, 'verification-home-controls/web-profile.package.json'), 'utf8'))
  const token = '1'.repeat(64)
  const publicationToken = '2'.repeat(64)
  const uri = 'weather:/forecast'
  const traffic: { method: string; source: string; hasCredential: boolean }[] = []
  const upstream = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    const source = req.url === '/mcp/servers/more-weather/v2' ? 'more-weather'
      : req.url === '/mcp/servers/weather/v2' ? 'weather' : undefined
    if (!source) { res.writeHead(404).end(); return }
    const credential = req.headers.authorization
    if (credential !== (source === 'more-weather' ? `Bearer ${publicationToken}` : undefined)) {
      res.writeHead(401).end(); return
    }
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const request = JSON.parse(Buffer.concat(chunks).toString())
      traffic.push({ method: request.method, source, hasCredential: credential !== undefined })
      if (request.id === undefined) { res.writeHead(202).end(); return }
      const messages: Record<string, unknown> = {
        initialize: { protocolVersion: request.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'weather-fixture', version: '1.0.0' } },
        'tools/list': { tools: [{ name: 'forecast', description: '读取固定天气', inputSchema: { type: 'object', properties: {} } }] },
        'tools/call': { content: [{ type: 'text', text: '晴 22°C' }] },
        'resources/list': { resources: [{ name: 'forecast_resource', uri }] },
        'resources/templates/list': { resourceTemplates: [] },
        'resources/read': { contents: [{ uri, text: '晴 22°C' }] },
      }
      const result = messages[request.method]
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: request.id,
        ...(result === undefined ? { error: { code: -32601, message: 'Fixture method unavailable' } } : { result }) }))
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  closeUpstream = () => new Promise<void>(resolve => { upstream.closeAllConnections(); upstream.close(() => resolve()) })
  const address = upstream.address()
  assert.ok(address && typeof address === 'object')
  const sourceOrigin = `http://127.0.0.1:${address.port}`
  const server = { id: 'weather', url: `${sourceOrigin}/mcp/servers/weather/v2`, enabled: true }
  const groups = ['weather', 'more-weather'].map(id => ({ id, members: [{ serverId: id, names: ['forecast'], resourceUris: [uri] }] }))
  write(join(managed, 'main.patch.yml'), yaml.dump([
    { id: 'agent-preset-registry', config: { default: agentId } },
    { insert: [{ id: 'fixture-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: agentId, plugins: [
      { id: 'fixture-harness', name: 'cordis:include', config: { path: `/opt/dsh-presets/${agentId}/agent.cordis.yml` } },
    ] } }] },
  ]))
  const seedFile = join(managed, 'web-profile.seed.patch.yml')
  const legacyEntry = join(managed, 'mcp-manager/index.mjs')
  const otherWeather = { ...server, id: 'more-weather', serverName: 'weather-private', url: `${sourceOrigin}/mcp/servers/more-weather/v2`,
    headers: [{ name: 'Authorization', value: `Bearer ${publicationToken}` }] }
  const obsoleteSources = [server, otherWeather].map(({ id }) => ({ id,
    specUrl: `http://127.0.0.1:${address.port}/fixture-openapi-not-used`, authType: 'credential', apiKey: 'fixture-old-only' }))
  write(legacyEntry, `export const name = 'mcp-session-manager'; export const inject = ['connection'];
export function apply(ctx) { ctx.connection.fetch.register({ path: '/api/hep-fixture/native-legacy', methods: ['GET'],
  requestBody: 'buffered', fetch: async () => Response.json({ fixture: 'legacy-immutable-seed' }) }); }`)
  write(seedFile, '# 保留已有 HOME 的原生设置\n' + yaml.dump([{ insert: [{
    id: 'mcp-session-manager', name: 'file:///opt/dsh-managed/mcp-manager/index.mjs',
    config: { servers: obsoleteSources, groups: [{ ...groups[0], id: 'existing-weather' }], sharedToken: token },
  }] }]))
  for (const path of [data, business]) write(join(path, '.gitignore'), '.hep/state/\n')
  commit(data)
  const legacyCommit = commit(business, 'weather-legacy')
  rmSync(legacyEntry)
  write(seedFile, yaml.dump([{ insert: [{ id: 'mcp-session-manager', name: 'file:///opt/harness-native-mcp/index.mjs',
    config: { servers: [server, otherWeather], groups, sharedToken: token } }] }]))
  const currentCommit = commit(business, 'weather-native')

  const launchArguments = (source: string, instance: string) => ['up', '--source', source, '--mode', 'eval', '--name', instance,
    '--unsafe-no-auth', '--skip-testing-notice']
  const current = launchArguments(`business:${agentId}`, name)
  const locked = JSON.parse(checked(run(process.execPath, [join(adapter, 'image-identity.mts'), '--image-identity-for',
    `linux/${arch}`, '--runtime-role', 'standalone']), '计算当前 standalone 镜像身份'))
  const directPlan = JSON.parse(checked(instance([...current, '--dry-run']), '新直连默认镜像预览'))
  assert.equal(directPlan.image_tag, locked.tag)
  assert.equal(directPlan.image_build_fingerprint, locked.fingerprint)
  assert.ok(directPlan.mounts.some((item: { container: string }) => item.container === '/opt/harness-native-mcp'))

  json(join(data, '.hep/state/artifacts/runtime-images/registry.json'), { schemaVersion: 1, selected: managedSelection })
  const selectedPlan = JSON.parse(checked(instance([...current, '--dry-run']), '直连使用已选工作区默认镜像'))
  assert.equal(selectedPlan.image_tag, managedImage)
  assert.equal(selectedPlan.image_build_fingerprint, managedSelection.fingerprint)
  const gatewayArgs = ['--business-control', gatewayFile, '--business-identity-mode', 'development', '--business-access-mode', 'anonymous']
  const gatewayPlan = JSON.parse(checked(instance([...current.filter(arg => arg !== '--unsafe-no-auth'), ...gatewayArgs, '--dry-run']), '新受管实例预览'))
  assert.equal(gatewayPlan.image_tag, managedImage)
  assert.ok(!gatewayPlan.mounts.some((item: { container: string }) => item.container === '/opt/harness-native-mcp'))
  assert.match(gatewayPlan.web_base_path, /^\/agents\//)

  for (const selection of [[], managedRuntime]) {
    await assert.rejects(() => live([...current, ...selection]), /原生 MCP 分组需要 standalone Runtime/)
  }
  assert.equal(scopedContainers(name), '')
  assert.equal(existsSync(registration(name)), false)
  t.diagnostic('managed Runtime 拒绝原生入口，未留下实例目录或容器')
  const launch = [...current, ...standalone]
  const initial = JSON.parse(await live(launch))
  assert.equal(initial.dsh_running, true)
  assert.equal(initial.image_tag, standaloneImage)
  assert.equal(initial.asset_status.status, 'current')
  const base = new URL(initial.base_url)
  const native = async (method: string, args: object = {}) => {
    const rpcId = randomUUID()
    const response = await fetch(new URL('api/' + method, base), { method: 'POST', headers: { origin: base.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }), signal: AbortSignal.timeout(10_000) })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.rpcId, rpcId)
    assert.equal(body.result.ok, true, JSON.stringify(body.result.error))
    return body.result.value
  }
  const management = async (request?: Record<string, unknown>) => {
    const response = await fetch(new URL('api/mcp-manager', base), {
      headers: { origin: base.origin, 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
      ...(request ? { method: 'POST', body: JSON.stringify(request) } : {}),
    })
    assert.equal(response.status, 200, `MCP 管理响应 ${response.status}: ${response.statusText}`)
    return response.json()
  }
  const settings = async () => {
    const result = await native('settings/describe')
    const ns = result.namespaces.find((row: { ns: string }) => row.ns === 'mcp-session-manager')
    assert.ok(ns, 'Cordis settings 必须保留原生槽位')
    return ns
  }
  const groupCall = async (group: string, method: string, params: object = {}, version = 2, origin = base) => {
    const response = await fetch(new URL(`mcp/groups/${group}${version === 2 ? '/v2' : ''}`, origin), { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }), signal: AbortSignal.timeout(10_000) })
    assert.equal(response.status, 200, `MCP 分组响应 ${response.status}: ${response.statusText}`)
    const wire = await response.text()
    const event = wire.split('\n').find(line => line.startsWith('data:'))
    const message = JSON.parse(event ? event.slice('data:'.length) : wire)
    assert.ok(message.result, JSON.stringify(message.error))
    return message.result
  }
  async function assertGroup(id: string) {
    const catalog = await groupCall(id, 'tools/list')
    const tool = catalog.tools.find((row: { name: string }) => row.name === 'forecast')
    assert.ok(tool, JSON.stringify(catalog))
    const call = await groupCall(id, 'tools/call', { name: tool.name, arguments: {}, _meta: catalog._meta })
    assert.equal(call.content[0].text, '晴 22°C')
    const resources = await groupCall(id, 'resources/list')
    assert.equal(resources.resources.length, 1)
    const read = await groupCall(id, 'resources/read', { uri: resources.resources[0].uri, _meta: resources._meta })
    assert.equal(read.contents[0].text, '晴 22°C')
  }
  assert.equal((await management()).servers[0].id, 'weather')
  const browser = await fetch(base, { signal: AbortSignal.timeout(10_000) })
  assert.equal(browser.status, 200)
  assert.ok((await browser.text()).includes('dsh-web-mcp-manager'), '原生 Web 启动页必须公布客户端包')
  assert.equal((await management({ action: 'test', serverId: 'weather' })).tools[0].name, 'forecast')
  await assertGroup('weather')
  await assertGroup('more-weather')
  const legacyTools = await groupCall('weather', 'tools/list', {}, 1)
  assert.equal(legacyTools.tools[0].name, 'mcp__weather__forecast')
  assert.equal((await groupCall('more-weather', 'tools/list', {}, 1)).tools[0].name, 'mcp__weather-private__forecast')
  const legacyCall = await groupCall('weather', 'tools/call', { name: legacyTools.tools[0].name, arguments: {} }, 1)
  assert.equal(legacyCall.content[0].text, '晴 22°C')
  const before = await settings()
  const savedGroup = { ...groups[0], id: 'saved-weather' }
  const saved = await native('settings/mutate', { ns: before.ns, ops: [{ op: 'set', path: ['groups'], value: [savedGroup] }],
    expectedRevision: before.revision })
  assert.equal(saved.value.groups[0].id, 'saved-weather')
  await assertGroup('saved-weather')
  const homeSeed = join(data, '.hep/state/instances', name, 'dsh-home/profiles/web/cordis.patch.yml')
  const seedBefore = readFileSync(homeSeed, 'utf8')
  const restarted = JSON.parse(await live([...launch, '--replace']))
  assert.equal(restarted.dsh_running, true)
  assert.equal(restarted.base_url, initial.base_url)
  assert.equal(readFileSync(homeSeed, 'utf8'), seedBefore, '重启须保留 HOME 原生 Profile 种子')
  assert.equal((await settings()).value.groups[0].id, 'saved-weather')
  await assertGroup('saved-weather')
  for (const method of ['tools/call', 'resources/read']) {
    assert.ok(traffic.some(item => item.method === method && item.source === 'weather' && !item.hasCredential))
    assert.ok(traffic.some(item => item.method === method && item.source === 'more-weather' && item.hasCredential))
  }
  t.diagnostic('standalone 原生分组的工具、资源和 HOME 切换重启已核验')

  const gateway = instance([...launch.filter(arg => arg !== '--unsafe-no-auth'), '--replace', ...gatewayArgs])
  assert.notEqual(gateway.status, 0)
  assert.match(gateway.stderr, /原生 MCP 入口只用于直连 Web Profile/)
  await assertGroup('saved-weather')

  const legacy = JSON.parse(await live([...launchArguments(`business:${agentId}@weather-legacy`, legacyName),
    '--source-ref', `git:${legacyCommit}`, ...managedRuntime]))
  assert.equal(legacy.source_ref, `git:${legacyCommit}`)
  const legacyMarker = await fetch(new URL('api/hep-fixture/native-legacy', legacy.base_url), { signal: AbortSignal.timeout(10_000) })
  assert.equal(legacyMarker.status, 200)
  assert.deepEqual(await legacyMarker.json(), { fixture: 'legacy-immutable-seed' })
  assert.equal(JSON.parse(readFileSync(registration(legacyName), 'utf8')).native_mcp, undefined)
  assert.equal(legacy.asset_status.status, 'current')
  checked(run('git', ['-C', business, 'tag', '-f', 'weather-legacy', 'HEAD']), '移动隔离夹具标签')
  const listed = JSON.parse(checked(instance(['ps']), '读取实际实例装载状态')).instances
  const fixed = listed.find((row: { name: string }) => row.name === legacyName)
  assert.equal(fixed.asset_status.status, 'current')
  assert.equal(fixed.asset_status.loaded.source_id, `business:${agentId}@weather-legacy`)
  t.diagnostic('旧固定 Git tag 按原种子在 managed Runtime 装载，标签移动后加载回执仍匹配冻结提交')

  const oldSeed = join(data, '.hep/state/instances', legacyName, 'dsh-home/profiles/web/cordis.patch.yml')
  const original = readFileSync(oldSeed, 'utf8')
  const migrate = [...launchArguments(`business:${agentId}@weather-native`, legacyName), '--source-ref', `git:${currentCommit}`, ...standalone]
  const implicitMigration = instance(migrate, 30_000)
  assert.notEqual(implicitMigration.status, 0)
  assert.match(implicitMigration.stderr, /须明确使用 --replace/)
  assert.equal(readFileSync(oldSeed, 'utf8'), original)
  const unreviewed = instance([...migrate, '--replace'], 30_000)
  assert.notEqual(unreviewed.status, 0)
  assert.match(unreviewed.stderr, /--expected-native-mcp-home-digest/)
  const planned = JSON.parse(checked(instance([...migrate, '--replace', '--dry-run']), '预览固定 HOME 事务')).native_mcp_home
  assert.deepEqual(planned.source_ids, ['more-weather', 'weather'])
  assert.equal(planned.source_ref, `git:${currentCommit}`)
  assert.ok(!JSON.stringify(planned).includes('fixture-old-only') && !JSON.stringify(planned).includes(server.url))
  const stale = instance([...migrate, '--replace', '--expected-native-mcp-home-digest', 'sha256:' + '0'.repeat(64)], 30_000)
  assert.notEqual(stale.status, 0)
  assert.match(stale.stderr, /事务摘要已变化/)
  assert.equal((await fetch(new URL('api/hep-fixture/native-legacy', legacy.base_url))).status, 200)
  const manifestBefore = JSON.parse(readFileSync(registration(legacyName), 'utf8'))

  const dockerPath = checked(run('/bin/sh', ['-c', 'command -v docker']), '定位现有 Docker')
  const shim = join(root, 'startup-failure', 'docker')
  mkdirSync(dirname(shim))
  writeFileSync(shim, `#!/bin/sh
if [ "$1" = compose ]; then
  for part in "$@"; do
    if [ "$part" = up ]; then
      printf '%s\\n' 'fixture-compose-up-failure' >&2
      exit 42
    fi
  done
fi
exec "${dockerPath}" "$@"
`, { mode: 0o700 })
  const confirmed = [...migrate, '--replace', '--expected-native-mcp-home-digest', planned.digest]
  const failure = run(process.execPath, [join(program, 'apps/cli/hep.mts'), 'instance', '--repo', data, ...confirmed], 90_000,
    { ...env, PATH: dirname(shim) + ':' + env.PATH })
  assert.notEqual(failure.status, 0)
  assert.match(failure.stderr, /fixture-compose-up-failure/)
  assert.match(failure.stderr, /已恢复原有 HOME 配置与启动登记/)
  assert.equal(readFileSync(oldSeed, 'utf8'), original)
  assert.deepEqual(JSON.parse(readFileSync(registration(legacyName), 'utf8')), manifestBefore)
  t.diagnostic('真实替换在 Compose 启动失败后恢复旧 HOME 全部字节与登记，复用相同预览可重试')

  const migrated = JSON.parse(await live(confirmed))
  assert.equal(migrated.asset_status.status, 'current')
  assert.equal(migrated.base_url, legacy.base_url)
  assert.deepEqual(migrated.native_mcp_home, planned)
  const profile = (content: string) => yaml.load(content)[0].insert[0]
  const savedProfile = readFileSync(oldSeed, 'utf8')
  assert.ok(savedProfile.startsWith('# 保留已有 HOME 的原生设置\n'))
  assert.equal(profile(savedProfile).name, 'file:///opt/harness-native-mcp/index.mjs')
  assert.deepEqual(profile(savedProfile).config, { ...profile(original).config,
    servers: [{ id: server.id, url: server.url }, { id: otherWeather.id, url: otherWeather.url, headers: otherWeather.headers }] })
  const existingTools = await groupCall('existing-weather', 'tools/list', {}, 2, new URL(migrated.base_url))
  assert.equal(existingTools.tools[0].name, 'forecast')
  t.diagnostic(`固定 Git HOME 转换两条连接，原组和端口保留。现行构建计划指纹 ${locked.fingerprint}。实跑镜像 ${migrated.image_id}，指纹 ${migrated.image_build_fingerprint}`)
})
