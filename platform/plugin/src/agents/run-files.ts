import { redactText as redactRunText } from '../redact.ts'
export { redactText as redactRunText } from '../redact.ts'
import { separatedReview } from '../evaluation/review-state.ts'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, readdir, open } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as loadYaml } from 'js-yaml'
import { zip, type AsyncZippable } from 'fflate'
import { evaluationRunOwner } from '../evaluation/run-owner.ts'
import { firstEvaluationLine } from '../../../store/evaluation-bytes.mts'
import { runIdPattern as RUN_ID } from '../../../store/evaluation-manifest.mts'
import type { EvaluationArtifactRow } from '../../../store/evaluation.mts'


const PREVIEW_LIMIT = 64 * 1024
const FINAL_STATUSES = new Set(['completed', 'failed', 'cancelled'])
type JsonMap = Record<string, unknown>
type EvaluationStore = typeof import('../../../store/evaluation.mts')
type RunLocation = { root: string; directory: string; path: string; id: string;
  pending?: boolean; stored?: { files: Map<string, EvaluationArtifactRow>; api: EvaluationStore } }
type FileEntry = { path: string; local: string; size: number; kind: 'text' | 'binary' }

export class RunFileError extends Error {
  readonly code: string
  readonly details: JsonMap
  constructor(code: string, message: string, details: JsonMap = {}) { super(message); this.code = code; this.details = details }
}

function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new RunFileError('aborted', '下载或文件查询已取消')
}

async function optionalStat(path: string) {
  try { return await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

async function assertNoLinks(root: string, path: string) {
  const rel = relative(root, path)
  if (rel.split(sep).includes('..') || resolve(root, rel) !== path) throw new RunFileError('path_rejected', '路径不在 Run 内')
  let cursor = root
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, part)
    if ((await lstat(cursor)).isSymbolicLink()) throw new RunFileError('path_rejected', 'Run 不得通过符号链接读取文件')
  }
}

async function evaluationStore(program: string): Promise<EvaluationStore> {
  return import(pathToFileURL(join(program, 'platform/store/evaluation.mts')).href)
}

async function locateRun(root: string, runId: string, signal?: AbortSignal): Promise<RunLocation> {
  checkCancelled(signal)
  if (!RUN_ID.test(runId)) throw new RunFileError('invalid_request', 'run_id 必须是 run-<UUIDv4>')
  const absoluteRoot = resolve(root)
  const path = ['evolution', 'runs', runId].join('/')
  const owner = await evaluationRunOwner()
  if (owner) {
    const api = await evaluationStore(owner.program)
    const files = await api.evaluationRunArtifacts(absoluteRoot, owner.database, runId)
    checkCancelled(signal)
    if (files.length) return { root: absoluteRoot, directory: '', path, id: runId,
      stored: { files: new Map(files.map(file => [file.path, file])), api } }
  }
  const directory = join(owner ? owner.staging(absoluteRoot) : join(absoluteRoot, 'evolution', 'runs'), runId)
  if (!(await optionalStat(directory))) throw new RunFileError('not_found', '未找到 Run')
  await assertNoLinks(absoluteRoot, directory)
  if (!(await lstat(directory)).isDirectory()) throw new RunFileError('path_rejected', 'Run 必须是目录')
  return { root: absoluteRoot, directory, path, id: runId, pending: Boolean(owner) }
}

function decodeText(data: Uint8Array): string | null {
  if (data.includes(0)) return null
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) } catch { return null }
}

function sampleKind(sample: Uint8Array): FileEntry['kind'] {
  try {
    if (sample.includes(0)) return 'binary'
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true })
    return 'text'
  } catch { return 'binary' }
}

async function runFileSizes(location: RunLocation, signal?: AbortSignal) {
  checkCancelled(signal)
  if (location.stored) return new Map([...location.stored.files.values()].map(file => [file.path, Number(file.bytes)]))
  const sizes = new Map<string, number>()
  async function visit(directory: string) {
    checkCancelled(signal)
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(directory, entry.name)
      const stat = await lstat(file)
      if (stat.isSymbolicLink()) throw new RunFileError('path_rejected', 'Run 包含符号链接，拒绝导出外部内容')
      if (stat.isDirectory()) await visit(file)
      else if (stat.isFile()) sizes.set(relative(location.directory, file).split(sep).join('/'), stat.size)
    }
  }
  await visit(location.directory)
  return sizes
}

async function filesInRun(location: RunLocation, signal?: AbortSignal): Promise<FileEntry[]> {
  const files: FileEntry[] = []
  for (const [local, size] of await runFileSizes(location, signal)) {
    checkCancelled(signal)
    let sample: Buffer
    if (location.stored) sample = await location.stored.api.sampleEvaluationArtifact(location.root, location.stored.files.get(local)!)
    else {
      const file = join(location.directory, local)
      await assertNoLinks(location.root, file)
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      sample = Buffer.alloc(Math.min(8192, size))
      try { await handle.read(sample, 0, sample.length, 0) } finally { await handle.close() }
    }
    files.push({ path: location.path + '/' + local, local, size, kind: sampleKind(sample) })
  }
  return files
}

async function runStatus(location: RunLocation) {
  for (const file of ['run.yaml', 'run.json']) {
    const record = await optionalRunFile(location, file)
    if (!record) continue
    const content = record.data.toString('utf8')
    const manifest = (file === 'run.yaml' ? loadYaml(content) : JSON.parse(content)) as JsonMap | null
    if (location.pending && FINAL_STATUSES.has(String(manifest?.status))) return { sealed: false, status: 'unknown' }
    return { sealed: FINAL_STATUSES.has(String(manifest?.status)), status: String(manifest?.status ?? 'unknown') }
  }
  return { sealed: false, status: 'unknown' }
}

async function coverage(location: RunLocation, files: FileEntry[], signal?: AbortSignal) {
  const paths = new Map(files.map(file => [file.local, file]))
  const missing = ['inputs.lock.json', 'results.jsonl', 'summary.json', 'analysis.json', 'report.md'].filter(file => !paths.has(file))
  if (!paths.has('run.yaml') && !paths.has('run.json')) missing.unshift('run.yaml')
  const notes = ['下载仅包含实际保存的证据；文件缺失或未采集的执行轨迹无法从历史记录补回。']
  const unavailable = new Set<string>()
  for (const file of files.filter(file => file.local.endsWith('/checks.json'))) {
    checkCancelled(signal)
    try {
      const checks = JSON.parse((await readLocalFile(location, file.local, signal)).data.toString()) as JsonMap
      if (checks.trace_available === false) {
        const trace = file.local.replace(/checks\.json$/, 'trace.jsonl')
        unavailable.add(trace)
        missing.push(`${trace}（检查记录表明轨迹未取得）`)
      }
    } catch (error) {
      if (error instanceof RunFileError) throw error
      notes.push(`${file.local} 无法解析，采集状态未知。`)
    }
  }
  const traceFiles = files.filter(file => /(?:^|\/)(?:trace|judge-trace)\.jsonl$/.test(file.local) && file.size > 0 && !unavailable.has(file.local))
  const tracePresent = traceFiles.length > 0
  if (!tracePresent) notes.push('该 Run 未保存可用的非空 Session 轨迹；不能据此推断工具调用过程。')
  let attributionStatus = 'unknown'
  let reviewCoverage: JsonMap | undefined
  if (paths.has('inputs.lock.json')) {
    try {
      const inputs = JSON.parse((await readLocalFile(location, 'inputs.lock.json', signal)).data.toString()) as JsonMap
      const reviewMode = inputs.review_mode ?? (inputs.selection_mode === 'full' ? 'ai' : inputs.selection_mode ? 'none' : undefined)
      const cases = Array.isArray(inputs.evaluation_cases) ? inputs.evaluation_cases as JsonMap[] : []
      for (const item of cases) {
        const trace = `evidence/${String(item.case_id)}/trace.jsonl`
        if (!(paths.get(trace)?.size) && !unavailable.has(trace)) missing.push(`${trace}（未保存非空执行轨迹）`)
      }
      if (reviewMode === 'none') attributionStatus = 'not_requested'
      else if (reviewMode === 'ai') {
        const split = separatedReview(inputs.review_contract)
        const methodKnown = inputs.review_contract === undefined || split
        const available = traceFiles.some(file => file.local.startsWith('evidence/analysis/') && (!split || !file.local.startsWith('evidence/analysis/source-diagnosis/')))
        attributionStatus = methodKnown ? available ? 'collected' : 'missing' : 'unknown'
        if (methodKnown && !available) missing.push(split ? 'evidence/analysis/（业务效果复核轨迹未采集）' : 'evidence/analysis/（场景归因轨迹未采集）')
        if (split) {
          const sourceTrace = traceFiles.some(file => file.local.startsWith('evidence/analysis/source-diagnosis/'))
          let sourceStatus = 'unknown'
          try {
            const analysis = JSON.parse((await readLocalFile(location, 'analysis.json', signal)).data.toString()) as JsonMap
            const diagnosis = analysis.source_diagnosis as JsonMap | undefined
            if (['completed', 'incomplete', 'not_requested'].includes(String(diagnosis?.status))) sourceStatus = String(diagnosis?.status)
          } catch (error) {
            if (error instanceof RunFileError && error.code !== 'not_found') throw error
            notes.push('源码诊断记录缺失或无法解析，其完成状态待核对。')
          }
          reviewCoverage = { effect: { trace_status: attributionStatus }, source: { trace_status: sourceTrace ? 'collected' : 'missing', status: sourceStatus } }
          if (!sourceTrace) missing.push('evidence/analysis/source-diagnosis/（源码诊断轨迹未采集）')
          notes.push('业务效果复核与源码诊断独立保存；轨迹已采集不代表源码已读完整，也不代表业务通过。')
        } else if (inputs.review_contract !== undefined) notes.push('评估方法标记无法识别，不能确认业务与源码的独立采集范围。')
      }
    } catch (error) {
      if (error instanceof RunFileError) throw error
      notes.push('冻结输入无法解析，场景归因的请求范围未知。')
    }
  }
  if (attributionStatus === 'unknown') notes.push('复核采集范围尚未确认，请核对冻结输入与实际证据。')
  return { scope: 'Run 目录内所有已保存普通文件', missing: [...new Set(missing)], trace_present: tracePresent, attribution_status: attributionStatus, ...(reviewCoverage ? { review_coverage: reviewCoverage } : {}), notes }
}

function localPath(location: RunLocation, path: string) {
  const local = path.startsWith(`${location.path}/`) ? path.slice(location.path.length + 1) : path
  if (!local || local.startsWith('/') || local.includes('\\') || local.split('/').some(part => part === '..' || part === '.' || !part)) {
    throw new RunFileError('path_rejected', '文件路径必须位于所选 Run 内')
  }
  if (local.endsWith('.llm-api-key')) throw new RunFileError('path_rejected', '凭据文件不作为 Run 证据导出')
  return local
}

async function readLocalFile(location: RunLocation, path: string, signal?: AbortSignal, maxBytes?: number, firstLine = false) {
  checkCancelled(signal)
  const local = localPath(location, path)
  if (location.stored) {
    const file = location.stored.files.get(local)
    if (!file) throw new RunFileError('not_found', 'Run 中没有此文件')
    const size = Number(file.bytes)
    if (maxBytes !== undefined && size > maxBytes) throw new RunFileError('file_too_large', '证据文件超过本次读取上限',
      { path: `${location.path}/${local}`, size, max_bytes: maxBytes })
    const data = await location.stored.api.readEvaluationArtifact(location.root, file, maxBytes, signal, firstLine)
    checkCancelled(signal)
    return { data, path: `${location.path}/${local}`, local }
  }
  const file = resolve(location.directory, local)
  if (!file.startsWith(`${location.directory}${sep}`)) throw new RunFileError('path_rejected', '文件路径必须位于所选 Run 内')
  const stat = await optionalStat(file)
  if (!stat) throw new RunFileError('not_found', 'Run 中没有此文件')
  await assertNoLinks(location.root, file)
  if (!stat.isFile()) throw new RunFileError('path_rejected', '只能读取 Run 内的普通文件')
  if (maxBytes !== undefined && stat.size > maxBytes) throw new RunFileError('file_too_large', '证据文件超过本次读取上限', { path: `${location.path}/${local}`, size: stat.size, max_bytes: maxBytes })
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let data: Buffer
  try {
    if (!(await handle.stat()).isFile()) throw new RunFileError('path_rejected', '只能读取 Run 内的普通文件')
    data = firstLine ? await firstEvaluationLine(handle, signal) : await handle.readFile({ signal })
  } finally { await handle.close() }
  checkCancelled(signal)
  return { data, path: `${location.path}/${local}`, local }
}

async function optionalRunFile(location: RunLocation, path: string, signal?: AbortSignal, firstLine = false) {
  try { return await readLocalFile(location, path, signal, undefined, firstLine) }
  catch (error) { if (!(error instanceof RunFileError) || error.code !== 'not_found') throw error }
}

/** 供确定性证据解析器使用；调用方必须在返回浏览器或模型前脱敏。 */
export async function readRunEvidenceFile(root: string, runId: string, path: string, signal?: AbortSignal, maxBytes = 32 * 1024 * 1024) {
  const location = await locateRun(root, runId, signal)
  const file = await readLocalFile(location, path, signal, maxBytes)
  return { ...file, source_sha256: sha256(file.data) }
}

export async function readRunReport(root: string, runId: string, signal?: AbortSignal) {
  const location = await locateRun(root, runId, signal)
  const file = await optionalRunFile(location, 'report.md', signal)
  if (!file) return { path: `${location.path}/report.md`, content: '', present: false }
  const content = decodeText(file.data)
  if (content === null) throw new RunFileError('file_not_text', '报告不是 UTF-8 文本')
  return { path: file.path, content: redactRunText(content), present: true }
}

export async function listRunFiles(root: string, runId: string, signal?: AbortSignal) {
  const location = await locateRun(root, runId, signal)
  const files = await filesInRun(location, signal)
  return { files: files.filter(file => !file.local.endsWith('.llm-api-key')).map(({ local, ...file }) => file),
    ...(await runStatus(location)), coverage: await coverage(location, files, signal) }
}

export async function openRunFiles(root: string, runId: string, signal?: AbortSignal) {
  const location = await locateRun(root, runId, signal)
  return fileReader(location, signal)
}

function fileReader(location: RunLocation, signal?: AbortSignal) {
  return {
    id: location.id, path: location.path, pending: Boolean(location.pending),
    sizes: () => runFileSizes(location, signal),
    firstLine: async (path: string) => (await optionalRunFile(location, path, signal, true))?.data,
    read: async (path: string): Promise<Buffer | undefined> => (await optionalRunFile(location, path, signal))?.data,
    preview: async (path: string) => previewFile(await readLocalFile(location, path, signal)),
  }
}

function archivedIndex(root: string, api: EvaluationStore, rows: Awaited<ReturnType<EvaluationStore['evaluationIndexArtifacts']>>) {
  const records = new Map<string, RunLocation>()
  for (const row of rows) {
    let record = records.get(row.run_key)
    if (!record) {
      record = { root, id: row.run_key, path: 'evolution/runs/' + row.run_key, directory: '', stored: { files: new Map(), api } }
      records.set(row.run_key, record)
    }
    if (row.path !== null) record.stored!.files.set(row.path, row)
  }
  return records
}

export async function listRunIndexFiles(root: string, signal?: AbortSignal) {
  checkCancelled(signal)
  root = resolve(root)
  const owner = await evaluationRunOwner()
  let records = new Map<string, RunLocation>()
  if (owner) {
    const api = await evaluationStore(owner.program)
    records = archivedIndex(root, api, await api.evaluationIndexArtifacts(root, owner.database))
  }
  const base = owner ? owner.staging(root) : join(root, 'evolution/runs')
  if (await optionalStat(base)) {
    await assertNoLinks(root, base)
    for (const entry of await readdir(base, { withFileTypes: true })) {
      checkCancelled(signal)
      if (!entry.isDirectory() || !entry.name.startsWith('run-') || records.has(entry.name)) continue
      const directory = join(base, entry.name)
      if (!(await optionalStat(join(directory, 'run.yaml')))?.isFile()) continue
      records.set(entry.name, { root, directory, id: entry.name, path: 'evolution/runs/' + entry.name, pending: Boolean(owner) })
    }
  }
  checkCancelled(signal)
  return [...records.keys()].sort().map(id => fileReader(records.get(id)!, signal))
}

export async function previewRunFile(root: string, runId: string, path: string, signal?: AbortSignal) {
  return (await openRunFiles(root, runId, signal)).preview(path)
}

function previewFile(file: { data: Buffer; path: string }) {
  const text = decodeText(file.data)
  if (text === null) throw new RunFileError('file_not_text', '二进制文件请下载查看')
  const redacted = Buffer.from(redactRunText(text))
  // 原文件或脱敏后的内容超过上限时，返回预览标记。
  return { path: file.path, content: redacted.subarray(0, PREVIEW_LIMIT).toString('utf8'),
    truncated: file.data.length > PREVIEW_LIMIT || redacted.length > PREVIEW_LIMIT }
}

function sha256(data: Uint8Array) { return createHash('sha256').update(data).digest('hex') }
async function archive(location: RunLocation, signal?: AbortSignal) {
  if (!(await runStatus(location)).sealed) throw new RunFileError('run_not_sealed', 'Run 封存后才能下载完整执行包')
  const files = await filesInRun(location, signal)
  const zipped: AsyncZippable = {}
  const manifestFiles: JsonMap[] = []
  const omitted: string[] = []
  for (const file of files) {
    checkCancelled(signal)
    if (file.local.endsWith('.llm-api-key')) { omitted.push(file.local); continue }
    const { data } = await readLocalFile(location, file.local, signal)
    const text = decodeText(data)
    const exported = text === null ? data : Buffer.from(redactRunText(text))
    zipped[`${location.id}/${file.local}`] = exported
    manifestFiles.push({ path: file.local, source_sha256: sha256(data), export_sha256: sha256(exported),
      source_size: data.length, export_size: exported.length, redacted: !data.equals(exported), kind: text === null ? 'binary' : 'text' })
  }
  zipped['export-manifest.json'] = Buffer.from(JSON.stringify({ schema_version: '1.0', run_id: location.id,
    source_path: location.path, exported_at: new Date().toISOString(), coverage: await coverage(location, files, signal), omitted,
    note: '文本在导出副本中脱敏，二进制按原字节导出；源 Run 未改写。', files: manifestFiles }, null, 2) + '\n')
  return new Promise<Uint8Array>((resolveArchive, reject) => {
    checkCancelled(signal)
    let cancel: () => void
    const aborted = () => { cancel?.(); reject(new RunFileError('aborted', '下载已取消')) }
    signal?.addEventListener('abort', aborted, { once: true })
    cancel = zip(zipped, { level: 6 }, (error, data) => {
      signal?.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolveArchive(data)
    })
    if (signal?.aborted) aborted()
  })
}

export function createRunDownloadHandler(root: string) {
  return async (request: Request): Promise<Response> => {
    try {
      const query = new URL(request.url).searchParams
      const location = await locateRun(root, query.get('run_id') ?? '', request.signal)
      const kind = query.get('kind')
      let data: Uint8Array, filename: string, contentType: string
      if (kind === 'archive') {
        data = await archive(location, request.signal); filename = `${location.id}.zip`; contentType = 'application/zip'
      } else if (kind === 'report' || kind === 'file') {
        const file = await readLocalFile(location, kind === 'report' ? 'report.md' : query.get('path') ?? '', request.signal)
        const text = decodeText(file.data)
        data = text === null ? file.data : Buffer.from(redactRunText(text))
        filename = kind === 'report' ? `${location.id}-report.md` : file.local.split('/').at(-1)!
        contentType = kind === 'report' ? 'text/markdown; charset=utf-8' : text === null ? 'application/octet-stream' : 'text/plain; charset=utf-8'
      } else throw new RunFileError('invalid_request', 'kind 必须为 archive、report 或 file')
      checkCancelled(request.signal)
      return new Response(data as BodyInit, { headers: { 'content-type': contentType,
        'content-disposition': `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/'/g, '%27')}`,
        'cache-control': 'no-store', 'content-length': String(data.byteLength), 'x-content-type-options': 'nosniff' } })
    } catch (error) {
      const known = error instanceof RunFileError
      const code = known ? error.code : 'download_failed'
      const status = code === 'not_found' ? 404 : code === 'conflict' || code === 'run_not_sealed' ? 409 : code === 'aborted' ? 499 : known ? 400 : 500
      return Response.json({ error: { code, message: known ? error.message : 'Run 下载失败' } }, { status, headers: { 'cache-control': 'no-store' } })
    }
  }
}
