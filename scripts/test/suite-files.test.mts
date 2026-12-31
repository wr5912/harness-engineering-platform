import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('套件拒绝已安装仓库的失效登记，程序独立检出仍能运行本仓用例', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-test-suite-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'harness-engineering-platform')
  const data = join(directory, 'harness-engineering-platform-data')
  const localTest = join(root, 'available.test.mjs')
  const externalTest = join(data, 'emergency-response.test.mjs')
  const suite = 'test-composition-runtime'
  const script = fileURLToPath(new URL('./suite-files.mts', import.meta.url))
  const register = (patterns: string[], selected = suite) => {
    writeFileSync(join(root, '.hep/checks.json'), JSON.stringify({ test_suites: { [selected]: patterns } }))
  }
  const discover = (selected = suite) => spawnSync(process.execPath, [script, root, selected], { encoding: 'utf8' })
  mkdirSync(join(root, '.hep'), { recursive: true })
  writeFileSync(localTest, '')
  register(['available.test.mjs', '../harness-engineering-platform-data/policy-response.test.mjs'])
  assert.equal(discover().stdout, localTest + '\0')
  mkdirSync(data)
  writeFileSync(externalTest, '')
  const missing = discover()
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /缺少已登记的用例：.*policy-response\.test\.mjs/)
  assert.equal(missing.stdout, '')
  register(['available.test.mjs', '../harness-engineering-platform-data/emergency-response.test.mjs'])
  assert.equal(discover().stdout, [localTest, externalTest, ''].join('\0'))
  register(['available.test.mjs', '../harness-engineering-platform-data/{emergency-response,policy-response}.test.mjs'])
  assert.match(discover().stderr, /缺少已登记的用例：.*policy-response\.test\.mjs/)
  register(['available.test.mjs', '../harness-engineering-platform-date/emergency-response.test.mjs'])
  assert.match(discover().stderr, /缺少已登记的用例：.*harness-engineering-platform-date/)
  register(['available.test.mjs', 'old.test.mjs'])
  assert.match(discover().stderr, /缺少已登记的用例：old\.test\.mjs/)
  const excluded = 'packages/runtime/hep-business-runtime/adapter/test_home_submounts.mjs'
  mkdirSync(join(root, 'packages/runtime/hep-business-runtime/adapter'), { recursive: true })
  writeFileSync(join(root, excluded), '')
  register(['available.test.mjs', excluded], 'test-runtime')
  assert.equal(discover('test-runtime').stdout, localTest + '\0')
})
