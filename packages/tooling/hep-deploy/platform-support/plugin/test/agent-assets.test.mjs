import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createBusinessAgentsHandler } from '../../../../../../apps/cli/agent-management.mts'

const repo = new URL('../../../../../../', import.meta.url).pathname
const plugin = new URL('../', import.meta.url).pathname
const first = 'EXP-first-agent-001-r111111111111'
function write(file, body) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body) }
function git(root, args) { const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim() }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-assets-fixture-'))
  write(join(root, `evolution/experiments/${first}/change.yaml`), `agent_id: first-agent\nbaseline_ref: none:first-experiment\n`)
  write(join(root, `evolution/experiments/${first}/candidate/keep.md`), 'same\n')
  write(join(root, `evolution/experiments/${first}/candidate/change.md`), 'old\n')
  write(join(root, `evolution/experiments/${first}/candidate/remove.md`), 'removed\n')
  git(root, ['init']); git(root, ['config', 'user.name', 'Test']); git(root, ['config', 'user.email', 'test@example.invalid']); git(root, ['add', '.']); git(root, ['commit', '-m', 'fixture'])
  const commit = git(root, ['rev-parse', 'HEAD'])
  return { root, commit }
}
test('智能体 RPC 拒绝比较或读取已退役 Candidate，即使固定 Git 提交存在', async () => {
  const { root, commit } = fixture()
  try {
    const handler = createBusinessAgentsHandler(root)
    const path = 'change.md'
    const tracked = join(root, `evolution/experiments/${first}/candidate/${path}`)
    write(tracked, '仅工作树中的新内容\n')
    const before = git(root, ['status', '--porcelain'])
    for (const action of ['assets/diff', 'assets/read-fixed']) {
      const result = await handler(action, { agent_id: 'first-agent', experiment_id: first, ref: `git:${commit}`, path }, new AbortController().signal)
      assert.equal(result.error?.code, 'retired')
      assert.match(result.error.message, /business-agents.*Git tag/)
    }
    assert.equal(readFileSync(tracked, 'utf8'), '仅工作树中的新内容\n')
    assert.equal(git(root, ['status', '--porcelain']), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

const originalEnvironment = { ...process.env }
let savedEnvironment
let isolatedHome
test.beforeEach(() => {
  savedEnvironment = { ...process.env }
  for (const name of Object.keys(process.env)) if (/^(?:HARNESS_|HEP_|DSH_|XDG_)/.test(name) || /(?:_API_KEY|_TOKEN)$/.test(name)) delete process.env[name]
  for (const name of ['HEP_NODE', 'HEP_PYTHON', 'HARNESS_NODE', 'HARNESS_PYTHON']) if (originalEnvironment[name]) process.env[name] = originalEnvironment[name]
  isolatedHome = mkdtempSync(join(tmpdir(), 'agent-assets-environment-'))
  process.env.HOME = isolatedHome
  process.env.XDG_CONFIG_HOME = join(isolatedHome, '.config')
})
test.afterEach(() => {
  rmSync(isolatedHome, { recursive: true, force: true })
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, savedEnvironment)
})
function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'retired-agent-fixture-'))
  const business = join(root, 'business-agents')
  process.env.HARNESS_PROGRAM_ROOT = repo
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  process.env.HOME = join(root, '.fixture-home')
  process.env.XDG_CONFIG_HOME = join(root, '.fixture-config')
  process.env.HARNESS_MANAGER_DSH_HOME = join(root, '.manager-home')
  for (const path of [process.env.HOME, process.env.HARNESS_MANAGER_DSH_HOME]) mkdirSync(path, { recursive: true })
  write(join(root, 'config/repositories.json'), JSON.stringify({ repositories: [{id: 'business-agents', path: business}] }))
  write(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: daily-assistant, path: agents/daily-assistant, status: active}\n')
  write(join(business, 'agents/daily-assistant/harness.yaml'), 'agent: {id: daily-assistant, name: 已有业务}\n')
  git(business, ['init']); git(business, ['config', 'user.name', 'Fixture']); git(business, ['config', 'user.email', 'fixture@example.invalid'])
  git(business, ['config', 'core.hooksPath', '/dev/null']); git(business, ['config', 'commit.gpgSign', 'false'])
  git(business, ['add', '.']); git(business, ['commit', '-m', '固定业务资产'])
  return root
}
function tree(root) {
  return readdirSync(root, { recursive: true }).filter(path => !path.split('/').includes('.git')).sort().map(path => {
    const file = join(root, path)
    try { return [path, readFileSync(file).toString('base64')] }
    catch (error) { if (error.code !== 'EISDIR') throw error; return [path, 'directory'] }
  })
}
const input = { agent_id: 'daily-assistant', name: '日常工作助手', description: '帮助整理日常工作事项。', role: '根据用户给定事项整理待办清单。' }
async function retired(root, payload, signal = new AbortController().signal) {
  const result = await createBusinessAgentsHandler(root)('new', payload, signal)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, signal.aborted ? 'aborted' : 'retired')
  if (!signal.aborted) assert.match(result.error.message, /business-agents.*Git tag/)
  return result
}

test('本地 CLI 的 new 与页面入口一致明确停用，不创建或覆盖业务资产', () => {
  const root = createFixture()
  try {
    const before = tree(root)
    const result = spawnSync(process.execPath, ['--experimental-transform-types', new URL('../../../../../../apps/cli/agent.mts', import.meta.url).pathname, 'new', '--asset-root', root, '--input', '-'], {
      cwd: repo, input: JSON.stringify({...input, evaluation_cases: [{id: 'U-CLI-001', title: '整理', inputs: '两件事项', expected_behavior: '列出两件事项'}]}), encoding: 'utf8', env: {...process.env},
    })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(JSON.parse(result.stdout).error.code, 'retired')
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('页面与助手的 new 回执说明业务仓入口，角色和 Case 不进入数据仓', async () => {
  const root = createFixture()
  try {
    const before = tree(root)
    await retired(root, {...input, evaluation_cases: [{id: 'U-CHAT-001', title: '事项', inputs: '两件事项', expected_behavior: '依据给定信息', fast: true}]})
    assert.deepEqual(tree(root), before)
    assert.equal(existsSync(join(root, 'agents')), false)
    assert.equal(existsSync(join(root, '.hep/state/instances')), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('旧研究目录存在时 new 仍明确停用，不改写已有版本或业务 Harness', async () => {
  const root = createFixture()
  try {
    write(join(root, 'evolution/experiments/EXP-daily-assistant-001-m-raaaaaaaaaaaa/change.yaml'), 'agent_id: daily-assistant\n')
    const before = tree(root)
    await retired(root, input)
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('停用创建不再解析业务 Case 或生成临时资产，非法 Case 也不落盘', async () => {
  const root = createFixture()
  try {
    const before = tree(root), business = {id: 'U-ASSET-001', title: '分页', inputs: '读取分页', expected_behavior: '完整结果'}
    const cases = [
      [{...business, id: 'U-IDENTITY-001'}], [{...business, id: 'U-ROLE-001'}], [business, business],
      [{...business, title: '分页\n额外标题'}], [{...business, expected_behavior: '结果\n# 额外标题'}],
      Array.from({length: 31}, (_, i) => ({...business, id: `U-BUSINESS-${String(i + 1).padStart(3, '0')}`})),
      [{...business, inputs: '设备'.repeat(5000)}],
      ...['CHAT-GREET', 'U-ASSET-PAGES-001', 'U-CHAT-GREET', 'U-ASSET-000', 'U-ASSET-1', 'U-ASSET-1000', 'U-ASSET2-001', 'U-NEW-001', 'U-XXX-001'].map(id => [{...business, id}]),
    ]
    for (const evaluation_cases of cases) await retired(root, {...input, evaluation_cases})
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('停用 new 不把多轮 Case 写成任何当前或研究评测文件', async () => {
  const root = createFixture()
  try {
    const before = tree(root)
    await retired(root, {...input, evaluation_cases: [{id: 'U-CHAT-001', title: '跨轮记忆', inputs: ['请记住编号 A-17。\n本轮不结算。', '刚才的编号是什么？'], expected_behavior: '第二轮准确回答 A-17。'}]})
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('无效 ID、凭据样式、取消及并发 new 均不写资产且回执不暴露输入', async () => {
  const root = createFixture()
  try {
    const before = tree(root), secret = ['sk', 'b'.repeat(32)].join('-')
    await retired(root, {...input, agent_id: '../outside'})
    const response = await retired(root, {...input, role: secret})
    assert.equal(JSON.stringify(response).includes(secret), false)
    await retired(root, input, AbortSignal.abort())
    await Promise.all([retired(root, input), retired(root, input)])
    assert.deepEqual(tree(root), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
