// 真实管理组件 + 文件配置存储 + 管理 HTTP 插件；仅宿主页面和第三方 HTTPS 服务为验收夹具。
// HEP_BROWSER_DRIVER=/absolute/path/to/playwright-core/index.mjs HEP_BROWSER_CDP=http://127.0.0.1:19329 node test/browser/mcp-openapi-https.mjs
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { McpConfigStore } from '../../src/mcp/store.ts'
import { mcpCredentialPaths } from '../../src/mcp/credential-path.ts'
import { managerSources } from '../../build.mjs'

const { chromium } = await import(pathToFileURL(process.env.HEP_BROWSER_DRIVER).href)
const output = resolve(process.env.HEP_BROWSER_EVIDENCE ?? 'test/evidence/mcp-openapi-https-20261117/browser')
const directory = await mkdtemp(join(tmpdir(), 'hep-openapi-browser-')), servers = []
let browser
const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server)
  return `${server instanceof (await import('node:https')).Server ? 'https' : 'http'}://127.0.0.1:${server.address().port}`
}
try {
  await mkdir(output, { recursive: true })
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(directory, 'node_modules'), 'dir')
  process.env.HARNESS_DSH_ENTRY ??= fileURLToPath(new URL('../../package.json', import.meta.url))
  await build({ stdin: { contents: "export * from 'harness-mcp-manager-server'", resolveDir: fileURLToPath(new URL('../../', import.meta.url)), loader: 'ts' },
    outfile: join(directory, 'server.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const manager = await import(pathToFileURL(join(directory, 'server.mjs')))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=local-browser-acceptance',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' })
  const upstream = await listen(createHttpsServer({ key: await readFile(join(directory, 'key.pem')), cert: await readFile(join(directory, 'cert.pem')) }, (_req, res) => {
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ swagger: '2.0', info: { title: 'HTTPS UI 验收', version: '1' },
      paths: { '/health': { get: { operationId: 'health', responses: { 200: { description: 'ok' } } } } } }))
  }))
  const asset = join(directory, 'data'), credentials = mcpCredentialPaths(asset)
  await mkdir(join(asset, 'config'), { recursive: true }); await mkdir(credentials.directory, { recursive: true })
  await writeFile(join(asset, 'config/mcp-manager.json'), JSON.stringify({ schemaVersion: 1, servers: [], groups: [] }))
  await writeFile(credentials.file, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {} }), { mode: 0o600 })
  const store = new McpConfigStore(asset, () => {})
  const routes = [], context = { webServer: { register: route => { routes.push(route); return () => {} }, publicPath: path => '/hep' + path },
    connection: { requestRejection: () => undefined }, effect: fn => fn(), on: () => {}, provide(name, value) { this[name] = value } }
  manager.apply(context, { servers: { get: () => store.view().value.servers }, groups: { get: () => [] }, sharedToken: { get: () => store.view().value.sharedToken } })
  await build({ stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import { Manager } from 'harness-mcp-manager-client';
    function Host() { const [state,setState]=React.useState(null); const read=async()=>{const value=await(await fetch('/form')).json();setState({status:'ready',writable:true,...value})};
      React.useEffect(()=>{void read()},[]); const write=async(ops,revision)=>{const result=await(await fetch('/form',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ops,revision})})).json();await read();return result};
      return <Manager view="servers" form={{state}} write={write}/> }
    createRoot(document.getElementById('root')).render(<Host/>);`, resolveDir: fileURLToPath(new URL('../../', import.meta.url)), loader: 'tsx' },
    outfile: join(directory, 'client.js'), bundle: true, platform: 'browser', format: 'iife', nodePaths: [fileURLToPath(new URL('../../node_modules', import.meta.url))], define: { 'process.env.NODE_ENV': '"production"' }, plugins: [managerSources] })
  const origin = await listen(createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname
      if (path === '/') return res.end('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP HTTPS acceptance</title><div id="root"></div><script src="/client.js"></script></html>')
      if (path === '/client.js') { res.setHeader('content-type', 'application/javascript'); return res.end(await readFile(join(directory, 'client.js'))) }
      if (path === '/form') {
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET') return res.end(JSON.stringify(store.view()))
        let body = ''; for await (const chunk of req) body += chunk
        const { ops, revision } = JSON.parse(body)
        return res.end(JSON.stringify({ ok: true, value: store.mutate(ops, revision) }))
      }
      const route = routes.find(route => route.kind === 'exact' ? route.path === path : path.startsWith(route.path))
      if (route) return await route.handler(req, res)
      res.writeHead(404).end()
    } catch (error) { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message })) }
  }))
  browser = await chromium.connectOverCDP(process.env.HEP_BROWSER_CDP ?? 'http://127.0.0.1:19329')
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } }), errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  await page.getByRole('button', { name: '＋ 新增服务器', exact: true }).click()
  await page.getByLabel('ID', { exact: true }).fill('https-check')
  await page.getByLabel('OpenAPI 接口规范地址', { exact: true }).fill(upstream + '/swagger.json')
  const skip = page.getByRole('checkbox', { name: '忽略 HTTPS 证书校验（等同 curl -k）' })
  assert.equal(await skip.isChecked(), true)
  await page.getByRole('button', { name: '保存更改', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[role=status]')?.textContent.includes('配置已保存'))
  assert.equal(store.view().value.servers[0].insecureSkipVerify, true)
  await page.reload(); await page.getByRole('button', { name: '连接配置', exact: true }).click()
  assert.equal(await skip.isChecked(), true)
  await skip.uncheck()
  await page.getByRole('button', { name: '保存更改', exact: true }).click()
  await page.getByRole('button', { name: '保存更改', exact: true }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('[role=status]')?.textContent.includes('配置已保存'))
  assert.equal(store.view().value.servers[0].insecureSkipVerify, false)
  await page.reload(); await page.getByRole('button', { name: '连接配置', exact: true }).click()
  assert.equal(await skip.isChecked(), false)
  await page.getByRole('button', { name: '连接测试', exact: true }).click()
  await page.waitForFunction(() => document.body.textContent.includes('DEPTH_ZERO_SELF_SIGNED_CERT'))
  await page.screenshot({ path: join(output, 'strict-certificate-error.png'), fullPage: true })
  await skip.check(); await page.getByRole('button', { name: '保存更改', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[role=status]')?.textContent.includes('配置已保存'))
  assert.equal(store.view().value.servers[0].insecureSkipVerify, true)
  await page.reload(); await page.getByRole('button', { name: '连接配置', exact: true }).click()
  assert.equal(await skip.isChecked(), true)
  await page.getByRole('button', { name: '连接测试', exact: true }).click()
  await page.waitForFunction(() => document.body.textContent.includes('规范已读取'))
  await page.screenshot({ path: join(output, 'https-connected.png'), fullPage: true })
  await page.getByRole('button', { name: '连接配置', exact: true }).click()
  await page.getByRole('combobox', { name: /^接入方式/ }).selectOption('mcp'); assert.equal(await skip.count(), 0)
  await page.getByRole('combobox', { name: /^接入方式/ }).selectOption('openapi'); assert.equal(await skip.isChecked(), true)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', ''); document.body.style.cssText = '--hep-text:#e1e7ef;--hep-muted:#a3b0c2;--hep-border:#40516a;--hep-surface:#182232;--hep-surface-muted:#202d40; background:#111923' })
  await page.screenshot({ path: join(output, 'mobile-dark.png'), fullPage: true })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
  assert.equal(overflow, false); assert.deepEqual(errors, [])
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, checks: ['create', 'skip-verification-default', 'explicit-strict', 'save-reread', 'certificate-reason', 'edit-tls', 'https-discovery', 'type-switch', 'mobile-dark-no-overflow'], browserErrors: errors }, null, 2) + '\n')
  console.log(JSON.stringify({ passed: true, evidence: output }))
  await page.close()
} finally {
  await browser?.close()
  for (const server of servers.reverse()) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(directory, { recursive: true, force: true })
}
