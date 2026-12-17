import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { withoutPlatformInjectedModelCredential } from '@harness-engineering-platform/hep-context/model-credential'
import { background } from '@harness-engineering-platform/hep-context/background'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { inspectTemporaryRegistration } from '@harness-engineering-platform/hep-deploy/temporary-gc'
import { sdkOperationPath, sdkOperationScratchPath } from '@harness-engineering-platform/hep-instances/sdk-operation-paths'
import { readSdkOperation, saveSdkOperation, sdkInstance, stopSdkInstance } from './operations.ts'
import { clearSdkOperationInputs } from './operation-inputs.ts'

const [directory, temporary] = process.argv.slice(2)
const dataRoot = process.env.HARNESS_ASSET_ROOT
const program = process.env.HARNESS_PROGRAM_ROOT
if (!directory || !dataRoot || !program || sdkOperationPath(dataRoot, basename(directory)) !== directory
  || realpathSync(directory) !== directory) throw new Error('SDK Worker 的操作回执不属于当前工作区')
const operation = readSdkOperation(directory)
if (operation.id !== basename(directory) || sdkOperationScratchPath(dataRoot, operation.temporary) !== temporary
  || realpathSync(temporary) !== temporary) {
  throw new Error('SDK Worker 的操作回执与暂存目录不一致')
}
const controlRoot = dirname(program)
const lease = inspectTemporaryRegistration(controlRoot, relative(controlRoot, temporary))
if (lease?.kind !== 'private' || lease.state !== 'active' || !('command' in lease) || !lease.command.running) {
  throw new Error('SDK Worker 的暂存租约不可用')
}
const config = JSON.parse(readFileSync(join(temporary, 'worker.json'), 'utf8')) as {
  root: string; program: string; cli?: string; stopCli?: string; secret_env_keys: string[]; model_policy: boolean; controlFile?: string
}
if (config.root !== dataRoot || config.program !== program) throw new Error('SDK Worker 的部署配置不属于当前工作区')
const secrets = config.secret_env_keys.map(key => process.env[key]).filter((value): value is string => Boolean(value))
const redact = (text: string) => secrets.reduce((text, secret) => text.split(secret).join('[REDACTED]'), redactText(text))
const cli = config.cli ?? join(config.program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-sdk-run.mts')
const stopFile = join(temporary, 'stop-requested')
const environment = { ...withoutPlatformInjectedModelCredential(), HARNESS_ASSET_ROOT: config.root, HARNESS_PROGRAM_ROOT: config.program,
  HARNESS_SDK_OPERATION_ID: operation.id, HARNESS_SDK_STOP_FILE: stopFile, HARNESS_SDK_CONTROL_FILE: config.controlFile }
let stopping = false, finished = false, stderr = '', pending = '', result: Record<string, any> | undefined
const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8')
let stopPromise: Promise<boolean> | undefined
const save = () => saveSdkOperation(directory, operation, temporary)
const stop = async () => {
  if (stopping || finished) return
  stopping = true; operation.status = 'stopping'; save()
  writeFileSync(stopFile, '', { mode: 0o600 })
  stopPromise = (async () => {
    const current = await sdkInstance(config.root, operation, config.program)
    if (current?.sdk_operation_id !== operation.id) {
      child.kill('SIGTERM')
      return false
    }
    await stopSdkInstance(config.root, operation, config.stopCli ?? join(config.program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-stop.mts'), environment)
    child.kill('SIGTERM')
    return true
  })().catch(error => {
    operation.error = redact(error.message)
    child.kill('SIGTERM')
    return false
  })
}
const args = [cli, '--repo', config.root, 'sdk-run', '--source', operation.source, '--instance', operation.instance_id, '--input-file', join(temporary, 'input.json')]
if (config.model_policy) args.push('--model-policy', join(temporary, 'model-policy.json'))
const child = spawn(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath, args,
  { cwd: config.root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
function consumeTerminal(value: Record<string, any>) {
  if (value.profile !== 'sdk' || !['completed', 'failed', 'unknown', 'stopped'].includes(value.status)) return false
  if (value.name === operation.instance_id && (value.sdk_operation_id === undefined || value.sdk_operation_id === operation.id)) {
    result = value
    if (value.runtime_started === true) operation.runtime_started = true
  }
  return true
}
const line = (raw: string) => {
  if (!raw.trim()) return
  const clean = redact(raw)
  try {
    const value = JSON.parse(clean)
    if (value.type === 'launching' && value.sdk_operation_id === operation.id || value.type === 'initialized') operation.runtime_started = true
    if (!consumeTerminal(value)) operation.events = [...operation.events, value].slice(-200)
  } catch { operation.events = [...operation.events, { message: clean.slice(-4000) }].slice(-200) }
  save()
}
const consumeStdout = (text: string) => {
  pending += text
  let index: number
  while ((index = pending.indexOf('\n')) >= 0) { line(pending.slice(0, index)); pending = pending.slice(index + 1) }
  if (pending.length > 16 * 1024 * 1024) { line(pending.slice(0, 4000) + '…'); pending = '' }
}
const consumeStderr = (text: string) => {
  const combined = stderr + text
  stderr = combined.length > 8000 ? redact(combined).slice(-8000) : combined
}
child.stdout.on('data', (chunk: Buffer) => consumeStdout(stdoutDecoder.write(chunk)))
child.stderr.on('data', (chunk: Buffer) => consumeStderr(stderrDecoder.write(chunk)))
child.once('error', error => { operation.error = redact(error.message) })

function receiptConfirmsStop() {
  return result?.sdk_operation_id === operation.id
    && (result.container_stopped === true || result.status === 'stopped' && result.runtime_started === false)
}

function terminalStatus(cancelled: boolean, stopped: boolean, beforeLaunch: boolean, code: number | null) {
  if (cancelled) {
    return stopped || (beforeLaunch && !operation.runtime_started) || receiptConfirmsStop()
      ? 'stopped' : 'unknown'
  }
  const state = result?.status
  if (state === 'unknown' || state === 'failed') return state
  if (code === 0 && state === 'completed') return 'completed'
  return beforeLaunch ? 'failed' : 'unknown'
}

function terminalError(cancelled: boolean, code: number | null) {
  if (operation.status === 'stopped') return undefined
  if (operation.status === 'unknown') {
    return cancelled ? operation.error || '未能确认 SDK 实例已停止，请核对实例状态'
      : redact(result?.message || stderr || '未收到最终执行回执，结果待核对；请查询或停止原实例，平台不会自动重跑。')
  }
  if (operation.status === 'failed') {
    return redact(result?.error || result?.message || operation.error || stderr || `SDK 调试程序退出（${code}），没有返回完成回执`)
  }
  return operation.error
}

async function finish(code: number | null) {
  consumeStdout(stdoutDecoder.end())
  consumeStderr(stderrDecoder.end())
  line(pending)
  let beforeLaunch = false
  try { beforeLaunch = (await sdkInstance(config.root, operation, config.program))?.sdk_operation_id !== operation.id }
  catch {   }
  const stopped = stopPromise ? await stopPromise : false
  const cancelled = stopping || existsSync(stopFile) || result?.status === 'stopped'
  operation.status = terminalStatus(cancelled, stopped, beforeLaunch, code)
  operation.error = terminalError(cancelled, code)
  if (result) operation.session_id = result.session_id
  const finalResponse = result?.final_response
  if (cancelled || result) operation.final_response = !cancelled && typeof finalResponse === 'string' ? finalResponse : ''
  try { save(); finished = true }
  finally { clearSdkOperationInputs(temporary) }
}
child.once('close', code => {
  background('保存 SDK 运行结果', () => finish(code), { onError(type) {
    process.exitCode = 1
    console.warn('SDK 运行结果暂无法保存：%s', type)
  } })
})
function requestStop() {
  background('停止 SDK 运行', stop, { onError(type) {
    process.exitCode = 1
    child.kill('SIGTERM')
    operation.status = 'unknown'
    operation.error = `SDK 停止状态无法确认（${type}）`
    try { save() } catch { console.warn('SDK 停止状态暂无法保存') }
  } })
}
process.on('SIGTERM', requestStop)
process.on('SIGINT', requestStop)
operation.worker_pid = process.pid; operation.status = 'running'; save()
if (existsSync(stopFile)) requestStop()
