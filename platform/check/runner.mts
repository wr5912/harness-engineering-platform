import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { repositoryContext } from './git-files.mts'
import { registryIds, rules } from './rules.mts'
import type { Check, Context, Finding, Point } from './types.mts'
import { createWorkspaceOperation } from '../workspace-scratch.mts'
import { bundlePaths } from '../deploy/bundle-layout.mts'
import { isLabRoot } from '../paths.mts'

const day = 86_400_000
const graceEnds = '2026-11-29'
const exemptionsPath = '.hep/check-exemptions.yaml'
const ratchetPath = '.hep/ratchet.json'
const allPoints = ['H', 'L', 'B', 'I', 'D', 'R'] as const

type Exemption = { id: string, path: string, reason: string, expires: string }
type Counts = Record<string, number>
type Baseline = Record<string, Counts>

async function exemptions(context: Context, ids: string[], now: Date): Promise<Exemption[]> {
  const raw = context.read(exemptionsPath)?.toString('utf8')
  if (!raw) throw Error(`缺少 ${exemptionsPath}`)
  if (raw.trim() === '[]') return []
  const { parse } = await import('yaml')
  let value
  try { value = parse(raw) } catch { throw Error(`${exemptionsPath} 无法解析为 YAML`) }
  if (!Array.isArray(value)) throw Error(`${exemptionsPath} 应为记录列表`)
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || !ids.includes(item.id) || typeof item.path !== 'string' || !item.path || isAbsolute(item.path)
      || item.path.split('/').includes('..') || typeof item.reason !== 'string' || !item.reason.trim()
      || typeof item.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.expires)) {
      throw Error(`${exemptionsPath} 每项需要有效的 id、仓库内 path、reason 和 expires`)
    }
    const expiry = new Date(item.expires + 'T00:00:00Z')
    const start = Date.parse(now.toISOString().slice(0, 10) + 'T00:00:00Z')
    if (!Number.isFinite(+expiry) || expiry.toISOString().slice(0, 10) !== item.expires || +expiry - start > 30 * day) {
      throw Error(`${exemptionsPath} 豁免期限不能晚于 30 天，且须使用有效日期`)
    }
    const key = item.id + '\0' + item.path
    if (seen.has(key)) throw Error(`${exemptionsPath} 同一个检查和路径不能重复登记`)
    seen.add(key)
  }
  return value
}

function baseline(raw: string): Baseline {
  const value = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${ratchetPath} 必须是计数对象`)
  for (const counts of Object.values(value)) {
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)
      || Object.values(counts).some(count => !Number.isSafeInteger(count) || Number(count) < 0)) {
      throw Error(`${ratchetPath} 的计数必须是非负整数`)
    }
  }
  return value
}

function persistedBaseline(context: Context): Baseline {
  let raw: string
  try { raw = context.git(['show', `HEAD:${ratchetPath}`]) } catch { return {} }
  return baseline(raw)
}

function verifyStagedBaseline(context: Context): Finding[] {
  const prior = persistedBaseline(context)
  if (!Object.keys(prior).length) return []
  const staged = baseline(context.read(ratchetPath)?.toString('utf8') ?? '{}')
  const findings: Finding[] = []
  for (const [id, counters] of Object.entries(prior)) {
    for (const [name, value] of Object.entries(counters)) {
      const next = staged[id]?.[name]
      if (next === undefined || next > value) findings.push({
        path: ratchetPath, message: `${id} 的 ${name} 基线不能从 ${value} 增加或删除`,
      })
    }
  }
  return findings
}

function updateBaseline(path: string, previous: string, next: Baseline) {
  if (readFileSync(path, 'utf8') !== previous) throw Error('棘轮基线已发生并发变更，请重跑检查')
  const repository = dirname(dirname(path))
  const workspace = [dirname(repository), dirname(dirname(repository))].find(root => isLabRoot(root)
    && [bundlePaths.managerHome, bundlePaths.business].some(member => join(root, member) === repository))
  const owner = workspace ? join(workspace, bundlePaths.program) : repository
  const temporary = createWorkspaceOperation(owner, 'check-baseline', dirname(path))
  try {
    const staged = join(temporary, 'ratchet.json')
    writeFileSync(staged, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' })
    if (readFileSync(path, 'utf8') !== previous) throw Error('棘轮基线已发生并发变更，请重跑检查')
    renameSync(staged, path)
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function scoresFor(findings: Finding[], metrics: readonly string[]): Counts {
  const scores: Counts = Object.fromEntries(metrics.map(key => [key, 0]))
  for (const finding of findings) {
    if (finding.metric) scores[finding.metric] = (scores[finding.metric] ?? 0) + 1
  }
  return scores
}

function verifyRatchet({ id, metrics }: Check, findings: Finding[], current?: Counts, persisted?: Counts, initialize = false) {
  const scores = scoresFor(findings, metrics ?? [])
  const failures = findings.filter(finding => !finding.metric)
  const keys = new Set([...Object.keys(scores), ...Object.keys(current ?? {}), ...Object.keys(persisted ?? {})])
  for (const key of keys) {
    const have = current?.[key]
    const prior = persisted?.[key]
    const score = scores[key]
    if (have === undefined && !initialize) {
      failures.push({ path: ratchetPath, message: `先建立 ${id} 的 ${key} 基线` })
    } else if (prior !== undefined && (have === undefined || have > prior)) {
      failures.push({ path: ratchetPath, message: `${id} 的 ${key} 基线不能从 ${prior} 增加或删除` })
    } else if (score === undefined) {
      failures.push({ path: ratchetPath, message: `${id} 缺少 ${key} 度量结果` })
    } else if (have !== undefined && score > have) {
      failures.push({ path: ratchetPath, message: `${key} 从基线 ${have} 增至 ${score}` },
        ...findings.filter(finding => finding.metric === key))
    }
  }
  return { scores, failures }
}

export async function checkRepository(root: string, options: {
  point?: Point, changed?: boolean, strict?: boolean, initialize?: boolean, id?: string, messagePath?: string
  onProgress?: (message: string) => void
} = {}) {
  const now = new Date()
  const point = options.point ?? 'L'
  const context = repositoryContext(root, point, !!options.changed, !!options.messagePath)
  if (options.messagePath) {
    let comment = '#'
    try { comment = context.git(['config', '--get', 'core.commentChar']).trim() || '#' } catch { /* 默认注释字符 */ }
    context.commitMessage = readFileSync(resolve(options.messagePath), 'utf8').replace(/\r/g, '').split('\n')
      .filter(line => !line.startsWith(comment === 'auto' ? '#' : comment)).join('\n').trim()
  }
  const ids = registryIds(context.read('.hep/checks.json'))
  if (options.id && !ids.includes(options.id)) throw Error(`当前仓库没有登记 ${options.id}`)
  const configured = await exemptions(context, ids, now)
  const limit = now.toISOString().slice(0, 10)
  const activeExemptions = configured.filter(item => item.expires >= limit)
  const expiredExemptions = configured.filter(item => item.expires < limit)
  const checks = rules.filter(rule => ids.includes(rule.id) && rule.points.includes(point)
    && (!options.id || rule.id === options.id)
    && rule.scope === (options.messagePath ? 'commit' : 'files'))
  if (options.id && !checks.length) throw Error(`${options.id} 在当前执行点不适用`)
  const ratchets = checks.some(check => check.mode === 'ratchet')
  const original = ratchets ? context.read(ratchetPath)?.toString('utf8') ?? '' : ''
  if (ratchets && !original) throw Error(`缺少 ${ratchetPath}`)
  const current = ratchets ? baseline(original) : {}
  const persisted = ratchets ? persistedBaseline(context) : {}
  const next = { ...current }
  const grace = point === 'L' && !options.strict && limit < graceEnds
  const results = []
  if (point === 'H' && !options.id && !options.messagePath) {
    const findings = verifyStagedBaseline(context)
    if (findings.length) results.push({ id: 'C-REV-01', mode: 'ratchet', status: 'fail', findings, accepted: [], durationMs: 0 })
  }
  let nextProgress = 0
  for (const [index, check] of checks.entries()) {
    const started = Date.now()
    const phase = `[${index + 1}/${checks.length}] ${check.id}`
    if (options.onProgress && started >= nextProgress) {
      options.onProgress(`正在检查 ${phase}`)
      nextProgress = started + 15_000
    }
    const heartbeat = options.onProgress && setInterval(() => {
      options.onProgress?.(`正在检查 ${phase}，已用时 ${Math.floor((Date.now() - started) / 1000)} 秒`)
      nextProgress = Date.now() + 15_000
    }, 20_000)
    heartbeat?.unref()
    let findings: Finding[] = []
    let accepted: Finding[] = []
    let counts: Counts | undefined
    let error = false
    try {
      const scoped = check.mode === 'ratchet' ? { ...context, files: context.allFiles } : context
      findings = await check.run(scoped)
      accepted = findings.filter(finding => activeExemptions.some(item => item.id === check.id && item.path === finding.path))
      findings = findings.filter(finding => !accepted.includes(finding))
      if (check.mode === 'ratchet') {
        const result = verifyRatchet(check, findings, current[check.id], persisted[check.id], options.initialize)
        counts = result.scores
        findings = result.failures
        if (!findings.length) next[check.id] = counts
      }
    } catch (failure) {
      error = true
      const missing = (failure as NodeJS.ErrnoException)?.code === 'ERR_MODULE_NOT_FOUND'
      findings = [{ path: '.hep/checks.json', message: missing
        ? '缺少离线开发依赖。运行 pnpm --dir platform/check install --frozen-lockfile'
        : (failure as Error).message }]
    } finally { if (heartbeat) clearInterval(heartbeat) }
    const status = error ? 'error' : !findings.length ? 'pass' : check.mode === 'warn' || grace ? 'warn' : 'fail'
    results.push({ id: check.id, mode: check.mode, status, findings, accepted, counts, durationMs: Date.now() - started })
  }
  const ok = !results.some(item => item.status === 'fail' || item.status === 'error')
  const changedBaseline = point === 'L' && ratchets && !options.changed && !results.some(item => item.mode === 'ratchet' && item.status !== 'pass')
    && JSON.stringify(current) !== JSON.stringify(next)
  if (changedBaseline) updateBaseline(join(root, ratchetPath), original, next)
  return { root, point, ok, graceEnds, grace, changedBaseline, expiredExemptions, checks: results }
}

const args = parseArgs({ options: {
  root: { type: 'string', multiple: true },
  json: { type: 'boolean' },
  changed: { type: 'boolean' },
  strict: { type: 'boolean' },
  'init-ratchet': { type: 'boolean' },
  'commit-msg': { type: 'string' },
  point: { type: 'string' },
  id: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} }).values

if (args.version) {
  const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  process.stdout.write(`hep-check ${version}\n`)
} else if (args.help) {
  process.stdout.write('用法：hep check [--changed] [--strict] [--json] [--id ID]\n'
    + '仓库入口可指定 --root PATH。hooks 或阶段入口使用 --point H|L|B|I|D|R。\n'
    + '首次建立度量基线使用 --init-ratchet。之后全量检查自动下调计数。\n')
} else {
  if (args.point && !allPoints.includes(args.point as Point)) throw Error('无效的执行点')
  if (args['commit-msg'] && args.point !== 'H') throw Error('--commit-msg 只用于 H 执行点')
  if (args['init-ratchet'] && (args.changed || (args.point && args.point !== 'L'))) throw Error('--init-ratchet 需要 L 全量检查')
  const reports = []
  const start = Date.now()
  const roots = args.root ?? [process.cwd()]
  const onProgress = !args.point || args.point === 'L' ? (message: string) => console.error(`hep check ${message}`) : undefined
  for (const [index, root] of roots.entries()) {
    try {
      onProgress?.(`检查仓库 [${index + 1}/${roots.length}] ${resolve(root)}`)
      reports.push(await checkRepository(resolve(root), { point: args.point as Point | undefined, changed: args.changed,
        strict: args.strict, initialize: args['init-ratchet'], id: args.id, messagePath: args['commit-msg'], onProgress }))
    } catch (error) {
      reports.push({ root, ok: false, error: (error as Error).message })
    }
  }
  const ok = reports.every(item => item.ok)
  const durationMs = Date.now() - start
  if (args.json) process.stdout.write(JSON.stringify({ schema_version: 1, ok, durationMs, repositories: reports }, null, 2) + '\n')
  else {
    for (const report of reports) {
      if ('error' in report) { console.error(`${report.root}  ERROR  ${report.error}`); continue }
      for (const item of report.checks) {
        console.error(`${report.root}  ${item.id}  ${item.status.toUpperCase()}  ${item.findings.length} 项`)
        for (const finding of item.findings.slice(0, 8)) console.error(`  ${finding.path}${finding.line ? ':' + finding.line : ''}  ${finding.message}`)
        if (item.findings.length > 8) console.error('  使用 --json 查看全部位置')
      }
      if (report.changedBaseline) console.error(`${report.root}  棘轮基线已更新`)
      for (const item of report.expiredExemptions) console.error(`  ${item.id}  ${item.path}  豁免已于 ${item.expires} 到期`)
    }
    console.error(`hep check  ${ok ? '完成' : '失败'}  ${(durationMs / 1000).toFixed(2)}s`)
  }
  process.exitCode = ok ? 0 : 1
}
