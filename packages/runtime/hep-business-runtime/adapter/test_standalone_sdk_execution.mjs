import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openSdkControlChannel } from '../../../host/hep-sdk/src/control-channel.ts'

const input = '测试输入'
const approved = '获批输出'
const runtimeOutput = 'Runtime 未授权输出'
const terminal = { ID: 'a'.repeat(64), Project: 'fixture-standalone', Service: 'dsh', Name: 'hep-sdk-operation-1', State: 'exited', ExitCode: 0 }

function composeProbe({ target, trace, connection, scenario, root, response }) {
  return `#!${process.execPath}
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { acknowledgeSdkControl, authorizeSdkText, bootstrapSdkControl, sdkControlStatus }
  from ${JSON.stringify(new URL('./sdk-control-client.mts', import.meta.url).href)}
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(argv) + ${JSON.stringify('\n')})
assert.deepEqual(argv.slice(0, 9), ${JSON.stringify(['compose', '--env-file', '/dev/null', '--project-directory', target.directory, '-p', target.project, '-f', target.file])})
const connection = ${JSON.stringify(connection)}
if (argv[9] === 'up') {
  assert.ok(argv.includes('--no-deps') && argv.includes('--force-recreate') && argv.at(-1) === 'dsh')
  if (${Boolean(scenario.cancelRun)}) process.on('SIGINT', () => process.exit(0))
  console.log(JSON.stringify({ type: 'result', status: 'completed', final_response: ${JSON.stringify(runtimeOutput)} }))
  console.error(${JSON.stringify(runtimeOutput)})
  const signal = AbortSignal.timeout(3000)
  const { scope } = await bootstrapSdkControl(connection, signal)
  const bindingDigest = 'sha256:' + 'b'.repeat(64)
  await acknowledgeSdkControl(connection, scope, bindingDigest, signal)
  const { textSessionId: sessionId } = await sdkControlStatus(connection, signal)
  await authorizeSdkText(connection, { sessionId, bindingDigest },
    { inputDigest: ${JSON.stringify('sha256:' + createHash('sha256').update(input).digest('hex'))} }, signal)
  await authorizeSdkText(connection, { sessionId, bindingDigest }, { text: ${JSON.stringify(approved)} }, signal)
  if (${Boolean(scenario.changeReceipt)}) {
    const path = ${JSON.stringify(join(root, 'control-ack.json'))}
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    stored.scope.providerBindingRevision = 'sha256:' + 'f'.repeat(64)
    writeFileSync(path, JSON.stringify(stored))
  }
  process.exitCode = ${scenario.exitCode ?? 0}
} else {
  assert.deepEqual(argv.slice(9), ['ps', '--all', '--format', 'json', 'dsh'])
  console.log(${JSON.stringify(response)})
  process.exitCode = ${scenario.psExitCode ?? 0}
}
`
}

async function fixture(t, scenario = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-standalone-sdk-exec-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = { directory: root, project: terminal.Project, file: join(root, 'compose.yaml') }
  writeFileSync(target.file, '{}\n')
  const scope = {
    workspaceId: 'workspace-standalone', agentId: 'fixture-sdk', instanceId: 'fixture-install', runtimeInstanceId: 'install-1',
    operationId: 'operation-1', runtimeGeneration: 'operation-1', sourceRef: 'git:' + '1'.repeat(40),
    sourceDigest: 'sha256:' + '2'.repeat(64), runtimeKind: 'standalone-dsh',
  }
  const providerBindingRevision = 'sha256:' + '3'.repeat(64)
  const expected = { ...scope, providerBindingRevision }
  const registration = { scope, expectedProviderBindingRevision: providerBindingRevision, subjectId: 'fixture-machine',
    providers: { authentication: 'fixture-auth', identityTrust: 'fixture-trust', accessAuthorization: 'fixture-policy' } }
  const lifetime = new AbortController()
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const verified = { subject: { kind: 'service', id: registration.subjectId, identitySource: 'fixture' }, expiresAt,
    evidence: { method: 'sdk-machine-credential', externalSubject: registration.subjectId, scope: expected, expiresAt } }
  const phases = []
  let worker
  const channel = await openSdkControlChannel({ receiptDirectory: root, temporaryDirectory: root }, registration, {
    read: async () => registration, issue: async () => verified, verify: async () => verified, lifetime: lifetime.signal,
    async authorizeMessage(_evidence, message, signal) {
      phases.push(message)
      if (scenario.cancelRun && message.phase === 'input') worker.kill('SIGINT')
      if (scenario.cancelRelease && message.phase === 'output') {
        worker.kill('SIGTERM')
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      }
    },
  }, input)
  t.after(() => channel.close())
  const { socketPath, capabilityFile, operationId } = JSON.parse(readFileSync(channel.controlFile, 'utf8'))
  const connection = { socketPath, capabilityFile, operationId }
  const trace = join(root, 'docker.jsonl')
  const response = scenario.psOutput ?? JSON.stringify([terminal])
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n')
  writeFileSync(join(root, 'docker'), composeProbe({ target, trace, connection, scenario, root, response }), { mode: 0o700 })
  const driver = join(root, 'execute.mjs')
  writeFileSync(driver, `import assert from 'node:assert/strict'
import { runStandaloneSdkExecution } from ${JSON.stringify(new URL('./standalone-sdk-execution.mts', import.meta.url).href)}
const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]
process.exitCode = await runStandaloneSdkExecution(${JSON.stringify(target)}, ${JSON.stringify(expected)}, ${JSON.stringify(connection)},
  ${scenario.alreadyCancelled ? 'AbortSignal.abort()' : 'undefined'})
assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before)
`)
  const run = () => new Promise(resolve => {
    worker = execFile(process.execPath, [driver], { env: { ...process.env, PATH: root + ':' + process.env.PATH }, timeout: 10_000 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))
  })
  const commands = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)[9]) : []
  return { run, phases, commands, releaseFile: join(root, 'control-result.json') }
}

test('独立受控 SDK 只在当前 Compose 服务确认退出后发布 H09 已批准的结果', async t => {
  const f = await fixture(t, { psOutput: JSON.stringify(terminal) })
  const result = await f.run()
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout.split('\n').filter(Boolean).length, 1)
  const release = JSON.parse(result.stdout)
  assert.equal(release.type, 'result')
  assert.equal(release.status, 'completed')
  assert.equal(release.final_response, approved)
  assert.deepEqual(f.commands(), ['up', 'ps'])
  assert.deepEqual(f.phases.map(({ phase, text }) => [phase, text]), [['input', input], ['output', approved]])
})

test('独立受控 SDK 对缺席、未知或未成功退出的服务拒绝发布', async t => {
  for (const response of [[], [{ ...terminal, Project: 'other' }], [{ ...terminal, Service: 'home-init' }],
    [{ ...terminal, Name: 'hep-sdk-previous-operation' }],
    [{ ...terminal, State: 'running' }], [{ ...terminal, State: 'unknown' }], [{ ...terminal, ExitCode: 37 }],
    [terminal, { ...terminal, ID: 'c'.repeat(64) }]]) {
    await t.test(JSON.stringify(response), async subtest => {
      const f = await fixture(subtest, { psOutput: JSON.stringify(response) })
      assert.deepEqual(await f.run(), { code: 1, stdout: '', stderr: '' })
      assert.deepEqual(f.phases.map(({ phase }) => phase), ['input'])
      assert.equal(existsSync(f.releaseFile), false)
    })
  }
})

test('独立受控 SDK 保留任务失败码并拒绝状态读取失败和回执换绑', async t => {
  for (const [scenario, expectedCode, expectedCommands] of [
    [{ exitCode: 37 }, 37, ['up']], [{ psExitCode: 1 }, 1, ['up', 'ps']], [{ changeReceipt: true }, 1, ['up', 'ps']],
  ]) {
    await t.test(JSON.stringify(scenario), async subtest => {
      const f = await fixture(subtest, scenario)
      assert.deepEqual(await f.run(), { code: expectedCode, stdout: '', stderr: '' })
      assert.deepEqual(f.commands(), expectedCommands)
      assert.equal(existsSync(f.releaseFile), false)
    })
  }
})

test('独立受控 SDK 取消时不派发或终止已发起的结果授权，保留信号退出码', async t => {
  await t.test('执行前取消', async subtest => {
    const f = await fixture(subtest, { alreadyCancelled: true })
    assert.deepEqual(await f.run(), { code: 130, stdout: '', stderr: '' })
    assert.deepEqual(f.commands(), [])
  })
  await t.test('Compose 运行时收 SIGINT', async subtest => {
    const f = await fixture(subtest, { cancelRun: true })
    assert.deepEqual(await f.run(), { code: 130, stdout: '', stderr: '' })
    assert.deepEqual(f.commands(), ['up'])
    assert.deepEqual(f.phases.map(({ phase }) => phase), ['input'])
    assert.equal(existsSync(f.releaseFile), false)
  })
  await t.test('授权输出时收 SIGTERM', async subtest => {
    const f = await fixture(subtest, { cancelRelease: true })
    assert.deepEqual(await f.run(), { code: 143, stdout: '', stderr: '' })
    assert.deepEqual(f.phases.map(({ phase }) => phase), ['input', 'output'])
    assert.equal(existsSync(f.releaseFile), false)
  })
})
