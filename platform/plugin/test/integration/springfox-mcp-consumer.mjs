// 业务插件只接收平台 MCP 链接；上游规范、认证和证书留在平台。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { build } from 'esbuild'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { managerSources } from '../../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { assertBusinessMcpBoundary } from '../../../../packages/tooling/hep-deploy/build/business-boundary.mts'

export async function verifyMcpConsumer({ directory, platformUrl, platformToken, getName, postName, body }) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const outfile = join(directory, 'standalone-plugin.mjs')
  assertBusinessMcpBoundary(await build({ entryPoints: [join(root, '../../runtime/adapters/dsh-container/standalone/plugin.mts')], outfile,
    bundle: true, metafile: true, platform: 'node', target: 'node24', format: 'esm', packages: 'bundle',
    nodePaths: [join(root, 'node_modules')], external: ['@deepseek-ai/*'], plugins: [managerSources],
    banner: { js: "import { createRequire as __standaloneCreateRequire } from 'node:module'; const require = __standaloneCreateRequire(import.meta.url);" } }))
  const standalone = await import(pathToFileURL(outfile))
  const home = join(directory, 'consumer-home'), token = 'c'.repeat(64), routes = [], disposers = []
  let http, client
  try {
    await mkdir(join(home, 'standalone'), { recursive: true })
    const connection = { id: 'springfox', enabled: true, url: platformUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${platformToken}` }], tools: { mode: 'all', names: [] } }
    await writeFile(join(home, 'standalone/config.json'), JSON.stringify({ agentId: 'springfox-test', experimentId: '',
      presetId: 'springfox-test', profilePatch: 'fixture.patch.yml', mcp: { servers: [connection], groups: [], sharedToken: token } }))
    const context = { webServer: { register: route => { routes.push(route); return () => {} }, publicPath: path => path },
      workspaceRegistry: { async create(path) { assert.equal(path, '/work/harness/workspace') } },
      connection: { requestRejection: () => undefined }, effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
      on: () => {}, provide(name, value) { this[name] = value } }
    await standalone.apply(context, { home })
    http = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname
      const route = routes.find(route => route.kind === 'exact' ? route.path === path : path.startsWith(route.path))
      if (!route) return res.writeHead(404).end()
      Promise.resolve(route.handler(req, res)).catch(error => res.writeHead(500).end(error.message))
    })
    http.listen(0, '127.0.0.1'); await once(http, 'listening')
    client = new Client({ name: 'springfox-business-consumer', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp/servers/springfox/v2`),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    const tools = (await client.listTools()).tools
    assert.deepEqual(tools.map(tool => tool.name).sort(), [getName, postName].sort())
    const parse = result => { assert.notEqual(result.isError, true, JSON.stringify(result)); return JSON.parse(result.content[0].text) }
    assert.deepEqual(parse(await client.callTool({ name: getName, arguments: { id: 17, state: 'closed', labels: ['中文 &?', 'second'] } })),
      { id: 17, state: 'closed', labels: ['中文 &?', 'second'] })
    assert.deepEqual(parse(await client.callTool({ name: postName, arguments: { body } })), body)
    return { passed: true, checks: ['business-plugin-to-platform-mcp-to-real-upstream', 'business-dependency-graph',
      'mcp-url-and-token-only', 'native-mcp-get', 'native-mcp-post'] }
  } finally {
    await client?.close()
    for (const dispose of disposers.reverse()) await dispose()
    if (http) { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)) }
  }
}
