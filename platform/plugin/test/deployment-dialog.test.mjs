import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const source = (await build({ entryPoints: [new URL('../src/deployment/client.tsx', import.meta.url).pathname], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime'] })).outputFiles[0].text

test('导出检查的资源和来源提示不禁用按钮，实际点击仍提交当前来源', async () => {
  const states = [], calls = [], storage = new Map()
  let cursor = 0, tree
  const react = { ...require('react'), useEffect() {},
    useRef(value) { const index = cursor++; states[index] ??= { current: value }; return states[index] },
    useState(value) { const index = cursor++; if (!(index in states)) states[index] = value; return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next }] },
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, URL, crypto: webcrypto,
    require: name => name === 'react' ? react : require(name),
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
  })
  const props = { active: true, target: { agent_id: 'alpha', experiment_id: 'business:alpha', label: 'Alpha' }, onClose() {},
    rpc: { async call(_channel, endpoint, input) { calls.push({ endpoint, input }); return { ok: true, value: endpoint.endsWith('/preview')
      ? { arch: 'arm64', candidateSha256: 'a'.repeat(64), resourceReady: false, canPrepareResources: false, files: [], issues: [{ code: 'resources_warning', severity: 'error', message: '来源与镜像登记不同' }] }
      : { id: input.request_id, state: 'completed' } } } } }
  const render = () => { cursor = 0; tree = module.exports.DeploymentDialog(props) }
  const nodes = value => Array.isArray(value) ? value.flatMap(nodes) : value && typeof value === 'object' ? [value, ...nodes(value.props?.children)] : []
  const text = value => Array.isArray(value) ? value.map(text).join('') : value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '')
  const button = name => nodes(tree).find(node => node.type === 'button' && text(node) === name)
  render()
  assert.equal(button('生成安装包').props.disabled, true, '尚未选择当前来源时先读取预览')
  await button('检查安装包').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); render()
  assert.equal(button('生成安装包').props.disabled, false)
  assert.ok(text(tree).includes('来源与镜像登记不同'))
  button('生成安装包').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const submitted = calls.find(call => call.endpoint.endsWith('/export'))
  assert.equal(submitted.input.experiment_id, 'business:alpha')
  assert.equal(submitted.input.arch, 'arm64')
  assert.equal(submitted.input.expected_candidate_sha256, 'a'.repeat(64))
})
