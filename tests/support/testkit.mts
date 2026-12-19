import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contract } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { cleanTmp, inspectTemporaryRegistration } from '../../packages/host/hep-context/contracts/temporary-gc.ts'

type Cleanup = { after(callback: () => void | Promise<void>): unknown }

export function overrideProgramRoot(program: string) {
  const keys = ['HEP_ROOT', 'HARNESS_PROGRAM_ROOT'] as const
  const previous = keys.map(key => [key, process.env[key]] as const)
  for (const key of keys) process.env[key] = program
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export function temporaryDirectory(test: Cleanup, prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  test.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

export function assertFixtureScratchCollected(root: string, work: string, allocated?: ReadonlySet<string>) {
  const remaining = readdirSync(work).map(path => relative(root, join(work, path)))
  for (const path of remaining) {
    if (allocated) assert.ok(allocated.has(path))
    assert.equal(inspectTemporaryRegistration(root, path)?.state, 'terminal')
  }
  if (remaining.length) {
    const rule = contract.gc.temporary.find(rule => rule.layout === 'workspace' && rule.directory === relative(root, work) + '/<scratch-id>')
    assert.ok(rule)
    const now = Date.now() + (rule.retentionDays + 1) * 86_400_000
    // 宿主暂时无法确认占用时，发布结束后保留回执，由定期 GC 复核。
    const reclaimed = cleanTmp(root, { apply: true, now, inspectOccupancy: () => () => false })
    assert.ok('removed' in reclaimed)
    assert.deepEqual(reclaimed.removed.sort(), remaining.sort())
  }
  assert.deepEqual(readdirSync(work), [])
}

export function createGitWorkspaceFixture(root: string) {
  for (const path of Object.values(contract.repositories)) {
    const repository = join(root, path)
    mkdirSync(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet', '--template=', repository])
  }
  writeFileSync(join(root, 'manager-workspace/.manager-workspace'), '')
  return { programRoot: join(root, contract.repositories.program), dataRoot: join(root, contract.repositories.data), controlRoot: root }
}

export function isolatedWorkspace(test: Cleanup, prefix: string) {
  const root = temporaryDirectory(test, prefix)
  const data = join(root, 'data'), program = join(root, 'program'), manager = join(root, 'manager')
  const home = join(root, 'home'), xdg = join(root, 'xdg')
  for (const path of [data, program, manager, home, xdg]) mkdirSync(path, { mode: 0o700 })
  const env = {
    HOME: home, XDG_CONFIG_HOME: join(xdg, 'config'), XDG_STATE_HOME: join(xdg, 'state'),
    XDG_CACHE_HOME: join(xdg, 'cache'), XDG_DATA_HOME: join(xdg, 'data'), XDG_RUNTIME_DIR: join(xdg, 'runtime'),
    HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: manager,
    HEP_ROOT: program, HEP_DATA_ROOT: data, DSH_HOME: manager, HARNESS_INSTANCE_STATE_ROOT: join(data, 'instances'),
  }
  return { root, data, program, manager, home, env }
}

function linkStagedPackage(installed: string, staged: string, stagedPackages: ReadonlyMap<string, string>) {
  const manifest = join(installed, 'package.json')
  copyFileSync(manifest, join(staged, 'package.json'))
  const contracts = join(installed, 'contracts')
  if (existsSync(contracts)) symlinkSync(contracts, join(staged, 'contracts'), 'dir')
  const { dependencies, peerDependencies } = JSON.parse(readFileSync(manifest, 'utf8'))
  for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
    const link = join(staged, 'node_modules', name)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(stagedPackages.get(name) ?? join(installed, 'node_modules', name), link, 'dir')
  }
}

export async function linkPlatformFixtureModules(directory: string, stagedPackages: ReadonlyMap<string, string> = new Map()) {
  const { nativePlugins, pluginCatalogSourcePath, programToolPackages } = await import('../../packages/host/hep-context/contracts/plugin-catalog.ts')
  const program = fileURLToPath(new URL('../../', import.meta.url))
  const plugin = join(program, 'packages/tooling/hep-deploy/platform-support/plugin')
  const installed = join(plugin, 'node_modules'), modules = join(directory, 'node_modules')
  const scope = '@harness-engineering-platform', internal = join(modules, scope)
  mkdirSync(internal, { recursive: true })
  for (const entry of readdirSync(installed)) {
    if (entry !== scope && !entry.startsWith('.')) symlinkSync(join(installed, entry), join(modules, entry), 'dir')
  }
  symlinkSync(plugin, join(internal, 'harness-platform'), 'dir')
  for (const entry of [...nativePlugins(program), ...programToolPackages(program)]) {
    const installedPackage = join(program, entry.directory), stagedPackage = stagedPackages.get(entry.package)
    if (stagedPackage) {
      linkStagedPackage(installedPackage, stagedPackage, stagedPackages)
      if (entry.directory === 'packages/host/hep-context') {
        const target = join(stagedPackage, relative(entry.directory, pluginCatalogSourcePath))
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(join(program, pluginCatalogSourcePath), target)
      }
    }
    symlinkSync(stagedPackage ?? installedPackage, join(internal, entry.package.slice(scope.length + 1)), 'dir')
  }
}

type Reply = { status: number, body: unknown }
type Replay = Readonly<Record<string, Reply>>

export function readReplay(path: string): Replay {
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('回放样本须是固定方法与路径对应的对象')
  for (const [route, reply] of Object.entries(value)) {
    const item = reply as Partial<Reply> | null
    if (!/^(?:GET|POST|PUT|DELETE|PATCH) \/[^\s]*$/.test(route) || !item || !Number.isInteger(item.status)
      || item.status! < 200 || item.status! > 599 || !Object.hasOwn(item, 'body')) throw new Error('回放样本格式无效')
  }
  return value
}

export async function mockJsonServer(test: Cleanup, replies: Replay) {
  const server = createServer((request, response) => {
    const route = `${request.method} ${new URL(request.url ?? '/', 'http://localhost').pathname}`
    const reply = Object.hasOwn(replies, route) ? replies[route] : { status: 404, body: { code: 'sample_not_found' } }
    request.resume()
    response.writeHead(reply.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(reply.body))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  test.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本地回放服务未取得端口')
  return `http://127.0.0.1:${address.port}`
}

export async function temporaryPgSchema(test: Cleanup, database: { query(sql: string): Promise<unknown> }) {
  const schema = `hep_test_${randomUUID().replaceAll('-', '')}`
  await database.query(`CREATE SCHEMA ${schema}`)
  test.after(async () => { await database.query(`DROP SCHEMA ${schema} CASCADE`) })
  return schema
}
