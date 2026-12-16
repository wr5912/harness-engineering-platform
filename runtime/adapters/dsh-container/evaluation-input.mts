import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { parseStrictJson } from '../../../packages/host/hep-context/contracts/strict-json.ts'
import { fixedBusinessSource, workspaceLocalPath } from './evaluation-workspace.mts'

export { loadEvaluation } from '@harness-engineering-platform/hep-evaluation/evaluation-file'

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const sha = /^[a-f0-9]{64}$/
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const owner = () => process.geteuid?.() ?? process.getuid?.()
const text = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const sameOrder = (left: readonly unknown[], right: readonly unknown[]) => left.length === right.length && left.every((value, index) => value === right[index])

function childPath(fd: number, local: string) {
  if (!local || local === '.' || local === '..' || local.includes('/')) throw new Error('独立评测资产必须位于专用数据根内')
  return `/proc/self/fd/${fd}/${local}`
}

function privateOwner(fd: number, mask: number) {
  const info = fstatSync(fd)
  return info.uid === owner() && !(info.mode & mask)
}

function readLocalFile(fd: number, name: string, privateFile: boolean) {
  const file = openSync(childPath(fd, name), fileFlags)
  try {
    const info = fstatSync(file)
    if (!info.isFile() || privateFile && (info.nlink !== 1 || !privateOwner(file, 0o077))) {
      throw new Error('独立评测资产须为评测者拥有的私有普通文件')
    }
    return readFileSync(file)
  } finally { closeSync(file) }
}

function approvalFor(root: number, id: string) {
  const descriptor = parseStrictJson(text(readLocalFile(root, 'workspace.json', false)), 'workspace.json')
  const privateEvaluation = descriptor.privateEvaluation
  if (!privateEvaluation || typeof privateEvaluation !== 'object' || Array.isArray(privateEvaluation)) {
    throw new Error('独立评测只允许使用专用私有工作区及独立本地 Run 存储')
  }
  const { origin_workspace_id: origin, authorized_manifests: approvals } = privateEvaluation
  const workspace = /^workspace-[a-zA-Z0-9-]+$/
  if (typeof descriptor.id !== 'string' || !workspace.test(descriptor.id) || typeof origin !== 'string' || !workspace.test(origin)
    || origin === descriptor.id || !approvals || typeof approvals !== 'object' || Array.isArray(approvals)) {
    throw new Error('独立评测工作区缺少原批次身份或受信任的业务复核授权')
  }
  const approval = approvals[id]
  if (typeof approval !== 'string' || !sha.test(approval)) throw new Error('独立评测资产未获当前工作区对指定清单的授权')
  return { workspace: descriptor.id, origin, approval }
}

function readManifest(fd: number, assetId: string, source: string, approval: ReturnType<typeof approvalFor>) {
  const bytes = readLocalFile(fd, 'manifest.json', true)
  if (digest(bytes) !== assetId) throw new Error('独立评测资产清单摘要不符')
  const manifest = parseStrictJson(text(bytes), 'manifest.json')
  const keys = ['authorization_sha256', 'case_ids', 'evaluation_sha256', 'origin_workspace_id', 'schema_version', 'source_ids', 'workspace_id']
  if (!sameOrder(Object.keys(manifest).sort(), keys)) throw new Error('独立评测资产清单字段无效')
  const sources = manifest.source_ids
  if (manifest.schema_version !== 1 || manifest.workspace_id !== approval.workspace || manifest.origin_workspace_id !== approval.origin
    || manifest.authorization_sha256 !== approval.approval || !Array.isArray(sources) || !sources.includes(source) || !sources.every(fixedBusinessSource)) {
    throw new Error('独立评测资产未获当前工作区和固定来源的授权')
  }
  return manifest
}

function verifyPrivateRunsRoot(root: number, open: (path: string) => number) {
  let parent = root
  for (const part of ['evolution', 'runs']) {
    try { parent = open(childPath(parent, part)) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (!privateOwner(parent, 0o022)) throw new Error('独立评测的 Run 存储须由当前评测者控制')
  }
}

export function readIndependentEvaluation(repo: string, assetId: string, source: string, { sharedEvaluationStore = false } = {}) {
  if (typeof assetId !== 'string' || !sha.test(assetId) || !fixedBusinessSource(source)) throw new Error('独立评测须指定资产清单 SHA-256 和固定业务提交')
  if (sharedEvaluationStore) throw new Error('独立评测只允许使用专用私有工作区及独立本地 Run 存储')
  const directory = realpathSync(repo), asset = workspaceLocalPath(directory, 'independent-evaluation', assetId)
  const handles: number[] = []
  const openDirectory = (path: string) => {
    const fd = openSync(path, directoryFlags)
    handles.push(fd)
    return fd
  }
  try {
    const root = openDirectory(directory)
    if (!privateOwner(root, 0o077)) throw new Error('独立评测只允许使用专用私有工作区及独立本地 Run 存储')
    const approval = approvalFor(root, assetId)
    verifyPrivateRunsRoot(root, openDirectory)
    const fd = relative(directory, asset).split(sep).reduce((parent, name) => openDirectory(childPath(parent, name)), root)
    if (!privateOwner(fd, 0o077)) throw new Error('独立评测资产目录必须由当前评测者私有')
    const manifest = readManifest(fd, assetId, source, approval)
    const bytes = readLocalFile(fd, 'evaluation.md', true), evaluationSha256 = digest(bytes)
    if (manifest.evaluation_sha256 !== evaluationSha256) throw new Error('独立评测原文字节摘要不符')
    const evaluation = parseEvaluationDocument(text(bytes))
    if (!Array.isArray(manifest.case_ids) || !sameOrder(manifest.case_ids, evaluation.case_ids)) throw new Error('独立评测原文 Case 与批准的集合不同')
    return { path: join(asset, 'evaluation.md'), evaluation, receipt: { manifest_sha256: assetId,
      evaluation_sha256: evaluationSha256, authorization_sha256: approval.approval, origin_workspace_id: approval.origin } }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw new Error('无法从私有工作区打开独立评测资产', { cause: error })
    throw error
  } finally { for (const fd of handles.reverse()) closeSync(fd) }
}
