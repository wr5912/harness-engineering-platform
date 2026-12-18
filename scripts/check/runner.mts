import { createHash } from 'node:crypto'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { repositoryContext } from './git-files.mts'
import { isQualitySource } from './quality-tools.mts'
import { registryIds, rules } from './rules.mts'
import type { Check, Context, Finding, Point } from './types.mts'
import { isHepLabRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { allocatePublicationScratch } from '../../packages/host/hep-context/contracts/migration-file.ts'
import { bundlePaths } from '../../packages/tooling/hep-deploy/bundle-layout.mts'

const day = 86_400_000
const graceEnds = '2026-11-29'
const exemptionsPath = '.hep/check-exemptions.yaml'
const ratchetPath = '.hep/ratchet.json'
const allPoints = ['H', 'L', 'B', 'I', 'D', 'R'] as const

type Exemption = { id: string, path: string, reason: string, expires: string, findings?: Record<string, string[]>, frozenCompatibility?: { sha256: string, currentPath: string } }
type Counts = Record<string, number>
type Baseline = Record<string, Counts>
type RepositoryCheckOptions = {
  point?: Point, changed?: boolean, strict?: boolean, initialize?: boolean, id?: string, messagePath?: string
  recordSource?: boolean, inventory?: boolean
  onProgress?: (message: string) => void
}
const checkerVersion = () => JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string

function checkSource(context: Context) {
  return { commit: context.git(['rev-parse', 'HEAD']).trim(),
    dirty: Boolean(context.git(['--no-optional-locks', 'status', '--porcelain']).trim()) }
}

function sourceEvidence(context: Context, source: ReturnType<typeof checkSource> | undefined, now: Date, changedOnly: boolean) {
  if (!source) return
  const finished = checkSource(context)
  if (finished.commit !== source.commit || finished.dirty !== source.dirty) throw Error('检查期间仓库来源或工作树状态变化')
  return { source: { ...source, changedOnly }, startedAt: now.toISOString(), finishedAt: new Date().toISOString() }
}

function inventorySource(context: Context) {
  const status = context.git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'])
  const hash = createHash('sha256').update(status)
  for (const path of [...context.allFiles].sort()) {
    const bytes = context.read(path)
    const digest = bytes ? createHash('sha256').update(bytes).digest('hex') : null
    hash.update(JSON.stringify([path, digest]))
  }
  const commit = /^# branch\.oid ([0-9a-f]+)\0/.exec(status)?.[1] ?? null
  const dirty = status.split('\0').some(row => row && !row.startsWith('# '))
  return { commit, dirty, worktreeSha256: hash.digest('hex') }
}

function inventoryEvidence(context: Context, source: ReturnType<typeof inventorySource> | undefined, now: Date, changedOnly: boolean) {
  if (!source) return
  const finished = inventorySource(repositoryContext(context.root, 'L', changedOnly, false))
  if (finished.worktreeSha256 !== source.worktreeSha256) throw Error('盘点期间工作树内容变化，请重新扫描')
  return { source: { ...source, changedOnly }, startedAt: now.toISOString(), finishedAt: new Date().toISOString() }
}

function findingInventory(findings: Finding[], accepted: Finding[], expiredExemptions: number, baseline?: Counts) {
  const byFile = new Map<string, number>()
  for (const { path } of findings) byFile.set(path, (byFile.get(path) ?? 0) + 1)
  return { total: findings.length + accepted.length, unexempted: findings.length, exempted: accepted.length, expiredExemptions,
    byFile: Object.fromEntries(byFile), unexemptedFindings: findings, baseline }
}

function repositoryPath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\\') && !/^[A-Za-z]:/.test(value)
    && value.split('/').every(part => Boolean(part) && part !== '.' && part !== '..')
}

function validateFrozenExemption(item: Exemption) {
  const frozen = item.frozenCompatibility
  if (frozen === undefined) return
  if (item.id !== 'C-REV-01' || !frozen || typeof frozen.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(frozen.sha256)
    || !repositoryPath(item.path) || !repositoryPath(frozen.currentPath) || item.path === frozen.currentPath) {
    throw Error(`${exemptionsPath} 的 frozenCompatibility 需要 C-REV-01、两个不同的仓库源码路径和旧文件的 SHA-256`)
  }
}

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
    validateFrozenExemption(item)
    if (item.id === 'C-REV-01' && !item.frozenCompatibility) validateQualityFindings(item)
    else if (item.findings !== undefined) throw Error('只有普通 C-REV-01 豁免可登记 findings')
  }
  return value
}

function qualitySourceBytes(context: Context, path: string) {
  const bytes = context.allFiles.includes(path) && isQualitySource(path, context.size) ? context.read(path) : undefined
  if (!bytes?.length) throw Error(`${exemptionsPath} 的冻结兼容源码和现行源码均须纳入 C-REV-01 检查：${path}`)
  return bytes
}

function verifyFrozenSources(context: Context, exemptions: Exemption[]) {
  for (const item of exemptions) {
    const frozen = item.frozenCompatibility
    if (!frozen) continue
    qualitySourceBytes(context, frozen.currentPath)
    const bytes = qualitySourceBytes(context, item.path)
    if (createHash('sha256').update(bytes).digest('hex') !== frozen.sha256) {
      throw Error(`冻结兼容源码的 SHA-256 摘要与登记不一致：${item.path}`)
    }
  }
}

function validateQualityFindings(item: Exemption) {
  const entries = Object.entries(item.findings ?? {})
  const metrics = rules.find(rule => rule.id === item.id)?.metrics
  if (!repositoryPath(item.path) || !entries.length || entries.some(([metric, hashes]) =>
    !metrics?.includes(metric) || !Array.isArray(hashes) || !hashes.length || hashes.length !== new Set(hashes).size
    || hashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)))) {
    throw Error('C-REV-01 需要按规则登记盘点回执中的问题指纹 findings')
  }
}

function acceptsFinding(item: Exemption, finding: Finding) {
  if (item.id !== 'C-REV-01') return item.path === finding.path
  if (!item.frozenCompatibility) {
    return item.path === finding.path && !!finding.metric && !!finding.fingerprint
      && item.findings?.[finding.metric]?.includes(finding.fingerprint) === true
  }
  if (finding.metric !== 'duplicate-blocks') return false
  const { currentPath } = item.frozenCompatibility
  return (finding.path === item.path && finding.relatedPath === currentPath)
    || (finding.path === currentPath && finding.relatedPath === item.path)
}

async function checkFindings(check: Check, context: Context, exemptions: Exemption[]) {
  const scoped = check.mode === 'ratchet' ? { ...context, files: context.allFiles } : context
  const applicable = exemptions.filter(item => item.id === check.id)
  verifyFrozenSources(scoped, applicable)
  const results = await check.run(scoped)
  verifyFrozenSources(scoped, applicable)
  const findings: Finding[] = [], accepted: Finding[] = []
  for (const finding of results) {
    const match = applicable.find(item => acceptsFinding(item, finding))
    if (match) accepted.push({ ...finding, exemptUntil: match.expires })
    else findings.push(finding)
  }
  return { findings, accepted }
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
  const workspace = [dirname(repository), dirname(dirname(repository))].find(root => isHepLabRoot(root)
    && [bundlePaths.managerHome, bundlePaths.business].some(member => join(root, member) === repository))
  const scratch = allocatePublicationScratch(workspace ? join(workspace, bundlePaths.program) : repository)
  try {
    if (statSync(scratch.path).dev !== statSync(dirname(path)).dev) throw Error('棘轮基线须与工作区暂存位于同一文件系统')
    const staged = join(scratch.path, 'ratchet.json')
    writeFileSync(staged, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' })
    if (readFileSync(path, 'utf8') !== previous) throw Error('棘轮基线已发生并发变更，请重跑检查')
    renameSync(staged, path)
  } finally { scratch.close() }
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

export async function checkRepository(root: string, options: RepositoryCheckOptions = {}) {
  const now = new Date()
  const point = options.point ?? 'L'
  if (options.inventory && (point !== 'L' || options.initialize)) throw Error('--inventory 只在 L 执行点盘点，不能初始化基线')
  const context = repositoryContext(root, point, !!options.changed, !!options.messagePath)
  const source = options.recordSource ? checkSource(context) : undefined
  const observedSource = options.inventory ? inventorySource(context) : undefined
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
  const checks = rules.filter(rule => ids.includes(rule.id) && rule.points.includes(point)
    && (!options.id || rule.id === options.id)
    && rule.scope === (options.messagePath ? 'commit' : 'files'))
  if (options.id && !checks.length) throw Error(`${options.id} 在当前执行点不适用`)
  const expiredExemptions = configured.filter(item => item.expires < limit
    && (!options.inventory || checks.some(check => check.id === item.id)))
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
    let inventory: ReturnType<typeof findingInventory> | undefined
    let error = false
    try {
      ({ findings, accepted } = await checkFindings(check, context, activeExemptions))
      if (options.inventory) {
        const expired = expiredExemptions.filter(item => item.id === check.id).length
        inventory = findingInventory(findings, accepted, expired, current[check.id])
      }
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
        ? '缺少离线开发依赖。运行 pnpm --dir scripts/check install --frozen-lockfile'
        : (failure as Error).message }]
    } finally { if (heartbeat) clearInterval(heartbeat) }
    const status = error ? 'error' : !findings.length ? 'pass' : check.mode === 'warn' || grace ? 'warn' : 'fail'
    results.push({ id: check.id, mode: check.mode, status, findings, accepted, counts, inventory: error ? undefined : inventory,
      durationMs: Date.now() - started })
  }
  const ok = !results.some(item => item.status === 'fail' || item.status === 'error')
  const changedBaseline = point === 'L' && ratchets && !options.changed && !options.inventory
    && !results.some(item => item.mode === 'ratchet' && item.status !== 'pass')
    && JSON.stringify(current) !== JSON.stringify(next)
  if (changedBaseline) updateBaseline(join(root, ratchetPath), original, next)
  return { root, point, ok, graceEnds, grace, changedBaseline, expiredExemptions, checks: results,
    ...sourceEvidence(context, source, now, Boolean(options.changed)),
    ...inventoryEvidence(context, observedSource, now, Boolean(options.changed)) }
}

const args = parseArgs({ options: {
  root: { type: 'string', multiple: true },
  json: { type: 'boolean' },
  inventory: { type: 'boolean' },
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
  process.stdout.write(`hep-check ${checkerVersion()}\n`)
} else if (args.help) {
  process.stdout.write('用法：hep check [--changed] [--strict] [--inventory] [--json] [--id ID]\n'
    + '仓库入口可指定 --root PATH。hooks 或阶段入口使用 --point H|L|B|I|D|R。\n'
    + '--inventory 在 L 检查中统计全部命中和豁免，不写入基线。加 --json 查看完整位置。\n'
    + '首次建立度量基线使用 --init-ratchet。之后全量检查自动下调计数。\n')
} else {
  if (args.point && !allPoints.includes(args.point as Point)) throw Error('无效的执行点')
  if (args['commit-msg'] && args.point !== 'H') throw Error('--commit-msg 只用于 H 执行点')
  if (args['init-ratchet'] && (args.changed || (args.point && args.point !== 'L'))) throw Error('--init-ratchet 需要 L 全量检查')
  const reports = []
  const start = Date.now()
  const roots = args.root ?? [process.cwd()]
  const recordSource = Boolean(args.json && args.point === 'B')
  const onProgress = !args.point || args.point === 'L' ? (message: string) => console.error(`hep check ${message}`) : undefined
  for (const [index, root] of roots.entries()) {
    try {
      onProgress?.(`检查仓库 [${index + 1}/${roots.length}] ${resolve(root)}`)
      reports.push(await checkRepository(resolve(root), { point: args.point as Point | undefined, changed: args.changed,
        strict: args.strict, initialize: args['init-ratchet'], id: args.id, messagePath: args['commit-msg'], onProgress, recordSource,
        inventory: args.inventory }))
    } catch (error) {
      reports.push({ root, ok: false, error: (error as Error).message })
    }
  }
  const ok = reports.every(item => item.ok)
  const durationMs = Date.now() - start
  if (args.json) process.stdout.write(JSON.stringify({ schema_version: 1, ok, durationMs, repositories: reports,
    ...(recordSource || args.inventory
      ? { checker: { version: checkerVersion(), nodeVersion: process.versions.node, platform: process.platform, arch: process.arch } }
      : {}) }, null, 2) + '\n')
  else {
    for (const report of reports) {
      if ('error' in report) { console.error(`${report.root}  ERROR  ${report.error}`); continue }
      for (const item of report.checks) {
        const inventory = 'inventory' in item ? item.inventory : undefined
        const counts = inventory
          ? `全部命中 ${inventory.total}，未豁免 ${inventory.unexempted}，豁免覆盖 ${inventory.exempted}，过期登记 ${inventory.expiredExemptions}`
          : `${item.findings.length} 项`
        console.error(`${report.root}  ${item.id}  ${item.status.toUpperCase()}  ${counts}`)
        for (const finding of item.findings.slice(0, 8)) console.error(`  ${finding.path}${finding.line ? ':' + finding.line : ''}  ${finding.message}`)
        if (item.findings.length > 8) console.error('  使用 --json 查看全部位置')
      }
      if (report.changedBaseline) console.error(`${report.root}  棘轮基线已更新`)
      if (!args.inventory) {
        for (const item of report.expiredExemptions) console.error(`  ${item.id}  ${item.path}  豁免已于 ${item.expires} 到期`)
      }
    }
    console.error(`hep check  ${ok ? '完成' : '失败'}  ${(durationMs / 1000).toFixed(2)}s`)
  }
  process.exitCode = ok ? 0 : 1
}
