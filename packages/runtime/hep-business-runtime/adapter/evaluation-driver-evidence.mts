import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, renameSync, type Stats } from 'node:fs'
import { join, relative } from 'node:path'
import { withPhysicalDirectory } from '../../../host/hep-context/contracts/directory-layout.ts'
import { allocatePublicationScratch, ensurePublicationParent, publishStagedFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { EvaluationError, type Executor } from './evaluation-execution-evidence.mts'
import { ProcessCleanupError } from './scenario-analysis-process.mts'

const traceFiles = ['trace.jsonl', 'tools.jsonl', 'checks.json']
const caseFiles = ['response.json', ...traceFiles, 'judge.json', 'judge-trace.jsonl', 'failure.png']
const caseReceipt = 'case-result.json'
const driverMount = '/.tmp'
const changed = new Error('评测证据仍在更新')
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const fingerprint = (info?: Stats) => info && `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.mode}`

type ReviewInput = { scene_id: string; prior_prompts?: string[] }
type Selection = { cases: string[] } | { scenes: ReviewInput[] }
type EvidenceGroup = { directory: string; files: string[]; caseId?: string }
type DriverScratch = { driverRoot: string; evidenceRoot: string; temporary: string; publish: () => string[] }
type Publication = { repo: string; scratch: string; versions: Map<string, string> }

function evidenceGroups(selection: Selection): EvidenceGroup[] {
  if ('cases' in selection) return [{ directory: '', files: ['browser-startup-error.json'] }, ...selection.cases.map(caseId => {
    if (!/^U-[A-Z0-9-]+$/u.test(caseId)) throw new EvaluationError('评测证据的用例身份无效')
    return { directory: caseId, files: caseFiles, caseId }
  })]
  return selection.scenes.map(scene => {
    if (!/^(?:source-diagnosis|scene-[0-9]+)$/u.test(scene.scene_id)) throw new EvaluationError('复核证据的场景身份无效')
    const attempt = String((scene.prior_prompts?.length ?? 0) + 1).padStart(2, '0')
    return { directory: join(scene.scene_id, 'attempt-' + attempt), files: traceFiles }
  })
}

function verifyRegular(info: Stats | undefined, file: string) {
  if (info && (!info.isFile() || info.nlink !== 1)) throw new EvaluationError('评测证据须为单链接普通文件：' + file)
}

function copyEvidence(context: Publication, source: string, file: string, before: Stats) {
  ensurePublicationParent(file, context.repo)
  const previous = stat(file)
  verifyRegular(previous, file)
  const descriptor = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (fingerprint(fstatSync(descriptor)) !== fingerprint(before)) throw changed
    publishStagedFile(context.scratch, file, draft => {
      copyFileSync(`/proc/self/fd/${descriptor}`, draft, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      if (fingerprint(fstatSync(descriptor)) !== fingerprint(before)) throw changed
      const output = openSync(draft, constants.O_RDWR | constants.O_NOFOLLOW)
      try {
        fchmodSync(output, previous ? previous.mode & 0o777 : 0o666 & ~process.umask())
        fsyncSync(output)
      } finally { closeSync(output) }
    }, (draft, destination) => {
      if (fingerprint(stat(destination)) !== fingerprint(previous)) throw new EvaluationError('评测证据发布目标已变化：' + file)
      if (previous) renameSync(draft, destination)
      else linkSync(draft, destination)
    })
  } finally { closeSync(descriptor) }
}

function publishFile(context: Publication, source: string, destination: string) {
  const current = stat(source)
  verifyRegular(current, source)
  if (!current) return 'absent'
  const version = fingerprint(current)!
  if (context.versions.get(destination) === version) return 'published'
  try { copyEvidence(context, source, destination, current) }
  catch (error) {
    if (error === changed) return 'retry'
    throw error
  }
  context.versions.set(destination, version)
  return 'published'
}

function publishDirectory(context: Publication, source: string, target: string, group: EvidenceGroup, settled: boolean) {
  if (!stat(source)) return false
  return withPhysicalDirectory(source, anchor => {
    // 用例回执由执行器最后写入。先确认它已出现，再提交同一用例的证据。
    const receipt = group.caseId && stat(join(anchor, caseReceipt))
    const revisions = group.files.map(name => publishFile(context, join(anchor, name), join(target, name)))
    if (revisions.includes('retry')) {
      if (settled) throw changed
      return false
    }
    if (!receipt) return false
    const result = publishFile(context, join(anchor, caseReceipt), join(target, caseReceipt))
    if (settled && result !== 'published') throw changed
    return result === 'published'
  })
}

function driverDirectories(scratch: string) {
  const driverRoot = join(scratch, 'driver')
  const paths = { driverRoot, evidenceRoot: join(driverRoot, 'evidence'), temporary: join(driverRoot, 'tmp') }
  mkdirSync(paths.evidenceRoot, { recursive: true, mode: 0o700 })
  mkdirSync(paths.temporary, { mode: 0o700 })
  return paths
}

/** 执行器只接触本次租约。宿主在报告用例完成前发布证据，并在执行器退出后再收尾一次。 */
export async function withEvaluationDriverEvidence<T>(repo: string, output: string, selection: Selection,
  run: (scratch: DriverScratch) => Promise<T>): Promise<T> {
  const groups = evidenceGroups(selection)
  ensurePublicationParent(join(output, caseReceipt), repo)
  const scratch = allocatePublicationScratch(repo)
  let paths: ReturnType<typeof driverDirectories>
  try { paths = driverDirectories(scratch.path) }
  catch (error) { scratch.close(); throw error }
  const context = { repo, scratch: scratch.path, versions: new Map<string, string>() }
  const publish = (settled = false) => groups.flatMap(group => {
    const done = publishDirectory(context, join(paths.evidenceRoot, group.directory), join(output, group.directory), group, settled)
    return done && group.caseId ? [group.caseId] : []
  })
  let outcome: { value: T } | { error: unknown }
  try { outcome = { value: await run({ ...paths, publish }) } }
  catch (error) {
    if (error instanceof ProcessCleanupError) throw error
    outcome = { error }
  }
  try { publish(true) }
  catch (error) {
    throw new EvaluationError(`评测证据发布失败，已保留暂存 ${relative(repo, scratch.path)}`,
      { cause: 'error' in outcome ? new AggregateError([outcome.error, error]) : error })
  }
  scratch.close()
  if ('error' in outcome) throw outcome.error
  return outcome.value
}

export function evaluationDriverCommand(program: string, executor: Executor, image: string, scratch: DriverScratch, override?: string) {
  const temporary = scratch.temporary
  if (override) return { command: [override], evidence: scratch.evidenceRoot,
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary } }
  const common = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/dsh-eval-common.mjs')
  if (!stat(common)?.isFile()) throw new EvaluationError('评测公共制品尚未准备。请运行 hep platform prepare')
  const adapter = import.meta.dirname, driver = `dsh-eval-${executor}.mjs`, container = `/opt/dsh/apps/web/${driver}`
  const temp = driverMount + '/tmp'
  const env = ['HOME', 'TMPDIR', 'TMP', 'TEMP'].flatMap(name => ['--env', `${name}=${temp}`])
  const command = ['docker', 'run', '--pull', 'never', '--rm', '-i', '--network', 'host', '--read-only',
    '--shm-size', '256m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', ...env,
    '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, '--entrypoint', 'node',
    '--mount', `type=bind,src=${join(adapter, driver)},dst=${container},readonly`,
    '--mount', `type=bind,src=${common},dst=/opt/dsh/apps/web/dsh-eval-common.mjs,readonly`,
    '--mount', `type=bind,src=${join(adapter, 'evaluation-case-scheduler.mts')},dst=/opt/dsh/apps/web/evaluation-case-scheduler.mts,readonly`,
    '--mount', `type=bind,src=${scratch.driverRoot},dst=${driverMount}`,
    '--mount', `type=bind,src=${temporary},dst=/tmp`, image, container]
  return { command, evidence: driverMount + '/evidence', env: undefined }
}
