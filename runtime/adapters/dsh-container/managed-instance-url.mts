import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { composeProcessEnvironment } from '../../../packages/host/hep-context/contracts/docker-process-environment.ts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { ownedComposeRows, readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { probeManagedPasswordEntry, probeManagedPublicEntry, probeManagedTokenEntry, uniqueManagedTokenUrl } from './managed-instance-web-entry.mts'

const program = resolve(import.meta.dirname, '../../..')
const execute = promisify(execFile)
const help = '用法：hep instance [--repo 数据根] url <实例> [--non-interactive]'
const containerFormat = '{"ID":{{json .ID}},"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'
const duration = 30_000
type Target = ReturnType<typeof readManagedInstanceTarget>

async function docker(args: string[], signal: AbortSignal) {
  return execute('docker', args, { signal, encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024, env: composeProcessEnvironment() })
}

async function runningContainer(target: Target, signal: AbortSignal) {
  try {
    const { stdout } = await docker(['ps', '--filter', 'label=com.docker.compose.project=' + target.project,
      '--filter', 'label=com.docker.compose.service=dsh', '--format', containerFormat], signal)
    const rows = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const id = rows[0]?.ID
    if (rows.length === 1 && typeof id === 'string' && /^[0-9a-f]{12,64}$/.test(id)
      && ownedComposeRows(rows, target.file, target.dataRoot, target.legacyRoots)) return id
  } catch {
    signal.throwIfAborted()
  }
  throw new Error(`实例 ${target.name} 没有可确认归属的运行中 DSH 容器`)
}

async function generationStart(id: string, signal: AbortSignal) {
  try {
    const { stdout } = await docker(['inspect', '--format', '{{.State.StartedAt}}', id], signal)
    const startedAt = stdout.trim()
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(startedAt)) return startedAt
  } catch {
    signal.throwIfAborted()
  }
  throw new Error('无法确认目标实例的运行代次，未读取认证 URL')
}

function registeredWebRoot(manifest: Target['manifest']) {
  const port = manifest.port
  const base = Object.hasOwn(manifest, 'web_base_path') ? manifest.web_base_path : '/'
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw new Error('实例登记的回环入口无效')
  return new URL(`http://127.0.0.1:${port}${base}`)
}

async function gatewayUrl(target: Target, signal: AbortSignal) {
  if (typeof target.manifest.agent_id !== 'string') throw new Error('业务实例缺少 Agent 登记')
  let state: { ready?: boolean; url?: string; detail?: string }
  try {
    const { stdout } = await execute(process.execPath, [join(import.meta.dirname, 'business.ts'),
      '--check-entry', target.dataRoot, target.manifest.agent_id, target.name],
    { signal, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 })
    state = JSON.parse(stdout)
  } catch (error) {
    signal.throwIfAborted()
    const prefix = 'BUSINESS_STARTUP_ERROR:'
    const stderr = (error as { stderr?: string }).stderr ?? ''
    const reason = stderr.split('\n').reverse().find(line => line.startsWith(prefix))
    throw new Error(reason?.slice(prefix.length) || '业务网页入口配置或实例登记读取失败，请核对当前数据工作区与网关登记')
  }
  if (state.ready !== true || typeof state.url !== 'string') throw new Error(state.detail || '无法确认业务网关入口')
  return state.url
}

async function requireReadyProbe(root: URL, signal: AbortSignal, password: boolean) {
  const deadline = performance.now() + duration
  for (;;) {
    const result = await (password ? probeManagedPasswordEntry : probeManagedPublicEntry)(root, signal)
    if (result.ok) return
    if (performance.now() >= deadline) throw new Error((password ? '密码登录入口' : '免认证入口') + '探针失败：' + result.reason)
    await delay(1000, undefined, { signal })
  }
}

async function recentToken(root: URL, id: string, startedAt: string, signal: AbortSignal) {
  const deadline = performance.now() + duration
  for (;;) {
    const { stdout } = await docker(['logs', '--since', startedAt, id], signal).catch(error => {
      signal.throwIfAborted()
      return { stdout: typeof error.stdout === 'string' ? error.stdout : '' }
    })
    const candidate = uniqueManagedTokenUrl(stdout, root)
    const checked = candidate ? await probeManagedTokenEntry(root, new URL(candidate), signal) : null
    if (candidate && checked?.ok && await generationStart(id, signal) === startedAt) return candidate
    if (performance.now() >= deadline) {
      throw new Error(checked ? '认证 URL 探针失败：' + checked.reason
        : '未从本次进程日志中取得唯一的认证 URL（不返回历史链接，也不拼造 Token）')
    }
    await delay(1000, undefined, { signal })
  }
}

async function instanceUrl(dataRoot: string, name: string, explicit: boolean, signal: AbortSignal) {
  const target = readManagedInstanceTarget(program, dataRoot, name, signal)
  const { manifest } = target
  if (manifest.profile === 'sdk') return JSON.stringify({
    name, profile: 'sdk', url: null, note: '此实例通过官方 TypeScript SDK 的本地 stdio 调用，请查看 SDK 接入文档。',
  })
  await verifyManagedDockerRegistration(target, signal)
  if (manifest.business_control) {
    await runningContainer(target, signal)
    return gatewayUrl(target, signal)
  }
  const root = registeredWebRoot(manifest)
  if (manifest.profile === 'web-lan' || manifest.unsafe_no_auth) {
    await runningContainer(target, signal)
    await requireReadyProbe(root, signal, manifest.profile === 'web-lan')
    return `http://127.0.0.1:${manifest.port}${root.pathname}`
  }
  if (!explicit && !process.stdout.isTTY) throw new Error('标准输出不是交互终端；认证 URL 含本次进程 Token。确需由脚本或 IDE 消费时显式加 --non-interactive，并自行保护标准输出')
  const id = await runningContainer(target, signal)
  const token = await recentToken(root, id, await generationStart(id, signal), signal)
  if (explicit) console.error('警告：标准输出含本次进程认证 URL（敏感），调用方负责管道与终端记录。')
  return token
}

function urlArguments(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, 'url', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { 'non-interactive': { type: 'boolean' } } })
  if (positionals.length !== 1) throw new Error(help)
  return { repo, name: positionals[0], explicit: Boolean(values['non-interactive']) }
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: urlArguments,
  execute: (dataRoot, options, signal) => instanceUrl(dataRoot, options.name, options.explicit, signal),
})
