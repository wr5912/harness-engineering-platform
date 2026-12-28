import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { agentCommand } from '../agent/process.mts'

const implementation = new URL('../agent/process.mts', import.meta.url).href
function execute(source, options = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { agentCommand } from ${JSON.stringify(implementation)};\n${source}`], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk; options.onStderr?.(String(chunk), child) })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
  return { child, done }
}

test('子命令进度在退出前可见，stdout 原样返回，跨 chunk 凭据与 UTF-8 正确脱敏', async () => {
  let live = false
  const command = `
    process.stderr.write(Buffer.from('巡检').subarray(0, 2));
    setTimeout(() => {
      process.stderr.write(Buffer.from('巡检').subarray(2));
      process.stderr.write(' password="split');
    }, 20);
    setTimeout(() => process.stderr.write(' secret" github_pat_abcdef1234 https://user:pass@example.com/a?token=query-secret\\nAuthorization: Basic dXNlcjpwYXNzd29yZA==\\n{"Proxy-Authorization":"Basic ZGVtbzpwYXNz"}\\n'), 40);
    setTimeout(() => {
      const bytes = Buffer.from('{"token":"private-json","text":"中文"}');
      const cut = bytes.indexOf(Buffer.from('中')) + 1;
      process.stdout.write(bytes.subarray(0, cut));
      setTimeout(() => process.stdout.write(bytes.subarray(cut)), 10);
    }, 350);
  `
  const operation = execute(`const output = await agentCommand(process.execPath, ['-e', ${JSON.stringify(command)}]); console.log(JSON.stringify(output));`, {
    onStderr: (text, child) => { if (text.includes('巡检')) live = child.exitCode === null },
  })
  const result = await operation.done
  assert.equal(result.code, 0)
  assert.equal(live, true, '必须在子命令结束之前实时回显')
  assert.equal(JSON.parse(result.stdout), '{"token":"private-json","text":"中文"}')
  assert.match(result.stderr, /巡检/)
  for (const secret of ['split secret', 'github_pat_abcdef1234', 'user:pass', 'query-secret', 'private-json', 'dXNlcjpwYXNzd29yZA==', 'ZGVtbzpwYXNz']) assert.equal(result.stderr.includes(secret), false)
  assert.match(result.stderr, /REDACTED/)
})

test('非捕获输出也转到 stderr，原始失败退出码和 TLS 诊断保留且凭据不进入错误', async () => {
  const kind = ['OPENSSH', 'PRIVATE KEY'].join(' ')
  const begin = `-----BEGIN ${kind}-----`, end = `-----END ${kind}-----`
  const command = `
    process.stdout.write(${JSON.stringify(`${begin}\nsynthetic-stream-body\n`)});
    process.stderr.write(${JSON.stringify(`GnuTLS recv error (-110): token=private-token\n${begin}\n`)});
    setTimeout(() => {
      process.stdout.write(${JSON.stringify(`${end}\nphase completed\n`)});
      process.stderr.write('synthetic-partial-body');
      process.exitCode = 23;
    }, 20);
  `
  const result = await execute(`try { await agentCommand(process.execPath, ['-e', ${JSON.stringify(command)}], { capture: false }) } catch(error) { console.log(error.message) }`).done
  assert.equal(result.code, 0)
  assert.match(result.stderr, /phase completed/)
  assert.match(result.stdout, /执行失败（23）.*GnuTLS recv error \(-110\)/s)
  assert.equal(result.stdout.includes('private-token'), false)
  assert.equal(result.stderr.includes('private-token'), false)
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-(stream|partial)-body/)
})

test('没有可见输出的命令定期报告真实耗时，输出不暴露参数', { timeout: 25_000 }, async () => {
  const operation = execute(`await agentCommand(process.execPath, ['-e', 'setTimeout(()=>{}, 16_000)', 'argument-secret']);`)
  const result = await operation.done
  assert.equal(result.code, 0)
  assert.match(result.stderr, /仍在执行（已用时 1[56] 秒）/)
  assert.equal(result.stderr.includes('argument-secret'), false)
})

test('实际失败退出码以结构化 cause 返回，不靠日志文字判断网络重试', async () => {
  await assert.rejects(agentCommand(process.execPath, ['-e', 'process.exit(56)']), error => error.cause?.exitCode === 56)
})
