// 真实管理组件 + 文件配置存储 + 管理 HTTP 插件；仅宿主页面和第三方 HTTPS 服务为验收夹具。
// HEP_BROWSER_DRIVER=/absolute/path/to/playwright-core/index.mjs HEP_BROWSER_CDP=http://127.0.0.1:19329 node test/browser/mcp-openapi-https.mjs
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { McpConfigStore } from '../../../../packages/host/hep-mcp/contracts/configuration-store.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { writeMcpFixture } from '../../../../tests/support/mcp.mts'
import { managerSources } from '../../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { openApiEvidencePath } from '../../../../tests/support/acceptance-evidence.mts'

const { chromium } = await import(pathToFileURL(process.env.HEP_BROWSER_DRIVER).href)
const output = openApiEvidencePath('browser', process.env.HEP_BROWSER_EVIDENCE)
const directory = await mkdtemp(join(tmpdir(), 'hep-openapi-browser-')), servers = [], disposers = []
let browser, healthCalls = 0
const listen = async (server, port = 0) => {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) }); servers.push(server)
  return `${server instanceof (await import('node:https')).Server ? 'https' : 'http'}://127.0.0.1:${server.address().port}`
}
try {
  await mkdir(output, { recursive: true })
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(directory, 'node_modules'), 'dir')
  process.env.HARNESS_DSH_ENTRY ??= fileURLToPath(new URL('../../package.json', import.meta.url))
  await build({ stdin: { contents: "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'", resolveDir: fileURLToPath(new URL('../../', import.meta.url)), loader: 'ts' },
    outfile: join(directory, 'server.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const manager = await import(pathToFileURL(join(directory, 'server.mjs')))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=local-browser-acceptance',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' })
  const uploadPath = '/upload/' + 'long-path-for-wrapping-'.repeat(12)
  const upstream = await listen(createHttpsServer({ key: await readFile(join(directory, 'key.pem')), cert: await readFile(join(directory, 'cert.pem')) }, (req, res) => {
    if (new URL(req.url, 'https://localhost').pathname === '/health') {
      healthCalls++
      res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, port: Number(new URL(upstream).port) }))
    }
    const mode = new URL(req.url, 'https://localhost').searchParams.get('mode')
    const paths = { '/health': { get: { operationId: 'health', responses: { 200: { description: 'ok' } } } } }
    if (mode !== 'fixed') paths[uploadPath] = { post: { operationId: 'upload_file', consumes: ['multipart/form-data'], parameters: [{ name: 'file', in: 'formData', type: 'file', required: true }], responses: { 200: { description: 'ok' } } } }
    if (mode === 'all') delete paths['/health']
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ swagger: '2.0', info: { title: 'HTTPS UI 验收', version: '1' }, paths }))
  }), Number(process.env.HEP_OPENAPI_PORT ?? 0))
  const asset = join(directory, 'data')
  await mkdir(join(asset, 'config'), { recursive: true })
  writeMcpFixture(join(asset, 'mcp/manager.json'), { servers: [], groups: [], sharedToken: 'a'.repeat(64) })
  const store = new McpConfigStore(platformMcpConfigurationScope(asset), () => {})
  const routes = [], context = { webServer: { register: route => { routes.push(route); return () => {} }, publicPath: path => '/hep' + path },
    connection: { requestRejection: () => undefined }, effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose) }, on: () => {}, provide(name, value) { this[name] = value } }
  manager.apply(context, { servers: { get: () => store.view().value.servers }, groups: { get: () => [] }, sharedToken: { get: () => store.view().value.sharedToken } })
  await build({ stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import { Manager } from '@harness-engineering-platform/hep-mcp/manager-client';
    function Host() { const [state,setState]=React.useState(null); const read=async()=>{const value=await(await fetch('/form')).json();setState({status:'ready',writable:true,...value})};
      React.useEffect(()=>{void read()},[]); const write=async(ops,revision)=>{const result=await(await fetch('/form',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ops,revision})})).json();await read();return result};
      return <Manager form={{state}} write={write}/> }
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
  await page.getByText('已接入 1 个接口，已跳过 1 个接口。', { exact: true }).waitFor()
  assert.ok(await page.getByText('部分可用', { exact: true }).count())
  await page.getByText('查看已跳过接口（1）', { exact: true }).click()
  await page.getByText('file (formData/file)', { exact: true }).waitFor()
  await page.getByText('POST ' + uploadPath, { exact: true }).waitFor()
  await page.screenshot({ path: join(output, 'https-connected.png'), fullPage: true })
  // 在真实调试页重新发现，保持同一批诊断；GET 只作为资源也算可用接口。
  await page.getByRole('button', { name: '调试工具', exact: true }).click()
  await page.getByRole('button', { name: '发现工具与资源', exact: true }).click()
  await page.getByLabel('OpenAPI 接口解析结果', { exact: true }).getByRole('status').getByText('已接入 1 个接口，已跳过 1 个接口。', { exact: true }).waitFor()
  await page.getByText('查看已跳过接口（1）', { exact: true }).click()
  await page.getByRole('button', { name: '资源 URI', exact: true }).click()
  await page.getByRole('textbox', { name: '资源 URI', exact: true }).fill(upstream + '/health')
  await page.getByRole('button', { name: '读取资源', exact: true }).click()
  await page.getByLabel('本次调试结果', { exact: true }).getByText('调用完成', { exact: true }).waitFor()
  assert.equal(healthCalls, 1)
  assert.match(await page.getByLabel('本次调试结果', { exact: true }).innerText(), /"ok":\s*true/)
  await page.screenshot({ path: join(output, 'debug-partial.png'), fullPage: true })
  await page.getByRole('button', { name: /^MCP 服务器/ }).click()
  await page.getByRole('button', { name: '连接配置', exact: true }).click()
  await page.getByRole('combobox', { name: /^接入方式/ }).selectOption('mcp'); assert.equal(await skip.count(), 0)
  await page.getByRole('combobox', { name: /^接入方式/ }).selectOption('openapi'); assert.equal(await skip.isChecked(), true)
  for (const mode of ['all', 'fixed']) {
    await page.getByLabel('OpenAPI 接口规范地址', { exact: true }).fill(upstream + '/swagger.json?mode=' + mode)
    await page.getByRole('button', { name: '保存更改', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('[role=status]')?.textContent.includes('配置已保存'))
    assert.equal(await page.getByLabel('OpenAPI 接口解析结果', { exact: true }).count(), 0)
    await page.getByRole('button', { name: '连接测试', exact: true }).click()
    await page.getByText(mode === 'all' ? '无可用接口，已跳过 1 个接口。' : '已接入 1 个接口，已跳过 0 个接口。', { exact: true }).waitFor()
    assert.equal(await page.getByText('查看已跳过接口（1）', { exact: true }).count(), mode === 'all' ? 1 : 0)
    await page.screenshot({ path: join(output, mode + '-result.png'), fullPage: true })
  }
  await page.getByLabel('OpenAPI 接口规范地址', { exact: true }).fill(upstream + '/swagger.json')
  await page.getByRole('button', { name: '保存更改', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[role=status]')?.textContent.includes('配置已保存'))
  await page.getByRole('button', { name: '连接测试', exact: true }).click()
  await page.getByText('查看已跳过接口（1）', { exact: true }).click()
  for (const width of [1440, 768, 390]) for (const dark of [false, true]) {
    await page.setViewportSize({ width, height: 1050 })
    await page.evaluate(dark => { document.body.toggleAttribute('data-ds-dark-theme', dark); document.body.style.cssText = dark ? '--hep-text:#e1e7ef;--hep-muted:#a3b0c2;--hep-border:#40516a;--hep-surface:#182232;--hep-surface-muted:#202d40;background:#111923' : '' }, dark)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `overflow: ${width}/${dark}`)
    await page.screenshot({ path: join(output, `${width}-${dark ? 'dark' : 'light'}.png`), fullPage: true })
  }
  assert.deepEqual(errors, [])
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, upstream, healthCalls, checks: ['create', 'skip-verification-default', 'explicit-strict', 'save-reread', 'certificate-reason', 'edit-tls', 'https-discovery', 'partial-operations', 'skip-details', 'debug-diagnostics', 'debug-real-resource-call', 'no-available-operations', 'stale-diagnostics-cleared', 'type-switch', '1440-768-390-light-dark-no-overflow'], browserErrors: errors }, null, 2) + '\n')
  console.log(JSON.stringify({ passed: true, evidence: output }))
  await page.close()
} finally {
  await browser?.close()
  for (const dispose of disposers.reverse()) await dispose()
  for (const server of servers.reverse()) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(directory, { recursive: true, force: true })
}
