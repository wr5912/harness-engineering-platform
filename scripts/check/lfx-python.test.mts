import assert from 'node:assert/strict'
import test from 'node:test'
import { lfxPythonCheck } from './lfx-python.mts'

const flowFile = 'mcp/compositions/demo/flow.json'
const own = 'mcp/compositions/demo/src/local.py'
const shared = 'mcp/shared/demo/common.py'
const archived = 'mcp/compositions/demo/versions/example/bundle.json'
const python = process.env.HEP_LFX_PYTHON ?? process.env.HEP_PYTHON
const validCode = 'from hep_lfx import business as load\nvalue = load("local").value\n'
const validSources = {
  [own]: 'import hep_lfx as runtime\nvalue = runtime.business("common").value\n',
  [shared]: 'value = 1\nraise RuntimeError("静态检查不执行模块")\n',
}
const modules = { local: 'src/local.py', common: '@mcp/shared/demo/common.py' }
const contract = { schemaVersion: 1, responseMode: 'accepted', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }

function flow(code: string, hep: object = { modules }, type = 'Code', template: object = {}) {
  const id = type.toLowerCase()
  return { metadata: { hep: { contract, ...hep } }, data: { nodes: [{ id, position: { x: 0, y: 0 }, data: { id, type,
    node: { is_output: true, template: { code: { value: code }, ...template } },
  } }], edges: [] } }
}

function check(sources: Record<string, string>, files = Object.keys(sources)) {
  return lfxPythonCheck.run({
    root: '/fixture', point: 'L', files, allFiles: Object.keys(sources), added: new Set(),
    read: name => Object.hasOwn(sources, name) ? Buffer.from(sources[name]) : undefined,
    size: name => Buffer.byteLength(sources[name] ?? ''),
    git: () => { throw new Error('该检查直接扫描当前草稿') },
  })
}

test('LFX 门禁枚举到名称不合规的编排目录', async () => {
  const paths = ['mcp/compositions/has-Caps/flow.json', 'mcp/compositions/has_underscore/flow.json',
    `mcp/compositions/${'a'.repeat(81)}/src/step.py`]
  const findings = await check(Object.fromEntries(paths.map(path => [path, '{}'])))
  assert.deepEqual(findings.map(item => item.path), paths)
})

test('LFX 门禁拒绝联调绑定中保存的草稿配置', async () => {
  const binding = 'mcp/tests/bindings/fixture.json'
  const [finding] = await check({ [binding]: JSON.stringify({ compositions: [{ id: 'demo', config: { workflow: 'demo' } }] }) })
  assert.equal(finding.path, binding)
  assert.match(finding.message, /清理保存的草稿副本/)
  const reference = { id: 'demo', definitionId: 'a'.repeat(64), versionId: 'b'.repeat(64), implementationDigest: 'c'.repeat(64) }
  assert.deepEqual(await check({ [binding]: JSON.stringify({ compositions: [reference] }) }), [])
})

test('LFX 门禁检查嵌套节点和登记模块', { skip: !python }, async () => {
  const batch = { body: { value: flow(validCode, {}), show: true } }
  const sources = { ...validSources, [flowFile]: JSON.stringify(flow('from hep_lfx import HepBatch\n', { modules }, 'HepBatch', batch)),
    [archived]: '{"typescript":"保留原始制品"}',
  }
  assert.deepEqual(await check(sources), [])
  sources[shared] = 'from hep_lfx import business\nvalue = business("unregistered")\n'
  const [finding] = await check(sources, [shared])
  assert.equal(finding.path, flowFile)
  assert.match(finding.message, /模块 common：未登记的 Python 业务模块 unregistered/)
})

test('LFX 门禁拒绝 TypeScript 节点与共用代码，并核对动态装载反例', { skip: !python }, async () => {
  const cases = [
    { code: 'export const value = 7', error: /节点 code 第 1 行/ },
    { code: 'from hep_lfx import component as dispatch', error: /不能调用 TypeScript 组件/ },
    { code: 'from hep_lfx import callback as dispatch', error: /宿主内部接口 callback/ },
    { code: 'import hep_lfx as lib\nref = getattr(lib, "business")\n', error: /需要直接引用 LFX/ },
    { code: 'from hep_lfx import business\nref = business\n', error: /需要直接调用 LFX 业务模块/ },
    { code: 'from hep_lfx import business\nvalue = business(name)\n', error: /引用须为明确的登记名称/ },
    { code: 'from builtins import __import__ as load', error: /未登记的 Python 导入 builtins/ },
    { code: 'import subprocess as shell', error: /未登记的 Python 导入 subprocess/ },
    { code: 'load = exec', error: /业务依赖必须静态声明/ },
    { code: validCode, hep: { typescript: 'src/index.ts' }, error: /仍包含 TypeScript 组件/ },
    { code: validCode, hep: { modules: { ...modules, common: '@mcp/shared/demo/common.ts' } }, error: /需要规范的 \.py/ },
  ]
  for (const { code, hep, error } of cases) {
    const findings = await check({ ...validSources, [flowFile]: JSON.stringify(flow(code, hep)) })
    assert.equal(findings.length, 1, code)
    assert.match(findings[0].message, error, code)
  }
})

test('LFX 门禁报告批次内非 Python 实现、非法共用导入及缺少的登记文件', { skip: !python }, async () => {
  const body = { value: flow('const output = 7', {}), show: true }
  const nested = JSON.stringify(flow('from hep_lfx import HepBatch\n', { modules }, 'HepBatch', { body }))
  const [node] = await check({ ...validSources, [flowFile]: nested })
  assert.match(node.message, /节点 hepbatch\/code 第 1 行/)

  const draft = JSON.stringify(flow(validCode))
  const [common] = await check({ ...validSources, [flowFile]: draft, [shared]: 'from .other import value' })
  assert.match(common.message, /模块 common：未登记的 Python 导入 \./)

  const [missing] = await check({ [flowFile]: draft, [own]: validSources[own] })
  assert.match(missing.message, /mcp\/shared\/demo\/common\.py/)
})
