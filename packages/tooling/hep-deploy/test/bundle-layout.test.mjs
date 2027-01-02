import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { deployToolDirectory, deployToolDirectoryForManifest, deployToolLayout, legacyDeployToolDirectory, programCliLayout, programDeployLayout } from '../bundle-layout.mts'
import { readManifest, writeManifest } from '../manifest.mts'

test('安装清单通过明示的布局读回历史和当前部署工具', () => {
  const v1 = packageInfo => ({ schemaVersion: 1, package: packageInfo })
  assert.equal(deployToolDirectoryForManifest(v1({ cliLayout: 'apps-cli-v1' })), legacyDeployToolDirectory)
  assert.equal(deployToolDirectoryForManifest(v1({ deployLayout: deployToolLayout })), deployToolDirectory)
  assert.throws(() => deployToolDirectoryForManifest(v1({ deployLayout: null })), /布局无效/)
  assert.throws(() => deployToolDirectoryForManifest({ schemaVersion: 2, package: {} }), /清单版本/)
})

test('安装清单紧凑写入，逐文件摘要和 UTF-8 路径均可读回', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-deploy-manifest-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'manifest.json')
  const manifest = {
    schemaVersion: 1, package: { arch: 'amd64' }, runtime: {},
    files: [{ path: '资料/带空格.txt', type: 'file', size: 12, sha256: 'a'.repeat(64), mode: 0o644 }],
  }
  writeManifest(path, manifest)
  assert.equal(readFileSync(path, 'utf8'), JSON.stringify(manifest) + '\n')
  assert.deepEqual(readManifest(path), manifest)
})

test('源码要求当前包，固定历史可回读，混合和缺件均拒绝', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-deploy-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (directory, file, contents = '') => {
    const path = join(root, directory, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  for (const entry of ['cli.mts', 'install.sh']) write(legacyDeployToolDirectory, entry)
  assert.equal(programDeployLayout(root, true), undefined)
  assert.throws(() => programDeployLayout(root), /声明的部署工具/)
  for (const entry of ['cli.mts', 'install.sh']) write(deployToolDirectory, entry)
  assert.throws(() => programDeployLayout(root, true), /独立部署工具包缺件或同时含旧实现/)
  write(deployToolDirectory, 'package.json', '{"name":"@harness-engineering-platform/hep-deploy"}')
  assert.throws(() => programDeployLayout(root, true), /同时含旧实现/)
  rmSync(join(root, legacyDeployToolDirectory), { recursive: true })
  assert.equal(programDeployLayout(root), deployToolLayout)
  write(legacyDeployToolDirectory, 'unpack.mts')
  assert.throws(() => programDeployLayout(root, true), /同时含旧实现/)
  rmSync(join(root, legacyDeployToolDirectory), { recursive: true })
  rmSync(join(root, deployToolDirectory, 'cli.mts'))
  assert.throws(() => programDeployLayout(root, true), /独立部署工具包缺件/)
})

test('CLI 布局可读取历史分派并核对当前数据对账入口和退役路径', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-cli-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = fileURLToPath(new URL('../../../../', import.meta.url))
  const copy = path => {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(program, path), target)
  }
  for (const path of ['packages/tooling/hep-deploy/platform-support/hep', 'apps/cli/hep', 'apps/cli/hep.mts', 'apps/cli/package.json']) copy(path)
  const descriptorFile = join(root, 'apps/cli/package.json')
  const descriptor = JSON.parse(readFileSync(descriptorFile, 'utf8'))
  delete descriptor.exports['./evaluation-io']
  delete descriptor.exports['./paths']
  writeFileSync(descriptorFile, JSON.stringify(descriptor))
  const launcher = join(root, 'apps/cli/hep.mts')
  const domainImports = [['business-reconcile', 'business-import'], ['evaluation-maintenance', 'evaluation-import']]
  const routeFiles = ['agent.mts', 'data-reconcile.mts', ...domainImports.map(([name]) => name + '.mts')]
  const routes = readFileSync(launcher, 'utf8').split('\n')
    .filter(line => routeFiles.some(file => line.includes(`join(CLI_ROOT, '${file}')`))).join('\n')
  writeFileSync(launcher, routes)
  assert.throws(() => programCliLayout(root), /缺少可执行 CLI/)
  copy('apps/cli/retired-instance.mts')
  assert.throws(() => programCliLayout(root), /实例登记 CLI 入口缺失/)
  copy('apps/cli/instance-io.mts')
  delete descriptor.exports['./instance-io']
  writeFileSync(descriptorFile, JSON.stringify(descriptor))
  assert.throws(() => programCliLayout(root), /实例登记 CLI 入口未声明/)
  descriptor.exports['./instance-io'] = './instance-io.mts'
  writeFileSync(descriptorFile, JSON.stringify(descriptor))
  for (const [name, previous] of domainImports) {
    assert.throws(() => programCliLayout(root), { message: `CLI 的 ${name}.mts 入口缺件或同时含旧实现` })
    copy(`apps/cli/${name}.mts`)
  }
  assert.throws(() => programCliLayout(root), /智能体入口缺件/)
  copy('apps/cli/agent.mts')
  assert.throws(() => programCliLayout(root), /智能体入口缺件/)
  copy('apps/cli/agent-management.mts')
  assert.throws(() => programCliLayout(root), /数据对账入口缺失/)
  copy('apps/cli/data-reconcile.mts')
  assert.equal(programCliLayout(root), 'apps-cli-v2')
  let historicalRoutes = routes
  for (const [name, previous] of domainImports) {
    const oldEntry = join(root, `packages/tooling/hep-deploy/platform-support/store/${previous}-cli.mts`)
    mkdirSync(dirname(oldEntry), { recursive: true })
    writeFileSync(oldEntry, 'export {}\n')
    assert.throws(() => programCliLayout(root), { message: `CLI 的 ${name}.mts 入口缺件或同时含旧实现` })
    rmSync(join(root, `apps/cli/${name}.mts`))
    historicalRoutes = historicalRoutes.replaceAll(`join(CLI_ROOT, '${name}.mts')`, `join(PLATFORM_ROOT, 'store/${previous}-cli.mts')`)
    writeFileSync(launcher, historicalRoutes)
  }
  assert.equal(programCliLayout(root), 'apps-cli-v2')
  const old = join(root, 'packages/tooling/hep-deploy/platform-support/store/audit-import-cli.mts')
  mkdirSync(dirname(old), { recursive: true })
  writeFileSync(old, 'export {}\n')
  assert.throws(() => programCliLayout(root), /已退役的数据导入入口/)
  rmSync(old)
  writeFileSync(join(root, 'apps/cli/hep.mts'), "import './retired-instance.mts'\n")
  rmSync(join(root, 'apps/cli/agent.mts'))
  rmSync(join(root, 'apps/cli/agent-management.mts'))
  assert.throws(() => programCliLayout(root), /数据对账入口缺失/)
  rmSync(join(root, 'apps/cli/data-reconcile.mts'))
  assert.equal(programCliLayout(root), 'apps-cli-v1')
})

test('CLI 冷入口布局核对当前声明和文件，旧程序根可按原件读取', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-cli-cold-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const launcher = join(root, 'apps/cli/hep.mts')
  const descriptor = join(root, 'apps/cli/package.json')
  mkdirSync(dirname(launcher), { recursive: true })
  mkdirSync(join(root, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  writeFileSync(join(root, 'packages/tooling/hep-deploy/platform-support/hep'), '#!/bin/sh\nexec /apps/cli/hep\n', { mode: 0o755 })
  writeFileSync(join(root, 'apps/cli/hep'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(join(root, 'apps/cli/retired-instance.mts'), 'export {}')
  writeFileSync(launcher, "join(PLATFORM_ROOT, 'paths-cli.mts')")
  writeFileSync(descriptor, '{}')
  const oldPaths = join(root, 'platform/paths-cli.mts')
  const oldEvaluation = join(root, 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts')
  mkdirSync(dirname(oldPaths), { recursive: true })
  writeFileSync(oldPaths, 'export {}')
  writeFileSync(oldEvaluation, 'export {}')
  assert.equal(programCliLayout(root), 'apps-cli-v1')

  writeFileSync(descriptor, JSON.stringify({ exports: { './evaluation-io': './evaluation-io.mts', './paths': './paths.mts' } }))
  writeFileSync(launcher, "join(CLI_ROOT, 'paths.mts')")
  assert.throws(() => programCliLayout(root), /评测存储 CLI 入口缺失/)
  writeFileSync(join(root, 'apps/cli/evaluation-io.mts'), 'export {}')
  assert.throws(() => programCliLayout(root), /评测存储 CLI.*退役路径/)
  rmSync(oldEvaluation)
  assert.throws(() => programCliLayout(root), /工作区路径 CLI.*缺件/)
  writeFileSync(join(root, 'apps/cli/paths.mts'), 'export {}')
  assert.throws(() => programCliLayout(root), /历史路径入口须原样转发/)
  writeFileSync(oldPaths, "import '../apps/cli/paths.mts'\n")
  assert.equal(programCliLayout(root), 'apps-cli-v1')
  rmSync(oldPaths)
  assert.equal(programCliLayout(root), 'apps-cli-v1')
})
