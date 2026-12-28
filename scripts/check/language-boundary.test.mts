import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { pluginCatalogSourcePath } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { repositoryContext } from './git-files.mts'
import { languageBoundary } from './language-boundary.mts'
import type { Context } from './types.mts'

function check(point: Context['point'], sources: Record<string, string>, added = Object.keys(sources)) {
  const files = Object.keys(sources)
  return languageBoundary.run({
    root: '/fixture', point, files, allFiles: files, added: new Set(added),
    size: path => Buffer.byteLength(sources[path] ?? ''),
    read: path => Object.hasOwn(sources, path) ? Buffer.from(sources[path]) : undefined,
    git: () => { throw new Error('语言检查无需执行 Git') },
  })
}

test('语言门禁识别新增 Python 工具及无扩展名解释器入口', async () => {
  const findings = await check('H', {
    'apps/cli/extra.py': 'print(1)',
    'tools/scan': '#!/usr/bin/env -S python3 -I\nprint(1)',
    'mcp/tests/test-source.py': 'def test_fixture(): pass',
    'skills/example/scripts/scan-tool.py': 'print(1)',
    'scripts/test/run': '#!/usr/bin/env bash\nexec node test.mts',
    'tools/check-agents.mts': 'export {}',
    'packages/host/hep-mcp/resources/lfx/server.py': 'import lfx',
    'examples/cross-framework/fixtures/agent-migration/agentscope/agent.py': 'import agentscope',
    'examples/cross-framework/fixtures/agent-migration/agentscope/version_tool.py': 'def total(): return 0',
    'examples/cross-framework/fixtures/agent-migration/agentscope/extra-tool.py': 'print(1)',
    'packages/tooling/hep-deploy/platform-support/plugin/test/fixtures/agent-migration/agentscope/agent.py': 'import agentscope',
  })
  assert.deepEqual(findings.map(item => item.path),
    ['apps/cli/extra.py', 'tools/scan', 'mcp/tests/test-source.py', 'skills/example/scripts/scan-tool.py',
      'examples/cross-framework/fixtures/agent-migration/agentscope/extra-tool.py',
      'packages/tooling/hep-deploy/platform-support/plugin/test/fixtures/agent-migration/agentscope/agent.py'])
})

test('程序仓语言门禁在三个执行点核对已有 Python 文件的归属', async () => {
  const assets = {
    [pluginCatalogSourcePath]: '{"nodes":[]}',
    'packages/host/hep-mcp/src/legacy-tool.py': 'print(1)',
    'scripts/generate-records': '#!/usr/bin/env -S python3 -I\nprint(1)',
    'packages/host/hep-compute-variants/assets/kev-data/upstream/split_data.py': 'import argparse',
    'packages/host/hep-compute-variants/assets/kev-data/upstream/other.py': 'print(1)',
    'packages/host/hep-mcp/resources/lfx/server.py': 'import lfx',
    'packages/host/hep-mcp/resources/lfx/hep_lfx.py': 'import lfx',
    'packages/host/hep-mcp/tests/lfx/test_runtime.py': 'import lfx',
    'packages/host/hep-mcp/tests/lfx/flow_fixtures.py': 'import lfx',
    'packages/host/hep-mcp/resources/lfx/test-helper.py': 'import lfx',
    'examples/cross-framework/fixtures/agent-migration/agentscope/agent.py': 'import agentscope',
  }
  for (const point of ['H', 'L', 'B'] as const) {
    assert.deepEqual((await check(point, assets, [])).map(item => item.path), [
      'packages/host/hep-mcp/src/legacy-tool.py', 'scripts/generate-records', 'packages/host/hep-compute-variants/assets/kev-data/upstream/other.py',
      'packages/host/hep-mcp/tests/lfx/test_runtime.py', 'packages/host/hep-mcp/tests/lfx/flow_fixtures.py',
      'packages/host/hep-mcp/resources/lfx/test-helper.py',
    ])
  }
})

test('数据仓语言门禁核对登记的 LFX Python 模块和原生测试夹具', async () => {
  const prohibited = {
    'mcp/compositions/demo/src/new-tool.py': '',
    'mcp/tests/asset-discovery/test_extra.py': 'def test_extra(): pass',
    'mcp/tests/asset-discovery/test_lfx.py': 'import lfx',
    'mcp/extensions/demo/bin/check': '#!/usr/bin/env -S python3 -I\nprint(1)',
    'mcp/shared/demo/helpers.py': 'print(1)',
  }
  const files = {
    ...prohibited,
    'mcp/compositions/demo/flow.json': JSON.stringify({ metadata: { hep: { modules: {
      own: 'src/registered.py', common: '@mcp/shared/demo/registered.py',
    } } } }),
    'mcp/compositions/demo/src/registered.py': 'value = 1',
    'mcp/shared/demo/registered.py': 'value = 2',
    'mcp/shared/demo/tests/fixtures/receipt.py': 'def receipt(): return {}',
    'mcp/tests/demo/fixtures/receipt.py': 'def receipt(): return {}',
    'mcp/tests/asset-discovery/discovery-graph.test.mts': 'import test from "node:test"',
    'mcp/compositions/demo/src/index.ts': 'export {}',
    'mcp/compositions/demo/versions/1/bundle.json': '{}',
  }
  const dataFiles = { 'mcp/compositions.json': '{"schema_version":"2.0","compositions":[]}', ...files }
  for (const point of ['H', 'L', 'B'] as const) {
    assert.deepEqual((await check(point, dataFiles)).map(item => item.path), Object.keys(prohibited), point)
    assert.deepEqual((await check(point, dataFiles, [])).map(item => item.path), Object.keys(prohibited), point)
    assert.deepEqual(await check(point, files, []), [], point)
  }
})

test('语言门禁阻断已切换的工具恢复 Python 双入口', async () => {
  const old = 'mcp/validate_sources.py', current = 'mcp/validate-sources.mts'
  assert.deepEqual(await check('L', { [old]: 'print(1)' }), [])
  for (const point of ['L', 'B'] as const) {
    const findings = await check(point, { [old]: 'print(1)', [current]: 'export {}' })
    assert.deepEqual(findings.map(item => item.path), [old])
  }
})

test('语言门禁阻断已迁移的预构建 Python 测试重新登记', async () => {
  const old = 'platform/test_prebuilt_prepare.py'
  const findings = await check('L', { [old]: 'def test_old(): pass', 'packages/tooling/hep-deploy/test/profile/prepare.test.mts': 'export {}' })
  assert.deepEqual(findings.map(item => item.path), [old])
})

test('语言门禁阻断旧 LFX Python 冒烟重新登记，保留原生桥接', async () => {
  const old = 'packages/tooling/hep-deploy/platform-support/mcp/lfx/smoke.py', current = 'tests/platform/hep-mcp/mcp-lfx-assets.test.mjs'
  const legacy = 'packages/tooling/hep-deploy/platform-support/mcp/lfx/server.py', owned = 'packages/host/hep-mcp/resources/lfx/server.py'
  const findings = await check('L', { [old]: 'import lfx', [current]: 'export {}', [legacy]: 'import lfx', [owned]: 'import lfx' })
  assert.deepEqual(findings.map(item => item.path), [old, legacy])
})

test('提交点按暂存内容核对 LFX 兼容链接，日常检查按工作树核对', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-lfx-language-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const legacy = 'packages/tooling/hep-deploy/platform-support/mcp/lfx/server.py', owned = 'packages/host/hep-mcp/resources/lfx/server.py'
  const relativeTarget = relative(dirname(legacy), owned)
  const oldPath = join(root, legacy)
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q')
  for (const path of [legacy, owned]) mkdirSync(join(root, dirname(path)), { recursive: true })
  writeFileSync(join(root, owned), 'import lfx\n')
  writeFileSync(oldPath, relativeTarget)
  git('add', '--', legacy, owned)
  rmSync(oldPath)
  symlinkSync(relativeTarget, oldPath)
  assert.equal(readFileSync(oldPath, 'utf8'), 'import lfx\n')
  const evaluated = async (point: Context['point']) =>
    (await languageBoundary.run(repositoryContext(root, point, false, false))).map(item => item.path)
  assert.deepEqual(await evaluated('H'), [legacy])
  git('add', '--', legacy)
  rmSync(oldPath)
  writeFileSync(oldPath, 'print(1)\n')
  assert.deepEqual(await evaluated('H'), [])
  assert.deepEqual(await evaluated('L'), [legacy])
})

test('已退役的 LFX 模块和依赖锁禁止恢复为链接', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-lfx-retired-links-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = ['hep_lfx.py', 'requirements.txt']
  const historical = 'packages/tooling/hep-deploy/platform-support/mcp/lfx/', owner = 'packages/host/hep-mcp/resources/lfx/'
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q')
  mkdirSync(join(root, historical), { recursive: true })
  mkdirSync(join(root, owner), { recursive: true })
  for (const file of files) {
    writeFileSync(join(root, owner, file), 'fixture\n')
    symlinkSync('../../../' + owner + file, join(root, historical, file))
  }
  git('add', '--', historical, owner)
  const retired = files.map(file => historical + file)
  for (const point of ['H', 'L', 'B'] as const) {
    const findings = await languageBoundary.run(repositoryContext(root, point, false, false))
    assert.deepEqual(findings.map(item => item.path), retired)
  }
})

test('语言门禁禁止管理入口复接 Python 实例启动，保留独立部署的 TypeScript 入口', async () => {
  const root = 'packages/runtime/hep-business-runtime/adapter/'
  const files = { [root + 'managed-instance-up.mts']: 'export {}',
    'apps/cli/hep.mts': "join(root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev')",
    'packages/host/hep-instances/src/rpc.ts': "join(root, 'packages/runtime/hep-business-runtime/adapter', 'dsh-dev')",
    'packages/host/hep-instances/src/operations.ts': "join(root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev')",
    [root + 'managed-instance-reload.mts']: 'await runManagedInstanceUp()',
    'packages/tooling/hep-deploy/agent/runtime/compact.mts': "join(runtime, 'dsh-dev.mts')",
  }
  assert.deepEqual((await check('B', files)).map(finding => finding.path),
    ['apps/cli/hep.mts', 'packages/host/hep-instances/src/rpc.ts', 'packages/host/hep-instances/src/operations.ts'])
})

test('语言门禁阻断旧 Python 实例程序、路径辅助和内部回归复活，即使这些文件不可执行', async () => {
  const prefix = 'packages/runtime/hep-business-runtime/adapter/'
  const pairs = [
    [prefix + 'dsh-dev', prefix + 'managed-instance-up.mts'],
    [prefix + 'source_contract.py', prefix + 'source-contract.mts'],
    [prefix + 'workspace_paths.py', 'packages/host/hep-context/contracts/paths.ts'],
    [prefix + 'test_dsh_dev.py', prefix + 'test_managed_instance_launch_confirmation.mjs'],
  ]
  const implemented = Object.fromEntries(pairs.map(([, current]) => [current, 'export {}']))
  assert.deepEqual(await check('L', implemented), [])
  const legacy = Object.fromEntries(pairs.map(([old]) => [old, 'def private(): pass']))
  for (const point of ['L', 'B'] as const) {
    const findings = await check(point, legacy)
    assert.deepEqual(findings.map(finding => finding.path), pairs.map(([old]) => old))
    assert.ok(findings.every(finding => finding.message.includes('移除旧 Python 工具与调用')))
  }
})

test('DSH 运行适配目录拒绝任何新增 Python 模块和解释器入口', async () => {
  const root = 'packages/runtime/hep-business-runtime/adapter/'
  for (const point of ['H', 'L', 'B'] as const) {
    const findings = await check(point, {
      [root + 'compat.py']: '', [root + 'fallback-tool']: '#!/usr/bin/python3\npass',
      [root + 'test-image-source-fetch.mts']: 'export {}',
    })
    assert.deepEqual(findings.map(finding => finding.path), [root + 'compat.py', root + 'fallback-tool'])
  }
})

test('语言门禁阻断旧 KEV 数据工具、测试、资源和 Python 原件恢复至旧址', async () => {
  const directory = 'packages/host/hep-compute-variants/tools/kev-data/'
  const files = ['kev_trace.py', 'dataset.py', 'dataset-compile.mts', 'audit-dataset.mts', 'split-dataset.mts',
    'tests/synthetic-snapshot.mts', 'assets/security-routing-contract.json', 'upstream/split_data.py'].map(path => directory + path)
  const sources = Object.fromEntries(files.map(path => [path, 'restored']))
  for (const point of ['H', 'L', 'B'] as const) {
    const findings = await check(point, sources, [])
    assert.deepEqual(findings.map(item => item.path), files)
    assert.match(findings[0].message, /归 H16/)
  }
})

test('语言门禁阻断 KEV 只读轨迹的三个旧文件恢复装载', async () => {
  const directory = 'packages/host/hep-compute-variants/tools/kev-data/'
  const retired = ['kev_trace.py', 'trace_adapter.py', 'security_routing.py'].map(path => directory + path)
  const sources = Object.fromEntries(retired.map(path => [path, 'pass']))
  sources['packages/host/hep-compute-variants/contracts/trace-samples.ts'] = 'export {}'
  const findings = await check('L', sources)
  assert.deepEqual(findings.map(item => item.path), retired)
})

test('管理 HOME 语言门禁阻止已退役的 KEV Python 入口、用例和夹具恢复', async () => {
  const scripts = 'skills/kev-training/scripts/'
  const files = ['training_plan.py', 'tests/test_legacy_handoff.py', 'tests/test_training_plan.py', 'tests/test_encoding_contract.py',
    'tests/snapshot_fixture.py', 'tests/test_vendor_references.py'].map(path => scripts + path)
  const sources = Object.fromEntries(files.map(path => [path, 'pass']))
  sources[scripts + 'check_encoding.py'] = 'pass'
  for (const point of ['H', 'L', 'B'] as const) {
    const findings = await check(point, sources, [])
    assert.deepEqual(findings.map(item => item.path), files)
    assert.match(findings[2].message, /test_kev_training_plan\.mts/)
    assert.match(findings[3].message, /test_kev_encoding_contract\.mts/)
    assert.match(findings[4].message, /synthetic-snapshot\.mts/)
  }
})

test('管理 HOME 的 KEV 脚本仅保留登记的原生编码桥', async () => {
  const scripts = 'skills/kev-training/scripts/'
  const files = { [scripts + 'check_encoding.py']: 'pass',
    'skills/kev-training/references/.upstream/kev-finetune/scripts/split_data.py': 'pass',
    [scripts + 'checks.py']: 'pass', [scripts + 'encode-wrapper']: '#!/usr/bin/env python3\npass',
    [scripts + 'checks.mts']: 'export {}' }
  for (const point of ['H', 'L', 'B'] as const) {
    const findings = await check(point, files, [])
    assert.deepEqual(findings.map(item => item.path), [scripts + 'checks.py', scripts + 'encode-wrapper'])
  }
})
