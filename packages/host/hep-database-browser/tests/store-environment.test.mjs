import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('工作台通过自身锁定依赖读取数据库配置，凭据入口不加载数据库驱动', async t => {
  const entry = new URL('../contracts/store-environment.ts', import.meta.url)
  const ownPeers = new URL('../node_modules/', import.meta.url)
  const imports = new Set()
  const hook = registerHooks({
    resolve(specifier, context, next) {
      assert.doesNotMatch(specifier, /^(?:kysely|pg)(?:\/|$)/u, '读取工作台凭据时不应解析数据库驱动')
      const result = next(specifier, context)
      if (context.parentURL === entry.href && specifier.startsWith('@harness-engineering-platform/')) {
        const owner = specifier.split('/').slice(0, 2).join('/')
        const installedPeer = realpathSync(new URL(owner, ownPeers))
        assert.ok(fileURLToPath(result.url).startsWith(installedPeer + sep), specifier)
        imports.add(specifier)
      }
      return result
    },
  })
  t.after(() => hook.deregister())
  const { browserConnectionCredentials } = await import(entry.href)
  assert.deepEqual([...imports].sort(), [
    '@harness-engineering-platform/hep-context/environment',
    '@harness-engineering-platform/hep-persistence-postgres/postgres-credentials',
  ])

  const root = mkdtempSync(join(tmpdir(), 'hep-browser-credentials-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'config')
  const application = join(root, 'application')
  const browser = join(root, 'browser')
  mkdirSync(folder)
  const env = join(folder, 'hep-platform.env')
  assert.deepEqual(browserConnectionCredentials(root), { state: 'unconfigured' })
  writeFileSync(env, `HEP_DATABASE_URL_FILE=${application}\nHEP_DATABASE_BROWSER_URL_FILE=${browser}\n`)
  assert.deepEqual(browserConnectionCredentials(root), { state: 'invalid' })

  const appUrl = 'postgresql://fixture@localhost/example'
  const browserUrl = 'postgres:///example?host=%2Ftmp%2Fsynthetic-postgres'
  writeFileSync(application, appUrl + '\n', { mode: 0o600 })
  writeFileSync(browser, browserUrl + '\n', { mode: 0o600 })
  assert.deepEqual(browserConnectionCredentials(root), { state: 'ready', application: appUrl, browser: browserUrl })

  chmodSync(browser, 0o644)
  assert.deepEqual(browserConnectionCredentials(root), { state: 'invalid' })
  chmodSync(browser, 0o600)
  writeFileSync(browser, 'https://fixture.invalid/example')
  assert.deepEqual(browserConnectionCredentials(root), { state: 'invalid' })
})
