import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const bundle = (await build({
  entryPoints: [new URL('../src/agents/compute-variant-planning.tsx', import.meta.url).pathname],
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime'],
  plugins: [{ name: 'capture-dialog-props', setup(builder) {
    builder.onLoad({ filter: /compute-planning-dialog\.tsx$/ }, () => ({
      loader: 'js', contents: 'export function ComputePlanningDialog() {}',
    }))
  } }],
})).outputFiles[0].text

const runId = 'run-11111111-1111-4111-8111-111111111111'
const gitCommit = 'a'.repeat(40), sha = 'b'.repeat(64)
const source = { id: 'inventory-lab', name: 'Mock 台账', source_id: 'business:inventory-lab@v1', tag: 'v1', commit: gitCommit, digest: `sha256:${sha}`, dirty: false }
const server = { id: 'training-1', name: '台账实验环境', host: '192.0.2.12', port: 22, user: 'lab', workDir: '/var/tmp/lab', auth: 'ssh_key', credentialRef: 'ref:training-server/lab' }
const runResult = () => ({ ok: true, value: { run_id: runId, manifest: { agent_id: source.id, source_id: source.source_id, status: 'completed' } } })
const plan = { requestId: 'demo-plan', intent: 'plan_only', type: 'low', variantName: '台账规则版', goal: '保持台账查询完整性', advanced: '保留原有质量门槛',
  tracePlanRequested: false, sourceRunIds: [runId], low: { uncovered: 'request_human', requirements: '陌生输入转人工处理' } }
const plain = value => JSON.parse(JSON.stringify(value))

function workbench({ showRun = runResult, listedServer = server } = {}) {
  const states = [], deps = [], cleanups = [], calls = [], tasks = []
  let cursor = 0, scheduled = [], tree, changed = false, mounted = true
  const react = { ...require('react'),
    useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], value => {
      const next = typeof value === 'function' ? value(states[index]) : value
      if (!Object.is(states[index], next)) { states[index] = next; changed = true }
    }] },
    useRef(initial) { const index = cursor++; return states[index] ??= { current: initial } },
    useEffect(effect, dependencies) { const index = cursor++; if (!deps[index] || dependencies.some((value, i) => !Object.is(value, deps[index][i]))) {
      deps[index] = dependencies; scheduled.push(() => { cleanups[index]?.(); cleanups[index] = effect() })
    } },
  }
  react.useLayoutEffect = react.useEffect
  const module = { exports: {} }
  vm.runInNewContext(bundle, { module, exports: module.exports, require: name => name === 'react' ? react : require(name) })
  const props = { source, active: true, onAssistant: async (task, context) => { tasks.push({ task, context }) }, rpc: { async call(_channel, endpoint, payload) {
    calls.push({ endpoint, payload })
    if (endpoint === 'agents/runs/show') return showRun()
    if (endpoint === 'agents/training-servers/list') return { ok: true, value: { servers: [listedServer] } }
    assert.equal(endpoint, 'agents/runs/index')
    return { ok: true, value: { experiments: [{ runs: [
      { run_id: runId, source_id: source.source_id, status: 'completed', title: '台账案例', created_at: '2026-11-25T02:00:00Z', effective_verdict: 'passed' },
      { run_id: 'unrelated', source_id: 'business:other-agent', status: 'completed' },
      { run_id: 'in-flight', source_id: source.source_id, status: 'running' },
    ] }] } }
  } } }
  const nodes = value => Array.isArray(value) ? value.flatMap(nodes) : !value || typeof value !== 'object' ? [] : [value, ...nodes(value.props?.children)]
  function render() {
    if (!mounted) return
    do {
      cursor = 0; changed = false; scheduled = []
      tree = module.exports.ComputeVariantPlanning(props)
      scheduled.forEach(task => task())
    } while (changed)
  }
  async function settle() { render(); await new Promise(resolve => setImmediate(resolve)); render() }
  return {
    props, calls, tasks, settle,
    async open() { render(); nodes(tree).find(node => node.type === 'button' && node.props.children === '请 AI 策划算力变体').props.onClick(); await settle() },
    dialog: () => nodes(tree).find(node => node.type.name === 'ComputePlanningDialog').props,
    unmount() { mounted = false; cleanups.forEach(cleanup => cleanup?.()) },
  }
}

test('旧策划弹窗使用固定业务来源、同来源终态 Run 和原生只读策划请求', async () => {
  const ui = workbench()
  await ui.open()
  const dialog = ui.dialog()
  assert.equal(dialog.open, true)
  assert.equal(dialog.agentId, source.id)
  assert.equal(dialog.experimentId, source.source_id)
  assert.equal(dialog.versionLabel, 'v1')
  assert.equal(dialog.parentRef, `git:${gitCommit}`)
  assert.deepEqual(plain(dialog.runs).map(run => [run.run_id, run.experiment_id, run.effective_verdict]), [[runId, source.source_id, 'passed']])
  await dialog.onSend(plan)
  assert.equal(ui.tasks.length, 1)
  assert.match(ui.tasks[0].task, /本次只做策划/)
  assert.deepEqual(plain(ui.tasks[0].context), {
    page: 'agents', tab: 'compute-variants', skill: 'compute-variant-research', workflow: 'compute-variants',
    request_id: plan.requestId, generation_intent: 'plan_only',
    agent_id: source.id, agent_name: source.name, source_id: source.source_id,
    version_label: 'v1', source_commit: gitCommit, parent_ref: `git:${gitCommit}`, candidate_sha256: sha, source_dirty: false,
    compute_tier: 'low', variant_type: 'low', execution_mode: 'code-only',
    variant_name: plan.variantName, goal: plan.goal, advanced: plan.advanced, source_run_ids: [runId], run_id: runId, trace_collection_plan_requested: false,
    low: { uncovered_policy: plan.low.uncovered, requirements: plan.low.requirements },
    acceptance: { equivalence: 'target_to_verify', independent_comparison_required: true, resource_savings: 'to_measure' },
  })
  assert.deepEqual(ui.calls.map(call => call.endpoint), ['agents/runs/index', 'agents/runs/show'])
  dialog.onClose(); await ui.settle()
  assert.equal(ui.dialog().open, false)
})

test('固定提交和工作树显示自己的版本标签及草稿身份', async () => {
  const ui = workbench()
  ui.props.source = { ...source, tag: gitCommit, source_id: `business:${source.id}@${gitCommit}` }
  await ui.open()
  assert.equal(ui.dialog().versionLabel, `Git 提交 ${gitCommit.slice(0, 12)}`)
  assert.equal(ui.dialog().experimentId, ui.props.source.source_id)
  ui.dialog().onClose(); await ui.settle()
  ui.props.source = { ...source, tag: null, source_id: `business:${source.id}`, dirty: true }
  await ui.open()
  assert.equal(ui.dialog().versionLabel, '当前工作树（有本地修改）')
  assert.equal(ui.dialog().experimentId, ui.props.source.source_id)
})

test('生成并验证向原生助手保留实施意图和已复核的训练输入', async () => {
  const ui = workbench()
  await ui.open()
  const models = [{ kind: 'decision', source: 'local', baseModel: '/var/tmp/checkpoints/demo', revision: 'frozen', purpose: '台账分类' }]
  const medium = { serverMode: 'registered', serverId: server.id, host: server.host, port: server.port, user: server.user, workDir: server.workDir,
    auth: server.auth, credentialRef: server.credentialRef, models, combinationPreference: '先测分类模型' }
  const request = { ...plan, type: 'medium', variantName: '台账中算力', intent: 'implement', low: undefined, medium }
  await assert.rejects(ui.dialog().onSend({ ...request, tracePlanRequested: true, sourceRunIds: [] }),
    { message: /请选择|请先固定父版/, definitelyNotSent: true })
  await ui.dialog().onSend(request)
  assert.match(ui.tasks[0].task, /生成并验证中算力变体/)
  assert.equal(ui.tasks[0].context.generation_intent, 'implement')
  assert.equal(ui.tasks[0].context.execution_mode, 'hybrid')
  assert.deepEqual(plain(ui.tasks[0].context.medium), {
    model_suggestions: models, combination_preference: medium.combinationPreference, training_server_mode: 'registered',
    server_id: server.id, server_name: server.name, server_host: server.host, server_port: server.port,
    ssh_user: server.user, work_dir: server.workDir, ssh_auth_method: server.auth, credential_ref: server.credentialRef,
  })
  const changed = workbench({ listedServer: { ...server, port: 2222 } })
  await changed.open()
  await assert.rejects(changed.dialog().onSend(request), { message: /已登记训练连接发生变化/, definitelyNotSent: true })
  assert.equal(changed.tasks.length, 0)
})

test('在途核对不跨来源、标签页或卸载后的页面投递', async () => {
  for (const change of [ui => { ui.props.source = { ...source, dirty: true } }, ui => { ui.props.active = false }, ui => ui.unmount()]) {
    let resolve
    const ui = workbench({ showRun: () => new Promise(done => { resolve = done }) })
    await ui.open()
    const pending = ui.dialog().onSend(plan)
    change(ui); await ui.settle()
    resolve(runResult())
    await assert.rejects(pending, { message: /工作对象已变化/, definitelyNotSent: true })
    assert.equal(ui.tasks.length, 0)
  }
})

test('重新核对阻止跨来源或尚未结束的 Run', async () => {
  for (const manifest of [{ ...runResult().value.manifest, status: 'running' }, { ...runResult().value.manifest, source_id: 'business:other-agent' }]) {
    const ui = workbench({ showRun: () => ({ ok: true, value: { run_id: runId, manifest } }) })
    await ui.open()
    await assert.rejects(ui.dialog().onSend(plan), { message: /所选 Run 未结束或不属于当前来源/, definitelyNotSent: true })
    assert.equal(ui.tasks.length, 0)
  }
})
