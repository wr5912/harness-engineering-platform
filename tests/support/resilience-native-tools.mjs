import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'resilience-native-tools'
export const inject = ['terminalController', 'tools', 'sandbox', 'sandboxPolicy', 'workingDirectory']
export const approvalDecisions = ['rejected', 'allowed-once']
export const approvalTarget = outcome => `native-approval-${outcome}.txt`

async function callTool(agent, ctx, signal, name, args) {
  const { results } = await ctx.tools.execute({ agent, signal,
    calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }] })
  assert.equal(results.length, 1)
  return results[0].result
}

async function exercise(agent, ctx, cwd, outside, signal) {
  assert.equal(process.cwd(), cwd)
  assert.equal(agent.session.header.cwd, cwd)
  assert.ok(existsSync(join(dirname(cwd), '.git')), '管理进程看到控制仓的原生 Git 工作树')
  const services = ctx
  assert.ok(!services.workingDirectory.host(agent.session))
  const path = join(cwd, 'native-tools-fixture.txt')
  const userTerminalId = randomUUID()
  const call = (name, args) => callTool(agent, ctx, signal, name, args)
  const succeeds = async (name, args) => {
    const result = await call(name, args)
    assert.equal(result.isError, false, name + '：' + JSON.stringify(result.error))
    return JSON.stringify(result.value)
  }
  await succeeds('write', { file_path: path, content: 'native write\n' })
  assert.match(await succeeds('read', { file_path: path }), /native write/)
  await succeeds('edit', { file_path: path, old_string: 'native write', new_string: 'native edit' })
  assert.match(await succeeds('grep', { pattern: 'native edit', path: cwd }), /native-tools-fixture\.txt/)
  assert.equal(readFileSync(path, 'utf8'), 'native edit\n')
  assert.match(await succeeds('bash', { command: "printf 'native command'", description: '验收原生命令输出' }), /native command/)
  const refused = await call('write', { file_path: outside, content: 'outside' })
  assert.equal(refused.isError, true)
  assert.match(JSON.stringify(refused.error), /FS_SANDBOX_DENIED/)
  const backend = await services.sandbox.describe(signal)
  assert.ok(backend && ['full', 'partial'].includes(backend.enforcement))
  // 先证明部署账号对照路径可写，再验证 DSH 沙箱内的同一操作。
  writeFileSync(outside, 'host-write-check', { flag: 'wx', mode: 0o600 })
  unlinkSync(outside)
  const target = "'" + outside.replaceAll("'", "'\\''") + "'"
  const deniedCommand = await call('bash', {
    command: 'if printf outside > ' + target + '; then exit 0; fi; printf write-blocked; exit 42',
    description: '验收工作区外创建被拒绝',
  })
  assert.equal(deniedCommand.isError, false, JSON.stringify(deniedCommand.error))
  const execution = deniedCommand.value
  assert.equal(execution.kind, 'foreground')
  assert.equal(execution.exitCode, 42)
  assert.equal(execution.stdout.text, 'write-blocked')
  assert.equal(execution.sandbox?.mode, 'workspace-write')
  assert.equal(execution.sandbox?.enforcement, backend.enforcement)
  assert.equal(existsSync(outside), false)
  assert.equal(services.sandboxPolicy.resolve({ session: agent.session }).mode, 'workspace-write')

  const userTerminal = await ctx.terminalController.create(agent, { id: userTerminalId, cols: 80, rows: 24 }, signal)
  const screen = { offset: 0, count: 24, maxBytes: 8192 }
  try {
    assert.equal(userTerminal.origin, 'user')
    assert.equal(userTerminal.state, 'running')
    assert.equal(userTerminal.cwd, cwd)
    assert.equal(userTerminal.sandboxMode, undefined)
    while (!(await ctx.terminalController.readScreen(agent, userTerminalId, screen)).text.includes('native-user-terminal')) {
      await delay(50, undefined, { signal })
    }
  } finally { await ctx.terminalController.close(agent, userTerminalId) }

  const terminal = await ctx.terminalController.openForAgent(agent, { title: '原生终端验收', cols: 80, rows: 24,
    policy: services.sandboxPolicy.resolve({ session: agent.session }), preferredShells: ['bash'] }, signal)
  try {
    assert.equal(terminal.info.origin, 'agent')
    assert.equal(terminal.info.sandboxMode, 'workspace-write')
    await terminal.write("printf '%s%s\\n' terminal- native-proof\n")
    while (!terminal.read(screen).text.includes('terminal-native-proof')) {
      signal.throwIfAborted()
      assert.equal(terminal.info.state, 'running')
      await delay(50, undefined, { signal })
    }
  } finally { await ctx.terminalController.close(agent, terminal.id) }
  return { backend, scope: 'workspace-write', userTerminal: userTerminal.origin, agentTerminal: terminal.info.origin }
}

async function exerciseApproval(agent, ctx, signal) {
  const standingMode = () => ctx.sandboxPolicy.resolve({ session: agent.session }).mode
  assert.equal(standingMode(), 'read-only')
  for (const outcome of approvalDecisions) {
    const result = await callTool(agent, ctx, signal, 'bash', {
      command: `printf '%s\\n' ${outcome} >> ${approvalTarget(outcome)}`,
      description: '验收一次性工作区写入授权',
      sandbox_permissions: 'workspace-write',
      justification: `在隔离验收工作区写入 ${approvalTarget(outcome)}`,
    })
    assert.equal(result.isError, outcome === 'rejected', JSON.stringify(result.error))
    if (outcome === 'rejected') {
      assert.equal(result.error.info.code, 'SANDBOX_ESCALATION_REJECTED')
    } else {
      assert.equal(result.value.exitCode, 0)
      assert.equal(result.value.sandbox.mode, 'workspace-write')
    }
    assert.equal(standingMode(), 'read-only')
  }
  return { standingMode: standingMode() }
}

/** 仅由隔离验收 Profile 装入。以正式会话的原生工具、审批与终端服务执行。 */
export function apply(ctx, { request, result, cwd, outside }) {
  const started = new Set()
  let resumedSession
  ctx.on('agent/created', async ({ agent, signal }) => {
    if (resumedSession || !existsSync(request) || readFileSync(request, 'utf8') !== 'pending') return
    resumedSession = agent.session.id
    // 在正式激活钩子之前写入历史会话曾记录的宿主选择。
    const previous = { id: 'hep-manager-' + randomUUID(), cwd }
    await ctx.workingDirectory.setHost(agent, previous, signal)
    assert.deepEqual(ctx.workingDirectory.host(agent.session), previous)
  }, { prepend: true })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (!existsSync(request)) return next()
    const target = readFileSync(request, 'utf8')
    const approval = target === `approval:${agent.session.id}`
    if ((!approval && target !== agent.session.id) || started.has(target)) return next()
    started.add(target)
    const evidence = approval ? result + '.approval' : result
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    try {
      if (!approval) assert.equal(agent.session.id, resumedSession)
      const outcome = approval ? await exerciseApproval(agent, ctx, timeout) : await exercise(agent, ctx, cwd, outside, timeout)
      writeFileSync(evidence, JSON.stringify({ status: 'passed', ...outcome }), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      writeFileSync(evidence, JSON.stringify({ status: 'failed', detail: error.stack }), { flag: 'wx', mode: 0o600 })
      throw error
    }
    return next()
  })
}
