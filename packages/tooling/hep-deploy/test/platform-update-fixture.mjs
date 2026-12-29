import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const [action, ...flags] = process.argv.slice(2)
const programRoot = process.env.HARNESS_PROGRAM_ROOT
const dataRoot = process.env.HARNESS_ASSET_ROOT
const directory = join(dataRoot, '.hep/state/platform-service')
const statePath = join(directory, 'state.json')
const flag = name => flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined
const marker = name => process.env.HEP_TEST_UPDATE_CONTROL && existsSync(join(process.env.HEP_TEST_UPDATE_CONTROL, 'fixture-' + name))
const json = path => JSON.parse(readFileSync(path))
const birth = pid => {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return fields[0] === 'Z' ? undefined : fields[19]
  } catch { return undefined }
}
const current = () => {
  const state = existsSync(statePath) ? json(statePath) : null
  return state?.pid && birth(state.pid) === state.birth ? state : undefined
}
function publish(state) {
  const scratch = process.env.HEP_TEST_UPDATE_CONTROL
  if (!scratch) return writeFileSync(statePath, JSON.stringify(state))
  const temporary = join(scratch, randomUUID() + '.json')
  writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
  renameSync(temporary, statePath)
}

if (action === 'prepare') {
  const business = process.env.HARNESS_BUSINESS_AGENTS_ROOT ?? join(dataRoot, '../business-agents')
  const assets = join(business, 'agents/fixture/dsh-home/profiles/web/harness-bundle/plugins/voice/assets')
  if (readdirSync(assets).filter(name => /\.(wasm|data)$/.test(name)).length !== 2) process.exit(32)
  if (process.env.HEP_TEST_MANAGER_TASK_PREPARE_FAILURE) process.exit(37)
} else if (action === 'stop') {
  const service = current()
  if (service) {
    process.kill(service.pid, 'SIGTERM')
    for (let n = 0; n < 180 && current(); n++) await delay(25)
    if (current()) process.exit(17)
  }
  publish({ pid: 0, phase: 'stopped' })
} else if (action === 'start') {
  if (current()) process.exit(0)
  mkdirSync(directory, { recursive: true })
  const newer = readFileSync(join(programRoot, 'packages/host/hep-context/src/index.ts'), 'utf8').includes('version = 2')
  if (marker(newer ? 'fail' : 'fail-restore')) {
    console.error('隔离候选启动失败 token=fixture-update-secret')
    process.exit(37)
  }
  const child = spawn(process.execPath, [import.meta.filename, 'serve', ...flags], { detached: true, stdio: 'ignore' })
  child.unref()
  for (let n = 0; n < 180; n++) {
    if (current()?.pid === child.pid) process.exit(0)
    if (child.exitCode !== null) process.exit(child.exitCode)
    await delay(25)
  }
  process.exit(18)
} else if (action === 'serve') {
  const workspace = json(join(dataRoot, 'workspace.json'))
  const account = json(join(dataRoot, '.hep/state/credentials/admin.json'))
  const newer = readFileSync(join(programRoot, 'packages/host/hep-context/src/index.ts'), 'utf8').includes('version = 2')
  const server = createServer(async (request, response) => {
    const cookie = 'dsh-auth-' + createHash('sha256').update(request.headers.host).digest('base64url')
    if (request.url === '/hep/login') {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
      if (body.get('username') !== account.username || body.get('password') !== account.password) return response.writeHead(401).end()
      return response.writeHead(303, { 'set-cookie': cookie + '=fixture; Path=/hep/' }).end()
    }
    if (request.url === '/hep/readyz') {
      const ready = !newer || !marker('pause')
      return response.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ready, newer }))
    }
    if (request.headers.cookie !== cookie + '=fixture') return response.writeHead(401).end()
    const endpoint = request.url.replace(/^\/hep\/(api|harness-platform)\//, '')
    const values = {
      inventory: { root: marker('incorrect-inventory') ? programRoot : dataRoot, workspace: { id: workspace.id, root: dataRoot } },
      'session/list': { items: [{ sessionId: 'fixture-session', running: marker('busy') }] },
      'agents/eval/list': { jobs: [] },
      'agents/sdk/list': [],
      'mcp/list': [],
      'pluginManager/listPlugins': [{ id: 'fixture-management-plugin' }],
    }
    return response.writeHead(endpoint in values ? 200 : 404, { 'content-type': 'application/json' })
      .end(JSON.stringify({ result: { ok: endpoint in values, value: values[endpoint] } }))
  })
  const host = '127.0.0.1'
  await once(server.listen(Number(flag('--port') ?? 0), host), 'listening')
  const port = server.address().port
  publish({ programRoot, dataRoot, pid: process.pid, birth: birth(process.pid), host, port,
    phase: 'running', url: `http://${host}:${port}/hep/`, publicUrl: flag('--public-url'), detached: true })
} else {
  process.exit(2)
}
