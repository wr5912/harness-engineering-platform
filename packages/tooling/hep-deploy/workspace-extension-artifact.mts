import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { createWorkspaceOperation } from '../../host/hep-context/contracts/paths.ts'
import { overlayName, profileSourcesName, validateManagementProjection } from './profile/management-projection.mts'

export const extensionReadyTimeout = 600_000
const cachePath = '.hep/state/mcp/build-cache'
const digestPattern = /^[a-f0-9]{64}$/
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

export type ExtensionArtifact = { scope: 'extension'; extensionId: string; path: string; baseSha256: string; candidateSha256: string }
type RecordInput = { path: string; before: string; next: string }
type DeclaredExtension = { id: string; path: string; updateOptionAlias?: string }
type NativeEntry = { patchId?: string; entryId?: string; enabled?: boolean; fiberPhase?: string; moduleName?: string }

export function activeWorkspaceExtension(value: unknown, rows: unknown, workspaceId: string, dataRoot: string, id: string, output?: string) {
  if ((value as { workspace_id?: string } | null)?.workspace_id !== workspaceId) throw new Error('在线工作区扩展身份不符')
  const entries = Array.isArray(rows) ? (rows as Array<NativeEntry | null>).filter(row => row?.patchId === id) : []
  const [entry] = entries
  if (entries.length !== 1 || !entry?.entryId || entry.enabled !== true || entry.fiberPhase !== 'active') {
    throw new Error(`在线工作区扩展未唯一装载：${id}`)
  }
  const sourceDigest = typeof entry.moduleName === 'string' ? /\/([a-f0-9]{64})\/plugin\.js$/.exec(entry.moduleName)?.[1] : undefined
  const file = sourceDigest && [cachePath, '.hep/state/build-cache'].map(root => join(dataRoot, root, sourceDigest, 'plugin.js'))
    .find(path => entry.moduleName === pathToFileURL(path).href)
  if (!sourceDigest || !file || output !== undefined && file !== join(output, 'plugin.js')
    || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) {
    throw new Error(`在线工作区扩展入口与装载记录不符：${id}`)
  }
  return { id, sourceDigest }
}

function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error(`扩展目录必须是现有的真实目录：${path}`)
}
function regular(path: string) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error(`扩展制品或装载记录不是常规文件：${path}`)
  return readFileSync(path)
}
function readArtifact(path: string) {
  directory(path)
  const code = regular(join(path, 'plugin.js')), manifest = regular(join(path, 'package.json'))
  return { code, manifest, sha256: digest(code) }
}
function checkDependencies(path: string, programRoot: string) {
  const link = join(path, 'node_modules'), expected = realpathSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== expected || !lstatSync(expected).isDirectory()) throw new Error(`扩展依赖未指向现有平台依赖：${link}`)
}

function declarations(dataRoot: string): DeclaredExtension[] {
  const extensions = JSON.parse(regular(join(dataRoot, 'workspace.json')).toString()).extensions
  if (!Array.isArray(extensions)) throw new Error('当前工作区未登记扩展')
  return extensions
}

export function workspaceExtensionForAlias(dataRoot: string, alias: string) {
  const matches = declarations(dataRoot).filter(item => item?.path === 'mcp' && item.updateOptionAlias === alias)
  if (matches.length !== 1) throw new Error(`当前工作区没有唯一登记的扩展更新别名：${alias}`)
  return matches[0].id
}

export function planWorkspaceExtension(programRoot: string, dataRoot: string, environment: NodeJS.ProcessEnv, artifact: ExtensionArtifact) {
  if (!digestPattern.test(artifact.baseSha256) || !digestPattern.test(artifact.candidateSha256)) throw new Error('定向扩展更新需要有效的现用和候选制品 SHA-256')
  const registered = declarations(dataRoot).filter(item => item?.id === artifact.extensionId)
  if (registered.length !== 1 || registered[0].path !== 'mcp') throw new Error('当前工作区未登记目标 MCP 扩展')
  const cache = join(dataRoot, cachePath), profile = join(managerHome(dataRoot, environment), 'profiles/harness-platform')
  directory(cache); directory(profile)
  const overlay = join(profile, overlayName), sources = join(profile, profileSourcesName)
  const overlayBytes = regular(overlay), sourceText = regular(sources).toString()
  const overlayText = overlayBytes.toString(), source = validateManagementProjection(overlayBytes, sourceText)
  const records = source.extensions.filter(item => item?.id === artifact.extensionId)
  const previousOutput = records[0]?.output
  const previousDigest = typeof previousOutput === 'string' && previousOutput.startsWith(cachePath + '/') && previousOutput.slice(cachePath.length + 1)
  if (records.length !== 1 || !previousDigest || !digestPattern.test(previousDigest)) throw new Error('现用工作区扩展装载路径无效')
  const previousDir = join(cache, previousDigest), previous = readArtifact(previousDir)
  checkDependencies(previousDir, programRoot)
  if (previous.sha256 !== artifact.baseSha256) throw new Error('现用工作区扩展制品摘要与预期不符，未应用')
  const candidateDir = resolve(artifact.path), candidateDigest = basename(candidateDir)
  if (!digestPattern.test(candidateDigest)) throw new Error('候选扩展目录名必须是官方构建返回的源码摘要')
  const candidate = readArtifact(candidateDir)
  if (candidate.sha256 !== artifact.candidateSha256 || !candidate.manifest.equals(previous.manifest)) throw new Error('候选扩展制品摘要或包身份不符，未应用')
  const targetDir = join(cache, candidateDigest)
  const beforeModule = `      name: ${JSON.stringify(join(previousDir, 'plugin.js'))}`
  const lines = overlayText.split('\n'), matches = lines.flatMap((line, index) => line === beforeModule ? [index] : [])
  if (matches.length !== 1 || lines[matches[0] - 1] !== `    - id: ${JSON.stringify(artifact.extensionId)}`) throw new Error('目标扩展在现用 Profile overlay 中未唯一定位')
  lines[matches[0]] = `      name: ${JSON.stringify(join(targetDir, 'plugin.js'))}`
  const nextOverlay = lines.join('\n')
  if (candidateDigest === previousDigest && candidate.sha256 !== previous.sha256) throw new Error('相同源码摘要的候选与旧制品字节不符，不覆盖旧制品')
  if (candidateDigest !== previousDigest && candidate.sha256 === previous.sha256) throw new Error('扩展候选路径变化但制品字节未变')
  records[0].output = `${cachePath}/${candidateDigest}`
  source.overlaySha256 = digest(nextOverlay)
  const updates: RecordInput[] = [
    { path: overlay, before: overlayText, next: nextOverlay },
    { path: sources, before: sourceText, next: candidateDigest === previousDigest ? sourceText : JSON.stringify(source, null, 2) + '\n' },
  ]
  const identity = { id: artifact.extensionId, previousDigest, candidateDigest, previousDir, targetDir, baseSha256: previous.sha256, candidateSha256: candidate.sha256 }
  return { identity, updates, previousDir, candidateDir, cache, dataRoot, programRoot, candidate }
}
export type ExtensionPlan = ReturnType<typeof planWorkspaceExtension>

function verifyStoredExtension(plan: ExtensionPlan, mode: 'before' | 'candidate') {
  const target = mode === 'before' ? plan.previousDir : plan.identity.targetDir, selected = readArtifact(target)
  const expected = mode === 'before' ? plan.identity.baseSha256 : plan.identity.candidateSha256
  if (selected.sha256 !== expected || !selected.manifest.equals(plan.candidate.manifest)) throw new Error('工作区扩展制品在更新期间变化')
  checkDependencies(target, plan.programRoot)
}

export function verifyExtensionOnDisk(plan: ExtensionPlan, mode: 'before' | 'candidate') {
  verifyStoredExtension(plan, mode)
  if (plan.updates.some(item => regular(item.path).toString() !== (mode === 'before' ? item.before : item.next))) throw new Error('工作区扩展的 Profile 装载记录在更新期间变化')
}

export function verifyExtensionRollback(plan: ExtensionPlan) {
  verifyStoredExtension(plan, 'before')
  if (plan.updates.some(item => ![item.before, item.next].includes(regular(item.path).toString()))) throw new Error('扩展装载记录已被并行替换，未覆盖')
}

export function stageWorkspaceExtension(plan: ExtensionPlan, stage: string) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: plan.candidate.code, encoding: 'utf8', timeout: 30_000 })
  if (result.error || result.status !== 0) throw new Error('候选扩展 JavaScript 静态校验失败')
  return plan.updates.map(({ path: target, next }, index) => {
    const source = join(stage, `extension-record-${index}`)
    writeFileSync(source, next, { mode: 0o600, flag: 'wx' })
    return { source, target }
  })
}

export function installWorkspaceExtension(plan: ExtensionPlan) {
  const { targetDir, candidateSha256 } = plan.identity
  directory(plan.cache)
  const candidate = readArtifact(plan.candidateDir)
  if (candidate.sha256 !== candidateSha256 || !candidate.manifest.equals(plan.candidate.manifest)) throw new Error('候选扩展制品在准备期间变化')
  const verifyExisting = () => {
    const existing = readArtifact(targetDir)
    if (existing.sha256 !== candidateSha256 || !existing.manifest.equals(candidate.manifest)) throw new Error('候选扩展缓存已有不同制品，未覆盖')
    checkDependencies(targetDir, plan.programRoot)
  }
  if (lstatSync(targetDir, { throwIfNoEntry: false })) return verifyExisting()
  const staging = createWorkspaceOperation(plan.dataRoot, 'write', plan.cache)
  try {
    writeFileSync(join(staging, 'plugin.js'), candidate.code, { mode: 0o600, flag: 'wx' })
    writeFileSync(join(staging, 'package.json'), candidate.manifest, { mode: 0o600, flag: 'wx' })
    symlinkSync(join(plan.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(staging, 'node_modules'), 'dir')
    checkDependencies(staging, plan.programRoot)
    try { renameSync(staging, targetDir) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      verifyExisting()
    }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
