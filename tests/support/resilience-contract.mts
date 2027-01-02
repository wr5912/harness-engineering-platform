// C-ISO-03 的唯一场景清单。打包端只读此合同，不加载测试执行器和运行依赖。
const modules = 'tests/platform/hep-web/module-isolation.test.mjs'
const support = 'packages/tooling/hep-deploy/platform-support'
type Target = { file: string; pattern?: string }
type ScenarioDefinition = Target & {
  quick?: Target
  dsh?: boolean
  build?: boolean
  postgres?: boolean
  lfx?: boolean
  ownsResources?: boolean
}

export const resilienceCases = {
  'module-start': { file: modules, pattern: '可选条目', dsh: true },
  'async-reject': { file: modules, pattern: '异步事件', dsh: true },
  'mcp-upstream': { file: 'tests/platform/hep-mcp/mcp-contracts.test.mjs', pattern: 'C-EXT-0[34]|合同探测区分', build: true,
    quick: { file: support + '/plugin/test/mcp-failure-isolation.test.mjs', pattern: '上游拒绝连接' } },
  'optional-plugin': { file: support + '/test/resilience-plugins.test.mts', build: true, dsh: true, postgres: true, ownsResources: true,
    quick: { file: 'tests/platform/hep-engineering/asset-build-dependencies.test.mjs', pattern: '可选依赖缺失交由插件装载处理' } },
  'model-429': { file: support + '/plugin/test/resilience-native.test.mjs', build: true, dsh: true, lfx: true, ownsResources: true,
    quick: { file: support + '/plugin/test/model-runtime-guard.test.mjs', pattern: '原生适配器派发前|固定本地路由' } },
  'supervisor-restart': { file: support + '/test/resilience-supervisor.test.mts', build: true, dsh: true, lfx: true, ownsResources: true,
    quick: { file: support + '/test/env-config.test.mjs', pattern: '源码自启动交接|systemd 启动终态|就绪探测' } },
  'evidence-disk': { file: modules, pattern: 'ENOSPC', dsh: true },
  'postgres-offline': { file: support + '/test/resilience-postgres.test.mts', build: true, dsh: true, postgres: true, lfx: true, ownsResources: true,
    quick: { file: 'tests/platform/hep-business-control/business-control-core.test.mjs', pattern: 'PostgreSQL 业务权威' } },
} satisfies Record<string, ScenarioDefinition>

export type Scenario = keyof typeof resilienceCases
export const scenarioIds = Object.keys(resilienceCases) as Scenario[]
export const nativeManagementToolsStep = 'native-management-tools'
export const nativeManagementApprovalStep = 'native-user-approval'
export const resilienceSchemaVersion = 2

export function targetFor(id: Scenario, quick: boolean): ScenarioDefinition {
  const rule: ScenarioDefinition = resilienceCases[id]
  return quick && rule.quick ? rule.quick : rule
}

export function testArguments(id: Scenario, quick: boolean, fixture?: string) {
  const { file, pattern, ownsResources } = targetFor(id, quick)
  // 独占夹具直接接收取消消息并运行自己的清理钩子。
  const args = [process.execPath, ...(file === modules ? ['--experimental-transform-types'] : []),
    '--test', '--test-reporter=tap', ...(ownsResources ? ['--test-isolation=none'] : []),
    ...(pattern ? ['--test-name-pattern', pattern] : []), file]
  if (id !== 'evidence-disk') return args
  if (!fixture) throw Error('缺少隔离证据盘')
  return ['unshare', '--user', '--map-root-user', '--mount', '--propagation', 'private',
    'sh', '-eu', '-c', 'mount -t tmpfs -o size=64k,mode=0700,nosuid,nodev tmpfs "$1"; shift; exec "$@"',
    'hep-resilience', fixture, ...args]
}
