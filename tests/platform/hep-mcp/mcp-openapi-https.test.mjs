import assert from 'node:assert/strict'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { after } from 'node:test'
import { promisify } from 'node:util'
import { buildMcpFixture } from './manager-fixture.mjs'
import { platformTestDependency } from './platform-dependencies.mjs'

const { Client, StreamableHTTPClientTransport } = await platformTestDependency('@modelcontextprotocol/client')
const { default: Swagger } = await platformTestDependency('swagger-client')

// 只模拟第三方边界；初始化、目录、调用、资源与管理 HTTP 均使用实际 MCP 管理插件。
const directory = await mkdtemp(join(tmpdir(), 'hep-openapi-https-'))
let manager
after(async () => { try { await manager?.closeOpenApiTransports() } finally { await rm(directory, { recursive: true, force: true }) } })
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=hep-local-https-test',
  '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'ca.pem')], { stdio: 'ignore' })
const tls = { key: await readFile(join(directory, 'key.pem')), cert: await readFile(join(directory, 'ca.pem')) }
const previousEntry = process.env.HARNESS_DSH_ENTRY
process.env.HARNESS_DSH_ENTRY ??= fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
after(() => { if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY })
const connection = JSON.stringify(fileURLToPath(new URL('../../../packages/host/hep-mcp/src/openapi-connection.ts', import.meta.url)))
const output = await buildMcpFixture(directory, [
  "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'",
  "export * from '@harness-engineering-platform/hep-mcp/openapi-manager'",
  'export { loadOpenApi as loadPlatform, callOpenApiOperation } from ' + connection,
  "export { readApiDescription } from '@harness-engineering-platform/hep-mcp/openapi-client'",
  "export { serviceFetch, closeOpenApiTransports } from '@harness-engineering-platform/hep-mcp/openapi-http'",
].join('\n'))
manager = await import(pathToFileURL(output))
const { loadPlatform, callOpenApiOperation, readApiDescription, serviceFetch } = manager

const versions = ['1.0', '1.1', '1.2', '2.0', '3.0.0', '3.0.1', '3.0.2', '3.0.3', '3.0.4', '3.1.0', '3.1.1', '3.1.2', '3.2.0']
const item = { type: 'object', required: ['name', 'count'], properties: { name: { type: 'string' }, count: { type: 'integer', minimum: 0 } } }
function modern(version, origin) {
  const two = version === '2.0'
  const doc = two ? { swagger: version, info: { title: 'HTTPS Swagger', version: '1' }, schemes: ['https'], host: new URL(origin).host,
    basePath: '/api', consumes: ['application/json'], definitions: { Item: item } }
    : { openapi: version, info: { title: 'HTTPS OpenAPI', version: '1' }, servers: [{ url: origin + '/api' }], components: { schemas: { Item: item } } }
  const parameter = (name, where, type) => ({ name, in: where, required: true, ...(two ? { type } : { schema: { type } }) })
  doc.paths = {
    '/items/{id}': { get: { operationId: 'get_item', parameters: [parameter('id', 'path', 'integer'), parameter('q', 'query', 'string')], responses: { 200: { description: 'ok' } } } },
    '/items': { post: { operationId: 'create_item', ...(two ? { parameters: [{ name: 'payload', in: 'body', required: true, schema: { $ref: '#/definitions/Item' } }] }
      : { requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } } }), responses: { 201: { description: 'created' } } } },
  }
  return doc
}
function legacy(version, origin, listing) {
  if (listing) return { swaggerVersion: version, apiVersion: '1', basePath: origin + '/legacy/' + version, apis: [{ path: '/items' }] }
  const newer = version === '1.2'
  const parameter = (name, paramType, type) => ({ name, paramType, required: true, [newer ? 'type' : 'dataType']: type,
    ...(name === 'q' ? { allowableValues: { valueType: 'LIST', values: ['a & 中', 'other'] } } : {}) })
  const operation = (method, name, parameters) => ({ nickname: name, [newer ? 'method' : 'httpMethod']: method,
    [newer ? 'type' : 'responseClass']: 'Item', parameters })
  return { swaggerVersion: version, apiVersion: '1', basePath: origin + '/api', resourcePath: '/items', consumes: ['application/json'],
    models: { Item: { id: 'Item', properties: { name: { type: 'string', required: true }, count: { type: 'integer', required: true,
      allowableValues: { valueType: 'RANGE', min: 0, max: 10 } } } } },
    apis: [{ path: '/items/{id}', operations: [operation('GET', 'get_item', [parameter('id', 'path', 'integer'), parameter('q', 'query', 'string')])] },
      { path: '/items', operations: [operation('POST', 'create_item', [parameter('payload', 'body', 'Item')])] }] }
}
async function serve(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return `${server instanceof (await import('node:https')).Server ? 'https' : 'http'}://127.0.0.1:${server.address().port}`
}
async function fixture(t, customize) {
  const calls = []
  let origin
  const server = httpsServer(tls, async (request, response) => {
    const url = new URL(request.url, origin)
    let body = ''; for await (const chunk of request) body += chunk
    calls.push({ path: url.pathname, method: request.method, body, headers: request.headers, query: url.search, tls: request.socket.encrypted })
    const json = (status, value) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (customize && await customize({ url, request, response, body, json, origin })) return
    const doc = /^\/docs\/(.+)\.json$/.exec(url.pathname)
    if (doc) return json(200, modern(doc[1], origin))
    const old = /^\/legacy\/(1\.[012])(\/items)?$/.exec(url.pathname)
    if (old) return json(200, legacy(old[1], origin, !old[2]))
    if (url.pathname === '/api/items/42') return json(request.headers['x-api-key'] === 'fixture-key' && url.searchParams.get('q') === 'a & 中' ? 200 : 400,
      { ok: true, id: 42, q: url.searchParams.get('q'), simulated: true })
    if (url.pathname === '/api/items' && request.method === 'POST') {
      assert.equal(request.headers['content-type'], 'application/json')
      const value = JSON.parse(body)
      const ok = request.headers['x-api-key'] === 'fixture-key' && JSON.stringify(value) === JSON.stringify({ name: 'HTTPS实测', count: 2 })
      return json(ok ? 201 : 400, { ok, body: value, simulated: true })
    }
    return json(404, { error: 'fixture not found' })
  })
  origin = await serve(t, server)
  return { origin, calls }
}
function config(id, specUrl, extra = {}) {
  return { id, enabled: true, specUrl, authType: 'credential', authHeader: 'X-API-Key', apiKey: 'fixture-key',
    tools: { mode: 'all', names: [] }, ...extra }
}
async function gateway(t, servers) {
  const routes = [], token = '0'.repeat(64)
  const context = { webServer: { register: route => { routes.push(route); return () => {} }, publicPath: path => '/hep' + path },
    connection: { requestRejection: () => undefined }, effect: fn => fn(), on: () => {}, provide(name, value) { this[name] = value } }
  manager.apply(context, { servers: { get: () => servers }, groups: { get: () => [] }, sharedToken: { get: () => token } })
  const origin = await serve(t, httpServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = routes.find(route => route.kind === 'exact' ? route.path === path : path.startsWith(route.path))
    if (!route) return res.writeHead(404).end()
    Promise.resolve(route.handler(req, res)).catch(error => { if (!res.headersSent) res.writeHead(500); res.end(error.message) })
  }))
  return { origin, async client(id) {
    const client = new Client({ name: 'hep-https-acceptance', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    t.after(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(new URL(`/mcp/servers/${id}/v2`, origin), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    return client
  } }
}

test('13 个规范版本：HTTPS → 实际 MCP 初始化/目录/GET/POST/Resource', async t => {
  const f = await fixture(t)
  const servers = versions.map(version => config('v' + version.replaceAll('.', '-'), f.origin + (version.startsWith('1.') ? '/legacy/' + version : '/docs/' + version + '.json')))
  const g = await gateway(t, servers)
  for (const [index, version] of versions.entries()) await t.test(version === '2.0' ? 'Swagger 2.0 / OpenAPI 2.0' : version, async () => {
    const client = await g.client(servers[index].id)
    const catalog = await client.listTools()
    assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ['create_item', 'get_item'])
    const schema = catalog.tools.find(tool => tool.name === 'create_item').inputSchema
    assert.equal(schema.properties.body.properties.count.type, 'integer')
    if (version.startsWith('1.')) {
      assert.deepEqual(catalog.tools.find(tool => tool.name === 'get_item').inputSchema.properties.q.enum, ['a & 中', 'other'])
      assert.equal(schema.properties.body.properties.count.maximum, 10)
    }
    const get = await client.callTool({ name: 'get_item', arguments: { id: 42, q: 'a & 中' } })
    assert.equal(get.isError, false, JSON.stringify(get)); assert.equal(JSON.parse(get.content[0].text).q, 'a & 中')
    const post = await client.callTool({ name: 'create_item', arguments: { body: { name: 'HTTPS实测', count: 2 } } })
    assert.equal(post.isError, false, JSON.stringify(post)); assert.equal(JSON.parse(post.content[0].text).ok, true)
    const templates = await client.listResourceTemplates()
    assert.equal(templates.resourceTemplates.length, 1)
    const resource = await client.readResource({ uri: `${f.origin}/api/items/42?q=${encodeURIComponent('a & 中')}` })
    assert.equal(JSON.parse(resource.contents[0].text).id, 42)
    // 旧平台公开入口也使用同一实现并真正派发请求。
    const credential = join(directory, 'platform.credential')
    await writeFile(credential, 'fixture-key', { mode: 0o600 })
    const platform = await loadPlatform({ id: 'platform-' + index, specUrl: servers[index].specUrl,
      authHeader: 'X-API-Key', credentialRef: { kind: 'file', path: credential } })
    assert.equal(platform.tools.length, 2)
    const platformResult = await callOpenApiOperation(platform, 'create_item', { body: { name: 'HTTPS实测', count: 2 } }, new AbortController().signal)
    assert.equal(platformResult.status, 201)
    assert.equal(platformResult.json.ok, true)
  })
  assert.equal(f.calls.filter(call => call.path.startsWith('/api/')).length, versions.length * 4)
  assert.ok(f.calls.every(call => call.tls === true))
})

test('默认忽略证书，显式严格模式展示真实原因且服务级变更立即生效', async t => {
  const f = await fixture(t), server = config('tls-change', f.origin + '/docs/2.0.json', { insecureSkipVerify: false })
  const g = await gateway(t, [server])
  const testConnection = async () => {
    const response = await fetch(g.origin + '/api/mcp-manager', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'test', serverId: server.id }) })
    return { status: response.status, body: await response.json() }
  }
  const failure = await testConnection()
  assert.equal(failure.status, 400)
  assert.equal(failure.body.details.code, 'DEPTH_ZERO_SELF_SIGNED_CERT')
  assert.equal(failure.body.details.stage, 'specification')
  assert.match(failure.body.error, /self-signed certificate/)
  assert.match(failure.body.error, /GET https:\/\/127.0.0.1:/)
  server.insecureSkipVerify = true
  assert.equal((await testConnection()).status, 200)
  server.insecureSkipVerify = false
  assert.equal((await testConnection()).body.details.code, 'DEPTH_ZERO_SELF_SIGNED_CERT')
  delete server.insecureSkipVerify
  assert.equal((await testConnection()).status, 200)
  await assert.rejects(serviceFetch(config('independent', server.specUrl, { insecureSkipVerify: false }), server.specUrl), /DEPTH_ZERO_SELF_SIGNED_CERT/)
})

test('合同探测区分 TLS 证书、协议协商、TCP 不可达和 HTTP 授权失败', async t => {
  const f = await fixture(t, ({ url, json }) => {
    if (url.pathname === '/auth/missing-token') { json(200, {}); return true }
    const match = /^\/auth\/(401|403)$/.exec(url.pathname)
    if (!match) return false
    json(Number(match[1]), {})
    return true
  })
  const tls12 = await serve(t, httpsServer({ ...tls, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }))
  const plain = await serve(t, httpServer())
  const refused = httpServer()
  await new Promise(resolve => refused.listen(0, '127.0.0.1', resolve))
  const closed = 'https://127.0.0.1:' + refused.address().port
  await new Promise(resolve => refused.close(resolve))
  const scenarios = [
    ['certificate', f.origin + '/docs/3.0.3.json', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'auth_failed'],
    ['version', tls12, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'protocol_incompatible'],
    ['non-tls', plain.replace(/^http:/, 'https:'), 'ERR_SSL_WRONG_VERSION_NUMBER', 'protocol_incompatible'],
    ['tcp', closed, 'ECONNREFUSED', 'unreachable'],
  ]
  const script = `import assert from 'node:assert/strict';
    import {probeMcpContract} from '@harness-engineering-platform/hep-mcp/contract-probe';
    import {serviceFetch,closeOpenApiTransports} from '@harness-engineering-platform/hep-mcp/openapi-http';
    try {
      for (const [id, specUrl, code, expected] of ${JSON.stringify(scenarios)}) {
        const server = {id, specUrl, insecureSkipVerify:false};
        await assert.rejects(serviceFetch(server,specUrl), error => {
          assert.equal(error.details.code, code, id);
          assert.equal(error.cause?.cause?.code, code, id);
          return true;
        });
        const {error,stage} = await probeMcpContract(server);
        assert.deepEqual({error,stage}, {error:expected,stage:'transport'}, id);
      }
      for (const status of [401,403]) {
        const {error,stage} = await probeMcpContract({id:'https-auth-'+status,
          specUrl:${JSON.stringify(f.origin)}+'/auth/'+status,insecureSkipVerify:true});
        assert.deepEqual({error,stage}, {error:'auth_failed',stage:'specification'}, String(status));
      }
      for (const [id,loginUrl,expected] of ${JSON.stringify([
        ['login-version', tls12, 'protocol_incompatible'],
        ['login-tcp', closed, 'unreachable'],
        ['login-response', f.origin + '/auth/missing-token', 'auth_failed'],
      ])}) {
        const {error,stage} = await probeMcpContract({id,specUrl:${JSON.stringify(f.origin)}+'/auth/401',loginUrl,
          authType:'login',loginUsername:'fixture',loginPassword:'fixture-password',insecureSkipVerify:true});
        assert.deepEqual({error,stage}, {error:expected,stage:'transport'}, id);
      }
    } finally { await closeOpenApiTransports(); }`
  // 用两个不重叠的现行版本触发真实协商失败。
  const env = { ...process.env }; delete env.NODE_TLS_REJECT_UNAUTHORIZED
  await promisify(execFile)(process.execPath, ['--tls-min-v1.3', '--input-type=module', '-e', script], { env, timeout: 10_000 })
})

test('私有 CA 通过 NODE_EXTRA_CA_CERTS 在启动时加载，严格模式完成规范与实际调用', async t => {
  const f = await fixture(t)
  await writeFile(join(directory, 'fixture.credential'), 'fixture-key', { mode: 0o600 })
  const script = `import assert from 'node:assert/strict';
    import {loadPlatform as loadOpenApi,callOpenApiOperation} from ${JSON.stringify(pathToFileURL(output).href)};
    const source=await loadOpenApi({id:'trusted-ca',insecureSkipVerify:false,specUrl:${JSON.stringify(f.origin + '/docs/2.0.json')},authHeader:'X-API-Key',credentialRef:{kind:'file',path:${JSON.stringify(join(directory, 'fixture.credential'))}}});
    const result=await callOpenApiOperation(source,'create_item',{body:{name:'HTTPS实测',count:2}},new AbortController().signal);
    assert.equal(result.status,201); assert.equal(result.json.ok,true);
    console.log('strict-private-ca-verified');`
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(directory, 'ca.pem') }; delete env.NODE_TLS_REJECT_UNAUTHORIZED
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env })
  let stdout = '', stderr = ''; child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data)
  const code = await new Promise(resolve => child.on('exit', resolve))
  assert.equal(code, 0, stderr); assert.match(stdout, /strict-private-ca-verified/)
})

test('显式严格模式保留过期与主机名错误码，恢复默认后均可访问', async t => {
  const signing = join(directory, 'signing.conf')
  await writeFile(join(directory, 'index.txt'), ''); await writeFile(join(directory, 'serial'), '10\n')
  await writeFile(signing, `[ca]\ndefault_ca=fixture\n[fixture]\ndatabase=${join(directory, 'index.txt')}\nnew_certs_dir=${directory}\ncertificate=${join(directory, 'ca.pem')}\nprivate_key=${join(directory, 'key.pem')}\nserial=${join(directory, 'serial')}\ndefault_md=sha256\npolicy=policy\n[policy]\ncommonName=supplied\n`)
  for (const [name, san, expected] of [
    ['expired', 'IP:127.0.0.1', 'CERT_HAS_EXPIRED'],
    ['hostname', 'DNS:wrong.example', 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ]) {
    const key = join(directory, name + '.key'), csr = join(directory, name + '.csr'), cert = join(directory, name + '.pem')
    execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`, '-keyout', key, '-out', csr], { stdio: 'ignore' })
    const extension = join(directory, name + '.ext'); await writeFile(extension, `[leaf]\nsubjectAltName=${san}\n`)
    execFileSync('openssl', ['ca', '-batch', '-notext', '-config', signing, '-in', csr, '-out', cert, '-extfile', extension, '-extensions', 'leaf',
      ...(name === 'expired' ? ['-startdate', '20200101000000Z', '-enddate', '20200102000000Z'] : ['-days', '1'])])
    const origin = await serve(t, httpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => res.end('{}')))
    const script = `import assert from 'node:assert/strict';
      import {probeMcpContract} from '@harness-engineering-platform/hep-mcp/contract-probe';
      import {serviceFetch,closeOpenApiTransports} from '@harness-engineering-platform/hep-mcp/openapi-http';
      await assert.rejects(serviceFetch({id:${JSON.stringify(name)},insecureSkipVerify:false},${JSON.stringify(origin)}),error=>{
        assert.equal(error.details.code,${JSON.stringify(expected)}); assert.equal(error.details.stage,'operation'); return true;
      });
      const {error,stage}=await probeMcpContract({id:${JSON.stringify(name)},specUrl:${JSON.stringify(origin)},insecureSkipVerify:false});
      assert.deepEqual({error,stage},{error:'auth_failed',stage:'transport'});
      const response=await serviceFetch({id:${JSON.stringify(name)}},${JSON.stringify(origin)});
      assert.equal(response.status,200); assert.equal(await response.text(),'{}');
      await closeOpenApiTransports();`
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(directory, 'ca.pem') }; delete env.NODE_TLS_REJECT_UNAUTHORIZED
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env })
    let diagnostic = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => diagnostic += data)
    assert.equal(await new Promise(resolve => child.on('exit', resolve)), 0, diagnostic)
  }
})

test('独立 OpenAPI 3.1 文档重复发现复用解析，每次读取原文且结果互相隔离', async t => {
  const resolve = t.mock.method(Swagger, 'resolve')
  const origin = 'https://example.test'
  const specUrl = origin + '/openapi.json'
  const document = modern('3.1.2', origin)
  const reads = []
  const reader = async (url, stage) => {
    reads.push({ url, stage })
    return JSON.stringify(document)
  }
  const first = await readApiDescription(specUrl, reader)
  first.spec.paths['/items'].post.operationId = 'modified_by_caller'
  const second = await readApiDescription(specUrl, reader)
  assert.ok(second.operations.has('create_item'))
  assert.equal(resolve.mock.callCount(), 1)
  assert.deepEqual(reads, Array(2).fill({ url: specUrl, stage: 'specification' }))

  document.paths['/items'].post.operationId = 'updated_item'
  const updated = await readApiDescription(specUrl, reader)
  assert.ok(updated.operations.has('updated_item'))
  assert.equal(resolve.mock.callCount(), 2)
  await assert.rejects(readApiDescription(specUrl, async () => { throw new Error('specification unavailable') }), /specification unavailable/)
})

test('Swagger2/3.0/3.1/3.2 外部 YAML 引用按服务凭据隔离，同 URL 并行解析不串缓存', async t => {
  const f = await fixture(t, async ({ url, request, response, json, origin }) => {
    if (url.pathname === '/shared.yaml') {
      if (!request.headers['x-api-key']) { json(401, {}); return true }
      response.writeHead(200, { 'content-type': 'application/yaml' }).end(`type: object\nproperties:\n  tenant:\n    type: string\n    const: ${request.headers['x-api-key']}\n`)
      return true
    }
    if (url.pathname === '/references') {
      const doc = modern(url.searchParams.get('v'), origin)
      const schema = { $ref: './shared.yaml' }
      if (doc.swagger) doc.paths['/items'].post.parameters[0].schema = schema
      else doc.paths['/items'].post.requestBody.content['application/json'].schema = schema
      json(200, doc); return true
    }
    return false
  })
  for (const version of ['2.0', '3.0.4', '3.1.2', '3.2.0']) {
    const specUrl = f.origin + '/references?v=' + version
    const [a, b] = await Promise.all(['tenant-a', 'tenant-b'].map(apiKey => manager.loadOpenApi(config(version + apiKey, specUrl, { apiKey }))))
    assert.equal(a.tools.find(tool => tool.name === 'create_item').inputSchema.properties.body.properties.tenant.const, 'tenant-a')
    assert.equal(b.tools.find(tool => tool.name === 'create_item').inputSchema.properties.body.properties.tenant.const, 'tenant-b')
    const later = await manager.loadOpenApi(config(version + 'tenant-c', specUrl, { apiKey: 'tenant-c' }))
    assert.equal(later.tools.find(tool => tool.name === 'create_item').inputSchema.properties.body.properties.tenant.const, 'tenant-c')
  }
})

test('HTTPS 登录、凭据刷新和 POST 失败不重放；跨源跳转不带凭据', async t => {
  let logins = 0, writes = 0, expired = false
  const target = await serve(t, httpServer((req, res) => res.end(JSON.stringify(req.headers))))
  const f = await fixture(t, async ({ url, request, json, response, origin }) => {
    if (url.pathname === '/login') { logins++; json(200, { data: { token: 'Bearer fixture-login' } }); return true }
    if (url.pathname === '/private-doc') {
      json(request.headers.authorization === 'Bearer fixture-login' ? 200 : 401, modern('3.1.2', origin)); return true
    }
    if (url.pathname === '/api/items') {
      writes++
      assert.equal(request.headers.authorization, 'Bearer fixture-login')
      json(expired ? 401 : 201, expired ? { error: 'expired login' } : { created: true }); return true
    }
    if (url.pathname === '/redirect') { response.writeHead(302, { location: target + '/' }).end(); return true }
    return false
  })
  const source = await manager.loadOpenApi(config('login', f.origin + '/private-doc', { authType: 'login', apiKey: undefined,
    loginUrl: f.origin + '/login', loginUsername: 'test', loginPassword: 'fixture-password', loginTokenPath: 'data.token' }))
  const success = await manager.callOpenApiTool(source, 'create_item', { body: { name: 'HTTPS实测', count: 2 } })
  assert.equal(success.isError, false); assert.deepEqual(JSON.parse(success.content[0].text), { created: true })
  expired = true
  const result = await manager.callOpenApiTool(source, 'create_item', { body: { name: 'HTTPS实测', count: 2 } })
  assert.equal(result.isError, true); assert.equal(logins, 1); assert.equal(writes, 2)
  assert.match(result.content.at(-1).text, /HTTP 401.*POST/)
  const redirected = await serviceFetch(config('redirect', f.origin), f.origin + '/redirect', { headers: { 'X-API-Key': 'fixture-key', Authorization: 'Bearer test' } })
  const received = await redirected.json()
  assert.equal(received['x-api-key'], undefined); assert.equal(received.authorization, undefined)
})

test('HTTP、语法、外部引用、DNS、连接、取消的错误保留具体原因与阶段', async t => {
  const f = await fixture(t, async ({ url, response, json, origin }) => {
    if (url.pathname === '/broken') { response.end('openapi: [broken'); return true }
    if (url.pathname === '/missing-ref') {
      const doc = modern('3.1.2', origin)
      doc.paths['/items'].post.requestBody.content['application/json'].schema = { $ref: './absent.yaml#/Item' }
      json(200, doc); return true
    }
    return false
  })
  await assert.rejects(manager.loadOpenApi(config('syntax', f.origin + '/broken')), /JSON\/YAML 语法错误.*行 \d+ 列 \d+/)
  await assert.rejects(manager.loadOpenApi(config('http', f.origin + '/absent')), error => error.details.httpStatus === 404 && /HTTP 404/.test(error.message))
  await assert.rejects(manager.loadOpenApi(config('reference', f.origin + '/missing-ref')), error => {
    assert.match(error.message, /absent.yaml/); assert.match(error.message, /HTTP 404/); return true
  })
  await assert.rejects(serviceFetch({ id: 'dns' }, 'https://hep-openapi-test.invalid/spec'), /ENOTFOUND/)
  const closed = httpServer(); await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve))
  const refused = `http://127.0.0.1:${closed.address().port}/spec`; await new Promise(resolve => closed.close(resolve))
  await assert.rejects(serviceFetch({ id: 'refused' }, refused), /ECONNREFUSED/)
  await assert.rejects(serviceFetch({ id: 'cancelled' }, f.origin, { signal: AbortSignal.abort(new Error('用户取消发现')) }), /用户取消发现/)
})

test('JSON body null/标量只编码一次，3.2 querystring 与额外 HTTP 方法通过共享请求构造', async t => {
  const f = await fixture(t, async ({ url, request, body, json, origin }) => {
    if (url.pathname === '/edge-doc') {
      const doc = modern('3.2.0', origin)
      doc.paths['/echo'] = { post: { operationId: 'echo', requestBody: { required: true, content: { 'application/json': { schema: { type: ['string', 'null', 'boolean', 'number'] } } } }, responses: { 200: { description: 'ok' } } } }
      doc.paths['/search'] = { query: { operationId: 'search', parameters: [{ name: 'filter', in: 'querystring', content: { 'application/json': { schema: { type: 'object' } } } }], responses: { 200: { description: 'ok' } } },
        additionalOperations: { REPORT: { operationId: 'report', responses: { 200: { description: 'ok' } } } } }
      json(200, doc); return true
    }
    if (url.pathname === '/api/echo') { json(200, { raw: body, value: JSON.parse(body) }); return true }
    if (url.pathname === '/api/search') { json(200, { method: request.method, query: decodeURIComponent(url.search.slice(1)) }); return true }
    return false
  })
  const source = await manager.loadOpenApi(config('edge', f.origin + '/edge-doc'))
  for (const body of [null, false, 0, '文本']) {
    const result = await manager.callOpenApiTool(source, 'echo', { body })
    assert.equal(result.isError, false); assert.deepEqual(JSON.parse(result.content[0].text), { raw: JSON.stringify(body), value: body })
  }
  const result = await manager.callOpenApiTool(source, 'search', { filter: { text: '中 &?' } })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.deepEqual(JSON.parse(result.content[0].text), { method: 'QUERY', query: JSON.stringify({ text: '中 &?' }) })
  const report = await manager.callOpenApiTool(source, 'report', {})
  assert.equal(report.isError, false, JSON.stringify(report)); assert.equal(JSON.parse(report.content[0].text).method, 'REPORT')
})

test('Swagger 1.2 多个声明保留各自 HTTPS basePath、同名模型和 Header 安全声明', async t => {
  const f = await fixture(t, async ({ url, json, origin }) => {
    if (url.pathname === '/multi') {
      json(200, { swaggerVersion: '1.2', apiVersion: '1', basePath: origin,
        authorizations: { key: { type: 'apiKey', passAs: 'header', keyname: 'X-API-Key' } }, apis: [{ path: '/a' }, { path: '/b' }] }); return true
    }
    if (['/a', '/b'].includes(url.pathname)) {
      const id = url.pathname.slice(1), doc = legacy('1.2', origin, false)
      doc.basePath = origin + '/' + id + '-api'
      doc.apis = [{ path: '/' + id, operations: [{ method: 'POST', nickname: id,
        type: 'Item', authorizations: { key: [] }, parameters: [{ name: 'input', paramType: 'body', type: 'Item', required: true }] }] }]
      doc.models.Item.properties[id] = { type: 'string' }
      json(200, doc); return true
    }
    if (url.pathname.endsWith('-api/a') || url.pathname.endsWith('-api/b')) { json(200, { key: url.pathname, authorized: true }); return true }
    return false
  })
  const source = await manager.loadOpenApi(config('legacy-multi', f.origin + '/multi', { authType: undefined }))
  for (const id of ['a', 'b']) {
    const schema = source.tools.find(tool => tool.name === id).inputSchema.properties.body
    assert.ok(schema.properties[id]); assert.equal(schema.properties[id === 'a' ? 'b' : 'a'], undefined)
    const result = await manager.callOpenApiTool(source, id, { body: { name: 'x', count: 1, [id]: 'yes' } })
    assert.equal(result.isError, false)
    const call = f.calls.at(-1)
    assert.equal(call.path, `/${id}-api/${id}`); assert.equal(call.headers['x-api-key'], 'fixture-key')
  }
})

test('递归及未知版本仍明确拒绝；登录错误给出地址、阶段和缺失字段', async t => {
  const f = await fixture(t, async ({ url, json, response, origin }) => {
    if (url.pathname === '/login-broken') { response.end('not-json'); return true }
    if (url.pathname === '/login-missing') { json(200, { data: {} }); return true }
    if (url.pathname === '/private') { json(401, {}); return true }
    if (url.pathname.startsWith('/schema-')) {
      const doc = modern('3.1.2', origin)
      if (url.pathname.endsWith('recursive')) doc.components.schemas.Item = { ...structuredClone(item), properties: { ...item.properties, child: { $ref: '#/components/schemas/Item' } } }
      if (url.pathname.endsWith('version')) doc.openapi = '4.0.0'
      json(200, doc); return true
    }
    return false
  })
  await assert.rejects(manager.loadOpenApi(config('unsupported-recursive', f.origin + '/schema-recursive')), /递归/)
  await assert.rejects(manager.loadOpenApi(config('unsupported-version', f.origin + '/schema-version')), /不支持的规范版本：4.0.0/)
  for (const mode of ['broken', 'missing']) await assert.rejects(manager.loadOpenApi(config('login-' + mode, f.origin + '/private', {
    authType: 'login', loginUrl: f.origin + '/login-' + mode, loginUsername: 'fixture', loginPassword: 'fixture-password', loginTokenPath: 'data.token',
  })), error => {
    assert.equal(error.details.stage, 'authentication'); assert.equal(error.details.method, 'POST')
    assert.match(error.message, new RegExp('login-' + mode))
    assert.match(error.message, mode === 'broken' ? /不是有效 JSON/ : /data.token/)
    assert.ok(!error.message.includes('fixture-password')); return true
  })
})

test('Swagger 2.0 表单与上传按接口跳过：HTTPS → 管理发现 → 实际 MCP GET/JSON POST/资源', async t => {
  const f = await fixture(t, async ({ url, json, origin }) => {
    if (!url.pathname.startsWith('/partial')) return false
    const doc = modern('2.0', origin)
    doc.parameters = { upload: { name: 'file', in: 'formData', required: true, type: 'file' } }
    const upload = { operationId: 'upload_file', consumes: ['multipart/form-data'], parameters: [{ $ref: '#/parameters/upload' }], responses: { 200: { description: 'ok' } } }
    const form = { operationId: 'submit_form', consumes: ['application/x-www-form-urlencoded'], parameters: [{ name: 'title', in: 'formData', required: false, type: 'string' }], responses: { 200: { description: 'ok' } } }
    // 一个路径的 GET 与 POST 分开判断；路径级参数和本地引用也必须识别。
    doc.paths['/items/{id}'].post = upload
    doc.paths['/form'] = { parameters: form.parameters, post: { ...form, parameters: [] } }
    if (url.pathname === '/partial-all') doc.paths = { '/upload': { post: upload }, '/form': doc.paths['/form'] }
    if (url.pathname === '/partial-reversed') doc.paths = Object.fromEntries(Object.entries(doc.paths).reverse())
    if (url.pathname === '/partial-fixed') { delete doc.paths['/items/{id}'].post; delete doc.paths['/form'] }
    json(200, doc); return true
  })
  const server = config('partial-swagger', f.origin + '/partial')
  const source = await manager.loadOpenApi(server)
  const legacySource = await loadPlatform(server)
  assert.deepEqual(legacySource.discovery, source.discovery)
  assert.equal(source.discovery.totalOperations, 4)
  assert.equal(source.discovery.availableOperations, 2)
  assert.deepEqual(source.discovery.skippedOperations.map(operation => [operation.method, operation.path, operation.parameters]), [
    ['POST', '/items/{id}', [{ name: 'file', in: 'formData', type: 'file' }]],
    ['POST', '/form', [{ name: 'title', in: 'formData', type: 'string' }]],
  ])
  assert.equal(source.discovery.skippedOperations[0].pointer, '/paths/~1items~1{id}/post')
  const reversed = await manager.loadOpenApi({ ...server, specUrl: f.origin + '/partial-reversed' })
  assert.deepEqual([...reversed.operations.keys()].sort(), [...source.operations.keys()].sort())
  const g = await gateway(t, [server])
  const response = await fetch(g.origin + '/api/mcp-manager', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'test', serverId: server.id }) })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).openapiDiscovery, source.discovery)
  const client = await g.client(server.id)
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ['create_item', 'get_item'])
  const read = await client.callTool({ name: 'get_item', arguments: { id: 42, q: 'a & 中' } })
  assert.equal(read.isError, false, JSON.stringify(read))
  const created = await client.callTool({ name: 'create_item', arguments: { body: { name: 'HTTPS实测', count: 2 } } })
  assert.equal(created.isError, false, JSON.stringify(created))
  const templates = await client.listResourceTemplates()
  assert.equal(templates.resourceTemplates.length, 1)
  const resource = await client.readResource({ uri: f.origin + '/api/items/42?q=a%20%26%20%E4%B8%AD' })
  assert.ok(resource.contents.length)
  const before = f.calls.filter(call => call.path.startsWith('/api/')).length
  try { const skipped = await client.callTool({ name: 'upload_file', arguments: { file: 'invalid' } }); assert.equal(skipped.isError, true) }
  catch (error) { assert.match(error.message, /upload_file|not found|不存在|unknown|不属于当前 OpenAPI 范围/i) }
  assert.equal(f.calls.filter(call => call.path.startsWith('/api/')).length, before)
  const all = await manager.loadOpenApi({ ...server, specUrl: f.origin + '/partial-all' })
  assert.equal(all.discovery.availableOperations, 0)
  assert.equal(all.discovery.skippedOperations.length, 2)
  assert.equal(all.tools.length, 0)
  assert.equal(all.resources.length, 0)
  const allServer = { ...server, id: 'all-skipped', specUrl: f.origin + '/partial-all' }
  const allGateway = await gateway(t, [allServer])
  assert.deepEqual((await (await allGateway.client(allServer.id)).listTools()).tools, [])
  // 修改规范后重新读取，不能沿用旧的跳过诊断。
  server.specUrl = f.origin + '/partial-fixed'
  const fixedResponse = await fetch(g.origin + '/api/mcp-manager', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'test', serverId: server.id }) })
  assert.equal(fixedResponse.status, 200)
  assert.deepEqual((await fixedResponse.json()).openapiDiscovery, { totalOperations: 2, availableOperations: 2, skippedOperations: [] })
})

test('Swagger 1.0/1.1/1.2 转换后同样只跳过表单接口', async t => {
  const f = await fixture(t, async ({ url, json, origin }) => {
    const match = /^\/old-form\/(1\.[012])$/.exec(url.pathname)
    if (!match) return false
    const version = match[1], doc = legacy(version, origin, false)
    doc.apis.push({ path: '/upload', operations: [{ nickname: 'upload', [version === '1.2' ? 'method' : 'httpMethod']: 'POST',
      [version === '1.2' ? 'type' : 'responseClass']: 'void', consumes: ['multipart/form-data'],
      parameters: [{ name: 'file', paramType: 'form', [version === '1.2' ? 'type' : 'dataType']: 'File', required: true }] }] })
    json(200, doc); return true
  })
  for (const version of ['1.0', '1.1', '1.2']) {
    const source = await manager.loadOpenApi(config('legacy-form-' + version, f.origin + '/old-form/' + version))
    assert.equal(source.discovery.availableOperations, 2, version)
    assert.equal(source.discovery.skippedOperations.length, 1, version)
    assert.equal(source.discovery.skippedOperations[0].path, '/upload', version)
  }
})

test('OpenAPI 3 表单请求体跳过，JSON 与 multipart 并存时保留 JSON；其他解析错误不吞掉', async t => {
  const f = await fixture(t, async ({ url, json, origin }) => {
    if (!url.pathname.startsWith('/body-')) return false
    const doc = modern('3.1.2', origin)
    const content = { [url.pathname === '/body-form' ? 'application/x-www-form-urlencoded' : 'multipart/form-data']: { schema: item } }
    if (url.pathname === '/body-json') content['application/json'] = { schema: item }
    if (url.pathname === '/body-xml') { delete content['multipart/form-data']; content['application/xml'] = { schema: item } }
    doc.paths['/items'].post.requestBody.content = content
    json(200, doc); return true
  })
  for (const mode of ['form', 'multipart']) {
    const source = await manager.loadOpenApi(config('body-' + mode, f.origin + '/body-' + mode))
    assert.equal(source.discovery.availableOperations, 1)
    assert.equal(source.discovery.skippedOperations[0].code, 'unsupported-upload-body')
    assert.equal(source.operations.has('create_item'), false)
  }
  const mixed = await manager.loadOpenApi(config('body-json', f.origin + '/body-json'))
  assert.equal(mixed.discovery.skippedOperations.length, 0)
  const result = await manager.callOpenApiTool(mixed, 'create_item', { body: { name: 'HTTPS实测', count: 2 } })
  assert.equal(result.isError, false, JSON.stringify(result))
  await assert.rejects(manager.loadOpenApi(config('body-xml', f.origin + '/body-xml')), /JSON/)
})
