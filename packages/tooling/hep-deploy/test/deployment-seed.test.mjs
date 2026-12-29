import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fixture, write } from './agent-fixture.mjs'
import { createDeploymentSeed } from '@harness-engineering-platform/hep-deploy/agent-project-seed'
import { bindPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'
import { writeMcpAuthorityProjection } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { agentSeed } from '../agent/seed.mts'
import { inspectAgentSnapshot } from '../agent/snapshot.mts'
import migrationLayout from '../mcp-migration-layout.json' with { type: 'json' }

const { dump } = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))('js-yaml')
const signal = () => new AbortController().signal
const project = async () => ({ policy: { patch: [] }, environment: {} })
function native(f, servers) {
  write(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/cordis.patch.yml'), dump([{ id: 'mcp-session-manager', config: { servers, groups: [] } }]))
}
const invoke = (f, projection = project, url) => createDeploymentSeed(f.data, projection, url)({ agent_id: 'alpha', experiment_id: f.id }, signal())

test('独立种子按原生 Profile 顺序合并模型片段并保留 JS 表达式', t => {
  const f = fixture(t)
  const profile = join(f.candidate, 'dsh-home/profiles/web')
  write(join(profile, 'harness-bundle/cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  config: {apiKey: seed-value}',
    '- insert: [{id: agent-default-model, config: {model: seed-model}}]',
  ].join('\n'))
  write(join(profile, 'cordis.patch.yml'), [
    '- name: cordis:include',
    "  config: {path: './harness-bundle/presets/alpha-main/agent.cordis.yml'}",
    '- insert:',
    '    - insert:',
    '        - id: llm-deepseek',
    '          config:',
    '            apiKey: !!js process.env.FIXTURE_KEY',
    '        - id: other-plugin',
    '          config: {ignored: true}',
  ].join('\n'))
  assert.deepEqual(agentSeed(inspectAgentSnapshot(f.input)).modelPatch, [
    { id: 'llm-deepseek', config: { apiKey: { __dshExpression: 'process.env.FIXTURE_KEY' } } },
    { id: 'agent-default-model', config: { model: 'seed-model' } },
  ])
})

test('独立种子只导出 Harness 原生连接与工具选择，不读取平台流程、执行状态和下游配置', async t => {
  const f = fixture(t)
  const server = { id: 'business', enabled: true, url: 'http://platform.test/hep/mcp/groups/business/v2', headers: [], tools: { mode: 'selected', names: ['run', 'get_composition_run'] } }
  native(f, [server])
  write(join(f.data, 'config/mcp-compositions.json'), 'not a composition catalog')
  write(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/binding.ts'), 'export const fixedCompositions = process.env.BINDING;')
  const { seed, notices } = await invoke(f)
  assert.deepEqual(seed.mcp, { servers: [server], groups: [] })
  assert.deepEqual(notices, [])
  for (const key of ['compositions', 'extensions', 'fixedBindings']) assert.equal(key in seed, false)
})

test('原生分组从当前 v2 来源绑定平台，只向平台入口补充凭据', async t => {
  const f = fixture(t), token = 'a'.repeat(64)
  write(join(f.data, 'mcp/manager.json'), JSON.stringify({ schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: token } }))
  writeMcpAuthorityProjection(f.data, { revision: 'b'.repeat(64), servers: [], sharedToken: token })
  native(f, [
    { id: 'current', url: '/mcp/groups/current/v2' },
    { id: 'legacy-link', url: 'http://platform.test/hep/mcp/groups/legacy-link' },
    { id: 'other', url: 'http://other.test/hep/mcp/groups/other/v2' },
    { id: 'prefix', url: 'http://platform.test/other/mcp/groups/prefix/v2' },
    { id: 'configured', url: 'http://platform.test/hep/mcp/groups/configured/v2', headers: [{ name: 'Authorization', value: 'Bearer own' }] },
    { id: 'external', url: 'http://other.test/external/mcp', tools: { mode: 'selected', names: ['query'] } },
    { id: 'disabled', enabled: false, url: 'http://old.test/hep/mcp/groups/disabled/v2' },
  ])
  const result = await invoke(f, project, id => `http://platform.test/hep/mcp/groups/${id}/v2`)
  const servers = result.seed.mcp.servers
  assert.deepEqual(servers.map(server => server.headers?.[0]?.value), [`Bearer ${token}`, `Bearer ${token}`, `Bearer ${token}`, `Bearer ${token}`, 'Bearer own', undefined, undefined])
  assert.equal(servers[1].url, 'http://platform.test/hep/mcp/groups/legacy-link')
  assert.equal(servers[2].url, 'http://platform.test/hep/mcp/groups/other/v2')
  assert.equal(servers[3].url, 'http://platform.test/hep/mcp/groups/prefix/v2')
  assert.equal(servers[5].url, 'http://other.test/external/mcp')
  assert.deepEqual(servers[5].tools, { mode: 'selected', names: ['query'] })
  assert.equal(servers[6].enabled, false)
})

test('目标平台重绑发布分组和单来源，只在同站保留各自授权', async t => {
  const f = fixture(t), token = 'a'.repeat(64), current = 'https://current.test/hep/'
  bindPlatformEntry(f.data, current)
  write(join(f.data, 'mcp/manager.json'), JSON.stringify({ schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: token } }))
  writeMcpAuthorityProjection(f.data, { revision: 'b'.repeat(64), servers: [], sharedToken: token })
  const headers = [{ name: 'Authorization', value: 'Bearer source-fixture' }]
  const tools = { mode: 'selected', names: [] }
  const external = { id: 'external', url: 'http://outside.test/mcp', headers, tools }
  native(f, [
    { id: 'assets', url: '/mcp/groups/assets/v2', tools },
    { id: 'legacy-assets', url: 'https://old.test/hep/mcp/groups/legacy-assets/v2', headers },
    { id: 'soc', url: current + 'mcp/servers/soc/v2', headers },
    { id: 'unconfigured', url: '/mcp/servers/unconfigured/v2' },
    external,
  ])
  const withTarget = targetEntry => createDeploymentSeed(f.data, project, undefined, { targetEntry })({ agent_id: 'alpha', experiment_id: f.id }, signal())
  const remote = await withTarget('https://target.test/hep/')
  assert.deepEqual(remote.seed.mcp.servers.map(server => server.url), [
    'https://target.test/hep/mcp/groups/assets/v2', 'https://target.test/hep/mcp/groups/legacy-assets/v2',
    'https://target.test/hep/mcp/servers/soc/v2',
    'https://target.test/hep/mcp/servers/unconfigured/v2', external.url,
  ])
  assert.deepEqual(remote.seed.mcp.servers.map(server => server.headers), [[], [], [], [], headers])
  assert.deepEqual(remote.seed.mcp.servers[0].tools, tools)
  assert.ok(remote.notices.some(notice => notice.includes('未携带当前平台凭据')))

  const local = await withTarget(current)
  assert.deepEqual(local.seed.mcp.servers.map(server => server.headers), [
    [{ name: 'Authorization', value: `Bearer ${token}` }], [{ name: 'Authorization', value: `Bearer ${token}` }],
    headers, undefined, headers,
  ])
  assert.ok(local.notices.some(notice => notice.includes('需要专用发布凭据')))
})

test('未迁移的公开 MCP 配置仍可导出连接，普通导出不读取旧凭据', async t => {
  const f = fixture(t)
  write(join(f.data, 'mcp/manager.json'), JSON.stringify({ schemaVersion: 1, servers: [], groups: [] }))
  write(join(f.data, migrationLayout.sidecars.previous), JSON.stringify({ schemaVersion: 1, sharedToken: 'fixture-old-token', servers: {} }))
  native(f, [{ id: 'current', url: 'http://platform.test/hep/mcp/groups/current/v2' }])
  const result = await invoke(f, project, id => `http://platform.test/hep/mcp/groups/${id}/v2`)
  assert.equal(result.seed.mcp.servers[0].url, 'http://platform.test/hep/mcp/groups/current/v2')
  assert.equal(result.seed.mcp.servers[0].headers, undefined)
  assert.ok(result.notices.some(notice => notice.includes('当前 MCP v2 配置')))
})

test('业务代码和 Profile 中的 JS 表达式只作为资产数据读取，不执行', async t => {
  const f = fixture(t), marker = join(f.root, 'must-not-execute')
  write(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/business.mjs'), `throw new Error('must not import business code')`)
  write(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/cordis.patch.yml'), `- id: unrelated\n  config:\n    value: !!js require('fs').writeFileSync('${marker}', 'bad')\n- id: mcp-session-manager\n  config: {servers: [], groups: []}\n`)
  assert.deepEqual((await invoke(f)).seed.mcp, { servers: [], groups: [] })
  assert.equal(existsSync(marker), false)
})

test('模型投影失败不阻塞原生连接导出，凭据来自业务环境声明', async t => {
  const f = fixture(t)
  native(f, [{ id: 'external', url: 'http://external.test/mcp' }])
  const harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8').replace('[TEST_MODEL_KEY]', '[TEST_MODEL_KEY, BUSINESS_KEY]'))
  write(join(f.candidate, '.env'), 'BUSINESS_KEY=retired-value\n')
  const previous = process.env.BUSINESS_KEY
  process.env.BUSINESS_KEY = 'fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.BUSINESS_KEY
    else process.env.BUSINESS_KEY = previous
  })
  const result = await invoke(f, async () => { throw new Error('model missing') })
  assert.equal(result.seed.environment.BUSINESS_KEY, 'fixture')
  assert.equal(result.seed.mcp.servers[0].url, 'http://external.test/mcp')
  assert.equal(result.notices.length, 1)
})

test('独立导出保留显式模型投影与原生环境，忽略平台启动注入的提供方凭据', async t => {
  const f = fixture(t), harness = join(f.candidate, 'harness.yaml')
  const managed = 'XIAOMI_TOKEN_PLAN_CN_API_KEY', marker = 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF'
  const nativeRef = 'LOCAL_LLM_API_KEY', selected = { provider: 'local-qwen', model: 'fixture-model' }
  write(harness, readFileSync(harness, 'utf8').replace('[TEST_MODEL_KEY]', JSON.stringify(['TEST_MODEL_KEY', managed, marker, nativeRef])))
  const previous = process.env
  process.env = { ...previous, HEP_LLM_API_KEY_PROVIDER: 'xiaomi-token-plan-cn',
    [managed]: 'platform-only-fixture', [marker]: managed, [nativeRef]: 'native-fixture' }
  t.after(() => { process.env = previous })

  const fallback = await invoke(f, async () => { throw Error('固定模型投影错误') })
  assert.equal(fallback.seed.environment[nativeRef], 'native-fixture')
  for (const name of [managed, marker]) assert.equal(Object.hasOwn(fallback.seed.environment, name), false)

  const explicit = await invoke(f, async () => ({
    policy: { patch: [], default: selected }, environment: { [nativeRef]: 'business-projection-fixture' },
  }))
  assert.deepEqual(explicit.seed.defaultModel, selected)
  assert.equal(explicit.seed.environment[nativeRef], 'business-projection-fixture')
  for (const name of [managed, marker]) assert.equal(Object.hasOwn(explicit.seed.environment, name), false)

  const selectedManaged = await invoke(f, async () => ({
    policy: { patch: [], default: { provider: 'xiaomi-token-plan-cn', model: 'fixture-model' } },
    environment: { [managed]: 'business-authorized-fixture' },
  }))
  assert.equal(selectedManaged.seed.environment[managed], 'business-authorized-fixture')
  assert.equal(process.env[managed], 'platform-only-fixture')
})

test('旧布局在独立部署生成投影前被拒绝', async t => {
  const f = fixture(t, 'amd64', 'business:alpha', { legacy: true })
  let projected = false
  await assert.rejects(invoke(f, async () => { projected = true; return project() }), /只交付使用 dsh-home 的 Harness v3/)
  assert.equal(projected, false)
})

test('SDK 使用所选 Candidate 的模型投影，保留原生资产', async t => {
  const f = fixture(t, 'amd64', 'business:alpha', { profile: 'sdk' }), harness = join(f.candidate, 'harness.yaml')
  write(join(f.candidate, 'sdk/example.ts'), 'export {}\n')
  write(join(f.candidate, 'sdk/README.md'), '# 测试 SDK\n')
  const original = readFileSync(harness, 'utf8') + '\nrole_instructions:\n  alpha-main: dsh-home/AGENTS.md\n'
  write(harness, original)
  const selection = { provider: 'sdk-provider', model: 'sdk-model' }
  const patch = [{ id: 'sdk-model-binding', config: { selection } }]
  let requested
  const result = await invoke(f, async (agentId, selected, candidatePath) => {
    requested = { agentId, selected, candidatePath }
    return { policy: { patch, default: selection }, environment: {} }
  })
  assert.deepEqual(requested, { agentId: 'alpha', selected: undefined, candidatePath: f.candidate })
  assert.deepEqual(result.seed.modelPatch, patch)
  assert.deepEqual(result.seed.defaultModel, selection)
  assert.deepEqual(result.notices, [])
  assert.equal(readFileSync(harness, 'utf8'), original)
})
