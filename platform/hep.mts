import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const PLATFORM_ROOT = resolve(dirname(fileURLToPath(import.meta.url)))
const PROJECT_ROOT = resolve(PLATFORM_ROOT, '..')

type Domain = 'platform' | 'deploy' | 'agent' | 'eval' | 'instance' | 'image' | 'mcp' | 'data' | 'test' | 'check' | 'dsh' | 'paths' | 'config' | 'backup' | 'restore' | 'uninstall' | 'db' | 'gc' | 'doctor'
const effectiveNode = process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath
const effectivePython = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
const effectiveEnvironment = { ...process.env, HEP_NODE: effectiveNode, HARNESS_NODE: effectiveNode, HEP_PYTHON: effectivePython, HARNESS_PYTHON: effectivePython }

const domains: Record<Domain, { description: string; command: string[] }> = {
  paths: { description: '解析当前程序根、数据根及派生路径', command: [effectiveNode, join(PLATFORM_ROOT, 'paths-cli.mts')] },
  platform: { description: '平台 prepare/start/stop/restart/status/autostart', command: [effectiveNode, join(PLATFORM_ROOT, 'lifecycle.mts')] },
  deploy: { description: '部署、安装、更新、迁移与独立 Agent 包', command: [effectiveNode, join(PLATFORM_ROOT, 'deploy/cli.mts')] },
  agent: { description: 'Agent 资产、版本、迁移与融合', command: [effectiveNode, '--experimental-transform-types', join(PLATFORM_ROOT, 'plugin/src/agents/cli.ts')] },
  eval: { description: '确定性评测与 DSH 评测执行器', command: [effectivePython, join(PROJECT_ROOT, 'runtime/adapters/dsh-container/dsh-eval')] },
  instance: { description: 'DSH 实例创建、启停、重载和状态', command: [effectivePython, join(PROJECT_ROOT, 'runtime/adapters/dsh-container/dsh-dev')] },
  image: { description: '构建共享 Runtime 和浏览器工具镜像', command: [effectiveNode, join(PROJECT_ROOT, 'runtime/adapters/dsh-container/browser-tools.mts')] },
  mcp: { description: 'MCP 清单校验、组合读取与迁移；配置保存使用平台 GUI/RPC', command: [effectiveNode, join(PLATFORM_ROOT, 'mcp-cli.mts')] },
  data: { description: '诊断数据仓一致性，预演和对账迁移域', command: [effectiveNode, join(PLATFORM_ROOT, 'mcp-cli.mts')] },
  db: { description: '检查、迁移、备份和恢复 PostgreSQL 存储', command: [effectiveNode, join(PLATFORM_ROOT, 'store/cli.mts')] },
  gc: { description: '预览或回收本工作区过期 Docker 资源', command: [effectiveNode, join(PLATFORM_ROOT, 'store/gc.mts'), 'gc'] },
  doctor: { description: 'storage 按保留类统计存储容量', command: [effectiveNode, join(PLATFORM_ROOT, 'store/gc.mts')] },
  test: { description: '统一加载运行环境并执行平台回归测试', command: [join(PLATFORM_ROOT, 'test.sh')] },
  check: { description: '执行源码仓库的阻断检查、棘轮和告警', command: [effectiveNode, join(PLATFORM_ROOT, 'check/runner.mts')] },
  dsh: { description: '检查锁定版 DSH API，预演升级与回滚来源锁', command: [effectiveNode, join(PLATFORM_ROOT, 'dsh/upgrade.mts')] },
  config: { description: '校验、解释和修改平台或实例环境文件', command: [effectiveNode, join(PLATFORM_ROOT, 'env/cli.mts')] },
  backup: { description: '备份当前安装和所属运行状态', command: [effectiveNode, join(PLATFORM_ROOT, 'deploy/cli.mts'), 'backup'] },
  restore: { description: '按已校验的备份恢复安装', command: [effectiveNode, join(PLATFORM_ROOT, 'deploy/cli.mts'), 'restore'] },
  uninstall: { description: '卸载当前安装及所属资源', command: [effectiveNode, join(PLATFORM_ROOT, 'deploy/cli.mts'), 'uninstall'] },
}

function json(value: unknown) { process.stdout.write(JSON.stringify(value, null, 2) + '\n') }
function usage(jsonOutput = false) {
  const value = {
    schema_version: 1,
    name: 'hep',
    status: 'succeeded',
    usage: `platform/hep <${Object.keys(domains).join('|')}> [参数]`,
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
  let value = 'unknown'
  try { value = readFileSync(join(PROJECT_ROOT, 'VERSION.md'), 'utf8').match(/当前版本：`([^`]+)`/)?.[1] ?? value } catch { /* source archive may omit VERSION.md */ }
  const result = { schema_version: 1, name: 'hep', version: value }
  if (jsonOutput) json(result)
  else process.stdout.write(`hep ${value}\n`)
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
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'task-files.mts')]
    args.shift()
  } else if (command === 'data' && args[0] === 'cutover-check') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/cutover-cli.mts')]
    args.shift()
  } else if (command === 'data' && args[0] === 'audit-backlog') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/runtime-audit-backlog-cli.mts')]
    args.shift()
  } else if (command === 'data' && args[0] === 'migrate-domain' && args[1] === 'instances') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/instance-import-cli.mts')]
    args.splice(0, 2)
  } else if (command === 'data' && (args[0] === 'migrate-domain' || args[0] === 'reconcile') && args[1] === 'business-control') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/business-import-cli.mts'), ...(args[0] === 'reconcile' ? ['--reconcile'] : [])]
    args.splice(0, 2)
  } else if (command === 'data' && (args[0] === 'migrate-domain' || args[0] === 'reconcile') && args[1] === 'mcp') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/mcp-credentials-cli.mts'), ...(args[0] === 'reconcile' ? ['--reconcile'] : [])]
    args.splice(0, 2)
  } else if (command === 'data' && (args[0] === 'migrate-domain' || args[0] === 'reconcile') && args[1] === 'audit') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/audit-import-cli.mts'), ...(args[0] === 'reconcile' ? ['--reconcile'] : [])]
    args.splice(0, 2)
  } else if (command === 'data' && (args[0] === 'migrate-domain' || args[0] === 'reconcile') && args[1] === 'evaluation') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/evaluation-import-cli.mts'), ...(args[0] === 'reconcile' ? ['--reconcile'] : [])]
    args.splice(0, 2)
  } else if (command === 'data' && args[0] === 'reconcile') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/instance-import-cli.mts'), '--reconcile']
    args.splice(0, args[1] === 'instances' ? 2 : 1)
  } else if (command === 'data' && args[0] !== 'doctor') {
    if (args.some(arg => !['--help', '-h', '--json'].includes(arg))) {
      throw Object.assign(new Error('可用数据命令为 doctor、task-files、reconcile、migrate-domain、cutover-check、audit-backlog'), { code: 'unknown_command' })
    }
    args.unshift('doctor', '--help')
  }
  if (command === 'eval' && (args[0] === 'record-decision' || args[0] === 'export-decision')) {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'store/evaluation-import-cli.mts')]
    args[0] = '--' + args[0]
  }
  if (command === 'mcp' && args[0] === 'migrate') {
    spec.command = [effectiveNode, join(PLATFORM_ROOT, 'deploy/cli.mts'), 'mcp-migrate']
    args.shift()
  }
  // 数据与 MCP 子命令相对于调用者解析显式的数据根和文件参数。
  const cwd = command === 'data' || command === 'mcp' ? process.cwd() : PROJECT_ROOT
  const result = spawnSync(spec.command[0], [...spec.command.slice(1), ...args], { cwd, stdio: 'inherit', env: effectiveEnvironment })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} catch (error) {
  const code = (error as { code?: string }).code ?? 'command_failed'
  const message = error instanceof Error ? error.message : '命令执行失败'
  if (jsonOutput) json({ schema_version: 1, name: 'hep', status: 'failed', error: { code, message }, next_action: code === 'unknown_command' ? 'help' : 'inspect_stderr' })
  else process.stderr.write(`hep: ${message}\n`)
  process.exitCode = code === 'unknown_command' ? 2 : 1
}

