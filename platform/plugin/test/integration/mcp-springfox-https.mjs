// 先构建 fixtures/springfox-2.9.2；本验收运行真实 Java HTTP(S) 服务与实际 MCP 插件。
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { build } from 'esbuild'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { serviceFetch, closeOpenApiTransports } from '@harness-engineering-platform/hep-mcp/openapi-http'
import { closeHttpTransports } from '@harness-engineering-platform/hep-mcp/http'
import { loadOpenApi, callOpenApiOperation } from '../../../../packages/host/hep-mcp/src/openapi-connection.ts'
import { managerSources } from '../../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { verifyMcpConsumer } from './springfox-mcp-consumer.mjs'
import { openApiEvidencePath } from '../../../../tests/support/acceptance-evidence.mts'

const jar = resolve(process.env.HEP_SPRINGFOX_JAR ?? 'test/fixtures/springfox-2.9.2/target/springfox-https-fixture-1.0.jar')
const output = openApiEvidencePath('springfox', process.env.HEP_SPRINGFOX_EVIDENCE)
const protocol = process.env.HEP_SPRINGFOX_PROTOCOL ?? 'https'
assert.ok(['http', 'https'].includes(protocol), 'HEP_SPRINGFOX_PROTOCOL must be http or https')
const port = Number(process.env.HEP_SPRINGFOX_PORT ?? 0)
const directory = await mkdtemp(join(tmpdir(), 'hep-springfox-'))
let java, http, client, javaLog = ''
const disposers = []
try {
  await mkdir(output, { recursive: true })
  // 核对运行的 fat JAR，而非仅以 pom 声明作为版本证据。
  const dependencies = JSON.parse(execFileSync(process.env.HEP_LFX_PYTHON ?? 'python3', ['-c', `
import hashlib, json, sys, zipfile
expected = {'springfox-swagger-common': '2.9.2', 'springfox-swagger2': '2.9.2', 'swagger-annotations': '1.5.20', 'swagger-models': '1.5.20'}
result = {}
with zipfile.ZipFile(sys.argv[1]) as archive:
    for name, version in expected.items():
        jars = [path for path in archive.namelist() if path.startswith('BOOT-INF/lib/' + name + '-') and path.endswith('.jar')]
        assert jars == ['BOOT-INF/lib/' + name + '-' + version + '.jar'], (name, jars)
        result[name] = {'version': version, 'jar': jars[0], 'sha256': hashlib.sha256(archive.read(jars[0])).hexdigest()}
print(json.dumps({'passed': True, 'dependencies': result}))
`, jar], { encoding: 'utf8' }))
  await writeFile(join(output, 'resolved-dependencies.json'), JSON.stringify(dependencies, null, 2) + '\n')
  const store = join(directory, 'tls.p12'), certificate = join(directory, 'ca.pem')
  execFileSync(process.env.HEP_TEST_KEYTOOL ?? 'keytool', ['-genkeypair', '-alias', 'fixture', '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', '2', '-dname', 'CN=localhost', '-ext', 'SAN=IP:127.0.0.1,DNS:localhost', '-storetype', 'PKCS12',
    '-keystore', store, '-storepass', 'fixture-only', '-keypass', 'fixture-only'], { stdio: 'ignore' })
  execFileSync(process.env.HEP_TEST_KEYTOOL ?? 'keytool', ['-exportcert', '-rfc', '-alias', 'fixture', '-keystore', store,
    '-storepass', 'fixture-only', '-file', certificate], { stdio: 'ignore' })
  java = spawn(process.env.HEP_TEST_JAVA ?? 'java', ['-jar', jar, '--server.address=127.0.0.1', `--server.port=${port}`,
    '--server.servlet.context-path=/fixture', `--server.ssl.enabled=${protocol === 'https'}`, `--server.ssl.key-store=file:${store}`,
    '--server.ssl.key-store-type=PKCS12', '--server.ssl.key-store-password=fixture-only', '--server.ssl.key-alias=fixture'])
  const ready = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`Java ${protocol} 启动超时\n${javaLog}`)), 60_000)
    java.on('error', reject)
    java.on('exit', code => { clearTimeout(deadline); reject(new Error(`Java 提前退出 ${code}\n${javaLog}`)) })
    for (const stream of [java.stdout, java.stderr]) stream.on('data', data => {
      javaLog += data
      const match = javaLog.match(new RegExp(`Tomcat started on port\\(s\\): (\\d+) \\(${protocol}\\)`))
      if (match && /Started Application in/.test(javaLog)) { clearTimeout(deadline); resolve(`${protocol}://127.0.0.1:${match[1]}/fixture`) }
    })
  })
  const origin = await ready, specUrl = origin + '/v2/api-docs'
  const server = { id: 'springfox', enabled: true, specUrl,
    authType: 'credential', authHeader: 'X-API-Key', apiKey: 'springfox-test-key', tools: { mode: 'all', names: [] } }
  if (protocol === 'https') await assert.rejects(serviceFetch({ ...server, id: 'strict', insecureSkipVerify: false }, specUrl), /SELF_SIGNED_CERT/)
  const specification = await serviceFetch(server, specUrl, { headers: { 'X-API-Key': server.apiKey } })
  const raw = await specification.text()
  assert.equal(specification.status, 200, `GET ${specUrl}: HTTP ${specification.status}: ${raw}`)
  const spec = JSON.parse(raw)
  await writeFile(join(output, 'generated-swagger.json'), JSON.stringify(spec, null, 2) + '\n')
  // Springfox 默认可省略 schemes；Swagger 2.0 此时继承规范 URL 的协议。
  assert.equal(spec.swagger, '2.0'); assert.equal(spec.basePath, '/fixture')
  if (spec.schemes) assert.ok(spec.schemes.includes(protocol))
  assert.ok(spec.definitions.ItemInput.properties.detail.$ref)
  assert.equal(spec.securityDefinitions.fixtureKey.name, 'X-API-Key')
  const getName = spec.paths['/items/{id}'].get.operationId, postName = spec.paths['/items'].post.operationId
  for (const path of ['/items/form', '/items/upload']) {
    assert.ok(spec.paths[path].post.parameters.some(parameter => parameter.in === 'formData'), `Springfox must generate formData: ${path}`)
  }
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(directory, 'node_modules'), 'dir')
  process.env.HARNESS_DSH_ENTRY ??= fileURLToPath(new URL('../../package.json', import.meta.url))
  await build({ stdin: { contents: "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'", resolveDir: fileURLToPath(new URL('../../', import.meta.url)), loader: 'ts' },
    outfile: join(directory, 'manager.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const manager = await import(pathToFileURL(join(directory, 'manager.mjs')))
  const routes = [], token = 'b'.repeat(64), context = { webServer: { register: route => { routes.push(route); return () => {} }, publicPath: path => path },
    connection: { requestRejection: () => undefined }, effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose) }, on: () => {}, provide(name, value) { this[name] = value } }
  manager.apply(context, { servers: { get: () => [server] }, groups: { get: () => [] }, sharedToken: { get: () => token } })
  http = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = routes.find(route => route.kind === 'exact' ? route.path === path : path.startsWith(route.path))
    if (!route) return res.writeHead(404).end()
    Promise.resolve(route.handler(req, res)).catch(error => { res.writeHead(500).end(error.message) })
  })
  http.listen(0, '127.0.0.1'); await once(http, 'listening')
  const discoveryResponse = await fetch(`http://127.0.0.1:${http.address().port}/api/mcp-manager`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'test', serverId: server.id }),
  })
  assert.equal(discoveryResponse.status, 200)
  const { openapiDiscovery } = await discoveryResponse.json()
  assert.equal(openapiDiscovery.totalOperations, 4)
  assert.equal(openapiDiscovery.availableOperations, 2)
  assert.deepEqual(openapiDiscovery.skippedOperations.map(operation => operation.path).sort(), ['/items/form', '/items/upload'])
  assert.ok(openapiDiscovery.skippedOperations.some(operation => operation.parameters.some(parameter => parameter.type === 'file')))
  client = new Client({ name: 'springfox-real-acceptance', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp/servers/springfox/v2`),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  const tools = (await client.listTools()).tools
  assert.equal(tools.length, 2)
  assert.deepEqual(tools.map(tool => tool.name).sort(), [getName, postName].sort())
  const input = tools.find(tool => tool.name === postName).inputSchema.properties.body
  assert.ok(input.required.includes('name')); assert.equal(input.properties.count.minimum, 1); assert.equal(input.properties.count.maximum, 10)
  assert.equal(input.properties.detail.properties.active.type, 'boolean')
  const resultBody = result => { assert.notEqual(result.isError, true, JSON.stringify(result)); return JSON.parse(result.content[0].text) }
  const read = resultBody(await client.callTool({ name: getName, arguments: { id: 17, state: 'closed', labels: ['中文 &?', 'second'] } }))
  assert.deepEqual(read, { id: 17, state: 'closed', labels: ['中文 &?', 'second'] })
  const body = { name: '中文 & test', count: 2, labels: ['alpha', '中文'], detail: { owner: 'owner', active: true } }
  const created = resultBody(await client.callTool({ name: postName, arguments: { body } }))
  assert.deepEqual(created, body)
  const credential = join(directory, 'credential'); await writeFile(credential, server.apiKey, { mode: 0o600 })
  const legacy = await loadOpenApi({ id: 'springfox-legacy', specUrl, authHeader: 'X-API-Key', credentialRef: { kind: 'file', path: credential } })
  assert.deepEqual(legacy.discovery, openapiDiscovery)
  const response = await callOpenApiOperation(legacy, postName, { body }, new AbortController().signal)
  assert.equal(response.status, 201); assert.deepEqual(response.json, body)
  if (protocol === 'https') {
    const script = `import assert from 'node:assert/strict'; import { loadOpenApi, callOpenApiOperation } from ${JSON.stringify(new URL('../../../../packages/host/hep-mcp/src/openapi-connection.ts', import.meta.url).href)};
    const source = await loadOpenApi(${JSON.stringify({ id: 'springfox-ca', specUrl, insecureSkipVerify: false, authHeader: 'X-API-Key', credentialRef: { kind: 'file', path: credential } })});
    const result = await callOpenApiOperation(source, ${JSON.stringify(postName)}, {body:${JSON.stringify(body)}}, new AbortController().signal);
    assert.equal(result.status,201); assert.deepEqual(result.json,${JSON.stringify(body)}); console.log('strict-private-ca-pass');`
    const childEnv = { ...process.env, NODE_EXTRA_CA_CERTS: certificate }; delete childEnv.NODE_TLS_REJECT_UNAUTHORIZED
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: childEnv })
    let childOutput = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => childOutput += data)
    const [code] = await once(child, 'exit'); assert.equal(code, 0, childOutput)
  }
  const consumer = await verifyMcpConsumer({ directory,
    platformUrl: `http://127.0.0.1:${http.address().port}/mcp/servers/springfox/v2`, platformToken: token, getName, postName, body })
  await writeFile(join(output, 'runtime-consumer.json'), JSON.stringify(consumer, null, 2) + '\n')
  const result = { passed: true, framework: { 'springfox-swagger-common': '2.9.2', 'springfox-swagger2': '2.9.2', 'swagger-annotations': '1.5.20', 'swagger-models': '1.5.20' },
    specUrl, swagger: spec.swagger, basePath: spec.basePath, tools: tools.map(tool => tool.name), openapiDiscovery,
    checks: ['real-framework-generated-spec', 'real-form-data-and-file-parameters', 'operation-level-skip', 'management-discovery-diagnostics',
      ...(protocol === 'https' ? ['default-skip-certificate-verification', 'strict-certificate-rejection', 'strict-private-ca-call'] : []),
      'authenticated-discovery', 'int64-path', 'enum-and-array-query', 'nested-model', 'json-post-201', 'native-mcp-call', 'legacy-platform-call', ...consumer.checks] }
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
} finally {
  await writeFile(join(output, 'java.log'), javaLog.trimEnd() + '\n')
  await client?.close(); if (http) { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)) }
  for (const dispose of disposers.reverse()) await dispose()
  if (java && java.exitCode === null) { java.kill('SIGTERM'); await once(java, 'exit') }
  await closeOpenApiTransports(); await closeHttpTransports(); await rm(directory, { recursive: true, force: true })
}
