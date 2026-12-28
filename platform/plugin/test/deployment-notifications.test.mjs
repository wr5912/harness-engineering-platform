import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const source = (await build({ entryPoints: [new URL('../src/deployment/notifications.tsx', import.meta.url).pathname], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime'], plugins: [{ name: 'dialog', setup(builder) { builder.onLoad({ filter: /deployment\/client\.tsx$/ }, () => ({ loader: 'tsx', contents: 'export function DeploymentDialog() { return null }' })) } }] })).outputFiles[0].text

function notification(initialJobs = [], { storage = new Map(), workspace = 'workspace-a', fail = false } = {}) {
  const states = [], deps = [], cleanups = [], timers = new Map(), calls = []
  let cursor = 0, effects = [], changed, tree, jobs = initialJobs, failing = fail
  const react = { ...require('react'),
    useState(initial) { const at = cursor++; if (!(at in states)) states[at] = initial; return [states[at], value => { const next = typeof value === 'function' ? value(states[at]) : value; if (!Object.is(states[at], next)) { states[at] = next; changed = true } }] },
    useRef(initial) { const at = cursor++; if (!(at in states)) states[at] = { current: initial }; return states[at] },
    useEffect(effect, values) { const at = cursor++; if (!deps[at] || values.some((value, index) => !Object.is(value, deps[at][index]))) { deps[at] = values; effects.push(() => { cleanups[at]?.(); cleanups[at] = effect() }) } },
  }
  const module = { exports: {} }
  vm.runInNewContext(source, { module, exports: module.exports, URL, Date,
    require: name => name === 'react' ? react : require(name),
    document: { baseURI: 'http://localhost:18120/hep/', addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {}, setInterval(fn) { const id = Symbol(); timers.set(id, fn); return id }, clearInterval(id) { timers.delete(id) } },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  })
  const props = { agentName: id => `名称 ${id}`, rpc: { async call(_channel, endpoint) { calls.push(endpoint); if (failing) throw new Error('暂时断线'); return { ok: true, value: { workspace_id: workspace, jobs } } } } }
  function render() { let count = 0; do { assert.ok(++count < 20, '组件收敛'); cursor = 0; effects = []; changed = false; tree = module.exports.DeploymentNotifications(props); effects.forEach(run => run()) } while (changed) }
  async function settle() { for (let index = 0; index < 4; index++) { await new Promise(resolve => setImmediate(resolve)); render() } }
  function nodes(value) { if (!arguments.length) value = tree; return Array.isArray(value) ? value.flatMap(nodes) : value && typeof value === 'object' ? [value, ...nodes(value.props?.children ?? [])] : [] }
  function text(value) { if (!arguments.length) value = tree; return Array.isArray(value) ? value.map(text).join('') : value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '') }
  render()
  return { settle, render, nodes, text, storage, timers, calls, download: module.exports.deploymentDownload,
    button: name => nodes().find(node => node.type === 'button' && (node.props['aria-label'] === name || text(node) === name)),
    setJobs(next) { jobs = next }, recover() { failing = false }, unmount() { cleanups.forEach(cleanup => cleanup?.()) } }
}
const job = (state = 'completed') => ({ id: 'task-1', agent_id: 'basic', experiment_id: 'business:basic', state, filename: 'basic.zip', size: 1024, created_at: '2026-11-15T00:00:00Z', updated_at: '2026-11-15T00:01:00Z' })

test('持久完成任务生成通知与下载地址，已读状态按工作区保存', async () => {
  const ui = notification([job()]); await ui.settle()
  assert.ok(ui.button('通知，1 条未读'))
  ui.button('通知，1 条未读').props.onClick(); await ui.settle()
  assert.match(ui.text(), /名称 basic安装包已生成/)
  assert.match(ui.nodes().find(node => node.type === 'a' && ui.text(node) === '下载安装包').props.href, /^http:\/\/localhost:18120\/hep\/api\/harness-platform\/agent-deployments\/download\?job_id=task-1$/)
  assert.equal(ui.storage.get('harness-export-notifications:workspace-a'), '["task-1:completed"]')
  assert.ok(ui.button('通知')); ui.unmount()
})

test('进行中任务可重新打开进度，完成后在后台轮询形成通知', async () => {
  const ui = notification([{ ...job('running'), progress: { message: '正在归档标准镜像' } }]); await ui.settle()
  ui.button('通知').props.onClick(); await ui.settle()
  assert.match(ui.text(), /正在归档标准镜像/)
  ui.button('查看进度').props.onClick(); await ui.settle()
  assert.equal(ui.nodes().find(node => node.type?.name === 'DeploymentDialog').props.jobId, 'task-1')
  ui.setJobs([job()]); for (const tick of [...ui.timers.values()]) tick(); await ui.settle()
  assert.ok(ui.button('通知，1 条未读')); ui.unmount(); assert.equal(ui.timers.size, 0)
})

test('本地已读记录损坏或属于其他工作区不影响服务端任务', async () => {
  const storage = new Map([['harness-export-notifications:workspace-a', '17'], ['harness-export-notifications:workspace-b', '["task-1:completed"]']])
  const ui = notification([job()], { storage }); await ui.settle(); assert.ok(ui.button('通知，1 条未读')); ui.unmount()
})

test('通知读取失败可重试，外部或无效下载地址不渲染成下载链接', async () => {
  const ui = notification([], { fail: true }); await ui.settle()
  ui.button('通知').props.onClick(); await ui.settle(); assert.match(ui.text(), /通知暂时不可读：暂时断线/)
  ui.recover(); ui.setJobs([job()]); ui.button('重新读取').props.onClick(); await ui.settle(); assert.match(ui.text(), /安装包已生成/)
  assert.equal(ui.download({ ...job(), download: 'https://outside.invalid/package' }, 'http://localhost:18120/hep/'), undefined)
  assert.equal(ui.download({ ...job(), download: 'http://[' }, 'http://localhost:18120/hep/'), undefined)
  assert.equal(ui.download(job('running'), 'http://localhost:18120/hep/'), undefined)
  ui.unmount()
})
