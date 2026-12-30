import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { nativeRetryScenarioTimeoutMs, optionalPluginCleanupTimeoutMs, optionalPluginScenarioTimeoutMs, postgresResilienceScenarioTimeoutMs,
  resilienceControlCommandTimeoutMs, resilienceFixtureCleanupTimeoutMs, supervisorResilienceScenarioTimeoutMs } from '../../../../../tests/support/resilience-program.mts'
import { inspectImage } from '../../image.mts'
import { prepareBuildDependencies } from '../../build/build-env.mts'
import { platformBuildEntry } from '../../build/platform-build-entry.mts'
import { runtimeDsh } from '../../profile/runtime-dsh.mts'
import { runtimeRequire } from '../../../../host/hep-context/contracts/dsh-runtime.ts'
import { postgresImage } from '../../postgres-archive.mts'
import { prepareLfxRuntime } from '../../prepare.mts'

const program = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')
const modules = 'tests/platform/hep-web/module-isolation.test.mjs'
const tests = ['--test', '--test-reporter=tap']
const testCommand = (file: string, pattern?: string) => {
  const nodeOptions = file === modules ? ['--experimental-transform-types', ...tests] : tests
  return [process.execPath, ...nodeOptions, ...(pattern ? ['--test-name-pattern', pattern] : []), join(program, file)]
}
const cases = {
  'module-start': { command: () => testCommand(modules, '可选条目'), requiresDsh: true },
  'async-reject': { command: () => testCommand(modules, '异步事件'), requiresDsh: true },
  'mcp-upstream': { command: () => testCommand('tests/platform/hep-mcp/mcp-contracts.test.mjs', 'C-EXT-0[34]|合同探测区分'), requiresBuild: true },
  // 多次真实容器切换和回退完成后，还需回收两个实例和独立数据库。
  'optional-plugin': { command: () => testCommand('packages/tooling/hep-deploy/platform-support/test/resilience-plugins.test.mts'),
    timeout: optionalPluginScenarioTimeoutMs + optionalPluginCleanupTimeoutMs + resilienceControlCommandTimeoutMs,
    requiresBuild: true, requiresDsh: true, requiresPostgres: true },
  'model-429': { command: () => testCommand('packages/tooling/hep-deploy/platform-support/plugin/test/resilience-native.test.mjs'),
    timeout: nativeRetryScenarioTimeoutMs + resilienceFixtureCleanupTimeoutMs, env: { HEP_RESILIENCE_NATIVE: '1' },
    requiresBuild: true, requiresDsh: true, requiresLfx: true },
  'supervisor-restart': { command: () => testCommand('packages/tooling/hep-deploy/platform-support/test/resilience-supervisor.test.mts'),
    timeout: supervisorResilienceScenarioTimeoutMs, requiresBuild: true, requiresDsh: true, requiresLfx: true },
  'evidence-disk': {
    requiresDsh: true,
    command: (fixture: string) => ['unshare', '--user', '--map-root-user', '--mount', '--propagation', 'private',
      'sh', '-eu', '-c',
      'mount -t tmpfs -o size=64k,mode=0700,nosuid,nodev tmpfs "$1"; shift; exec "$@"',
      'hep-resilience', fixture, ...testCommand(modules, 'ENOSPC')],
  },
  'postgres-offline': { command: () => testCommand('packages/tooling/hep-deploy/platform-support/test/resilience-postgres.test.mts'),
    timeout: postgresResilienceScenarioTimeoutMs + resilienceFixtureCleanupTimeoutMs, requiresBuild: true, requiresDsh: true, requiresPostgres: true, requiresLfx: true },
} as const

type Scenario = keyof typeof cases
const options = parseArgs({ options: {
  scenario: { type: 'string', multiple: true },
  'runtime-image': { type: 'string' },
  json: { type: 'boolean' },
  report: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} }).values
if (options.help) {
  console.log('用法：hep test resilience [--scenario 场景] [--runtime-image 镜像ID或标签] [--json] [--report 文件]')
  console.log('场景：' + Object.keys(cases).join('、'))
  process.exit(0)
}

const list = [...new Set(options.scenario ?? Object.keys(cases))]
if (list.some(item => !Object.hasOwn(cases, item))) {
  console.error('hep resilience: 含未知场景')
  process.exit(2)
}

const scenarios = list as Scenario[]
const runtimeImage = options['runtime-image'] ? inspectImage(options['runtime-image']).id : undefined
if (scenarios.some(id => 'requiresDsh' in cases[id])) {
  const entry = process.env.HARNESS_DSH_ENTRY
  if (!entry) throw new Error('韧性验收需要宿主准备同一锁定 DSH，再加载工作区环境')
  runtimeDsh(program, entry, 'probe')
  runtimeRequire('@deepseek-ai/dsh-host-webserver')
}
if (scenarios.some(id => 'requiresPostgres' in cases[id])) {
  inspectImage(process.env.HEP_TEST_POSTGRES_IMAGE ?? postgresImage)
}
if (scenarios.some(id => 'requiresLfx' in cases[id])) {
  await prepareLfxRuntime({ programRoot: program, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', offline: true })
}
if (scenarios.some(id => 'requiresBuild' in cases[id])) {
  const environment = { ...process.env, CI: 'true' }
  await prepareBuildDependencies(program, environment)
  // 韧性验收从当前源码生成装载制品，类型检查由独立工程门禁执行。
  const { file, cwd } = platformBuildEntry(program)
  const build = spawnSync(process.execPath, [file], {
    cwd, env: environment, stdio: ['inherit', 2, 2],
  })
  if (build.error) throw build.error
  if (build.status !== 0) process.exit(build.status ?? 1)
}

function git(...args: string[]) {
  const result = spawnSync('git', ['-C', program, ...args], { encoding: 'utf8', timeout: 5000 })
  if (result.status !== 0) throw Error('无法核对测试时的程序仓提交')
  return result.stdout.trim()
}

const commit = git('rev-parse', 'HEAD')
const dirtyAtStart = Boolean(git('--no-optional-locks', 'status', '--porcelain'))
const results = scenarios.map(id => {
  console.error(`hep resilience: 执行 ${id}`)
  const scenario = cases[id]
  const fixture = id === 'evidence-disk' ? mkdtempSync(join(tmpdir(), 'hep-resilience-disk-')) : undefined
  try {
    const [executable, ...args] = scenario.command(fixture ?? '')
    const ran = spawnSync(executable!, args, {
      cwd: program, encoding: 'utf8', timeout: 'timeout' in scenario ? scenario.timeout : 100_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, ...('env' in scenario ? scenario.env : {}),
        ...(runtimeImage ? { HARNESS_TEST_DSH_IMAGE: runtimeImage } : {}),
        ...(fixture ? { HEP_RESILIENCE_EVIDENCE_ROOT: fixture } : {}) },
    })
    const passed = Number(/^# pass (\d+)/m.exec(ran.stdout ?? '')?.[1] ?? 0)
    if (!ran.error && ran.status === 0 && ran.signal === null && passed > 0) {
      const durations = id === 'supervisor-restart' ? /^# 平台进程恢复 (\d+) ms，HTTP 恢复 (\d+) ms/m.exec(ran.stdout) : null
      console.error(`hep resilience: ${id} 已通过`)
      return { id, status: 'passed', passed, ...(durations ? { recoveryMs: Number(durations[1]), healthRecoveryMs: Number(durations[2]) } : {}) }
    }
    const captured = [ran.stdout, ran.stderr].filter(Boolean).join('\n').trim()
    const output = captured.length <= 3800 ? captured : `${captured.slice(0, 2600)}\n…\n${captured.slice(-1200)}`
    const execution = `退出码 ${ran.status ?? '无'}，信号 ${ran.signal ?? '无'}`
    const detail = [execution, ran.error?.message, output || '没有执行断言'].filter(Boolean).join('\n')
    console.error(`hep resilience: ${id} 失败\n${detail}`)
    return { id, status: 'failed', passed, detail }
  } finally { if (fixture) rmSync(fixture, { force: true, recursive: true }) }
})
const dirty = dirtyAtStart || git('rev-parse', 'HEAD') !== commit || Boolean(git('--no-optional-locks', 'status', '--porcelain'))
const report = {
  schemaVersion: 1, commit, dirty, observedAt: new Date().toISOString(),
  ...(runtimeImage ? { runtimeImage } : {}),
  complete: results.length === Object.keys(cases).length && results.every(result => result.status === 'passed'),
  results,
}
if (options.report) writeFileSync(resolve(options.report), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
if (options.json) console.log(JSON.stringify(report, null, 2))
else for (const item of results) console.log([item.id, item.status, 'detail' in item ? item.detail : item.passed].join('  '))
process.exitCode = results.every(item => item.status === 'passed') ? 0 : 1
