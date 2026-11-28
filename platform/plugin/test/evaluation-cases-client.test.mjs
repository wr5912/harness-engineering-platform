import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const compiled = await build({ entryPoints: [new URL('../src/evaluation/cases-editor.tsx', import.meta.url).pathname], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'] })
function dialog(sourceRun, onCall, options = {}) {
  const states = [], dependencies = [], cleanups = []
  let cursor, effects, changed, tree, failSave = false, sha = 'initial', generatedId = 'U-CASE-003', closed = 0
  const calls = [], saved = [], listeners = new Set(), dirties = [], busyStates = []
  const modal = { open: false, showModal() { this.open = true }, close() { this.open = false } }
  const react = {
    ...require('react'),
    useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], value => { const next = typeof value === 'function' ? value(states[index]) : value; if (!Object.is(next, states[index])) { states[index] = next; changed = true } }] },
    useRef(initial) { const index = cursor++; if (!(index in states)) states[index] = { current: index === 0 ? modal : initial }; return states[index] },
    useEffect(effect, deps) { const index = cursor++; if (!dependencies[index] || deps.some((value, at) => value !== dependencies[index][at])) { dependencies[index] = deps; effects.push(() => { cleanups[index]?.(); cleanups[index] = effect() }) } },
  }
  const module = { exports: {} }
  vm.runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'react' ? react : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null } : require(name), window: { confirm: () => true, addEventListener: (name, fn) => { if (name === 'beforeunload') listeners.add(fn) }, removeEventListener: (name, fn) => listeners.delete(fn) } })
  const props = { agentId: 'alpha', experimentId: 'EXP-alpha-001', sourceRun, active: true, onDirty: value => dirties.push(value), onBusy: value => busyStates.push(value), onSaved: value => saved.push(value), onClose: () => closed++, rpc: { call: async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    const response = await onCall?.(endpoint, payload)
    if (response !== undefined) return response
    if (endpoint.endsWith('create-context') || endpoint.endsWith('from-run')) return { ok: true, value: { agent_id: 'alpha', sha256: sha, scenes: ['基础', '其他'], case_id_suggestions: { '基础': generatedId, '其他': 'U-OTHER-001' }, ...(sourceRun ? { source_run_id: sourceRun.run_id, source_case_id: sourceRun.case_id } : {}), draft: { case_id: generatedId, title: sourceRun ? '复现输入' : '', scene: '基础', inputs: [sourceRun ? '冻结的用户输入' : ''], expected_behavior: '', fast: false } } }
    if (failSave && endpoint.endsWith('cases/create')) return { ok: false, error: { code: 'conflict', message: '文件已被其他任务修改' } }
    if (endpoint.endsWith('create-preview')) return { ok: true, value: { diff: '+#### U-CASE-003 新用例' } }
    if (endpoint.endsWith('cases/create')) return { ok: true, value: { case: { ...payload, id: payload.case_id }, sha256: 'saved', path: 'agents/alpha/evaluation.md' } }
    throw new Error(`unexpected endpoint ${endpoint}`)
  } }, ...options }
  function render() { let count = 0; do { if (++count > 50) throw new Error('render did not settle'); cursor = 0; changed = false; effects = []; tree = module.exports.CaseCreationDialog(props); effects.forEach(effect => effect()) } while (changed); return tree }
  async function settle() { for (let index = 0; index < 6; index++) { render(); await new Promise(resolve => setImmediate(resolve)) }; return render() }
  function nodes(value) { if (!arguments.length) value = tree; if (Array.isArray(value)) return value.flatMap(item => nodes(item)); if (!value || typeof value !== 'object') return []; if (['CaseExpected', 'CaseExpectedPreview'].includes(value.type?.name)) return nodes(value.type(value.props)); return [value, ...(value.props?.children === undefined ? [] : nodes(value.props.children))] }
  function text(value) { if (!arguments.length) value = tree; return Array.isArray(value) ? value.map(item => text(item)).join('') : value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '') }
  const byLabel = label => nodes().find(node => node.props?.['aria-label'] === label)
  const button = title => nodes().find(node => node.type === 'button' && text(node) === title)
  function change(label, value) { byLabel(label).props.onChange({ target: { value, checked: value } }); render() }
  render()
  return { settle, text, nodes, calls, saved, byLabel, button, change, listeners, modal, dirties, busyStates, get closed() { return closed }, setActive(value) { props.active = value; render() }, setFailSave(value) { failSave = value }, setSha(value) { sha = value }, setGeneratedId(value) { generatedId = value }, cleanup() { cleanups.forEach(cleanup => cleanup?.()) } }
}

test('新增对话框先预览再确认，保存回调携带新 Case 供上层立即刷新选择', async () => {
  const ui = dialog()
  try {
    await ui.settle()
    assert.equal(ui.button('确认新增用例').props.disabled, true)
    assert.equal(ui.byLabel('新增用例 ID'), undefined)
    assert.equal(ui.byLabel('新增用例编号').props.value, 'U-CASE-003')
    ui.change('新增用例名称', '基础新用例'); ui.change('新增用例第 1 轮输入', '请查询基础目录'); ui.change('新增用例预期行为', '展示基础目录')
    await ui.button('预览差异').props.onClick(); await ui.settle()
    assert.equal(ui.button('确认新增用例').props.disabled, false)
    ui.change('新增用例预期行为', '展示目录并说明范围')
    assert.equal(ui.button('确认新增用例').props.disabled, true, '任何编辑都必须使旧预览失效')
    await ui.button('预览差异').props.onClick(); await ui.settle()
    await ui.button('确认新增用例').props.onClick(); await ui.settle()
    assert.equal(ui.saved[0].case.id, 'U-CASE-003'); assert.equal(ui.closed, 1)
    assert.equal(ui.calls.find(item => item.endpoint.endsWith('cases/create')).payload.expected_sha256, 'initial')
  } finally { ui.cleanup() }
})

test('从 Run 转用例保留来源，预期为空且多轮输入可编辑', async () => {
  const source = { run_id: 'run-11111111-1111-4111-8111-111111111111', case_id: 'U-CASE-001' }
  const ui = dialog(source)
  try {
    await ui.settle()
    assert.equal(ui.calls[0].endpoint, 'agents/cases/from-run')
    assert.equal(ui.byLabel('新增用例预期行为').props.value, '')
    assert.equal(ui.byLabel('新增用例第 1 轮输入').props.value, '冻结的用户输入')
    ui.button('＋ 添加一轮输入').props.onClick(); await ui.settle()
    ui.change('新增用例第 2 轮输入', '请续查同一次结果'); ui.change('新增用例预期行为', '复用前一次标识')
    await ui.button('预览差异').props.onClick(); await ui.settle()
    const preview = ui.calls.find(item => item.endpoint.endsWith('create-preview'))
    assert.equal(preview.payload.source_run_id, source.run_id); assert.equal(preview.payload.source_case_id, source.case_id)
    assert.deepEqual([...preview.payload.inputs], ['冻结的用户输入', '请续查同一次结果'])
  } finally { ui.cleanup() }
})

test('反馈加入用例回执中断后只回读已保存关联，不重发写入', async () => {
  const feedback = 'feedback-93a25c69-dafd-4bfa-a3b4-c57e7f5ecb0f', caseId = 'U-MOCK-001'
  const caseDocument = { case: { id: caseId, title: '核对模拟台账' }, sha256: 'saved', path: 'agents/alpha/evaluation.md' }
  const ui = dialog(undefined, async (endpoint, payload) => {
    if (endpoint.endsWith('candidate-context')) return { ok: true, value: { agent_id: 'alpha', sha256: 'base',
      candidate: { source_digest: 'fixture' }, draft: { case_id: '', title: '', scene: '台账', inputs: ['核对模拟数据'], expected_behavior: '', fast: false } } }
    if (endpoint.endsWith('candidate-preview')) return { ok: true, value: { sha256: 'planned', diff: '+ 提炼预期' } }
    if (endpoint.endsWith('candidate-apply')) throw new Error('连接中断')
    if (endpoint.endsWith('feedback/list')) return { ok: true, value: { items: [{ id: feedback, applied_case_id: caseId }] } }
    if (endpoint.endsWith('cases/read')) {
      assert.equal(payload.experiment_id, 'business:alpha'); assert.equal(payload.case_id, caseId)
      return { ok: true, value: caseDocument }
    }
  }, { inline: true, sourceFeedback: feedback, experimentId: 'business:alpha' })
  try {
    await ui.settle()
    assert.match(ui.text(), /当前场景没有可自动续用的编号/)
    assert.equal(ui.button('预览加入用例').props.disabled, true)
    ui.change('新增用例编号', caseId)
    ui.change('新增用例名称', '核对模拟台账'); ui.change('新增用例预期行为', '根据回执核对条目数。')
    assert.equal(ui.byLabel('复测条件').props.required, true)
    assert.equal(ui.button('预览加入用例').props.disabled, true)
    ui.change('复测条件', '模拟台账已加载固定示例。')
    ui.button('预览加入用例').props.onClick(); await ui.settle()
    ui.button('确认加入用例').props.onClick(); await ui.settle()
    assert.equal(ui.saved.length, 0)
    ui.button('核对写入结果').props.onClick(); await ui.settle()
    assert.equal(ui.calls.filter(call => call.endpoint.endsWith('candidate-apply')).length, 1)
    assert.equal(ui.saved[0].case.id, caseId); assert.equal(ui.saved[0].recovered, true)
  } finally { ui.cleanup() }
})

test('助手草稿由用户回填和核对，复测条件与预期分别提交差异预览', async () => {
  const feedback = 'feedback-93a25c69-dafd-4bfa-a3b4-c57e7f5ecb0f'
  const ui = dialog(undefined, async endpoint => {
    if (endpoint.endsWith('candidate-context')) return { ok: true, value: { agent_id: 'alpha', sha256: 'base',
      candidate: { source_digest: 'fixture' }, draft: { case_id: 'U-MOCK-001', title: '', scene: '台账', inputs: ['核对模拟数据'], expected_behavior: '', fast: false } } }
    if (endpoint.endsWith('draft-read')) return { ok: true, value: { draft: {
      title: '示例台账', conditions: '固定两条样例记录。', inputs: ['查询示例台账'], expected_behavior: '返回两条记录。', basis: '该轮工具回执含两条记录。',
    } } }
    if (endpoint.endsWith('candidate-preview')) return { ok: true, value: { sha256: 'planned', diff: '+ 固定样例数据' } }
  }, { inline: true, sourceFeedback: feedback, experimentId: 'business:alpha' })
  try {
    await ui.settle()
    ui.button('回填助手草稿').props.onClick(); await ui.settle()
    assert.equal(ui.byLabel('新增用例名称').props.value, '示例台账')
    assert.equal(ui.byLabel('新增用例第 1 轮输入').props.value, '查询示例台账')
    assert.match(ui.text(), /助手草稿已回填/)
    ui.button('预览加入用例').props.onClick(); await ui.settle()
    const preview = ui.calls.find(item => item.endpoint.endsWith('candidate-preview'))
    assert.equal(preview.payload.draft.conditions, '固定两条样例记录。')
    assert.equal(preview.payload.draft.expected_behavior, '返回两条记录。')
    assert.equal(ui.calls.some(item => item.endpoint.endsWith('candidate-apply')), false)
  } finally { ui.cleanup() }
})

test('原反馈有无法复用的输入时须补齐对应轮次才能预览', async () => {
  const feedback = 'feedback-93a25c69-dafd-4bfa-a3b4-c57e7f5ecb0f'
  const ui = dialog(undefined, async endpoint => {
    if (endpoint.endsWith('candidate-context')) return { ok: true, value: { agent_id: 'alpha', sha256: 'base',
      requires_input_review: true, candidate: { source_digest: 'fixture' },
      draft: { case_id: 'U-MOCK-001', title: '核对台账', scene: '台账', conditions: '使用固定样例。',
        inputs: ['', '核对刚才的条目'], expected_behavior: '数量与样例一致。', fast: false } } }
    if (endpoint.endsWith('candidate-preview')) return { ok: true, value: { sha256: 'planned', diff: '+ 样例' } }
  }, { inline: true, sourceFeedback: feedback, experimentId: 'business:alpha' })
  try {
    await ui.settle()
    assert.match(ui.text(), /补齐留空的轮次/)
    assert.equal(ui.button('预览加入用例').props.disabled, true)
    ui.change('新增用例第 1 轮输入', '列出样例条目')
    assert.equal(ui.button('预览加入用例').props.disabled, false)
    ui.button('预览加入用例').props.onClick(); await ui.settle()
    assert.deepEqual([...ui.calls.find(item => item.endpoint.endsWith('candidate-preview')).payload.draft.inputs],
      ['列出样例条目', '核对刚才的条目'])
  } finally { ui.cleanup() }
})

test('仅关联证据复用已有用例的只读预览及确认', async () => {
  const feedback = 'feedback-93a25c69-dafd-4bfa-a3b4-c57e7f5ecb0f', caseId = 'U-MOCK-001'
  const target = { id: caseId, title: '核对台账', inputs: ['读取样例条目'], expected_behavior: '展示数量。', scene: '台账', fast: false, tier: 'full' }
  const ui = dialog(undefined, async (endpoint, body) => {
    if (endpoint.endsWith('candidate-context')) {
      assert.equal(body.case_id, caseId)
      return { ok: true, value: { agent_id: 'alpha', sha256: 'base', candidate: { source_digest: 'fixture' },
        original_case: target, draft: { ...target, case_id: caseId } } }
    }
    const value = { case: target, sha256: 'base', diff: '仅关联本条证据', written: false, case_link_kind: 'evidence' }
    assert.equal(body.case_link_kind, 'evidence')
    if (endpoint.endsWith('candidate-preview')) return { ok: true, value }
    if (endpoint.endsWith('candidate-apply')) {
      assert.equal(body.expected_preview_sha256, 'base')
      assert.equal(body.confirm, true)
      return { ok: true, value }
    }
  }, { inline: true, sourceFeedback: feedback, experimentId: 'business:alpha', caseLink: { caseId, kind: 'evidence' } })
  try {
    await ui.settle()
    assert.equal(ui.byLabel('新增用例预期行为'), undefined)
    ui.button('预览证据关联').props.onClick(); await ui.settle()
    assert.equal(ui.saved.length, 0)
    ui.button('确认关联证据').props.onClick(); await ui.settle()
    assert.equal(ui.saved[0].case_link_kind, 'evidence')
    assert.equal(ui.saved[0].case.id, caseId)
  } finally { ui.cleanup() }
})

test('保存冲突保留全部草稿，显式重读后必须再次预览才可保存', async () => {
  const ui = dialog()
  try {
    await ui.settle(); ui.change('新增用例名称', '必须保留的名称'); ui.change('新增用例第 1 轮输入', '新的失败输入'); ui.change('新增用例预期行为', '人工判断的正确行为')
    await ui.button('预览差异').props.onClick(); await ui.settle(); ui.setFailSave(true)
    await ui.button('确认新增用例').props.onClick(); await ui.settle()
    assert.ok(ui.text().includes('当前草稿已保留'))
    assert.equal(ui.byLabel('新增用例名称').props.value, '必须保留的名称')
    assert.equal(ui.byLabel('新增用例预期行为').props.value, '人工判断的正确行为')
    assert.equal(ui.saved.length, 0); assert.equal(ui.closed, 0)
    ui.setSha('new-version'); ui.setGeneratedId('U-CASE-004'); ui.setFailSave(false)
    await ui.button('保留草稿并重读最新版本').props.onClick(); await ui.settle()
    assert.equal(ui.byLabel('新增用例名称').props.value, '必须保留的名称')
    assert.equal(ui.byLabel('新增用例编号').props.value, 'U-CASE-004', '新增用例编号冲突时由后端重新分配，用户内容保留')
    assert.equal(ui.button('确认新增用例').props.disabled, true)
    await ui.button('预览差异').props.onClick(); await ui.settle()
    await ui.button('确认新增用例').props.onClick(); await ui.settle()
    assert.equal(ui.calls.filter(item => item.endpoint.endsWith('cases/create')).at(-1).payload.expected_sha256, 'new-version')
    assert.equal(ui.calls.filter(item => item.endpoint.endsWith('cases/create')).at(-1).payload.case_id, 'U-CASE-004')
    assert.equal(ui.saved.length, 1)
  } finally { ui.cleanup() }
})

test('父页面停用时关闭模态层但保留草稿，重新激活不重复读取来源', async () => {
  const ui = dialog()
  try {
    await ui.settle(); assert.equal(ui.modal.open, true); assert.equal(ui.busyStates.at(-1), false)
    ui.change('新增用例名称', '切页仍保留的草稿'); assert.equal(ui.dirties.at(-1), true)
    const reads = ui.calls.length
    ui.setActive(false); await ui.settle(); assert.equal(ui.modal.open, false)
    ui.setActive(true); await ui.settle(); assert.equal(ui.modal.open, true)
    assert.equal(ui.byLabel('新增用例名称').props.value, '切页仍保留的草稿'); assert.equal(ui.calls.length, reads)
  } finally { ui.cleanup() }
  assert.equal(ui.dirties.at(-1), false); assert.equal(ui.busyStates.at(-1), false)
})

test('保存待返回时向父页报告 busy 并阻止关闭，完成后回传新 Case', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const ui = dialog(undefined, async endpoint => { if (endpoint.endsWith('cases/create')) await pending })
  try {
    await ui.settle(); ui.change('新增用例名称', '保存中的用例'); ui.change('新增用例第 1 轮输入', '查询基本状态'); ui.change('新增用例预期行为', '展示基本状态')
    ui.button('预览差异').props.onClick(); await ui.settle()
    ui.button('确认新增用例').props.onClick(); await ui.settle()
    assert.equal(ui.busyStates.at(-1), true); assert.equal(ui.button('关闭').props.disabled, true)
    ui.button('关闭').props.onClick(); await ui.settle(); assert.equal(ui.closed, 0)
    release(); await ui.settle(); assert.equal(ui.saved.length, 1); assert.equal(ui.closed, 1); assert.equal(ui.busyStates.at(-1), false)
  } finally { ui.cleanup() }
})

test('新增用例的阅读预览与保存共享完整 Markdown，不拆编号或约束注释', async () => {
  const ui = dialog()
  const expected = '主要检查点：\n\n1. **核对对象**，展示可观察结果。\n2. 保留前后顺序。\n\n> 注：证据不足时说明限制。\n\n[完整来源](https://example.com/' + 'long'.repeat(80) + ')'
  try {
    await ui.settle()
    ui.change('新增用例名称', '多轮阅读'); ui.change('新增用例第 1 轮输入', '查询')
    ui.button('＋ 添加一轮输入').props.onClick(); await ui.settle(); ui.change('新增用例第 2 轮输入', '继续')
    ui.change('新增用例预期行为', expected)
    assert.ok(ui.nodes().some(node => node.props?.text === expected), '阅读组件收到完整原文')
    assert.equal(ui.nodes().find(node => node.props?.className === 'harness-eval-expected-preview').props.open, true)
    await ui.button('预览差异').props.onClick(); await ui.settle()
    await ui.button('确认新增用例').props.onClick(); await ui.settle()
    const payload = ui.calls.find(item => item.endpoint.endsWith('cases/create')).payload
    assert.equal(payload.expected_behavior, expected)
    assert.deepEqual([...payload.inputs], ['查询', '继续'])
  } finally { ui.cleanup() }
})


test('切换场景重新建议编号，正文保留，新场景可输入自己的缩写', async () => {
  const ui = dialog()
  try {
    await ui.settle()
    ui.change('新增用例名称', '保留名称'); ui.change('新增用例第 1 轮输入', '保留输入')
    ui.change('新增用例场景', '其他')
    assert.equal(ui.byLabel('新增用例编号').props.value, 'U-OTHER-001')
    assert.equal(ui.byLabel('新增用例名称').props.value, '保留名称')
    ui.change('新增用例场景', '新场景')
    assert.equal(ui.byLabel('新增用例编号').props.value, '')
    ui.change('新增用例编号', 'U-TASK-001')
    assert.equal(ui.byLabel('新增用例第 1 轮输入').props.value, '保留输入')
    assert.equal(ui.byLabel('新增用例编号').props.value, 'U-TASK-001')
  } finally { ui.cleanup() }
})
