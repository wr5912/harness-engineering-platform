import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { after } from 'node:test'
import { buildMcpFixture } from './manager-fixture.mjs'

const directory = await mkdtemp(join(tmpdir(), 'openapi-annotations-'))
let manager
after(async () => { try { await manager?.closeOpenApiTransports() } finally { await rm(directory, { recursive: true, force: true }) } })
const connection = JSON.stringify(fileURLToPath(new URL('../../../packages/host/hep-mcp/src/openapi-connection.ts', import.meta.url)))
const output = await buildMcpFixture(directory, [
  "export * from '@harness-engineering-platform/hep-mcp/openapi-manager'",
  'export { callOpenApiOperation, loadOpenApi as loadPlatform } from ' + connection,
  "export { closeOpenApiTransports } from '@harness-engineering-platform/hep-mcp/openapi-http'",
].join('\n'))
manager = await import(pathToFileURL(output))
const { callOpenApiOperation, loadPlatform, callOpenApiTool, loadOpenApi: loadManager } = manager

async function fixture(t) {
  const calls = []
  const number = { type: 'integer', title: '计数', description: '固定计数样例', example: 0, examples: [0, 2], default: 0, enum: [0, 2],
    minimum: 0, maximum: 2, exclusiveMinimum: -1, exclusiveMaximum: 3, multipleOf: 1 }
  const boolean = { type: 'boolean', example: false, examples: [false, true], default: false, enum: [false, true] }
  const nothing = { type: 'null', example: null, examples: [null], default: null, enum: [null], const: null }
  const label = { type: 'string', example: 'safe', examples: ['safe'], default: 'safe', enum: ['safe'], minLength: 1, maxLength: 32, pattern: '^[a-z]+$' }
  const tags = { type: 'array', example: [], examples: [[], ['safe']], default: [], minItems: 0, maxItems: 3, uniqueItems: true, items: label }
  const body = { count: 0, enabled: false, empty: null, label: 'safe', tags: [] }
  let origin
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, origin)
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/bounds-30.json' || url.pathname === '/bounds-31.json') {
      const legacy = url.pathname === '/bounds-30.json'
      return response.end(JSON.stringify({ openapi: legacy ? '3.0.3' : '3.1.0', info: { title: '数值边界', version: '1' }, servers: [{ url: origin }],
        paths: { '/bounds': { get: { operationId: 'read_bounds', parameters: [
          { name: 'exclusive', in: 'query', schema: { type: 'number', minimum: 1, maximum: 5,
            exclusiveMinimum: legacy ? true : 2, exclusiveMaximum: legacy ? true : 4 } },
          { name: 'inclusive', in: 'query', schema: { type: 'number', minimum: 0, maximum: 10,
            ...(legacy ? { exclusiveMinimum: false, exclusiveMaximum: false } : {}) } },
        ], responses: { 200: { description: 'ok' } } } } } }))
    }
    if (url.pathname === '/openapi.json') return response.end(JSON.stringify({ openapi: '3.1.0', info: { title: '固定无害资产预览', version: '1' }, servers: [{ url: origin }],
      components: { schemas: { AssetId: { type: 'integer', description: '固定有效资产', example: 9106, examples: [9106], default: 9106,
        enum: [9106], minimum: 9106, maximum: 9106 } } }, paths: { '/assets/{assetId}/preview': { post: { operationId: 'preview_asset', parameters: [
        { name: 'assetId', in: 'path', required: true, schema: { $ref: '#/components/schemas/AssetId', title: '原资产编号' } },
        { name: 'zero', in: 'query', example: 0, examples: { zero: { value: 0 }, two: { value: 2 }, remote: { externalValue: 'https://fixture.invalid/example' } },
          schema: { ...number, example: 2, examples: [2] } },
        { name: 'flag', in: 'query', example: false, examples: { off: { value: false }, on: { value: true } }, schema: { ...boolean, example: true, examples: [true] } },
        { name: 'maybe', in: 'query', example: null, examples: { none: { value: null }, known: { value: 'safe' } }, schema: { type: 'string', example: 'safe', default: null } },
      ], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', example: body, examples: [body], default: body,
        minProperties: 5, maxProperties: 5, required: ['count', 'enabled', 'empty', 'label', 'tags'],
        properties: { count: number, enabled: boolean, empty: nothing, label, tags } } } } }, responses: { 200: { description: 'ok' }, 404: { description: 'unknown asset' } } } } } }))
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    calls.push({ path: url.pathname, zero: url.searchParams.get('zero'), flag: url.searchParams.get('flag'), maybe: url.searchParams.get('maybe'), body: input })
    if (url.pathname !== '/assets/9106/preview') return response.writeHead(404).end(JSON.stringify({ code: 404, message: 'unknown fixture asset' }))
    const valid = request.method === 'POST' && url.searchParams.get('zero') === '0' && url.searchParams.get('flag') === 'false'
      && !url.searchParams.has('maybe') && JSON.stringify(input) === JSON.stringify(body)
    response.writeHead(valid ? 200 : 400).end(JSON.stringify(valid
      ? { code: 200, data: { assetId: 9106, simulated: true, sideEffect: false } }
      : { code: 400, message: 'invalid fixture input' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return { origin, calls, number, boolean, nothing, label, tags, body }
}

const adapters = [
  { name: '平台 OpenAPI', load: config => loadPlatform(config), call: async (source, args) => {
    const value = await callOpenApiOperation(source, 'preview_asset', args, new AbortController().signal)
    return { ok: value.ok, status: value.status, value: value.json }
  } },
  { name: 'MCP 管理器 OpenAPI', load: config => loadManager({ ...config, enabled: true, tools: { mode: 'all', names: [] } }), call: async (source, args) => {
    const value = await callOpenApiTool(source, 'preview_asset', args)
    return { ok: !value.isError, value: JSON.parse(value.content[0].text) }
  } },
]

for (const adapter of adapters) test(`${adapter.name} HTTP 发现保留示例、注解与类型，固定有效ID可调用且未知ID仍失败`, async t => {
  const f = await fixture(t), source = await adapter.load({ id: 'annotation-fixture', specUrl: `${f.origin}/openapi.json` })
  const schema = source.tools.find(tool => tool.name === 'preview_asset').inputSchema, fields = schema.properties
  assert.equal(fields.assetId.type, 'integer')
  assert.equal(fields.assetId.example, 9106)
  assert.deepEqual(fields.assetId.examples, [9106])
  assert.equal(fields.assetId.default, 9106)
  assert.deepEqual(fields.assetId.enum, [9106])
  assert.equal(fields.assetId.minimum, 9106)
  assert.equal(fields.assetId.maximum, 9106)
  assert.equal(fields.assetId.title, '原资产编号', '$ref 本地注解与目标约束同时保留')
  assert.equal(fields.zero.example, 0, '参数级零值覆盖 Schema 示例')
  assert.deepEqual(fields.zero.examples, [0, 2], '参数级 examples 只提取真实 value，保留数字类型')
  assert.equal(fields.flag.example, false, '参数级 false 不能被真值判断抹除')
  assert.deepEqual(fields.flag.examples, [false, true])
  assert.equal(fields.maybe.example, null)
  assert.equal(fields.maybe.default, null)
  assert.deepEqual(fields.maybe.examples, [null, 'safe'])
  assert.deepEqual(fields.body.example, f.body)
  assert.deepEqual(fields.body.examples, [f.body])
  assert.deepEqual(fields.body.default, f.body)
  assert.equal(fields.body.minProperties, 5)
  assert.equal(fields.body.maxProperties, 5)
  for (const [name, expected] of Object.entries({ count: f.number, enabled: f.boolean, empty: f.nothing, label: f.label })) {
    assert.deepEqual(fields.body.properties[name], expected)
  }
  assert.deepEqual(fields.body.properties.tags, f.tags)
  const args = { assetId: fields.assetId.example, zero: fields.zero.example, flag: fields.flag.example,
    maybe: fields.maybe.example, body: fields.body.example }
  const success = await adapter.call(source, args)
  assert.equal(success.ok, true)
  assert.deepEqual(success.value, { code: 200, data: { assetId: 9106, simulated: true, sideEffect: false } })
  const unknown = await adapter.call(source, { ...args, assetId: 9999 })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.value.code, 404, '未知资产不能因样例改善而放宽')
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[0], { path: '/assets/9106/preview', zero: '0', flag: 'false', maybe: null, body: f.body })
})

for (const adapter of adapters) test(`${adapter.name} HTTP 发现将 OpenAPI 3.0 布尔独占边界转为数值并保留 3.1 数值边界`, async t => {
  const f = await fixture(t)
  for (const version of ['30', '31']) {
    const source = await adapter.load({ id: `bounds-${version}`, specUrl: `${f.origin}/bounds-${version}.json` })
    const fields = source.tools.find(tool => tool.name === 'read_bounds').inputSchema.properties
    assert.deepEqual(fields.exclusive, version === '30'
      ? { type: 'number', exclusiveMinimum: 1, exclusiveMaximum: 5 }
      : { type: 'number', minimum: 1, maximum: 5, exclusiveMinimum: 2, exclusiveMaximum: 4 })
    assert.deepEqual(fields.inclusive, { type: 'number', minimum: 0, maximum: 10 }, 'false 独占标志不能传给 JSON Schema')
  }
})
