import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { repositoryContext } from '../../../../../scripts/check/git-files.mts'
import { rules } from '../../../../../scripts/check/rules.mts'
import { inspectLayout } from '../../../../host/hep-context/contracts/directory-layout.ts'

test('版本检查和实体目录合同分别核对 Git 内容及本地布局', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-storage-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q')
  writeFileSync(join(root, '.gitignore'), [
    '.local/', 'node_modules/', '/.tmp/', '/.hep/state/', '/.hep/cache/', '/.hep/toolchain/', '/.hep/operations/',
    '/.hep/evidence/', '/.hep/releases/', 'dist/', 'lib/', 'artifacts/', 'evidence/', 'screenshots/', '*.log', '*.tsbuildinfo', '',
  ].join('\n'))
  git('add', '.gitignore')
  const archived = 'reports/evidence/previous.log'
  mkdirSync(join(root, 'reports/evidence'), { recursive: true })
  writeFileSync(join(root, archived), '已归档回执')
  git('add', '-f', archived)
  const check = rules.find(rule => rule.id === 'C-SSOT-06')!
  const staged = () => check.run(repositoryContext(root, 'H', true, false))
  assert.deepEqual((await staged()).map(item => item.path), [archived])
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '初始化检查夹具')
  for (const dir of ['.local/check-tools', 'mcp/.local/runtime', '.hep/state/check-tools', '.tmp/work']) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  assert.deepEqual(await staged(), [])
  const live = () => check.run(repositoryContext(root, 'L', false, false))
  assert.deepEqual(await live(), [])
  const program = join(root, 'harness-engineering-platform')
  mkdirSync(join(program, '.local/check-tools'), { recursive: true })
  assert.ok(inspectLayout(root).issues.some(item => item.path === 'harness-engineering-platform/.local'))
  rmSync(join(root, '.local'), { recursive: true })
  rmSync(join(root, 'mcp/.local'), { recursive: true })
  assert.deepEqual(await live(), [])
})

test('端口约束保留已冻结 Run 输入并检查当前配置', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-port-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['-C', root, 'init', '-q'])
  const frozen = 'evolution/runs/run-5d812252-7042-481a-8e7d-aecc5010453a/inputs.lock.json'
  for (const path of [frozen, 'config/site.json']) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), '{"origin":"http://localhost:18500"}\n')
  }
  const check = rules.find(rule => rule.id === 'C-PORT-01')!
  const findings = await check.run(repositoryContext(root, 'L', false, false))
  assert.deepEqual(findings.map(item => item.path), ['config/site.json'])
})
