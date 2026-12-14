import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'
import { checkDshApi, readDshLock, sourceLockPath, type DshLock } from './api.mts'

type CandidatePlan = {
  schema_version: 1
  operation: 'dsh-upgrade'
  tag: string
  previous: DshLock
  candidate: DshLock
  phases: { id: string, state: string, command?: string }[]
  api?: ReturnType<typeof checkDshApi>
}
const programRoot = fileURLToPath(new URL('../..', import.meta.url))
const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')
const tagPattern = /^(?:dsh-v|v)?\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/

function git(directory: string, args: string[], timeout = 8000) {
  const ran = spawnSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  const code = (ran.error as NodeJS.ErrnoException | undefined)?.code ?? ran.status
  if (ran.error || ran.status !== 0) throw Error(`读取 DSH Git 来源失败（${args[0]}，${code}）`)
  return ran.stdout
}

export function sourceAtTag(from: DshLock, tag: string, source?: string): DshLock {
  if (!tagPattern.test(tag)) throw Error('请使用版本标签，例如 dsh-v0.3.0-rc.1')
  const temporary = source ? undefined : mkdtempSync(join(tmpdir(), 'hep-dsh-tag-'))
  const directory = resolve(source ?? temporary!)
  try {
    const ref = `refs/tags/${tag}`
    if (temporary) {
      git(directory, ['init', '--bare', '-q'])
      git(directory, ['fetch', '--no-tags', '--depth', '1', '--', from.repository, `${ref}:${ref}`], 90_000)
    }
    const commit = git(directory, ['rev-parse', '--verify', ref + '^{commit}']).trim()
    const tree = git(directory, ['rev-parse', '--verify', commit + '^{tree}']).trim()
    const manifest = JSON.parse(git(directory, ['show', commit + ':package.json']))
    const packageManager = String(manifest.packageManager ?? '').split('+')[0]
    if (!/^pnpm@\d+\.\d+\.\d+$/.test(packageManager) || manifest.version !== tag.replace(/^(?:dsh-)?v/, '')) {
      throw Error('DSH 标签与 package.json 版本或包管理器声明不一致')
    }
    return { ...from, commit, tree, cli_version: manifest.version, package_manager: packageManager,
      pnpm_lock_sha256: digest(git(directory, ['show', commit + ':pnpm-lock.yaml'])),
      local_image_tag: `hep_standard_image:${commit.slice(0, 9)}` }
  } finally { if (temporary) rmSync(temporary, { force: true, recursive: true }) }
}

const sameLock = (left: DshLock, right: DshLock) => Object.keys(left).length === Object.keys(right).length
  && Object.keys(left).every(key => left[key as keyof DshLock] === right[key as keyof DshLock])

function prepareUpgrade(root: string, business: string | undefined, options: { to: string, source?: string, declarations?: string, dataRoot?: string }): CandidatePlan {
  const previous = readDshLock(root)
  const candidate = sourceAtTag(previous, options.to, options.source)
  const plan: CandidatePlan = {
    schema_version: 1, operation: 'dsh-upgrade', tag: options.to, previous, candidate,
    phases: [
      { id: 'source', state: 'pass' },
      { id: 'api', state: 'pending', command: `hep dsh upgrade --to ${options.to} --declarations <候选 DSH 声明目录>` },
      { id: 'image', state: 'pending', command: 'runtime/adapters/dsh-container/build-image.sh --arch <amd64|arm64>' },
      { id: 'contracts', state: 'pending', command: 'tools/hep-lab workspace test node' },
      { id: 'resilience', state: 'pending', command: 'tools/hep-lab workspace test resilience' },
      { id: 'switch_lock', state: 'pending' },
      { id: 'retain_previous_image', state: 'pending' },
    ],
  }
  const hasDeclarations = options.declarations || process.env.HEP_DSH_DECLARATIONS_ROOT
  if (business && (hasDeclarations || sameLock(candidate, previous))) {
    plan.api = checkDshApi(root, business, candidate, options.declarations, options.dataRoot)
    plan.phases[1].state = plan.api.findings.length ? 'fail' : 'pass'
  }
  return plan
}

function writeLock(root: string, previous: DshLock, next: DshLock) {
  const target = join(root, sourceLockPath)
  if (!sameLock(readDshLock(root), previous)) throw Error('当前 DSH 锁与回执的目标版本不一致')
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' })
    renameSync(temporary, target)
  } finally { rmSync(temporary, { force: true }) }
}

function readRollback(path: string, root: string): CandidatePlan {
  const record = JSON.parse(readFileSync(path, 'utf8')) as CandidatePlan
  const current = readDshLock(root)
  if (record.schema_version !== 1 || record.operation !== 'dsh-upgrade' || !record.previous || !record.candidate
    || record.previous.repository !== current.repository
    || !/^[a-f0-9]{40}$/.test(record.previous.commit) || !/^[a-f0-9]{40}$/.test(record.previous.tree)
    || !/^[a-f0-9]{64}$/.test(record.previous.pnpm_lock_sha256) || !sameLock(current, record.candidate)) {
    throw Error('回滚回执与当前固定来源不匹配')
  }
  return record
}

const args = parseArgs({ allowPositionals: true, options: {
  to: { type: 'string' }, source: { type: 'string' }, declarations: { type: 'string' },
  'program-root': { type: 'string' }, 'business-root': { type: 'string' }, 'stage-lock': { type: 'string' },
  from: { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} })
const [command] = args.positionals
const options = args.values
const output = (value: object) => console.log(JSON.stringify(value, null, 2))
try {
  if (!command || options.help) {
    console.log('用法：hep dsh check [--declarations DIR] [--business-root DIR]\n'
      + '      hep dsh upgrade --to TAG [--source GIT] [--declarations DIR] [--dry-run] [--stage-lock FILE]\n'
      + '      hep dsh rollback --from REPORT [--apply]')
  } else {
    if (args.positionals.length !== 1) throw Error('只接受一个 DSH 子命令')
    const root = resolve(options['program-root'] ?? programRoot)
    const data = process.env.HARNESS_ASSET_ROOT
    const business = options['business-root'] ?? process.env.HARNESS_BUSINESS_AGENTS_ROOT ?? (data ? businessAgentsRoot(data) : undefined)
    if (command === 'check') {
      if (!business) throw Error('需要 --business-root 或五仓运行环境')
      const result = checkDshApi(root, resolve(business), readDshLock(root), options.declarations, data)
      output({ id: 'C-EXT-02', ok: !result.findings.length, ...result })
      process.exitCode = result.findings.length ? 1 : 0
    } else if (command === 'upgrade') {
      if (!options.to || options.from || options.apply || options['dry-run'] && options['stage-lock']) throw Error('upgrade 以 --to TAG 预演。只在通过 API 检查后用 --stage-lock 将候选锁写到新文件')
      const plan = prepareUpgrade(root, business && resolve(business), { to: options.to, source: options.source, declarations: options.declarations, dataRoot: data })
      if (options['stage-lock']) {
        const path = resolve(options['stage-lock'])
        if (plan.phases[1].state !== 'pass' || path === join(root, sourceLockPath) || existsSync(path)) throw Error('只接受通过 API 检查的候选版本和不存在的新文件')
        writeFileSync(path, JSON.stringify(plan.candidate, null, 2) + '\n', { flag: 'wx' })
      }
      output(plan)
      process.exitCode = plan.phases[1].state === 'fail' ? 1 : 0
    } else if (command === 'rollback') {
      if (!options.from || options.to || options['stage-lock'] || options.apply && options['dry-run']) throw Error('rollback 需要 --from REPORT，可用 --apply 写入本地来源锁')
      const plan = readRollback(resolve(options.from), root)
      if (options.apply) writeLock(root, plan.candidate, plan.previous)
      output({ operation: 'dsh-rollback', applied: !!options.apply, restored: plan.previous, previous_image_tag: plan.previous.local_image_tag })
    } else throw Error(`未知 DSH 子命令：${command}`)
  }
} catch (error) {
  const message = (error as Error).message
  if (options.json) output({ ok: false, error: message })
  else console.error(`hep dsh: ${message}`)
  process.exitCode = 1
}
