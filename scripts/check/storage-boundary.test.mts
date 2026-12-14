import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { repositoryContext } from './git-files.mts'
import { rules } from './rules.mts'

test('C-SSOT-06 放行正确忽略的本地依赖，在 H 与 L 拒绝进入 Git 的缓存', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-check-storage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  const put = (path: string, bytes: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), bytes)
  }
  const check = rules.find(item => item.id === 'C-SSOT-06')!
  git('init', '-q')
  put('.gitignore', 'node_modules/\n/.tmp/\n/.hep/state/\n/.hep/cache/\n/.hep/toolchain/\n/.hep/operations/\n/.hep/evidence/\n/.hep/releases/\ndist/\nlib/\nartifacts/\nevidence/\nscreenshots/\n*.log\n*.tsbuildinfo\n')
  put('packages/test/node_modules/example/index.js', '')
  put('.hep/state/cache/receipt.json', '{}')
  git('add', '.gitignore')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '测试仓库')
  assert.deepEqual(await check.run(repositoryContext(root, 'L', false, false)), [])
  git('add', '-f', 'packages/test/node_modules/example/index.js', '.hep/state/cache/receipt.json')
  for (const point of ['H', 'L'] as const) {
    const violations = await check.run(repositoryContext(root, point, true, false))
    assert.deepEqual(violations.map(item => item.path).sort(), ['.hep/state/cache/receipt.json', 'packages/test/node_modules/example/index.js'])
  }
  put('.gitignore', '.hep/state/\n')
  const violations = await check.run(repositoryContext(root, 'L', false, false))
  assert.ok(violations.some(item => item.path === '.gitignore' && item.message.includes('node_modules/')))
})
