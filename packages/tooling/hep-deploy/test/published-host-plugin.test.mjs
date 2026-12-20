import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { prepareResilienceWorkspace, resilienceWorkspacePaths } from '../../../../tests/support/resilience-program.mts'
import { inspectLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { pluginArchiveName } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { managedState } from '../platform-lifecycle.mts'
import { retainPluginReleaseMedia } from '../plugin-release-media.mts'
import { hostPluginReleasePreview, verifyHostPluginLoad } from '../profile/published-plugin-profile.mts'

const sourceProgram = fileURLToPath(new URL('../../../../', import.meta.url))
const name = '@hep-platform/fixture-release'
const sharedName = '@hep-platform/fixture-shared'
const runtimeDependency = { zod: '4.6.6' }
const fixtureAccount = { username: 'fixture', password: 'fixture-published-plugin-test' }
const digest = value => createHash('sha256').update(value).digest('hex')
const json = value => JSON.stringify(value) + '\n'

test('宿主插件回读绑定许可模块地址，拒绝旧版、跳过和重复装载', () => {
  const current = { entries: [{ id: 'entry', module: 'file:///edition-two/main.mjs' }] }
  const previous = { entries: [{ id: 'entry', module: 'file:///edition-one/main.mjs' }] }
  const row = { entryId: 'include:entry', moduleName: current.entries[0].module, enabled: true, fiberPhase: 'active' }
  verifyHostPluginLoad([row], [current], [previous])
  for (const rows of [[], [row, row], [{ ...row, enabled: false }], [{ ...row, fiberPhase: 'failed' }],
    [{ ...row, moduleName: previous.entries[0].module }]]) {
    assert.throws(() => verifyHostPluginLoad(rows, [current], [previous]), /未确认装载/u)
  }
  assert.throws(() => verifyHostPluginLoad([{ ...row, moduleName: previous.entries[0].module }], [], [previous]), /仍在运行/u)
})

function packFixture(work, role, version, { entry = 'fixture-' + role, fail = false, useRuntime = false } = {}) {
  const packageName = role === 'shared' ? sharedName : name
  const folder = join(work, 'package')
  mkdirSync(folder)
  writeFileSync(join(folder, 'package.json'), json({ name: packageName, version, type: 'module',
      ...(useRuntime && { dependencies: runtimeDependency }),
      exports: { import: './main.mjs' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(folder, 'cordis.patch.yml'), json([{ insert: [{ id: entry, name: packageName }] }]))
  writeFileSync(join(folder, 'main.mjs'), `${useRuntime ? "import { z } from 'zod';" : ''}
      export const name = ${JSON.stringify(entry)}; export const inject = ['connection'];
      const version = ${useRuntime ? 'z.string().parse(' + JSON.stringify(version) + ')' : JSON.stringify(version)};
      export function apply(ctx) { ${fail ? 'throw new Error("fixture launch failed");' : ''}
        ctx.connection.fetch.register({ path: ${JSON.stringify('/api/fixture-plugin/' + role)}, methods: ['GET'],
          requestBody: 'buffered', fetch: () => Response.json({version}) }); }
    `)
  const archive = join(work, 'release.tgz')
  execFileSync('tar', ['--create', '--gzip', '--file', archive, '--directory', work, 'package'])
  const content = readFileSync(archive)
  return { content, item: { name: packageName, version, sha256: digest(content), bytes: content.length, domain: 'platform', commit: 'a'.repeat(40),
    ...(useRuntime && { sharedRuntime: runtimeDependency }) } }
}

function sharedFixture(data) {
  const scratch = allocatePublicationScratch(data)
  try { return packFixture(scratch.path, 'shared', '1.0.0', { useRuntime: true }) }
  finally { scratch.close() }
}

function retainFixture(data, role, version, { shared, ...settings } = {}) {
  const scratch = allocatePublicationScratch(data)
  const work = scratch.path, offline = join(work, 'install/offline')
  try {
    mkdirSync(offline, { recursive: true })
    const subject = packFixture(work, role, version, settings)
    const chosen = shared ? [shared, subject] : [subject]
    for (const { content, item } of chosen) writeFileSync(join(offline, pluginArchiveName(item.sha256)), content)
    const packages = chosen.map(({ item }) => item), roots = packages.map(item => item.name)
    const empty = { roots: [], packages: [] }
    const receipt = retainPluginReleaseMedia(work, data, { schemaVersion: 1, indexSha256: subject.item.sha256,
      consumers: { platform: empty, management: empty, [role]: { roots, packages: roots } }, packages })
    return 'sha256:' + digest(readFileSync(join(data, receipt)))
  } finally { scratch.close() }
}

test('预览限定消费方和实际变化，拒绝跨消费方的同名同版本异摘要', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-host-plugin-preview-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), program = join(root, 'program')
  mkdirSync(data)
  mkdirSync(program)
  const first = retainFixture(data, 'platform', '1.0.0')
  const other = retainFixture(data, 'management', '1.0.0')
  const next = retainFixture(data, 'management', '2.0.0')
  const pin = { release: first, generation: 'f'.repeat(64) }
  const preview = (role, release, previous = { platform: pin }) =>
    hostPluginReleasePreview(program, data, 'workspace-preview', role, release, previous, 'd'.repeat(64))
  assert.throws(() => preview('management', first), /缺少 management 的直接选装/u)
  assert.throws(() => preview('management', other), /同名同版本插件的发布摘要变化/u)
  const choice = preview('management', next)
  assert.deepEqual(choice.roots, [name])
  assert.deepEqual(choice.changes, [{ name, before: null, after: choice.packages[0] }])
  assert.notEqual(choice.expected, preview('management', next, {}).expected)
  assert.equal(preview('platform', 'none').changes[0].after, null)
})

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  assert.notEqual(port, 18120)
  return port
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-published-host-plugin-'))
  const { program, data, home, business, managerWorkspace } = resilienceWorkspacePaths(root, dirname(resolve(sourceProgram)))
  const deploy = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  const launcher = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const env = { ...process.env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program, HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data,
    HARNESS_MANAGER_DSH_HOME: home, HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace,
    DSH_TELEMETRY_DISABLED: '1' }
  delete env.HEP_DATABASE_URL_FILE
  const run = (executable, args, timeout = 165_000) => spawnSync(executable, args, { cwd: program, env, encoding: 'utf8', timeout })
  const checked = (result, label) => {
    assert.equal(result.status, 0, `${label}：${[result.error?.message, result.stderr, result.stdout].filter(Boolean).join('\n').slice(-4000)}`)
    return result.stdout.trim()
  }
  t.after(() => {
    if (managedState(data, program)) checked(run(launcher, ['stop']), '停止本次隔离平台')
    assert.equal(managedState(data, program), undefined)
    rmSync(root, { recursive: true, force: true })
  })
  prepareResilienceWorkspace(root, sourceProgram)
  const port = await freePort(), gatewayPort = await freePort()
  assert.notEqual(port, gatewayPort)
  const base = `http://127.0.0.1:${port}/hep/`
  setEnvironment({ root: program, entries: ['HEP_PLATFORM_HOST=127.0.0.1', `HEP_PLATFORM_PORT=${port}`, `HEP_PLATFORM_PUBLIC_URL=${base}`] })
  const profile = join(home, 'profiles/harness-platform')
  const write = (path, text) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, text, { mode: 0o600 })
  }
  mkdirSync(join(home, 'skills'), { recursive: true })
  write(join(profile, 'package.json'), readFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/profile/package.json')))
  write(join(data, 'workspace.json'), json({ schemaVersion: 1, id: 'workspace-plugin-test-' + randomUUID() }))
  write(join(data, 'config/sites.json'), json({ platform: '/hep/', business: '/assistant/' }))
  write(join(data, 'config/business-access.json'), json({ schemaVersion: 1, enabled: false, agents: [], gateway: { host: '127.0.0.1', port: gatewayPort } }))
  write(join(data, '.hep/state/credentials/admin.json'), json(fixtureAccount))
  checked(run(launcher, ['prepare', '--offline', '--use-prebuilt']), '准备隔离管理 Profile')
  checked(run(launcher, ['start', '--host', '127.0.0.1', '--port', String(port), '--public-url', base]), '启动隔离平台')
  const update = (role, release, ...flags) => run(deploy, ['update', '--program-root', program, '--data-root', data,
    '--plugin-profile', role, '--plugin-release', release, '--json', ...flags], 190_000)
  return { root, program, data, base, update, checked, pid: () => managedState(data, program)?.pid }
}

async function assertVersion(base, role, version) {
  const origin = new URL(base).origin
  const headers = { origin, connection: 'close' }
  const request = { redirect: 'manual', headers, signal: AbortSignal.timeout(10_000) }
  const login = await fetch(base + 'login', { ...request, method: 'POST',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fixtureAccount) })
  assert.equal(login.status, 303)
  const cookie = login.headers.getSetCookie().filter(value => !/Max-Age=0(?:;|$)/iu.test(value)).map(value => value.split(';')[0]).join('; ')
  assert.ok(cookie)
  await login.body?.cancel()
  const response = await fetch(base + 'api/fixture-plugin/' + role, { ...request, headers: { ...headers, cookie } })
  assert.equal(response.status, version ? 200 : 404)
  if (version) assert.deepEqual(await response.json(), { version })
  else await response.body?.cancel()
}

test('真实 DSH 按宿主消费方固定版本并在失败时恢复旧组合', {
  skip: process.env.HEP_TEST_PUBLISHED_HOST_PLUGINS !== '1',
}, async t => {
  const f = await fixture(t)
  const shared = sharedFixture(f.data)
  const platform = retainFixture(f.data, 'platform', '1.0.0', { shared }), management = retainFixture(f.data, 'management', '2.0.0', { shared })
  const upgraded = retainFixture(f.data, 'platform', '3.0.0', { shared })
  const bad = retainFixture(f.data, 'management', '4.0.0', { shared, fail: true })
  const duplicate = retainFixture(f.data, 'management', '5.0.0', { shared, entry: 'fixture-platform' })
  const preview = (role, release) => JSON.parse(f.checked(f.update(role, release, '--dry-run'), '预览已保留批次'))
  const activate = (role, release) => {
    const plan = preview(role, release)
    return f.update(role, release, '--expected-plugin-profile', plan.hostPluginProfile.expected)
  }
  const readVersion = (role, version) => assertVersion(f.base, role, version)
  const original = f.pid()
  assert.ok(original)
  assert.notEqual(f.update('management', platform, '--dry-run').status, 0)
  const first = JSON.parse(f.checked(activate('platform', platform), '平台消费方首次装载'))
  assert.notEqual(first.pid, original)
  assert.equal(first.status, 'applied')
  await readVersion('platform', '1.0.0')
  const second = JSON.parse(f.checked(activate('management', management), '管理 Profile 首次装载'))
  await readVersion('management', '2.0.0')
  await readVersion('platform', '1.0.0')
  await readVersion('shared', '1.0.0')
  const mirrors = join(f.data, '.hep/state/artifacts/standard-node')
  const images = readdirSync(mirrors)
  assert.equal(images.length, 1)
  assert.equal(JSON.parse(readFileSync(join(mirrors, images[0], 'image.json'), 'utf8')).imageId, 'sha256:' + images[0])
  t.diagnostic('同名插件在两类宿主消费方返回 1.0.0 和 2.0.0，共享 Bundle 只登记一次')
  const change = JSON.parse(f.checked(activate('platform', upgraded), '定向升级平台消费方'))
  await readVersion('platform', '3.0.0')
  await readVersion('management', '2.0.0')
  const refused = activate('management', duplicate)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /重复登记 Cordis 条目/u)
  assert.equal(f.pid(), change.pid)
  t.diagnostic('重复注册在平台停机前被拒绝')
  const failed = activate('management', bad)
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /原宿主插件配置已恢复并核验/u)
  await readVersion('platform', '3.0.0')
  await readVersion('management', '2.0.0')
  t.diagnostic('候选装载失败后平台和管理 Profile 均回读到原组合')
  const rollback = JSON.parse(f.checked(activate('platform', platform), '回退平台消费方'))
  assert.equal(rollback.hostPluginProfile.loadedGeneration, first.hostPluginProfile.loadedGeneration)
  await readVersion('management', '2.0.0')
  await readVersion('platform', '1.0.0')
  assert.equal(preview('management', management).hostPluginProfile.previous.generation, second.hostPluginProfile.loadedGeneration)
  const clear = JSON.parse(f.checked(activate('management', 'none'), '清除管理 Profile 选装'))
  assert.equal(clear.hostPluginProfile.loadedGeneration, null)
  await readVersion('management')
  await readVersion('platform', '1.0.0')
  await readVersion('shared', '1.0.0')
  assert.deepEqual(readdirSync(mirrors), images)
  const profiles = join(f.data, '.hep/state/artifacts/host-plugin-profiles')
  for (const generation of readdirSync(profiles, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const link = join(profiles, generation.name, 'node_modules/zod')
    assert.equal(isAbsolute(readlinkSync(link)), false)
    assert.equal(realpathSync(link), join(mirrors, images[0], 'node_modules/zod'))
  }
  assert.deepEqual(inspectLayout(f.root).issues, [])
})
