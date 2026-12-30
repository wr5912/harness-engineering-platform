import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { resilienceSchemaVersion, scenarioIds, targetFor, testArguments, type Scenario } from '../../../../../tests/support/resilience-contract.mts'
import { errorText, runResilienceChild, stageRecorder, writeReport, type Stage } from '../../../../../tests/support/resilience-run.mts'

const program = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')
const options = parseArgs({ options: {
  scenario: { type: 'string', multiple: true }, level: { type: 'string' },
  'runtime-image': { type: 'string' }, json: { type: 'boolean' }, report: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} }).values
if (options.help) {
  console.log('用法：hep test resilience [--level quick|integration] [--scenario 场景] [--runtime-image 镜像ID或标签] [--json] [--report 文件]')
  console.log('场景：' + scenarioIds.join('、'))
  console.log('quick 运行定向回归，--scenario 选择单项。仅未筛选的 integration 全部通过可用于打包。')
  process.exit(0)
}
const scenarios = [...new Set(options.scenario ?? scenarioIds)] as Scenario[]
if (scenarios.some(id => !scenarioIds.includes(id)) || !['quick', 'integration'].includes(options.level ?? 'integration')) {
  console.error('hep resilience: 未知场景或验证层级')
  process.exit(2)
}

const quick = options.level === 'quick'
const rules = scenarios.map(id => targetFor(id, quick))
const mode = quick ? 'quick' : options.scenario ? 'targeted' : 'full'
const runId = randomUUID()
const stages: Stage[] = [{ name: 'load', startMs: 0, endMs: performance.now(), status: 'passed' }]
stages[0]!.durationMs = stages[0]!.endMs
const results: { id: Scenario; runId: string; status: string; passed: number; detail?: string; recoveryMs?: number; healthRecoveryMs?: number }[] = []
const report = {
  schemaVersion: resilienceSchemaVersion, runId, mode, observedAt: new Date().toISOString(),
  commit: '', dirty: true, runtimeImage: undefined as string | undefined, complete: false,
  status: 'running', error: undefined as string | undefined, stages, results,
}
const save = () => { if (options.report) writeReport(resolve(options.report), report) }
const controller = new AbortController()
const { signal } = controller
for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => {
  controller.abort(Error('已取消 ' + name))
  process.exitCode = name === 'SIGINT' ? 130 : 143
})
const measure = stageRecorder(stages, save, signal)
const timeouts: Partial<Record<Scenario, { run: number; cleanupGraceMs: number }>> = {}

function git(...args: string[]) {
  const result = spawnSync('git', ['--no-optional-locks', '-C', program, ...args], { encoding: 'utf8', timeout: 5000 })
  if (result.status !== 0) throw Error('无法核对测试时的程序仓提交')
  return result.stdout.trim()
}

async function prepare() {
  await measure('source', () => {
    report.commit = git('rev-parse', 'HEAD')
    report.dirty = Boolean(git('status', '--porcelain'))
  })
  if (options['runtime-image']) await measure('runtime-image', async () => {
    const { inspectImage } = await import('../../image.mts')
    report.runtimeImage = inspectImage(options['runtime-image']!).id
  })
  if (rules.some(rule => rule.dsh)) await measure('dsh', async () => {
    const entry = process.env.HARNESS_DSH_ENTRY
    if (!entry) throw Error('韧性验收需要宿主准备同一锁定 DSH，再加载工作区环境')
    const { runtimeDsh } = await import('../../profile/runtime-dsh.mts')
    runtimeDsh(program, entry, 'probe')
    const { runtimeRequire } = await import('../../../../host/hep-context/contracts/dsh-runtime.ts')
    runtimeRequire('@deepseek-ai/dsh-host-webserver')
  })
  if (rules.some(rule => rule.postgres)) await measure('postgres-image', async () => {
    const { inspectImage } = await import('../../image.mts')
    const { postgresImage } = await import('../../postgres-archive.mts')
    inspectImage(process.env.HEP_TEST_POSTGRES_IMAGE ?? postgresImage)
  })
  if (rules.some(rule => rule.lfx)) await measure('lfx', async () => {
    const { prepareLfxRuntime } = await import('../../prepare.mts')
    await prepareLfxRuntime({ programRoot: program, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', offline: true })
  })
  if (rules.some(rule => rule.build)) {
    const limits = await import('../../../../../tests/support/resilience-program.mts')
    const cleanupGraceMs = limits.offlinePrepareTimeoutMs + limits.resilienceFixtureCleanupTimeoutMs
    timeouts['optional-plugin'] = {
      run: limits.optionalPluginScenarioTimeoutMs + limits.optionalPluginCleanupTimeoutMs + limits.resilienceControlCommandTimeoutMs,
      cleanupGraceMs: limits.optionalPluginScenarioTimeoutMs + limits.optionalPluginCleanupTimeoutMs,
    }
    timeouts['model-429'] = { run: limits.nativeRetryScenarioTimeoutMs + limits.resilienceFixtureCleanupTimeoutMs, cleanupGraceMs }
    timeouts['supervisor-restart'] = { run: limits.supervisorResilienceScenarioTimeoutMs, cleanupGraceMs }
    timeouts['postgres-offline'] = { run: limits.postgresResilienceScenarioTimeoutMs + limits.resilienceFixtureCleanupTimeoutMs, cleanupGraceMs }
    const environment = { ...process.env, CI: 'true' }
    await measure('dependencies', async () => {
      const { prepareBuildDependencies } = await import('../../build/build-env.mts')
      await prepareBuildDependencies(program, environment)
    })
    await measure('build', async stage => {
      const { platformBuildEntry } = await import('../../build/platform-build-entry.mts')
      const { file, cwd } = platformBuildEntry(program)
      await runResilienceChild([process.execPath, file], cwd, environment, signal, stage, () => {}, { build: true })
    })
  }
}

async function execute(id: Scenario, stage: Stage) {
  const fixture = id === 'evidence-disk' ? mkdtempSync(join(tmpdir(), 'hep-resilience-disk-')) : undefined
  try {
    const { passed, stdout } = await runResilienceChild(testArguments(id, quick, fixture), program, {
      ...process.env, ...(!quick && id === 'model-429' ? { HEP_RESILIENCE_NATIVE: '1' } : {}),
      ...(report.runtimeImage ? { HARNESS_TEST_DSH_IMAGE: report.runtimeImage } : {}),
      ...(fixture ? { HEP_RESILIENCE_EVIDENCE_ROOT: fixture } : {}),
    }, signal, stage, point => {
      console.error('hep resilience: ' + id + ' ' + point.step + ' +' + point.atMs + ' ms')
      save()
    }, { cleanupGraceMs: targetFor(id, quick).ownsResources ? timeouts[id]?.cleanupGraceMs : undefined })
    const durations = /^# 平台进程恢复 (\d+) ms，HTTP 恢复 (\d+) ms/m.exec(stdout)
    if (!quick && id === 'supervisor-restart' && (!durations || Number(durations[1]) > 5000)) throw Error('缺少五秒内真实平台进程恢复证明')
    return { passed, ...(durations ? { recoveryMs: Number(durations[1]), healthRecoveryMs: Number(durations[2]) } : {}) }
  } finally { if (fixture) rmSync(fixture, { force: true, recursive: true }) }
}

try {
  await prepare()
  for (const id of scenarios) {
    signal.throwIfAborted()
    console.error('hep resilience: 执行 ' + id)
    try {
      const outcome = await measure(id, stage => execute(id, stage), timeouts[id]?.run ?? 100_000)
      results.push({ id, runId, status: 'passed', ...outcome })
    } catch (error) {
      const detail = errorText(error)
      results.push({ id, runId, status: 'failed', passed: 0, detail })
      report.error ??= detail
      console.error('hep resilience: ' + id + ' 失败\n' + detail)
      if (quick || signal.aborted) break
      if (targetFor(id, false).ownsResources && stages.at(-1)?.steps?.at(-1)?.step !== 'cleanup-complete') break
    }
  }
  await measure('source-recheck', () => {
    const commit = git('rev-parse', 'HEAD')
    const dirty = Boolean(git('status', '--porcelain'))
    report.dirty ||= dirty || commit !== report.commit
    if (commit !== report.commit) throw Error('验收期间程序提交发生变化')
  })
  report.status = report.error ? 'failed' : 'passed'
  report.complete = mode === 'full' && !report.dirty && results.length === scenarioIds.length && report.status === 'passed'
} catch (error) {
  report.status = signal.aborted ? 'cancelled' : 'failed'
  report.error ??= errorText(error)
  console.error('hep resilience: ' + errorText(error))
}
Object.assign(report, { durationMs: performance.now(), runnerResources: process.resourceUsage() })
save()
if (options.json) console.log(JSON.stringify(report, null, 2))
else for (const item of results) console.log([item.id, item.status, item.detail ?? item.passed].join('  '))
if (report.status !== 'passed') process.exitCode ||= 1
