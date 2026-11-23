import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
