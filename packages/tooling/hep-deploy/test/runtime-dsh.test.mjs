import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { processBirth } from '../../../host/hep-context/contracts/platform-entry.ts'

const source = fileURLToPath(new URL('../../../../', import.meta.url))
const workspaceId = 'workspace-runtime-version-test'
const execute = promisify(execFile)

function write(path, content, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode })
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-version-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'program fixture'), data = join(root, 'data fixture'), home = join(data, '.hep/state/platform-home')
  const lock = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
  for (const file of [lock, 'packages/host/hep-context/contracts/source-lock.ts', 'apps/cli/package.json', 'apps/cli/paths.mts', 'packages/host/hep-context/contracts/paths.ts',
    'packages/host/hep-context/contracts/applied-platform.ts', 'packages/host/hep-context/contracts/runtime-environment.ts',
    'packages/tooling/hep-deploy/profile/runtime-dsh.mts', 'packages/tooling/hep-deploy/extensions/entries.mts',
    'packages/host/hep-mcp/contracts/workflow-imports.ts',
    'packages/tooling/hep-deploy/profile/rendered-profile.mts', 'packages/tooling/hep-deploy/platform-support/profile/package.json', 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml', 'packages/tooling/hep-deploy/platform-support/profile/pnpm-workspace.yaml']) {
    const target = join(program, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, file), target)
  }
  const version = JSON.parse(readFileSync(join(program, lock), 'utf8')).cli_version
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), { peerDependencies: { '@deepseek-ai/dsh-base': version } })
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), { nodes: [], packages: {} })
  write(join(data, 'workspace.json'), { schemaVersion: 1, id: workspaceId, legacyRoots: [] })
  write(join(data, '.hep/state/credentials/admin.json'), { username: 'fixture', password: 'fixture' })
  const profile = join(home, 'profiles/harness-platform'), overlay = join(profile, 'harness-platform.patch.yml')
  write(overlay, '[]\n')
  write(join(profile, 'cordis.patch.yml'), '[]\n')
  const dsh = join(root, 'dsh')
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
  const env = { HOME: join(root, 'home'), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1',
    HEP_NODE: process.execPath, HEP_DSH: dsh, HEP_PYTHON: python, DSH_HOME: home,
    HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: home }
  mkdirSync(env.HOME)
  return { program, data, home, version, dsh, env, overlay }
}

async function bindUpdatePreview(t, fixture) {
  const serverSource = `
    import {createServer} from 'node:http'
    const root = process.env.HARNESS_ASSET_ROOT
    const values = {inventory:{root,workspace:{id:${JSON.stringify(workspaceId)},root}},
      'session/list':{items:[]}, 'agents/eval/list':{jobs:[]}, 'agents/sdk/list':[]}
    const server = createServer((request, response) => {
      if (request.url === '/hep/login') {
        response.writeHead(303, {'set-cookie':'harness_platform_session=fixture; Path=/hep/'}).end()
        return
      }
      const endpoint = request.url.split('/').slice(3).join('/')
      if (request.headers.cookie !== 'harness_platform_session=fixture' || !Object.hasOwn(values, endpoint)) {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, {'content-type':'application/json'})
      response.end(JSON.stringify({result:{ok:true,value:values[endpoint]}}))
    })
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))
  `
  const service = spawn(process.execPath, ['--input-type=module', '--eval', serverSource], {
    cwd: fixture.data, env: fixture.env, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const closed = once(service, 'close')
  t.after(async () => { service.kill(); await closed })
  const [line] = await once(createInterface({ input: service.stdout }), 'line', { signal: AbortSignal.timeout(5_000) })
  const port = Number(line)
  assert.ok(Number.isInteger(port) && port > 0 && port !== 18120)
  write(join(fixture.data, '.hep/state/platform-service/state.json'), {
    pid: service.pid, birth: processBirth(service.pid), programRoot: fixture.program, dataRoot: fixture.data,
    host: '127.0.0.1', port, url: `http://127.0.0.1:${port}/hep/`, detached: true, phase: 'running',
  })
}

test('完整 update 复用 DSH 探测与已编译扩展记录，缺失时拒绝预览', async t => {
  const f = fixture(t)
  write(f.dsh, '#!/bin/sh\n[ "$1" = --version ] && [ "$DSH_HOME" = "$HARNESS_MANAGER_DSH_HOME" ] || exit 9\ncat "$0.version"\n', 0o700)
  const versionFile = f.dsh + '.version'
  write(versionFile, f.version + '\n')
  const id = 'fixture-inspection', entry = 'mcp/extensions/preview/build.mjs'
  const output = '.hep/state/mcp/build-cache/preview', plugin = join(f.data, output, 'plugin.js')
  write(join(f.data, 'workspace.json'), { schemaVersion: 1, id: workspaceId, legacyRoots: [], extensions: [{ id, path: 'mcp', entry }] })
  write(join(f.home, 'profiles/harness-platform/harness-platform.sources.json'), { extensions: [{ id, output }] })
  const userPatch = join(f.home, 'profiles/harness-platform/cordis.patch.yml')
  const original = '- id: llm-openai-codex\n- id: keep\n'
  write(userPatch, original)
  const retiredCredential = join(f.home, '.openai-codex-auth.json')
  write(retiredCredential, 'fixture private data')
  write(join(f.data, entry), 'throw new Error("预览不得运行构建入口")\n')
  write(plugin, 'export {}\n')
  await bindUpdatePreview(t, f)
  const args = [join(source, 'packages/tooling/hep-deploy/cli.mts'), 'update', '--program-root', f.program,
    '--data-root', f.data, '--dry-run', '--json']
  const run = () => execute(process.execPath, args, { cwd: f.program, env: f.env, timeout: 20_000 })
  assert.equal(JSON.parse((await run()).stdout).status, 'planned')
  assert.equal(readFileSync(userPatch, 'utf8'), original)
  assert.equal(readFileSync(retiredCredential, 'utf8'), 'fixture private data')
  rmSync(plugin)
  await assert.rejects(run(), error => error.stderr.includes(`扩展 ${id} 的编译制品不可用`))
  write(plugin, 'export {}\n')
  write(versionFile, '0.3.0\n')
  await assert.rejects(run(), error => error.stderr.includes(`DSH 版本不匹配：要求 ${f.version}，实际 0.3.0`))
  assert.equal(readFileSync(f.overlay, 'utf8'), '[]\n')
  assert.equal(existsSync(join(f.program, '.hep/state/platform-updates')), false)
})
