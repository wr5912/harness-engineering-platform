#!/usr/bin/env node

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'

const MAX_SNAPSHOT = 12000
let stage = 'input'
function setStage(value) {
  stage = value
  process.stderr.write(`hep-browser-stage: ${value}\n`)
}
const locatorKinds = new Set(['role', 'label', 'text', 'placeholder', 'test_id'])
const actionKinds = new Set(['click', 'fill', 'press', 'wait_for'])
const screenshotScopes = new Set(['viewport', 'full_page', 'element'])

function diagnostic(error) {
  return `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`
    .replace(/https?:\/\/\S+/g, '<目标地址>')
    .slice(0, 500)
}

function validateFrame(value) {
  if (value.frame_title !== undefined && (typeof value.frame_title !== 'string' || !value.frame_title.trim() || value.frame_title.trim().length > 240)) throw new Error('iframe 标题无效')
  if (value.frame_index !== undefined && (!Number.isInteger(value.frame_index) || value.frame_index < 0 || value.frame_index > 99 || value.frame_title === undefined)) throw new Error('frame_index 必须是 0–99 的整数，并同时提供精确的 frame_title')
}

function validateLocator(value) {
  if (!value || !locatorKinds.has(value.kind) || typeof value.value !== 'string' || !value.value.trim() || value.value.length > 240) throw new Error('页面定位器无效')
  if (Object.keys(value).some(key => !['kind', 'value', 'name', 'exact', 'frame_title', 'frame_index'].includes(key))) throw new Error('页面定位器包含不支持的字段')
  if (value.name !== undefined && (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 240)) throw new Error('页面定位器名称无效')
  if (value.exact !== undefined && typeof value.exact !== 'boolean') throw new Error('页面定位器 exact 无效')
  validateFrame(value)
}

async function input() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || typeof value.target_url !== 'string'
    || !/^https?:\/\/[^\s]+$/.test(value.target_url) || typeof value.evidence_root !== 'string'
    || !Array.isArray(value.actions) || !value.screenshot) throw new Error('检查请求格式无效')
  if (value.auth_cookie !== undefined && (!value.auth_cookie || typeof value.auth_cookie !== 'object'
    || typeof value.auth_cookie.name !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(value.auth_cookie.name)
    || typeof value.auth_cookie.value !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(value.auth_cookie.value)
    || typeof value.auth_cookie.url !== 'string' || !/^https?:\/\/[^\s]+$/.test(value.auth_cookie.url))) throw new Error('页面认证 Cookie 无效')
  if (value.actions.length > 12) throw new Error('页面操作数量超过 12 个')
  if (!Number.isInteger(value.timeout_ms) || value.timeout_ms < 1000 || value.timeout_ms > 120000) throw new Error('页面检查超时时间无效')
  for (const item of value.actions) {
    if (!item || typeof item !== 'object' || !actionKinds.has(item.action)) throw new Error('页面操作类型不受支持')
    if (item.action === 'wait_for') {
      if (typeof item.text !== 'string' || !item.text.trim() || item.text.length > 500) throw new Error('等待文本无效')
      validateFrame(item)
    } else {
      validateLocator(item.locator)
      if (item.action === 'fill' && (typeof item.value !== 'string' || item.value.length > 4096)) throw new Error('填充内容无效')
      if (item.action === 'press' && (typeof item.key !== 'string' || !item.key.trim() || item.key.length > 80)) throw new Error('按键无效')
    }
  }
  if (!screenshotScopes.has(value.screenshot.scope)) throw new Error('截图范围无效')
  if (value.screenshot.scope === 'element') validateLocator(value.screenshot.locator)
  return value
}

async function frameScope(page, value, timeout) {
  if (value.frame_title === undefined) return page
  const title = value.frame_title.trim()
  // 标题只作为精确文本传入，不拼接选择器；仅定位当前页面中的 iframe。
  const frames = page.locator('iframe').and(page.getByTitle(title, { exact: true }))
  const ambiguous = () => new Error(`iframe 标题“${title}”匹配多个对象，请显式提供 frame_index（0 起，最大 99）`)
  const count = await frames.count()
  if (value.frame_index === undefined && count > 1) throw ambiguous()
  if (value.frame_index !== undefined && count > 0 && value.frame_index >= count) throw new Error(`iframe 标题“${title}”仅匹配 ${count} 个对象，frame_index ${value.frame_index} 超出范围`)
  const selected = value.frame_index === undefined ? frames : frames.nth(value.frame_index)
  try { await selected.waitFor({ state: 'attached', timeout }) }
  catch (error) {
    if (value.frame_index === undefined && await frames.count() > 1) throw ambiguous()
    throw error
  }
  return selected.contentFrame()
}

async function locator(page, value, timeout) {
  const scope = await frameScope(page, value, timeout)
  const options = { exact: value.exact === true }
  if (value.kind === 'role') return scope.getByRole(value.value, value.name ? { name: value.name, exact: value.exact === true } : options)
  if (value.kind === 'label') return scope.getByLabel(value.value, options)
  if (value.kind === 'text') return scope.getByText(value.value, options)
  if (value.kind === 'placeholder') return scope.getByPlaceholder(value.value, options)
  if (value.kind === 'test_id') return scope.getByTestId(value.value)
  throw new Error('页面定位器类型不受支持')
}

function assertSameOrigin(page, origin) {
  if (new URL(page.url()).origin !== origin) throw new Error('页面操作跳转到了未登记的站点')
}

function safePageUrl(value) {
  const url = new URL(value)
  url.username = ''
  url.password = ''
  url.search = ''
  return url.href
}

async function snapshot(page) {
  if (typeof page.locator('body').ariaSnapshot === 'function') {
    try { return (await page.locator('body').ariaSnapshot({ timeout: 5000 })).slice(0, MAX_SNAPSHOT) } catch { /* fallback below */ }
  }
  return (await page.locator('body').innerText({ timeout: 5000 })).slice(0, MAX_SNAPSHOT)
}

async function inspect(value) {
  const evidence = value.evidence_root
  await mkdir(evidence, { recursive: true })
  const screenshotFile = 'screenshot.png'
  const traceFile = 'trace.zip'
  const actionsFile = 'actions.json'
  const snapshotFile = 'snapshot.txt'
  const resultFile = 'result.json'
  const target = new URL(value.target_url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('页面入口地址无效')
  if (value.auth_cookie && new URL(value.auth_cookie.url).origin !== target.origin) throw new Error('页面认证 Cookie 不属于目标站点')
  const browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'UTC' })
  const page = await context.newPage()
  const origin = target.origin
  try {
    if (value.auth_cookie) await context.addCookies([{ ...value.auth_cookie, httpOnly: true, sameSite: 'Strict', secure: target.protocol === 'https:' }])
    // DOM 网络快照会保存 Cookie 等请求头；可读快照单独写入 snapshot.txt。
    await context.tracing.start({ screenshots: true, snapshots: false, sources: false })
    setStage('navigation')
    await page.goto(value.target_url, { waitUntil: 'domcontentloaded', timeout: value.timeout_ms })
    assertSameOrigin(page, origin)
    if (value.auth_cookie) {
      if (new URL(page.url()).pathname !== target.pathname) throw new Error('平台登录态未生效，页面未进入指定入口')
      await page.locator('.harness-platform').waitFor({ state: 'visible', timeout: value.timeout_ms })
    }
    setStage('action')
    for (const item of value.actions) {
      if (item.action === 'wait_for') {
        const scope = await frameScope(page, item, value.timeout_ms)
        await scope.getByText(item.text, { exact: false }).waitFor({ state: 'visible', timeout: value.timeout_ms })
      } else {
        const target = await locator(page, item.locator, value.timeout_ms)
        if (item.action === 'click') await target.click({ timeout: value.timeout_ms })
        else if (item.action === 'fill') await target.fill(item.value, { timeout: value.timeout_ms })
        else if (item.action === 'press') await target.press(item.key, { timeout: value.timeout_ms })
      }
      assertSameOrigin(page, origin)
    }
    setStage('screenshot')
    if (value.screenshot.scope === 'element') await (await locator(page, value.screenshot.locator, value.timeout_ms)).screenshot({ path: join(evidence, screenshotFile), timeout: value.timeout_ms })
    else await page.screenshot({ path: join(evidence, screenshotFile), fullPage: value.screenshot.scope === 'full_page', timeout: value.timeout_ms })
    setStage('evidence')
    const text = await snapshot(page)
    await writeFile(join(evidence, actionsFile), JSON.stringify(value.actions.map(item => item.action === 'fill' ? { ...item, value: '<已填入>' } : item), null, 2))
    await writeFile(join(evidence, snapshotFile), text)
    const result = { ok: true, stage: 'completed', page_url: safePageUrl(page.url()), screenshot_file: screenshotFile, snapshot_file: snapshotFile, actions_file: actionsFile, trace_file: traceFile }
    await context.tracing.stop({ path: join(evidence, traceFile) })
    await writeFile(join(evidence, resultFile), JSON.stringify(result, null, 2))
    return { ...result, evidence: { files: [screenshotFile, snapshotFile, actionsFile, traceFile, resultFile] } }
  } catch (error) {
    const failure = { ok: false, stage, error: { code: `browser_${stage}`, message: diagnostic(error) }, evidence: { files: [] } }
    try { await context.tracing.stop({ path: join(evidence, traceFile) }); failure.evidence.files.push(traceFile) } catch { /* preserve primary failure */ }
    try { await writeFile(join(evidence, resultFile), JSON.stringify(failure, null, 2)); failure.evidence.files.push(resultFile) } catch { /* preserve primary failure */ }
    return failure
  } finally {
    await context.close()
    await browser.close()
  }
}

try {
  const value = await input()
  const result = await inspect(value)
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!result.ok) process.exitCode = 1
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, stage, error: { code: `browser_${stage}`, message: diagnostic(error) } })}\n`)
  process.exitCode = 2
}
