import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMcpAccess } from '@harness-engineering-platform/hep-business-control/mcp-access'
import { configureBusinessControlStateRoot, currentBusinessContext, sharedInstanceIdentity } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { businessRpcDigest, signBusinessAssertion } from '@harness-engineering-platform/hep-business-control/runtime-transport'

function accessFixture(t, anonymous) {
  const root = mkdtempSync(join(tmpdir(), 'business-native-approval-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binding = { workspaceId: 'fixture', agentId: 'soc', instanceId: 'fixture-soc',
    runtimeGeneration: 'fixture-generation', sourceDigest: 'fixture-source' }
  const secret = randomBytes(48)
  const issuer = 'https://identity.fixture.invalid'
  const sharedSecretFile = join(root, 'binding.secret')
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const identity = anonymous ? sharedInstanceIdentity(binding) : {
    subject: { id: 'fixture-user', kind: 'human', identitySource: issuer }, expiresAt,
    evidence: { issuer, externalSubject: 'fixture-user', method: 'fixture', verifiedAt: new Date().toISOString(), expiresAt },
  }
  mkdirSync(join(root, 'config'))
  writeFileSync(sharedSecretFile, secret)
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({
    schemaVersion: 1, enabled: true,
    authentication: { endpoint: issuer + '/authenticate' }, identityTrust: { endpoint: issuer + '/trust' },
    agents: [{ agentId: binding.agentId, enabled: true, subjects: [identity.subject.id], actions: ['*'], sourceDigest: binding.sourceDigest }],
    gateway: { sharedSecretFile, instances: [{ agentId: binding.agentId, instanceId: binding.instanceId, sourceDigest: binding.sourceDigest,
      ...(anonymous ? { accessMode: 'anonymous', identityMode: 'development', providerBindings: { accessAuthorization: 'fixture-policy' } } : {}) }],
      providerRegistrations: anonymous ? [{ id: 'fixture-policy', kind: 'accessAuthorization', endpoint: 'https://access.fixture.invalid/decide' }] : [] },
  }))
  const control = configureBusinessControlStateRoot(root, join(root, 'runtime-state'))
  control.setAvailable(true)
  control.registerInstance(binding)
  assert.equal(control.isAnonymousInstance(binding), anonymous)
  assert.equal(control.isUnrestrictedInstance(binding), false)
  control.recordAgentAuthentication(binding)
  const snapshot = control.issueSnapshot(binding.instanceId)
  control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId)
  const sessionId = 'fixture-native-session'
  control.bindSession(control.createContext(identity, binding), sessionId)
  const transport = createMcpAccess({
    get: name => name === 'businessRuntime' ? { binding } : undefined,
    effect: effect => t.after(effect()),
    webServer: { publicPath: path => '/hep' + path },
  }, {
    assetRoot: root, businessRuntime: true, servers: () => [],
    source: { withSourceRequest() {}, allowsSourceOperation() {} },
    resolveGatewayInstance: async () => ({ binding }), withDraftInstance: (_binding, run) => run(),
  }).transport
  return { binding, secret, sessionId, transport, subject: identity.subject }
}

async function nativeSession(t, sessionId) {
  const require = createRequire(realpathSync(process.env.HEP_DSH))
  const toolRequire = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
  const { Context } = require('@deepseek-ai/cordis')
  const { ToolRuntime } = require('@deepseek-ai/dsh-tools')
  const { SystemPrompt } = require('@deepseek-ai/dsh-system-prompt')
  const { apply: nativeRegistry } = require('@deepseek-ai/dsh-tool-registry-native')
  const { MemorySessionDataService, createLiveSession } = require('@deepseek-ai/dsh-agent-loop-testkit')
  const { createScope } = toolRequire('@deepseek-ai/dsh-scope')
  const { default: ApprovalService } = toolRequire('@deepseek-ai/dsh-user-approval')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(require('@deepseek-ai/dsh-session-store').default)
  await ctx.plugin(require('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin({ name: 'approval-transport-fixture', apply(inner) {
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner)
    nativeRegistry(inner)
  } })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const session = await createLiveSession(ctx, { id: sessionId })
  const agent = { id: session.id, session }
  agent.ctx = createScope(ctx, agent).ctx
  session.append('turn/start', { turn: 1 })
  return { ctx, agent }
}

for (const anonymous of [false, true]) test(`${anonymous ? '免登录且绑定操作授权的' : '需要个人登录的'}签名 MCP 调用只接收当前原生批准及其原参数`, async t => {
  const { binding, secret, sessionId, transport, subject } = accessFixture(t, anonymous)
  const { ctx, agent } = await nativeSession(t, sessionId)
  const name = 'mcp__fixture__policy_change', rawName = 'policy_change'
  const args = { stop: 'apply', run_id: 'fixture-preview' }
  const rpc = { method: 'tools/call', params: { name: rawName, arguments: args } }
  const url = '/mcp/groups/fixture/v2'
  let decision = 'allowed-once', received
  ctx.on('approval/request', async () => decision)
  ctx.on('tools/pre-execute', async () => ({ kind: 'ask', reason: '核对隔离用例的草案' }))
  ctx.tools.register({
    name, description: '离线审批传输夹具', parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_value, exec) {
      await transport.withToolContext(exec, async () => {
        const context = currentBusinessContext()
        const request = { method: 'POST', url, headers: signBusinessAssertion(secret, {
          binding, context, requestDigest: businessRpcDigest(rpc),
          issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url'),
        }, 'POST', '/hep' + url) }
        await transport.acceptGroupTransport(request)
        received = await transport.withGroupRequest(request, rpc.method, () => currentBusinessContext(), rpc)
        const replaced = { ...rpc, params: { ...rpc.params, arguments: { ...args, run_id: 'different' } } }
        assert.throws(() => transport.withGroupRequest(request, rpc.method, () => assert.fail('调用参数已变更'), replaced),
          /业务 MCP 请求内容与签名不一致/u)
      }, rawName)
      const readApproval = () => currentBusinessContext().nativeApproval
      assert.equal(await transport.withToolContext(exec, readApproval), undefined)
      assert.equal(await transport.withToolContext({ ...exec, parent: {} }, readApproval, rawName), undefined)
      assert.equal(await transport.withToolContext({ ...exec, arguments: {} }, readApproval, rawName), undefined)
      return { reached: true }
    },
  })
  const run = async step => {
    agent.session.append('step/start', { turn: 1, step })
    return ctx.tools.execute({ agent, signal: AbortSignal.timeout(4000), log: { turn: 1, step },
      calls: [{ id: 'fixture-call-' + step, name, arguments: JSON.stringify(args) }] })
  }
  assert.equal((await run(1)).results[0].result.isError, false)
  assert.equal(received.invocationId, 'fixture-call-1')
  assert.deepEqual(received.subject, subject)
  assert.equal(received.scope.sessionId, sessionId)
  const approval = agent.session.snapshotEvents().find(event => event.type === 'approval/decided')
  assert.deepEqual(received.nativeApproval, { toolName: rawName,
    inputDigest: businessRpcDigest({ method: rpc.method, params: args }), time: approval.time })
  decision = 'rejected'
  received = undefined
  assert.equal((await run(2)).results[0].result.isError, true)
  assert.equal(received, undefined)
})
