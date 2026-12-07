import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { zipSync, strToU8 } from 'fflate'
import { transportCandidates } from '../../repository-remotes.mjs'
import { assertRetiredActions, createBusinessRepository, isolateBusinessEnvironment } from './fixtures/business-workspace.mjs'

isolateBusinessEnvironment(test)
const built = mkdtempSync(new URL('../../.migration-source-module-', import.meta.url))
await build({ stdin: { contents: "export { inspectMigrationSource,readMigrationSource } from './src/agents/migrations-source.ts';export { createAgentsHandler } from './src/agents/index.ts'", resolveDir: new URL('../', import.meta.url).pathname, loader: 'ts' }, outfile: join(built, 'sources.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
const { inspectMigrationSource, readMigrationSource, createAgentsHandler } = await import(`file://${join(built, 'sources.mjs')}`)
test.after(() => rmSync(built, { recursive: true, force: true }))
const success = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value }
const write = (root, path, content) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content) }
function git(root, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'migration-source-data-')), source = mkdtempSync(join(tmpdir(), 'migration-source-'))
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(source, { recursive: true, force: true }) })
  const handler = async (method, body) => {
    try { return { ok: true, value: method === 'inspect' ? await inspectMigrationSource(root, body) : readMigrationSource(root, body) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'source_read_failed', message: error.message } } }
  }
  return { root, source, handler }
}

test('业务镜像清点按环境尝试来源，保留登记 URL，提交解析失败不切源', async t => {
  const fx = fixture(t)
  git(fx.source, ['init']); git(fx.source, ['config', 'user.name', 'Fixture']); git(fx.source, ['config', 'user.email', 'fixture@example.invalid'])
  write(fx.source, 'role.md', '读取用户材料并给出摘要。')
  git(fx.source, ['add', '.']); git(fx.source, ['commit', '-m', '固定镜像内容'])
  const commit = git(fx.source, ['rev-parse', 'HEAD'])
  const url = 'http://172.16.138.233/ai-soc/business-agents.git'
  const candidates = transportCandidates(url)
  const originalPath = process.env.PATH
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const bin = join(fx.root, 'bin'), log = join(fx.root, 'mirror-attempts.jsonl'), failMarker = join(fx.root, 'fail-first')
  mkdirSync(bin); writeFileSync(failMarker, '')
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process')
const args = process.argv.slice(2)
if (args.includes('clone')) {
  const source = args.at(-2), target = args.at(-1)
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(source) + '\\n')
  if (fs.existsSync(${JSON.stringify(failMarker)}) && source === ${JSON.stringify(candidates[0])}) {
    fs.mkdirSync(target, { recursive: true }); fs.writeFileSync(target + '/partial', '失败的本次临时目录')
    process.stderr.write('mirror unavailable'); process.exit(1)
  }
  args[args.length - 2] = ${JSON.stringify(fx.source)}
}
const result = cp.spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' })
process.exit(result.status ?? 1)
`)
  chmodSync(join(bin, 'git'), 0o755)
  process.env.PATH = bin + ':' + originalPath
  t.after(() => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath })
  const attempts = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  const fixed = success(await fx.handler('inspect', { source: { kind: 'git', url, ref: commit } }))
  assert.deepEqual(attempts(), candidates)
  assert.equal(fixed.provenance.url, url)
  assert.equal(fixed.provenance.transport_url ?? fixed.provenance.url, candidates[1])
  assert.equal(fixed.provenance.commit, commit)
  rmSync(failMarker); writeFileSync(log, '')
  const failed = await fx.handler('inspect', { source: { kind: 'git', url, ref: 'missing-ref' } })
  assert.equal(failed.error.code, 'source_read_failed')
  assert.match(failed.error.message, /解析提交/)
  assert.deepEqual(attempts(), [candidates[0]], '成功取回后的错误 ref 不能通过换源掩盖')
})

test('远程 Git 清点一次取回正文，不逐文件联网补取，失败说明具体阶段', async t => {
  const fx = fixture(t)
  git(fx.source, ['init']); git(fx.source, ['config', 'user.name', 'Fixture']); git(fx.source, ['config', 'user.email', 'fixture@example.invalid'])
  for (let i = 0; i < 4; i++) write(fx.source, `file-${i}.md`, `固定来源 ${i}。`)
  git(fx.source, ['add', '.']); git(fx.source, ['commit', '-m', '来源'])
  const commit = git(fx.source, ['rev-parse', 'HEAD']), repository = join(fx.source, 'source.git')
  git(fx.source, ['clone', '--bare', '.', repository]); git(repository, ['config', 'uploadpack.allowFilter', 'true'])
  let fetches = 0
  const server = createServer((request, response) => {
    const requestChunks = []
    request.on('data', chunk => requestChunks.push(chunk))
    request.on('end', () => { if (/(?:command=fetch|want [0-9a-f]{40})/.test(Buffer.concat(requestChunks).toString())) fetches++ })
    const url = new URL(request.url, 'http://localhost'), chunks = []
    const child = spawn('git', ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: fx.source, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers['content-type'] ?? '', HTTP_GIT_PROTOCOL: request.headers['git-protocol'] ?? '' }, stdio: ['pipe', 'pipe', 'ignore'] })
    request.pipe(child.stdin); child.stdout.on('data', chunk => chunks.push(chunk))
    child.on('close', () => {
      const result = Buffer.concat(chunks), split = result.indexOf('\r\n\r\n')
      if (split < 0) { response.writeHead(500); response.end(); return }
      for (const line of result.subarray(0, split).toString().split('\r\n')) {
        const colon = line.indexOf(':'); if (colon < 0) continue
        const name = line.slice(0, colon), value = line.slice(colon + 1).trim()
        if (name.toLowerCase() === 'status') response.statusCode = Number(value.split(' ')[0]); else response.setHeader(name, value)
      }
      response.end(result.subarray(split + 4))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const source = { kind: 'git', url: `http://127.0.0.1:${server.address().port}/source.git`, ref: commit }
  const fixed = success(await fx.handler('inspect', { source }))
  assert.equal(fixed.provenance.commit, commit)
  assert.equal(fetches, 1, '文件清单和正文应使用克隆时已取得的对象')
  for (let i = 0; i < 4; i++) assert.equal(success(await fx.handler('read', { source_id: fixed.source_id, fingerprint: fixed.fingerprint, path: `file-${i}.md` })).content, `固定来源 ${i}。`)
  const failed = await fx.handler('inspect', { source: { ...source, ref: 'missing-ref' } })
  assert.equal(failed.error.code, 'source_read_failed')
  assert.match(failed.error.message, /Git 解析提交失败/)
})

test('五类识别器只清点文件和版本，不执行来源脚本；来源快照读取固定摘要', async t => {
  const fx = fixture(t)
  const examples = [
    ['opencode.json', '{"$schema":"https://opencode.ai/config.json","agent":{"review":{"prompt":"只读审阅"}}}', 'OpenCode'],
    ['agent.py', 'from agentscope.agent import ReActAgent\n', 'AgentScope'],
    ['agent.cordis.yml', '- id: "@deepseek-ai/dsh-agent"\n', 'DSH'],
    ['chain.py', 'from langchain.agents import create_agent\n', 'LangChain'],
    ['graph.py', 'from langgraph.graph import StateGraph\n', 'LangGraph'],
  ]
  for (const [filename, content, framework] of examples) {
    const source = success(await fx.handler('inspect', { source: { kind: 'text', filename, text: content } }))
    assert.ok(source.frameworks.includes(framework), framework)
    const read = success(await fx.handler('read', { source_id: source.source_id, fingerprint: source.fingerprint, path: filename }))
    assert.equal(read.content, content); assert.equal(read.redacted, false)
  }
  write(fx.source, 'package.json', JSON.stringify({ name: 'untrusted-source', version: '1.2.3', scripts: { postinstall: 'touch SHOULD-NOT-EXIST' }, dependencies: { '@langchain/langgraph': '1.5.0' } }))
  write(fx.source, '.env', 'DEEPSEEK_API_KEY=do-not-copy')
  write(fx.source, 'settings.json', '{"apiKey":"sk-0123456789abcdef0123456789"}')
  const credentialCode = 'export const readCredentials = options => options.token;\n'
  const clientCode = 'export const labels = {"配置文件的 customApiKey": "config field customApiKey", "环境变量 TYPESAFE_API_KEY": "env var TYPESAFE_API_KEY"};\n'
  write(fx.source, 'lib/credentials.js', credentialCode)
  write(fx.source, 'lib/client.js', clientCode)
  write(fx.source, 'credentials.yaml', 'token: fixture-private-value')
  write(fx.source, 'cache/result.json', '{}')
  write(fx.source, 'model.safetensors', 'unmodified weights')
  const source = success(await fx.handler('inspect', { source: { kind: 'local', path: fx.source } }))
  assert.equal(source.versions['package.json'].version, '1.2.3')
  for (const path of ['.env', 'settings.json', 'credentials.yaml', 'cache', 'model.safetensors']) assert.ok(source.entries.find(entry => entry.path === path)?.excluded, path)
  for (const [path, content] of [['lib/credentials.js', credentialCode], ['lib/client.js', clientCode]]) {
    const read = success(await fx.handler('read', { source_id: source.source_id, fingerprint: source.fingerprint, path }))
    assert.equal(read.content, content); assert.equal(read.redacted, false)
  }
  assert.equal(existsSync(join(fx.source, 'SHOULD-NOT-EXIST')), false)
  assert.equal(existsSync(join(fx.root, '.local/migrations/sources', source.source_id, 'files/settings.json')), false)
  write(fx.source, 'package.json', '{}')
  const read = success(await fx.handler('read', { source_id: source.source_id, fingerprint: source.fingerprint, path: 'package.json' }))
  assert.match(read.content, /1\.2\.3/)
  assert.equal((await fx.handler('read', { source_id: source.source_id, fingerprint: 'a'.repeat(64), path: 'package.json' })).error.code, 'conflict')
})

test('五个完整来源样例保持框架、依赖版本、技能引用和项目目录', async t => {
  const fx = fixture(t), fixtures = new URL('./fixtures/agent-migration/', import.meta.url).pathname
  for (const [name, framework, entry, pattern] of [
    ['dsh', 'DSH', 'package.json', /0\.2\.1-rc\.2/],
    ['opencode', 'OpenCode', 'opencode.json', /reviewer/],
    ['agentscope', 'AgentScope', 'pyproject.toml', /agentscope==2\.0\.11/],
    ['langchain', 'LangChain', 'package.json', /"langchain":"1\.6\.0"/],
    ['langgraph', 'LangGraph', 'graph.ts', /addEdge\(\['calc_tax', 'calc_shipping'\], 'join'\)/],
  ]) {
    const source = success(await fx.handler('inspect', { source: { kind: 'local', path: join(fixtures, name) } }))
    assert.ok(source.frameworks.includes(framework), `${name}: ${source.frameworks.join(',')}`)
    assert.match(success(await fx.handler('read', { source_id: source.source_id, fingerprint: source.fingerprint, path: entry })).content, pattern)
    if (name === 'dsh') {
      assert.equal(source.versions['package.json'].engines.dsh, '0.2.1-rc.2')
      assert.ok(source.entries.some(file => file.path === '.agents/skills/quote/references/pricing.md' && file.sha256))
    }
    if (name === 'opencode') {
      assert.equal(source.versions['package.json'].devDependencies['opencode-ai'], '1.19.5')
      assert.ok(source.entries.some(file => file.path === 'project/total.test.ts' && file.sha256))
    }
    if (name === 'langgraph') assert.equal(source.versions['package.json'].dependencies['@langchain/langgraph'], '1.5.0')
  }
})

test('分页读取显式续读与来源元信息摘要绑定，非法偏移不会静默遗漏正文', async t => {
  const fx = fixture(t), source = success(await fx.handler('inspect', { source: { kind: 'text', text: '完整的角色指令和工具引用。' } }))
  const first = success(await fx.handler('read', { source_id: source.source_id, fingerprint: source.fingerprint, path: 'source.txt', limit: 4 }))
  assert.equal(first.content, '完整的角'); assert.equal(first.next_offset, 4)
  const second = success(await fx.handler('read', first.read_input))
  assert.equal(second.offset, 4); assert.equal(second.content, '色指令和')
  assert.equal((await fx.handler('read', { ...first.read_input, offset: 1000 })).ok, false)
  const manifest = join(fx.root, '.local/migrations/sources', source.source_id, 'manifest.json'), stored = JSON.parse(readFileSync(manifest))
  stored.frameworks = ['DSH']; writeFileSync(manifest, JSON.stringify(stored))
  assert.equal((await fx.handler('read', first.read_input)).error.code, 'conflict')
})

test('ZIP、TAR和Git都固定原始来源；归档越界、链接和凭据不能成为目标资产', async t => {
  const fx = fixture(t), archive = join(fx.source, 'source.zip')
  writeFileSync(archive, zipSync({ 'agent.md': strToU8('明确职责。'), 'sessions/trace.json': strToU8('{}') }))
  const zipped = success(await fx.handler('inspect', { source: { kind: 'archive', path: archive } }))
  assert.equal(success(await fx.handler('read', { source_id: zipped.source_id, fingerprint: zipped.fingerprint, path: 'agent.md' })).content, '明确职责。')
  assert.ok(zipped.entries.find(entry => entry.path === 'sessions/trace.json').excluded)
  writeFileSync(archive, zipSync({ '../outside': strToU8('bad') }))
  assert.equal((await fx.handler('inspect', { source: { kind: 'archive', path: archive } })).ok, false)
  write(fx.source, 'agent.md', '固定职责。')
  const tar = join(fx.source, 'source.tar')
  assert.equal(spawnSync('tar', ['-cf', tar, '-C', fx.source, 'agent.md']).status, 0)
  const tarred = success(await fx.handler('inspect', { source: { kind: 'archive', path: tar } }))
  assert.equal(tarred.entries[0].path, 'agent.md')
  git(fx.source, ['init']); git(fx.source, ['config', 'user.name', 'Fixture']); git(fx.source, ['config', 'user.email', 'fixture@example.invalid'])
  git(fx.source, ['add', 'agent.md']); git(fx.source, ['commit', '-m', '固定来源'])
  const commit = git(fx.source, ['rev-parse', 'HEAD'])
  const fixed = success(await fx.handler('inspect', { source: { kind: 'git', path: fx.source, ref: 'HEAD' } }))
  assert.equal(fixed.provenance.commit, commit)
  assert.equal(success(await fx.handler('read', { source_id: fixed.source_id, fingerprint: fixed.fingerprint, path: 'agent.md' })).content, '固定职责。')
})

test('ZIP保留Unix执行位且排除链接与特殊项；重复路径不被后项静默覆盖', async t => {
  const fx = fixture(t), archive = join(fx.source, 'source.zip'), script = '#!/bin/sh\nprintf checked\n'
  writeFileSync(archive, zipSync({
    'scripts/check.sh': [strToU8(script), { os: 3, attrs: 0o100755 << 16 }],
    'role.md': [strToU8('按请求使用固定脚本。'), { os: 3, attrs: 0o100644 << 16 }],
    'linked.sh': [strToU8('scripts/check.sh'), { os: 3, attrs: 0o120777 << 16 }],
    'named-pipe': [new Uint8Array(), { os: 3, attrs: 0o010644 << 16 }],
  }))
  const source = success(await fx.handler('inspect', { source: { kind: 'archive', path: archive } }))
  const entry = source.entries.find(item => item.path === 'scripts/check.sh')
  assert.equal(entry.mode, 0o755)
  for (const name of ['linked.sh', 'named-pipe']) {
    assert.match(source.entries.find(item => item.path === name).excluded, /链接或特殊/)
    assert.equal((await fx.handler('read', { source_id: source.source_id, fingerprint: source.fingerprint, path: name })).error.code, 'source_rejected')
    assert.equal(existsSync(join(fx.root, '.local/migrations/sources', source.source_id, 'files', name)), false)
  }
  const duplicate = Buffer.from(zipSync({ 'first.txt': strToU8('first'), 'other.txt': strToU8('other') }))
  for (let offset = duplicate.indexOf('other.txt'); offset !== -1; offset = duplicate.indexOf('other.txt', offset + 9)) duplicate.write('first.txt', offset)
  writeFileSync(archive, duplicate)
  const rejected = await fx.handler('inspect', { source: { kind: 'archive', path: archive } })
  assert.equal(rejected.ok, false); assert.match(rejected.error.message, /重复路径/)
  writeFileSync(archive, duplicate.subarray(0, duplicate.length - 4))
  assert.equal((await fx.handler('inspect', { source: { kind: 'archive', path: archive } })).ok, false)
})

test('退休框架迁移路线逐项拒绝，当前business来源与来源材料均不写入', async t => {
  const fx = fixture(t), business = createBusinessRepository(fx.root)
  write(fx.source, 'role.md', '# 固定来源材料\n只读材料保持原样。\n')
  const handler = createAgentsHandler(fx.root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [fx.root, fx.source],
    ['inspect', 'read', 'preview', 'apply', 'resolve', 'status'].map(method => `migrations/${method}`),
    { source: { kind: 'local', path: fx.source }, source_id: 'fixed-source', fingerprint: 'a'.repeat(64), experiment_id: business.source,
      target: { kind: 'new-agent', agent_id: 'copied-agent', name: '固定助手', description: '固定说明', role: '只读固定材料。' },
      files: [{ path: 'dsh/workspace/AGENTS.md', content: '# 固定角色' }] })
  assert.equal(existsSync(join(fx.root, 'evolution/experiments')), false)
})
