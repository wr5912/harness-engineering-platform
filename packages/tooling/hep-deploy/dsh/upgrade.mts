import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { dshSourceLockPath, readDshSourceLock, type DshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { checkDshApi } from './api.mts'
import { allocateDshWork } from './scratch.mts'

type CandidatePlan = {
  schema_version: 1
  operation: 'dsh-upgrade'
  tag: string
  previous: DshSourceLock
  candidate: DshSourceLock
  phases: { id: string, state: string, command?: string }[]
  api?: ReturnType<typeof checkDshApi>
}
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

function sourceAtTag(root: string, from: DshSourceLock, tag: string, source?: string): DshSourceLock {
  if (!tagPattern.test(tag)) throw Error('请使用版本标签，例如 dsh-v0.3.0-rc.1')
  const temporary = source ? undefined : allocateDshWork(root, 'program', 'dsh-release-source')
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

const sameLock = (left: DshSourceLock, right: DshSourceLock) => Object.keys(left).length === Object.keys(right).length
  && Object.keys(left).every(key => left[key as keyof DshSourceLock] === right[key as keyof DshSourceLock])

export function prepareDshUpgrade(root: string, business: string | undefined,
  options: { to: string; source?: string; declarations?: string; dataRoot?: string; stageLock?: string }): CandidatePlan {
  const previous = readDshSourceLock(root, { requireIdentity: true })
  const candidate = sourceAtTag(root, previous, options.to, options.source)
  const plan: CandidatePlan = {
    schema_version: 1, operation: 'dsh-upgrade', tag: options.to, previous, candidate,
    phases: [
      { id: 'source', state: 'pass' },
      { id: 'api', state: 'pending', command: `hep dsh upgrade --to ${options.to} --declarations <候选 DSH 声明目录>` },
      { id: 'image', state: 'pending', command: 'packages/runtime/hep-business-runtime/adapter/build-image.sh --arch <amd64|arm64>' },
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
  if (options.stageLock) {
    const path = resolve(options.stageLock)
    if (plan.phases[1].state !== 'pass' || path === dshSourceLockPath(root) || existsSync(path)) {
      throw Error('只接受通过 API 检查的候选版本和不存在的新文件')
    }
    writeFileSync(path, JSON.stringify(plan.candidate, null, 2) + '\n', { flag: 'wx' })
  }
  return plan
}

function writeLock(root: string, previous: DshSourceLock, next: DshSourceLock) {
  const target = dshSourceLockPath(root)
  if (!sameLock(readDshSourceLock(root, { requireIdentity: true }), previous)) throw Error('当前 DSH 锁与回执的目标版本不一致')
  const staging = allocateDshWork(root, 'program', 'dsh-rollback')
  try {
    if (statSync(staging).dev !== statSync(dirname(target)).dev) throw Error('DSH 来源锁与暂存须位于同一文件系统')
    const temporary = join(staging, 'source.lock.json')
    writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' })
    renameSync(temporary, target)
  } finally { rmSync(staging, { force: true, recursive: true }) }
}

function readRollback(path: string, root: string): CandidatePlan {
  const record = JSON.parse(readFileSync(path, 'utf8')) as CandidatePlan
  const current = readDshSourceLock(root, { requireIdentity: true })
  if (record.schema_version !== 1 || record.operation !== 'dsh-upgrade' || !record.previous || !record.candidate
    || record.previous.repository !== current.repository
    || !/^[a-f0-9]{40}$/.test(record.previous.commit) || !/^[a-f0-9]{40}$/.test(record.previous.tree)
    || !/^[a-f0-9]{64}$/.test(record.previous.pnpm_lock_sha256) || !sameLock(current, record.candidate)) {
    throw Error('回滚回执与当前固定来源不匹配')
  }
  return record
}

export function rollbackDshUpgrade(root: string, receipt: string, apply = false) {
  const plan = readRollback(resolve(receipt), root)
  if (apply) writeLock(root, plan.candidate, plan.previous)
  return { operation: 'dsh-rollback', applied: apply, restored: plan.previous, previous_image_tag: plan.previous.local_image_tag }
}
