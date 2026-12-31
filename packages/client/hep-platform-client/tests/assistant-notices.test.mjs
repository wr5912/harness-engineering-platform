import assert from 'node:assert/strict'
import vm from 'node:vm'
import test from 'node:test'
import { build, browserTestRequire as require } from './browser-test-runtime.mjs'

const compiled = (await build({ entryPoints: [new URL('../src/assistant/notices.tsx', import.meta.url).pathname], bundle: true,
  write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime'] })).outputFiles[0].text

function notice(item, latest) {
  const calls = [], changes = []
  const react = { ...require('react'), useState: initial => [initial, value => changes.push(value)] }
  const module = { exports: {} }
  vm.runInNewContext(compiled, { module, exports: module.exports, require: name => name === 'react' ? react : require(name) })
  const group = module.exports.NoticeList({ items: [item], navigate: target => calls.push(target.page),
    rpc: { async call(_channel, endpoint) { assert.equal(endpoint, 'assistant/notices'); return { ok: true, value: { owner: 'actor', items: [latest] } } } },
    assistant: { async create(task, context) { calls.push({ task, ...structuredClone(context) }) }, async select(id) { calls.push(id) } } })
  const children = node => !node?.props ? [] : [node, ...[node.props.children].flat(Infinity).flatMap(children)]
  const card = children(group).find(node => node.props.item === item)
  const nodes = children(card.type(card.props))
  return { open: group.props.open, calls, changes, button: label => nodes.find(node => node.type === 'button' && node.props.children === label) }
}

const item = { id: 'contract:up:submit', revision: '1', at: '2026-10-20T00:00:00Z', session: 'original', contextId: 'ctx-original', attention: true,
  title: '提交威胁研判', target: { page: 'mcp', composition_id: 'submit' }, continuation: { label: '生成候选并验证', prompt: '旧内容' } }

test('继续处理前重新核对版本，过期时不提交，新任务只取服务端指令并复用原会话', async () => {
  const stale = notice(item, { ...item, revision: '2' })
  assert.equal(stale.open, true)
  await stale.button('生成候选并验证').props.onClick()
  assert.deepEqual(stale.calls, [])
  assert.ok(stale.changes.some(value => String(value).includes('核对最新版本')))
  const fresh = notice(item, { ...item, continuation: { prompt: '仅验证' } })
  await fresh.button('生成候选并验证').props.onClick()
  assert.deepEqual(fresh.calls, [{ task: '仅验证', ...item.target, session_id: 'original',
    notice_continuation: { id: item.id, revision: item.revision, context_id: 'ctx-original' } }, 'conversations'])
})

test('通用任务结果默认收起，继续会话只打开历史，不触发执行', async () => {
  const result = notice({ ...item, id: 'schedule:1', title: '巡检完成', attention: false, continuation: undefined })
  assert.equal(result.open, false)
  assert.equal(result.button('生成候选并验证'), undefined)
  await result.button('继续原会话').props.onClick()
  assert.deepEqual(result.calls, ['original', 'conversations'])
})

test('通用提醒匹配已认证账号与工作区的最近会话，无归属的历史会话和其他账号均不写入', async () => {
  const subject = 'composition:submit', owner = 'platform-account:example', workspace = 'w'
  const row = (id, updatedAt, actor, root = workspace) => [id, { updatedAt, projectionValues: { harnessPlatformAssistant: {
    session_id: id, workspace_id: root, notice_owner: actor, notice_subject: subject, notice_context_id: 'ctx-' + id,
  } } }]
  const byId = Object.fromEntries([row('first', 1, owner), row('latest', 2, owner), row('history', 3),
    row('another', 4, 'platform-account:other'), row('elsewhere', 5, owner, 'other')])
  const rows = { ids: Object.keys(byId), byId }
  const effects = [], synced = []
  let feed = { owner, workspace, items: [{ ...item, subject }] }
  const react = { ...require('react'), useSyncExternalStore: () => rows,
    useState: () => [feed, value => { feed = value }], useRef: current => ({ current }), useEffect: effect => effects.push(effect) }
  const module = { exports: {} }
  vm.runInNewContext(compiled, { module, exports: module.exports, require: name => name === 'react' ? react : require(name) })
  const rpc = { async call(_channel, endpoint, payload) {
    if (endpoint === 'assistant/sync-notices') synced.push(payload.session_id)
    return { ok: true, value: feed }
  } }
  const result = module.exports.useNotices(rpc, { list: {} }, { subscribe() {} }, workspace)
  assert.equal(result.items[0].session, 'latest')
  assert.equal(result.items[0].contextId, 'ctx-latest')
  for (const effect of effects) effect()
  await new Promise(setImmediate)
  assert.deepEqual(synced, ['latest'])
})
