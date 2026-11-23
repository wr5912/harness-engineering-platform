import { VERSION_ID } from '../version-id.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { assetText } from './asset-text.ts'
import { assertAssetPath, BOOTSTRAP_ENV } from '../tasks/files.ts'

const execute = promisify(execFile)
const EXPERIMENT = VERSION_ID
const EXCLUDED = new Set(['node_modules', '.git', '__pycache__', 'RuntimeHOME', 'history', 'sessions', 'cache', 'runs'])
const PREVIEW_BYTES = 128 * 1024
type JsonMap = Record<string, unknown>
type Entry = { path: string; object: string; size: number; mode: string }
export type FixedAssetView = {
  agent_id: string; experiment_id: string; ref: string; commit: string; candidate_digest: string
  candidate_digest_basis: 'git-object-path-mode'
  files: Entry[]
  selected?: { path: string; object: string; size: number; kind: 'text' | 'binary' | 'oversize'; content: string | null; truncated: boolean; sha256?: string; redacted?: boolean; content_sha256?: string }
  notes: string[]
}

class AssetReadError extends Error { constructor(readonly code: string, message: string) { super(message) } }
function fail(message: string): never { throw new AssetReadError('invalid_request', message) }
function cancelled(signal?: AbortSignal) { if (signal?.aborted) throw new AssetReadError('aborted', '资产比较已取消') }
function hash(data: string | Buffer) { return createHash('sha256').update(data).digest('hex') }
function excluded(path: string) {
  return path.split('/').some(name => EXCLUDED.has(name) || (name === '.env' && path !== BOOTSTRAP_ENV) || name.startsWith('.env.') || name.endsWith('.llm-api-key'))
}
function experimentId(value: unknown): string {
  if (typeof value !== 'string' || !EXPERIMENT.test(value)) fail('experiment_id 格式无效')
  return value
}
async function git(root: string, args: string[], signal?: AbortSignal) {
  cancelled(signal)
  try { return (await execute('git', args, { cwd: root, signal, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 20_000 })).stdout }
  catch (error) {
    cancelled(signal)
    if (error instanceof AssetReadError) throw error
    throw new AssetReadError('baseline_unavailable', '无法读取固定 Git 来源，请核对提交和父研究版本')
  }
}
async function fixedFiles(root: string, commit: string, prefix: string, signal?: AbortSignal) {
  const listing = await git(root, ['ls-tree', '-r', '-z', '--long', commit, '--', prefix], signal)
  const files: Entry[] = []
  for (const record of listing.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(\d+) (\w+) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/.exec(record)
    if (!match || !match[5].startsWith(prefix)) throw new AssetReadError('baseline_unavailable', 'Git 资产目录格式无法解析')
    const path = match[5].slice(prefix.length)
    if (excluded(path)) continue
    if (match[1] === '120000' || match[2] !== 'blob') throw new AssetReadError('path_rejected', '固定来源含符号链接或子模块，不能作为普通资产比较')
    if (path === BOOTSTRAP_ENV) assertAssetPath(path, await git(root, ['cat-file', 'blob', match[3]], signal))
    files.push({ path, object: match[3], size: Number(match[4]), mode: match[1] })
  }
  if (!files.length) throw new AssetReadError('baseline_unavailable', '固定提交中没有指定父研究版本的 Candidate 资产')
  return files
}
function digest(files: Entry[]) {
  const entries = files.map(({ path, object, mode }) => [path, object, mode])
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return hash(JSON.stringify(entries))
}
function decode(buffer: Buffer): string | null {
  if (buffer.includes(0)) return null
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { return null }
}
function textPreview(path: string, text: string) {
  const view = assetText(path, text), clean = view.content, data = Buffer.from(clean, 'utf8')
  if (data.length <= PREVIEW_BYTES) return { ...view, truncated: false }
  // 流式解码保留末尾未完成字节，截断预览不会引入半个 UTF-8 字符。
  const content = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, PREVIEW_BYTES), { stream: true })
  return { ...view, content, content_sha256: hash(content), truncated: true, editable: false }
}

/** 读取固定提交中的 Candidate，不 checkout、不生成可编辑源码副本。 */
export async function readFixedAsset(rootPath: string, payload: JsonMap, signal?: AbortSignal): Promise<ConnectionRpcResult<FixedAssetView>> {
  try {
    cancelled(signal)
    const root = resolve(rootPath), id = experimentId(payload.experiment_id)
    const agentId = EXPERIMENT.exec(id)![1]
    if (payload.agent_id !== agentId) fail('固定来源的 Experiment 不属于请求的 Agent')
    if (typeof payload.ref !== 'string' || !/^git:[a-f0-9]{40}$/i.test(payload.ref)) fail('ref 必须是 git:<40 位固定提交>')
    if (payload.path !== undefined && (typeof payload.path !== 'string' || payload.path.includes('\\') || payload.path.split('/').some(part => !part || part === '.' || part === '..') || excluded(payload.path))) fail('path 必须是 Candidate 内未被排除的相对文件路径')
    const commit = payload.ref.slice(4).toLowerCase()
    if ((await git(root, ['cat-file', '-t', commit], signal)).toString('utf8').trim() !== 'commit') fail('ref 对象必须是 Git 提交')
    const base = `evolution/experiments/${id}`
    const rawChange = await git(root, ['show', `${commit}:${base}/change.yaml`], signal)
    const fixedChange = loadYaml(rawChange.toString('utf8')) as JsonMap
    if (!fixedChange || fixedChange.agent_id !== agentId || fixedChange.experiment_id !== undefined && fixedChange.experiment_id !== id) fail('固定提交的 Agent 或 Experiment 身份不一致')
    const files = await fixedFiles(root, commit, `${base}/candidate/`, signal)
    if (files.length > 10_000) throw new AssetReadError('limit_exceeded', '固定 Candidate 超出 10000 文件读取范围')
    const value: FixedAssetView = {
      agent_id: agentId, experiment_id: id, ref: `git:${commit}`, commit, candidate_digest: digest(files), files,
      candidate_digest_basis: 'git-object-path-mode',
      notes: ['candidate_digest 汇总固定 Git 文件路径、blob 对象与执行模式；不是运行内容摘要，不能与 detail 或 tasks/capabilities 的 candidate_sha256 比较来判断漂移。装配 expected_candidate_sha256 使用目标 detail/capabilities 返回值；单文件 expected_source_sha256 使用 selected.sha256。', '只读固定提交中的 Candidate；不读取环境凭据、Session、Run、缓存或依赖目录。', '文本预览脱敏且最多 128 KiB；超过 1 MiB 的文件仅返回 Git 对象摘要与大小。预览不构成另一份可编辑来源。'],
    }
    if (payload.path !== undefined) {
      const entry = files.find(item => item.path === payload.path)
      if (!entry) throw new AssetReadError('not_found', '固定 Candidate 中不存在指定文件')
      const selected = { path: entry.path, object: entry.object, size: entry.size }
      if (entry.size > 1024 * 1024) value.selected = { ...selected, kind: 'oversize', content: null, truncated: true }
      else {
        const data = await git(root, ['cat-file', 'blob', entry.object], signal), text = decode(data)
        value.selected = text === null
          ? { ...selected, kind: 'binary', content: null, truncated: false, sha256: hash(data) }
          : { ...selected, kind: 'text', ...textPreview(entry.path, text), sha256: hash(data) }
      }
    }
    cancelled(signal)
    return { ok: true, value }
  } catch (error) {
    if (error instanceof AssetReadError) return { ok: false, error: { code: error.code, message: error.message, details: {} } }
    return { ok: false, error: { code: 'asset_read_failed', message: '固定来源读取失败，请核对来源元数据', details: {} } }
  }
}
