import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { externalChecks } from './external-checks.mts'
import { repositoryContext } from './git-files.mts'
import { temporaryDirectory } from '../../tests/support/testkit.mts'
import { verifyPluginSources, type PluginSourcesLock } from './plugin-sources.mts'

function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function save(root: string, file: string, value: string) {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

const platformPackage = '@hep-platform/text-normalize'
const businessPackage = '@hep-business/report-summary'

function fixture(t: Parameters<typeof temporaryDirectory>[0]) {
  const root = temporaryDirectory(t, 'plugin-sources-')
  const lock: PluginSourcesLock = { publicPlatformPackages: [platformPackage],
    platform: { path: 'dsh-platform-plugins', origin: 'https://example.invalid/platform.git', scope: '@hep-platform', commit: '' },
    business: { path: 'manager-workspace/dsh-business-plugins', origin: 'https://example.invalid/business.git', scope: '@hep-business', commit: '' } }
  const platform = join(root, lock.platform.path), business = join(root, lock.business.path)
  const platformDir = 'packages/text/normalize', businessDir = 'packages/report/summary'
  function freeze(domain: 'platform' | 'business') {
    const source = lock[domain], checkout = join(root, source.path)
    git(checkout, 'add', '-A')
    git(checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '冻结插件来源')
    source.commit = git(checkout, 'rev-parse', 'HEAD')
  }
  function stage(domain: 'platform' | 'business', directory: string, name: string, dependencies: Record<string, string>, implementation: string) {
    const source = lock[domain], checkout = join(root, source.path)
    if (!source.commit) {
      mkdirSync(checkout, { recursive: true })
      git(checkout, 'init', '-q'); git(checkout, 'remote', 'add', 'origin', source.origin)
      save(checkout, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*/*'\n")
    }
    const pinned = Object.fromEntries(Object.entries(dependencies).map(([id, specifier]) => [id, { specifier, version: specifier }]))
    save(checkout, 'pnpm-lock.yaml', JSON.stringify({ lockfileVersion: '9.0', importers: { [directory]: { dependencies: pinned } } }))
    save(checkout, `${directory}/package.json`, JSON.stringify({ name, version: '1.0.0', exports: { '.': './index.mjs' }, dependencies }))
    save(checkout, `${directory}/index.mjs`, implementation)
    freeze(domain)
  }
  const baseExports = 'export const normalize = text => text.trim()\n'
  const useBase = `import { normalize } from '${platformPackage}'\nexport const summarize = normalize\n`
  const writePlatform = (dependencies = {}, code = baseExports) => stage('platform', platformDir, platformPackage, dependencies, code)
  const writeBusiness = (dependencies = { [platformPackage]: '1.0.0' }, code = useBase) => stage('business', businessDir, businessPackage, dependencies, code)
  function bundle(domain: 'platform' | 'business', entries: string, files: Record<string, string> = {}, patches: string | string[] = './cordis.patch.yml') {
    const [checkout, directory] = domain === 'platform' ? [platform, platformDir] : [business, businessDir]
    const path = `${directory}/package.json`
    const manifest = JSON.parse(readFileSync(join(checkout, path), 'utf8'))
    manifest.dsh = { bundle: { patch: patches } }
    save(checkout, path, JSON.stringify(manifest))
    save(checkout, `${directory}/cordis.patch.yml`, entries)
    for (const [name, content] of Object.entries(files)) save(checkout, `${directory}/${name}`, content)
    freeze(domain)
  }
  writePlatform()
  writeBusiness()
  return { root, lock, platform, business, businessDir, writePlatform, writeBusiness, freeze, bundle }
}

test('插件来源枚举发现 pnpm 工作区中的非法包路径', t => {
  const { root, lock } = fixture(t)
  const platform = join(root, lock.platform.path)
  save(platform, 'packages/text/Orphan_Package/package.json', '{"name":"@hep-platform/orphan-package","version":"1.0.0"}')
  git(platform, 'add', '-A')
  git(platform, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '登记错误的包目录')
  lock.platform.commit = git(platform, 'rev-parse', 'HEAD')
  assert.throws(() => verifyPluginSources(root, lock), /插件包目录名称无效：packages\/text\/Orphan_Package/)
})

test('七仓插件来源按各自工作树和冻结提交核对，公开平台包先于业务包', t => {
  const f = fixture(t)
  assert.deepEqual(verifyPluginSources(f.root, f.lock).dependencyOrder, [platformPackage, businessPackage])
  assert.throws(() => verifyPluginSources(f.root, { ...f.lock, business: { ...f.lock.business, commit: 'f'.repeat(40) } }), /锁定提交/)
  assert.throws(() => verifyPluginSources(f.root, { ...f.lock, publicPlatformPackages: [] }), /公开平台包/)
  git(f.business, 'remote', 'set-url', 'origin', 'https://example.invalid/foreign.git')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /来源与锁不符/)
  git(f.business, 'remote', 'set-url', 'origin', f.lock.business.origin)
  renameSync(f.business, f.business + '-detached')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /独立的实体 Git/)
})

test('拒绝反向依赖、未声明依赖、私有入口和空包登记', t => {
  const f = fixture(t)
  f.writePlatform({ [businessPackage]: '1.0.0' })
  assert.throws(() => verifyPluginSources(f.root, f.lock), /平台插件不能依赖业务插件/)
  f.writePlatform()
  f.writeBusiness({}, `import '${platformPackage}'\n`)
  assert.throws(() => verifyPluginSources(f.root, f.lock), /未声明的运行依赖/)
  f.writeBusiness({ [platformPackage]: '1.0.0' }, `import '${platformPackage}/private'\n`)
  assert.throws(() => verifyPluginSources(f.root, f.lock), /未公开的包路径/)
  f.writeBusiness()
  const lockPath = join(f.business, 'pnpm-lock.yaml')
  assert.match(readFileSync(lockPath, 'utf8'), /packages\/report\/summary/u)
  rmSync(join(f.business, f.businessDir), { recursive: true })
  git(f.business, 'add', '-A'); git(f.business, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '空包负例')
  f.lock.business.commit = git(f.business, 'rev-parse', 'HEAD')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /没有可核对的包/)
})

test('两插件仓的源码门禁覆盖标准包目录并报告 DSH 私有模块', async t => {
  const f = fixture(t)
  const check = externalChecks.find(item => item.id === 'C-EXT-01')!
  const source = "import '@deepseek-ai/dsh-system-prompt/lib/index.js'\n"
  f.writePlatform({}, source)
  f.writeBusiness({}, source)
  for (const root of [f.platform, f.business]) {
    const findings = await check.run(repositoryContext(root, 'L', false, false))
    assert.equal(findings.length, 1)
    assert.match(findings[0].path, /^packages\/.+\/index\.mjs$/u)
    assert.equal(findings[0].line, 1)
  }
})

test('插件工作流保留 PR 检查并拒绝恢复 tag 发布与人工调度', async t => {
  const f = fixture(t), check = externalChecks.find(item => item.id === 'C-EXT-01')!
  const path = '.github/workflows/plugins.yml'
  const file = join(f.platform, path)
  mkdirSync(join(f.platform, '.github/workflows'), { recursive: true })
  writeFileSync(file, 'on: {pull_request: {}}\njobs: {}\n')
  git(f.platform, 'add', path)
  const inspect = () => check.run(repositoryContext(f.platform, 'L', false, false))
  assert.deepEqual(await inspect(), [])
  for (const event of ['workflow_dispatch: {}', 'push: {tags: ["plugins-v*"]}']) {
    writeFileSync(file, `on: {${event}}\njobs: {}\n`)
    git(f.platform, 'add', path)
    const findings = await inspect()
    assert.equal(findings.length, 1)
    assert.equal(findings[0].path, path)
    assert.match(findings[0].message, /Git 签名标签/u)
  }
})

test('锁定插件源码与原生 Bundle 均使用 DSH 公开入口', t => {
  const f = fixture(t), native = '@deepseek-ai/dsh-system-prompt'
  const dependencies = { [native]: '1.0.0' }
  const patch = (entry: string) => `- insert: [{ id: prompt, name: '${entry}' }]\n`
  f.writeBusiness(dependencies, `import '${native}'\n`)
  f.bundle('business', patch(native))
  assert.doesNotThrow(() => verifyPluginSources(f.root, f.lock))
  f.writeBusiness(dependencies, `import '${native}/lib/index.js'\n`)
  assert.throws(() => verifyPluginSources(f.root, f.lock), /公开入口|私有模块/u)
  f.writeBusiness(dependencies, `import '${native}'\n`)
  f.bundle('business', patch(`${native}/internal`))
  assert.throws(() => verifyPluginSources(f.root, f.lock), /公开入口|私有模块/u)
})

test('冻结提交中的登记依赖须与 pnpm 锁的制品和来源一致', t => {
  const f = fixture(t)
  const original = JSON.parse(readFileSync(join(f.business, 'pnpm-lock.yaml'), 'utf8'))
  const lockDependency = original.importers[f.businessDir].dependencies
  for (const [replacement, expected] of [
    [undefined, /运行依赖与 pnpm 锁不一致/],
    [{ specifier: '1.0.0', version: '1.0.1' }, /pnpm 锁制品版本与登记不一致/],
    [{ specifier: '1.0.0', version: 'link:../../dsh-platform-plugins/packages/text/normalize' }, /指向仓外或未登记资产/],
  ] as const) {
    lockDependency[platformPackage] = replacement
    save(f.business, 'pnpm-lock.yaml', JSON.stringify(original))
    f.freeze('business')
    assert.throws(() => verifyPluginSources(f.root, f.lock), expected)
  }
})

test('两个插件域的公共 npm 依赖绑定标准 Runtime 精确版本', t => {
  const f = fixture(t)
  f.writePlatform({ zod: '4.6.6' }, "import { z } from 'zod'\nexport const normalize = z.string().parse\n")
  f.writeBusiness({ [platformPackage]: '1.0.0', zod: '4.6.6' }, "import { z } from 'zod'\nexport const summarize = z.string().parse\n")
  const report = verifyPluginSources(f.root, f.lock)
  assert.deepEqual(report.packages.map(item => item.sharedRuntime), [{ zod: '4.6.6' }, { zod: '4.6.6' }])
  f.writeBusiness({ zod: '4.0.0' }, "import 'zod'\n")
  assert.throws(() => verifyPluginSources(f.root, f.lock), /公共依赖需纳入标准 Runtime 锁/)
  f.writeBusiness({ 'not-in-standard-runtime': '1.0.0' }, "import 'not-in-standard-runtime'\n")
  assert.throws(() => verifyPluginSources(f.root, f.lock), /not-in-standard-runtime.*未包含/)
  f.writeBusiness({ zod: '4.6.6' }, "import 'zod'\n")
  const file = join(f.business, 'pnpm-lock.yaml')
  const local = JSON.parse(readFileSync(file, 'utf8'))
  local.importers[f.businessDir].dependencies.zod.version = '4.6.5'
  save(f.business, 'pnpm-lock.yaml', JSON.stringify(local))
  f.freeze('business')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /pnpm 锁与标准 Runtime 版本不一致/)
})

test('DSH 浏览器客户端可读取宿主 React，普通 Node 引用继续受依赖锁约束', t => {
  const f = fixture(t)
  const factory = "window.__ModuleLoader__.load({ id: 'report-view', factory(require) { const load = () => require('react'); return { load } } })\n"
  f.writeBusiness({}, factory)
  assert.deepEqual(verifyPluginSources(f.root, f.lock).dependencyOrder, [platformPackage, businessPackage])
  for (const source of [
    "import React from 'react'\n",
    "const React = require('react')\n",
    factory.replace('window.__ModuleLoader__', 'otherLoader'),
    factory.replace("require('react')", "require('unregistered-module')"),
    factory.replace('return { load }', 'function require(name) { return name }; return { load }'),
    factory.replace("() => require('react')", "require => require('react')"),
  ]) {
    f.writeBusiness({}, source)
    assert.throws(() => verifyPluginSources(f.root, f.lock), /未声明的运行依赖/, source)
  }
})

test('原生组合包读取锁定的层、包含文件及组内插件，允许公开的平台依赖', t => {
  const f = fixture(t)
  f.bundle('business', '- insert:\n    - id: include\n      name: cordis:include\n      config: { path: ./config/plugins.yml }\n', {
    'config/plugins.yml': `- id: report-plugins
  name: cordis:group
  group: true
  config:
    - id: report
      name: ../index.mjs
    - id: normalize
      name: '${platformPackage}'
    - id: native-prompt
      name: '@deepseek-ai/dsh-system-prompt'
      config: { enabled: !!js 'true' }
`,
  })
  assert.deepEqual(verifyPluginSources(f.root, f.lock).dependencyOrder, [platformPackage, businessPackage])
  assert.throws(() => verifyPluginSources(f.root, { ...f.lock, publicPlatformPackages: [] }), /公开平台包/)
})

test('组合包拒绝跨域模块、未公开子路径和未冻结的包含文件', t => {
  const f = fixture(t)
  const entry = (name: string) => `- insert:\n    - id: report\n      name: ${name}\n`
  f.bundle('platform', entry(`'${businessPackage}'`))
  assert.throws(() => verifyPluginSources(f.root, f.lock), /未声明的运行依赖/)
  f.bundle('platform', entry('./index.mjs'))
  f.bundle('business', entry(`'${platformPackage}/private'`))
  assert.throws(() => verifyPluginSources(f.root, f.lock), /未公开的包路径/)
  f.bundle('business', '- insert:\n    - id: include\n      name: cordis:include\n      config: { path: ./missing.yml }\n')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /锁定提交中的包内文件/)
  f.bundle('business', entry("!!js 'selectedPlugin'"))
  assert.throws(() => verifyPluginSources(f.root, f.lock), /可锁定的包名或包内模块/)
})

test('原生 Preset 的配置和按 ID 覆盖同样受依赖来源和公开路径约束', t => {
  const f = fixture(t)
  const patchedPreset = (name: string, override = false) => override
    ? `- id: preset-report\n  config:\n    id: report\n    plugins: [{ id: report, name: '${name}' }]\n`
    : `- insert:\n  - id: preset-report\n    name: '@deepseek-ai/dsh-agent-preset'\n    config:\n      id: report\n      plugins: [{ id: report, name: '${name}' }]\n`
  f.bundle('platform', patchedPreset(businessPackage))
  assert.throws(() => verifyPluginSources(f.root, f.lock), /未声明的运行依赖/)
  f.bundle('platform', patchedPreset(platformPackage))
  f.bundle('business', patchedPreset(platformPackage + '/private', true))
  assert.throws(() => verifyPluginSources(f.root, f.lock), /未公开的包路径/)
  f.bundle('business', patchedPreset(platformPackage, true))
  assert.deepEqual(verifyPluginSources(f.root, f.lock).dependencyOrder, [platformPackage, businessPackage])
})

test('检查有序 Patch 列表，拒绝重复入口、同列表重复 ID 和会被静默跳过的匿名覆盖', t => {
  const f = fixture(t)
  const base = '- insert: [{ id: report, name: ./index.mjs }]\n'
  const addition = '- id: report\n  disabled: false\n'
  const layers = { 'enable.patch.yml': addition }
  f.bundle('business', base, layers, ['./cordis.patch.yml', './enable.patch.yml'])
  assert.deepEqual(verifyPluginSources(f.root, f.lock).dependencyOrder, [platformPackage, businessPackage])
  f.bundle('business', base, layers, ['./cordis.patch.yml', '././cordis.patch.yml'])
  assert.throws(() => verifyPluginSources(f.root, f.lock), /Patch 重复装配/)
  f.bundle('business', '- insert: [{ id: report, name: ./index.mjs }, { id: report, name: ./index.mjs }]\n')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /重复装载 ID report/)
  f.bundle('business', '- name: ./index.mjs\n  disabled: false\n')
  assert.throws(() => verifyPluginSources(f.root, f.lock), /覆盖缺少目标 ID/)
})
