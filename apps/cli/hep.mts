import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { platformBuildVersion } from '../../packages/host/hep-context/contracts/installed-workspace-identity.ts'
import { refuseRetiredInstanceCommand } from './retired-instance.mts'

const CLI_ROOT = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(CLI_ROOT, '../..')
const PLATFORM_ROOT = join(PROJECT_ROOT, 'packages/tooling/hep-deploy/platform-support')
const DEPLOY = join(PLATFORM_ROOT, 'dsh-deploy')

type Domain = 'platform' | 'deploy' | 'agent' | 'eval' | 'instance' | 'image' | 'mcp' | 'data' | 'test' | 'check' | 'dsh' | 'paths' | 'config' | 'backup' | 'restore' | 'uninstall' | 'db' | 'gc' | 'doctor'
const effectiveNode = process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath
const effectivePython = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
const nodeEnvironment = { ...process.env, HEP_NODE: effectiveNode, HARNESS_NODE: effectiveNode }
const effectiveEnvironment = { ...nodeEnvironment, HEP_PYTHON: effectivePython, HARNESS_PYTHON: effectivePython }
const workspaceMutationDomains = new Set(['agent', 'config', 'data', 'db', 'eval', 'gc', 'instance', 'mcp'])

const domains: Record<Domain, { description: string; command?: string[] }> = {
  paths: { description: '解析当前程序根、数据根及派生路径', command: [effectiveNode, join(CLI_ROOT, 'paths.mts')] },
  platform: { description: '平台 prepare/start/stop/restart/status/autostart', command: [effectiveNode, join(CLI_ROOT, 'platform.mts')] },
  deploy: { description: '部署、安装、更新、迁移与独立 Agent 包', command: [DEPLOY] },
  agent: { description: 'Agent 资产、版本、迁移与融合', command: [effectiveNode, '--experimental-transform-types', join(CLI_ROOT, 'agent.mts')] },
  eval: { description: '确定性评测与 DSH 评测执行器', command: [effectiveNode, join(PROJECT_ROOT, 'packages/runtime/hep-business-runtime/adapter/dsh-eval.mts')] },
  instance: { description: 'DSH 实例创建、启停、重载和状态' },
  image: { description: '构建共享 Runtime 和浏览器工具镜像', command: [effectiveNode, join(PROJECT_ROOT, 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts')] },
  mcp: { description: 'MCP 清单校验、组合读取与探测。配置通过平台 GUI/RPC 保存', command: [effectiveNode, join(CLI_ROOT, 'mcp.mts')] },
  data: { description: '诊断数据仓一致性，预演和对账迁移域', command: [effectiveNode, join(CLI_ROOT, 'mcp.mts')] },
  db: { description: '检查、迁移、备份和恢复 PostgreSQL 存储', command: [effectiveNode, join(CLI_ROOT, 'db.mts')] },
  gc: { description: '预览或回收本工作区临时目录或过期 Docker 资源', command: [effectiveNode, join(CLI_ROOT, 'gc.mts'), 'gc'] },
  doctor: { description: 'storage 按保留类统计存储容量', command: [effectiveNode, join(CLI_ROOT, 'gc.mts')] },
  test: { description: '统一加载运行环境并执行平台回归测试', command: [join(PROJECT_ROOT, 'scripts/test/run')] },
  check: { description: '执行源码仓库的阻断检查、棘轮和告警', command: [effectiveNode, join(PROJECT_ROOT, 'scripts/check/runner.mts')] },
  dsh: { description: '检查锁定版 DSH API，预演升级与回滚来源锁', command: [effectiveNode, join(CLI_ROOT, 'dsh.mts')] },
  config: { description: '校验、解释和修改平台或实例环境文件', command: [effectiveNode, join(CLI_ROOT, 'config.mts')] },
  backup: { description: '备份当前安装和所属运行状态', command: [DEPLOY, 'backup'] },
  restore: { description: '按已校验的备份恢复安装', command: [DEPLOY, 'restore'] },
  uninstall: { description: '卸载当前安装及所属资源', command: [DEPLOY, 'uninstall'] },
}

function json(value: unknown) { process.stdout.write(JSON.stringify(value, null, 2) + '\n') }
function usage(jsonOutput = false) {
  const value = {
    schema_version: 1,
    name: 'hep',
    status: 'succeeded',
    usage: `apps/cli/hep <${Object.keys(domains).join('|')}> [参数]`,
    domains: Object.entries(domains).map(([id, item]) => ({ id, description: item.description })),
    contract: { json: '--json', request_id: '--request-id <id>', preview: '--dry-run/--plan-only', receipt: '下游命令的 JSON 回执原样保留' },
  }
  if (jsonOutput) json(value)
  else {
    process.stdout.write('用法：' + value.usage + '\n\n')
    for (const item of value.domains) process.stdout.write(`  ${item.id.padEnd(10)} ${item.description}\n`)
    process.stdout.write('\n所有下游命令均可传 --json；请求标识使用 --request-id。\n')
  }
}

function version(jsonOutput = false) {
  let installed
  try { installed = JSON.parse(readFileSync(join(PROJECT_ROOT, '.hep/state/installation.json'), 'utf8'))?.package }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const head = installed ? undefined : spawnSync('git', ['-C', PROJECT_ROOT, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 5000 })
  const commit = installed?.actual_commit ?? installed?.commit ?? (head?.status === 0 ? head.stdout.trim() : undefined)
  const value = platformBuildVersion(commit)
  const result = { schema_version: 1, name: 'hep', version: value, ...(commit && { commit }) }
  if (jsonOutput) json(result)
  else process.stdout.write(`hep ${value}\n`)
}

const instanceOperations = {
  up: '启动或预览实例',
  ps: '查看实例状态',
  logs: '读取运行日志',
  url: '查询实例访问地址',
  stop: '停止实例',
  reload: '预览或重载实例',
  delete: '删除实例及其运行登记',
  compose: '按实例执行受控 Compose 操作',
  'runtime-image-audit': '审计实例使用的 Runtime 镜像',
  image: '构建 Runtime 镜像',
  'image-switch': '预览或切换实例镜像',
  'sdk-run': '启动 SDK 实例并执行调用',
  'provider-rebind': '预览或更新实例提供方绑定',
}

function instanceUsage() {
  const operations = { ...instanceOperations, 'runtime-image-readiness': '检查新建实例所用的本机镜像' }
  process.stdout.write('用法：hep instance [--repo 数据根] <命令> [参数]\n\n')
  for (const [name, description] of Object.entries(operations)) {
    process.stdout.write(`  ${name.padEnd(25)} ${description}\n`)
  }
  process.stdout.write('\n使用 hep instance <命令> --help 查看参数。init 和 mcp-promote 已停用。\n')
}

function instanceCommandIndex(args: string[]) {
  if (args[0] !== '--repo') return args[0]?.startsWith('--repo=') ? 1 : 0
  const root = args[1]
  if (root === undefined || (root.startsWith('-') && root.length > 1 && !/^-\d*(?:\.\d+)?$/u.test(root))) {
    throw Object.assign(new Error('实例 --repo 需要一个数据根参数。'), { code: 'invalid_arguments' })
  }
  return 2
}

function runtimeImageReadinessArgs(args: string[], repoIndex: number) {
  const command = 'runtime-image-readiness'
  const options = args.slice(repoIndex + 1)
  if (options.some(option => option === '-h' || option === '--help')) {
    process.stdout.write('用法：hep instance [--repo 数据根] runtime-image-readiness\n检查新建托管实例所用的本机镜像。\n')
    process.exit(0)
  }
  if (options.length) throw Object.assign(new Error(`无法识别实例镜像检查参数：${options.join(' ')}`), { code: 'invalid_arguments' })
  const root = repoIndex === 2 ? args[1] : repoIndex === 1 ? args[0].slice('--repo='.length) : undefined
  return [command, '--program-root', PROJECT_ROOT, ...(root === undefined ? [] : ['--data-root', root])]
}

function instanceInvocation(args: string[]) {
  const commandIndex = instanceCommandIndex(args)
  const operation = args[commandIndex]
  if (!operation) {
    throw Object.assign(new Error('缺少实例命令。运行 hep instance --help 查看用法。'), { code: 'invalid_arguments' })
  }
  if (['-h', '--h', '--he', '--hel', '--help'].includes(operation)) {
    instanceUsage()
    process.exit(0)
  }
  if (operation === 'init' || operation === 'mcp-promote') {
    process.exit(refuseRetiredInstanceCommand(operation, args.slice(commandIndex + 1)))
  }
  if (operation === 'reload-replacement') {
    process.stderr.write('hep instance: reload-replacement 是私有历史命令。请使用 hep instance reload。\n')
    process.exit(74)
  }
  if (operation === 'runtime-image-readiness') {
    args.splice(0, args.length, ...runtimeImageReadinessArgs(args, commandIndex))
    return [DEPLOY]
  }
  if (!Object.hasOwn(instanceOperations, operation)) {
    throw Object.assign(new Error(`未知实例命令：${operation}。运行 hep instance --help 查看用法。`), { code: 'unknown_command' })
  }
  return [effectiveNode, join(PROJECT_ROOT, 'packages/runtime/hep-business-runtime/adapter', `managed-instance-${operation}.mts`)]
}

async function lockWorkspaceMutation(command: string) {
  if (!workspaceMutationDomains.has(command)) return
  const { checkSourceWorkspaceDataRoot, lockSourceWorkspaceLayout, sourceWorkspaceRoot } =
    await import('../../packages/tooling/hep-deploy/workspace-layout-lock.mts')
  const root = sourceWorkspaceRoot(PROJECT_ROOT)
  if (!root) return
  const unlock = lockSourceWorkspaceLayout(root, 'use')
  try {
    const dataRoot = process.env.HEP_DATA_ROOT || process.env.HARNESS_ASSET_ROOT
    if (dataRoot) checkSourceWorkspaceDataRoot(PROJECT_ROOT, dataRoot)
    return unlock
  } catch (error) {
    unlock()
    throw error
  }
}

async function runInvocation([command, ...args]: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit' })
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    // 保持工作区锁，直到委托命令完成取消及清理。
    const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
    return code ?? (signal ? 128 + constants.signals[signal] : 1)
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

const argv = process.argv.slice(2)
const jsonOutput = argv.includes('--json') || argv.some(value => value.startsWith('--json='))
try {
  const command = argv[0]
  if (!command || command === '--help' || command === '-h') { usage(jsonOutput); process.exit(0) }
  if (command === '--version' || command === '-v') { version(jsonOutput); process.exit(0) }
  if (!(command in domains)) throw Object.assign(new Error(`未知命令：${command}`), { code: 'unknown_command' })
  const spec = domains[command as Domain]
  const args = argv.slice(1)
  if (command === 'data' && args[0] === 'task-files') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'task-files.mts')]
    args.shift()
  } else if (command === 'data' && args[0] === 'cutover-check') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'cutover-check.mts')]
    args.shift()
  } else if (command === 'data' && args[0] === 'audit-backlog') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'audit-backlog.mts')]
    args.shift()
  } else if (command === 'data' && args[0] === 'reconcile' && (args[1] === 'audit' || args[1] === 'instances')) {
    spec.command = [effectiveNode, join(CLI_ROOT, 'data-reconcile.mts'), args[1]]
    args.splice(0, 2)
  } else if (command === 'data' && args[0] === 'reconcile' && args[1] === 'business-control') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'business-reconcile.mts')]
    args.splice(0, 2)
  } else if (command === 'data' && (args[0] === 'migrate-domain' || args[0] === 'reconcile') && args[1] === 'mcp') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'mcp-registry.mts'), ...(args[0] === 'reconcile' ? ['--reconcile'] : [])]
    args.splice(0, 2)
  } else if (command === 'data' && args[0] === 'reconcile' && args[1] === 'evaluation') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'evaluation-maintenance.mts'), '--reconcile']
    args.splice(0, 2)
  } else if (command === 'data' && args[0] === 'reconcile') {
    spec.command = [effectiveNode, join(CLI_ROOT, 'data-reconcile.mts'), 'instances']
    args.shift()
  } else if (command === 'data' && args[0] !== 'doctor') {
    if (args.some(arg => !['--help', '-h', '--json'].includes(arg))) {
      throw Object.assign(new Error('可用数据命令为 doctor、task-files、reconcile、migrate-domain、cutover-check、audit-backlog'), { code: 'unknown_command' })
    }
    args.unshift('doctor', '--help')
  }
  if (command === 'eval' && (args[0] === 'record-decision' || args[0] === 'export-decision')) {
    spec.command = [effectiveNode, join(CLI_ROOT, 'evaluation-maintenance.mts')]
    args[0] = '--' + args[0]
  }
  const invocation = command === 'instance' ? instanceInvocation(args) : spec.command
  if (!invocation) throw new Error(`命令缺少执行入口：${command}`)
  // 数据与 MCP 子命令相对于调用者解析显式的数据根和文件参数。
  const cwd = command === 'data' || command === 'mcp' ? process.cwd() : PROJECT_ROOT
  const env = command === 'platform' && ['prepare', 'start', 'restart'].includes(args[0])
    ? process.env : command === 'instance' || invocation[0] === DEPLOY ? nodeEnvironment : effectiveEnvironment
  const unlock = await lockWorkspaceMutation(command)
  try {
    process.exitCode = await runInvocation([...invocation, ...args], cwd, env)
  } finally { unlock?.() }
} catch (error) {
  const code = (error as { code?: string }).code ?? 'command_failed'
  const message = error instanceof Error ? error.message : '命令执行失败'
  if (jsonOutput) json({ schema_version: 1, name: 'hep', status: 'failed', error: { code, message }, next_action: code === 'unknown_command' ? 'help' : 'inspect_stderr' })
  else process.stderr.write(`hep: ${message}\n`)
  process.exitCode = code === 'unknown_command' || code === 'invalid_arguments' ? 2 : 1
}
