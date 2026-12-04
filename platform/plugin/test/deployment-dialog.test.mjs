import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const source = (await build({ entryPoints: [new URL('../src/deployment/client.tsx', import.meta.url).pathname], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime'] })).outputFiles[0].text

test('独立导出显示平台架构，资源就绪后提交预览的资产摘要和镜像 ID', async () => {
  const states = [], calls = [], storage = new Map()
  let cursor = 0, tree
  const react = { ...require('react'), useEffect() {},
    useRef(value) { const index = cursor++; states[index] ??= { current: value }; return states[index] },
    useState(value) { const index = cursor++; if (!(index in states)) states[index] = value; return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next }] },
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, URL, crypto: webcrypto,
    require: name => name === 'react' ? react : require(name),
    window: { location: { href: 'http://localhost:18120/hep/' } },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
  })
  let resourcesReady = false
  const props = { active: true, target: { agent_id: 'alpha', experiment_id: 'business:alpha', label: 'Alpha' }, onClose() {},
    rpc: { async call(_channel, endpoint, input) { calls.push({ endpoint, input }); return { ok: true, value: endpoint.endsWith('/preview')
      ? { arch: 'arm64', candidateSha256: 'a'.repeat(64), resourceReady: resourcesReady, files: [],
        image: resourcesReady ? { id: 'sha256:' + 'b'.repeat(64), archiveAvailable: true } : undefined,
        issues: resourcesReady ? [] : [{ code: 'resources_missing', message: '缺少对应镜像归档' }] }
      : { id: input.request_id, state: 'completed' } } } } }
  const render = () => { cursor = 0; tree = module.exports.DeploymentDialog(props) }
  const nodes = value => Array.isArray(value) ? value.flatMap(nodes) : value && typeof value === 'object' ? [value, ...nodes(value.props?.children)] : []
  const text = value => Array.isArray(value) ? value.map(text).join('') : value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '')
  const button = name => nodes(tree).find(node => node.type === 'button' && text(node) === name)
  render()
  assert.equal(button('生成安装包').props.disabled, true, '尚未选择当前来源时先读取预览')
  await button('检查安装包').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); render()
  assert.equal(calls[0].input.arch, undefined)
  assert.ok(text(tree).includes('Linux / arm64（平台默认）'))
  assert.equal(button('生成安装包').props.disabled, true)
  assert.ok(text(tree).includes('缺少对应镜像归档'))
  assert.ok(button('查看运行资源准备步骤'))
  assert.equal(calls.some(call => call.endpoint.endsWith('/export')), false)
  resourcesReady = true
  await button('检查安装包').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); render()
  assert.equal(button('生成安装包').props.disabled, false)
  button('生成安装包').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const submitted = calls.find(call => call.endpoint.endsWith('/export'))
  assert.equal(submitted.input.experiment_id, 'business:alpha')
  assert.equal(submitted.input.arch, 'arm64')
  assert.equal(submitted.input.expected_candidate_sha256, 'a'.repeat(64))
  assert.equal(submitted.input.expected_image_id, 'sha256:' + 'b'.repeat(64))
  render()
  assert.ok(nodes(tree).some(node => node.type === 'code' && text(node) === '~/standalone/alpha'))
})
