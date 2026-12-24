import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// 从标准输入读取本机测试账号、浏览器入口、结果路径和待核对的数据；只记录时间和请求计数。
const input = []
for await (const chunk of process.stdin) input.push(chunk)
const { url, account, browserModule, executable, out, expected, rounds = 5 } = JSON.parse(Buffer.concat(input))
const base = new URL(url)
assert.ok(base.protocol === 'http:' && base.hostname === '127.0.0.1' && base.pathname === '/hep/'
  && base.port && !base.search && !base.hash && !base.username && !base.password)
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 100)
assert.ok(expected.agentIds?.length && Number.isSafeInteger(expected.runs) && Number.isSafeInteger(expected.instances)
  && Number.isSafeInteger(expected.mcp) && typeof expected.databaseConfigured === 'boolean')

const pages = {
  home: ['首页', 'harness-home'], agents: ['智能体管理', 'harness-agents'],
  evaluation: ['评测中心', 'harness-evaluation'], instances: ['实例管理', 'harness-instances-page'],
  database: ['数据库', 'harness-database-page'],
}

function observe({ pages, expected }) {
  const time = () => performance.now()
  const rounds = window.pageTiming = []
  window.longTasks = []
  performance.setResourceTimingBufferSize(2000)
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) window.longTasks.push({ start: entry.startTime, duration: entry.duration })
  }).observe({ type: 'longtask', buffered: true })

  function start(route, began) {
    rounds.push({ route, began })
  }
  start(location.hash.split('/')[1] ?? 'home', 0)
  addEventListener('click', event => {
    const label = event.target.closest('nav button')?.textContent
    const route = Object.keys(pages).find(route => pages[route][0] === label)
    if (route) start(route, event.timeStamp)
  }, true)
  function mark(sample, key) {
    if (sample[key] !== undefined) return
    sample[key] = time() - sample.began
    requestAnimationFrame(() => requestAnimationFrame(() => { sample[key + 'Frame'] = time() - sample.began }))
  }
  function dataVisible(main, route) {
    const text = main.textContent
    switch (route) {
      case 'agents':
        return expected.agentIds.every(id => main.querySelector('#agent-list-card-' + CSS.escape(id)))
          && Boolean(main.querySelector('.agent-identity'))
      case 'evaluation':
        return text.includes(`共 ${expected.runs} 条评测记录`)
      case 'instances':
        return text.includes(`共 ${expected.instances} 条记录`)
      case 'database':
        return expected.databaseConfigured
          ? Boolean(main.querySelector('[aria-label="数据库对象"]'))
          : text.includes('数据库浏览专用账号')
      case 'home':
        return Boolean(main.querySelector('textarea:enabled'))
          && new RegExp(`MCP 已登记连接\\s*${expected.mcp}(?![0-9])`).test(main.querySelector('.harness-workspace-summary')?.textContent ?? '')
          && !main.querySelector('.harness-continue [aria-busy="true"], .harness-recent-work [aria-busy="true"]')
    }
  }
  function sample() {
    const active = rounds.at(-1)
    const page = pages[active.route]
    if (!page || location.hash.split(/[?]/)[0] !== '#/' + active.route || active.data !== undefined) return
    const main = document.querySelector('main.' + page[1])
    if (!main || main.closest('[hidden]')) return
    mark(active, 'shell')
    if (dataVisible(main, active.route)) mark(active, 'data')
  }
  new MutationObserver(sample).observe(document, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['hidden', 'disabled', 'aria-busy'],
  })
  addEventListener('hashchange', sample)
}

const module = await import(pathToFileURL(browserModule))
const browser = await (module.chromium ?? module.default.chromium).launch({
  headless: true, executablePath: executable, args: ['--no-proxy-server'],
})
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
const headers = { origin: base.origin }
const report = { version: browser.version(), base: base.href, at: new Date().toISOString(), samples: [] }
let signedIn = false
try {
  const login = await context.request.post(new URL('login', base).href, { headers, form: account, maxRedirects: 0 })
  assert.equal(login.status(), 303, '性能验证账号登录失败')
  assert.ok((await context.cookies()).length > 0, '未取得浏览器登录状态')
  signedIn = true
  const page = await context.newPage()
  await page.addInitScript(observe, { pages, expected })
  let pageErrors = 0
  page.on('pageerror', () => { pageErrors++ })
  const outgoing = []
  page.on('request', request => {
    const address = new URL(request.url())
    const endpoint = address.pathname.split('/harness-platform/')[1]
    if (address.origin === base.origin && endpoint) outgoing.push({ at: Date.now(), endpoint })
  })
  const navigate = async route => {
    await page.goto('about:blank')
    await page.goto(new URL('#/' + route, base).href, { waitUntil: 'domcontentloaded' })
  }
  const measure = async (mode, route) => {
    let failure
    try {
      await page.waitForFunction(route => window.pageTiming?.at(-1)?.route === route
        && window.pageTiming.at(-1).dataFrame !== undefined, route, { timeout: 15_000 })
      await page.waitForTimeout(550)
    } catch {
      failure = '页面未在期限内显示预期结果'
    }
    const sample = await page.evaluate(() => {
      const sample = window.pageTiming?.at(-1)
      const beganAt = performance.timeOrigin + sample?.began
      const resources = performance.getEntriesByType('resource').filter(entry => entry.startTime >= sample?.began)
      const requests = resources.map(entry => new URL(entry.name).pathname.split('/harness-platform/')[1]).filter(Boolean)
      const pluginScripts = resources.filter(entry => {
        const address = new URL(entry.name)
        return address.pathname.endsWith('/plugins/') && address.search.startsWith('??')
      }).map(entry => ({ transfer: entry.transferSize, decoded: entry.decodedBodySize, duration: entry.duration, status: entry.responseStatus }))
      return { ...sample, beganAt, transferred: resources.reduce((bytes, entry) => bytes + entry.transferSize, 0),
        requests, pluginScripts, longTasks: window.longTasks.filter(entry => entry.start >= sample?.began) }
    })
    const sent = outgoing.filter(entry => entry.at >= sample.beganAt).map(entry => entry.endpoint)
    outgoing.splice(0)
    report.samples.push({ mode, intendedRoute: route, ...sample, sent, pageErrors, ...(failure ? { failure } : {}) })
    writeFileSync(out, JSON.stringify(report, null, 2) + '\n')
    assert.equal(failure, undefined, route)
    assert.equal(pageErrors, 0)
  }
  const routes = Object.keys(pages)
  for (let round = 0; round < rounds; round++) {
    for (const route of [...routes.slice(round % routes.length), ...routes.slice(0, round % routes.length)]) {
      await navigate(route)
      await measure('direct', route)
    }
    await navigate('home')
    await measure('start', 'home')
    for (const route of ['agents', 'evaluation', 'instances', 'database', 'home']) {
      await page.getByRole('button', { name: pages[route][0], exact: true }).first().click()
      await measure('navigate', route)
    }
  }
} finally {
  try {
    if (signedIn) await context.request.post(new URL('logout', base).href, { headers, form: {}, maxRedirects: 0 })
  } finally {
    await browser.close()
  }
}
