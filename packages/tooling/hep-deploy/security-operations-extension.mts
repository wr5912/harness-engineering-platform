import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { overlayName, profileSourcesName, validateManagementProjection } from './profile/management-projection.mts'

export const securityOperationsExtension = 'security-operations-compositions'
export const extensionReadyTimeout = 600_000
const cachePath = '.hep/state/mcp/build-cache'
const digestPattern = /^[a-f0-9]{64}$/
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

export type ExtensionArtifact = { scope: 'security-operations-extension'; path: string; baseSha256: string; candidateSha256: string }
type RecordInput = { path: string; before: string; next: string }
type LoadedExtension = { id: string; sourceDigest: string }
type RegisteredProvider = Partial<LoadedExtension> & {
  namespace?: string; ownerId?: string; scope?: string; version?: string; contractVersion?: number
}
type ExtensionView = {
  workspace_id?: string; providers?: unknown
  extension?: { id?: string } | null; implementation?: { businessExtension?: Partial<LoadedExtension> }
}
type NativeEntry = { patchId?: string; entryId?: string; enabled?: boolean; fiberPhase?: string; moduleName?: string }

function observedDigest(digest: unknown): digest is string { return typeof digest === 'string' && digestPattern.test(digest) }

function providerDigest(value: unknown, workspaceId: string) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('在线安全运营扩展提供方清单无效')
  const targets = (value as Array<RegisteredProvider | null>).filter(row => row?.ownerId === securityOperationsExtension
    || row?.namespace === 'security-operations' && row.id === securityOperationsExtension)
  if (!targets.length) return undefined
  const [provider] = targets
  if (!provider || targets.length !== 1 || provider.id !== securityOperationsExtension || provider.ownerId !== securityOperationsExtension
    || provider.namespace !== 'security-operations' || provider.scope !== workspaceId || provider.contractVersion !== 1
    || !observedDigest(provider.sourceDigest) || provider.version !== `sha256:${provider.sourceDigest}`) {
    throw new Error('在线安全运营扩展提供方登记不唯一或身份不符')
  }
  return provider.sourceDigest
}

function legacyDigest(view: ExtensionView) {
  const implementation = view.implementation?.businessExtension
  if (view.extension == null && implementation === undefined) return undefined
  if (view.extension?.id !== securityOperationsExtension || implementation?.id !== securityOperationsExtension
    || !observedDigest(implementation.sourceDigest)) throw new Error('在线安全运营扩展历史登记不完整')
  return implementation.sourceDigest
}

function verifyLoaderEntry(rows: unknown, dataRoot: string, digest: string, output?: string) {
  const entries = Array.isArray(rows) ? (rows as Array<NativeEntry | null>).filter(row => row?.patchId === securityOperationsExtension) : []
  const [entry] = entries
  if (entries.length !== 1 || !entry?.entryId || entry.enabled !== true || entry.fiberPhase !== 'active') {
    throw new Error('在线安全运营扩展原生装载缺失或不唯一')
  }
  const file = [cachePath, '.hep/state/build-cache'].map(root => join(dataRoot, root, digest, 'plugin.js'))
    .find(path => entry.moduleName === pathToFileURL(path).href)
  if (!file || output !== undefined && file !== join(output, 'plugin.js') || !lstatSync(file, { throwIfNoEntry: false })?.isFile()
    || realpathSync(file) !== file) throw new Error('在线安全运营扩展原生入口与登记摘要不符')
}

export function activeSecurityOperationsExtension(value: unknown, rows: unknown, workspaceId: string, dataRoot: string, output?: string): LoadedExtension {
  const view = value as ExtensionView | null
  if (view?.workspace_id !== workspaceId) throw new Error('在线安全运营扩展工作区身份不符')
  const provider = providerDigest(view.providers, workspaceId), legacy = legacyDigest(view)
  const sourceDigest = provider ?? legacy
  if (!sourceDigest || provider && legacy && provider !== legacy) throw new Error('在线安全运营扩展身份未核验')
  verifyLoaderEntry(rows, dataRoot, sourceDigest, output)
  return { id: securityOperationsExtension, sourceDigest }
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

export function planSecurityOperationsExtension(programRoot: string, dataRoot: string, environment: NodeJS.ProcessEnv, artifact: ExtensionArtifact) {
  if (!digestPattern.test(artifact.baseSha256) || !digestPattern.test(artifact.candidateSha256)) throw new Error('定向扩展更新需要有效的现用和候选制品 SHA-256')
  const declared = JSON.parse(regular(join(dataRoot, 'workspace.json'))!.toString()).extensions
  if (!Array.isArray(declared) || declared.filter(item => item?.id === securityOperationsExtension).length !== 1
      || !declared.some(item => item?.id === securityOperationsExtension && item.path === 'mcp')) throw new Error('当前工作区未登记目标安全运营扩展')
  const cache = join(dataRoot, cachePath), profile = join(managerHome(dataRoot, environment), 'profiles/harness-platform')
  directory(cache); directory(profile)
  const overlay = join(profile, overlayName), sources = join(profile, profileSourcesName)
  const overlayBytes = regular(overlay), sourceText = regular(sources).toString()
  const overlayText = overlayBytes.toString(), source = validateManagementProjection(overlayBytes, sourceText)
  const records = source.extensions.filter(item => item?.id === securityOperationsExtension)
  const previousOutput = records[0]?.output
  const previousDigest = typeof previousOutput === 'string' && previousOutput.startsWith(cachePath + '/') && previousOutput.slice(cachePath.length + 1)
  if (records.length !== 1 || !previousDigest || !digestPattern.test(previousDigest)) throw new Error('现用安全运营扩展装载路径无效')
  const previousDir = join(cache, previousDigest), previous = readArtifact(previousDir)
  checkDependencies(previousDir, programRoot)
  if (previous.sha256 !== artifact.baseSha256) throw new Error('现用安全运营扩展制品摘要与预期不符，未应用')
  const candidateDir = resolve(artifact.path), candidateDigest = basename(candidateDir)
  if (!digestPattern.test(candidateDigest)) throw new Error('候选扩展目录名必须是官方构建返回的源码摘要')
  const candidate = readArtifact(candidateDir)
  if (candidate.sha256 !== artifact.candidateSha256 || !candidate.manifest.equals(previous.manifest)) throw new Error('候选安全运营扩展制品摘要或包身份不符，未应用')
  const targetDir = join(cache, candidateDigest)
  const beforeModule = `      name: ${JSON.stringify(join(previousDir, 'plugin.js'))}`
  const lines = overlayText.split('\n'), matches = lines.flatMap((line, index) => line === beforeModule ? [index] : [])
  if (matches.length !== 1 || lines[matches[0] - 1] !== `    - id: ${JSON.stringify(securityOperationsExtension)}`) throw new Error('目标扩展在现用 Profile overlay 中未唯一定位')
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
  const identity = { id: securityOperationsExtension, previousDigest, candidateDigest, previousDir, targetDir, baseSha256: previous.sha256, candidateSha256: candidate.sha256 }
  return { identity, updates, previousDir, candidateDir, cache, programRoot, candidate }
}
export type ExtensionPlan = ReturnType<typeof planSecurityOperationsExtension>

function verifyStoredExtension(plan: ExtensionPlan, mode: 'before' | 'candidate') {
  const target = mode === 'before' ? plan.previousDir : plan.identity.targetDir, selected = readArtifact(target)
  const expected = mode === 'before' ? plan.identity.baseSha256 : plan.identity.candidateSha256
  if (selected.sha256 !== expected || !selected.manifest.equals(plan.candidate.manifest)) throw new Error('安全运营扩展制品在更新期间变化')
  checkDependencies(target, plan.programRoot)
}

export function verifyExtensionOnDisk(plan: ExtensionPlan, mode: 'before' | 'candidate') {
  verifyStoredExtension(plan, mode)
  if (plan.updates.some(item => regular(item.path).toString() !== (mode === 'before' ? item.before : item.next))) throw new Error('安全运营扩展的 Profile 装载记录在更新期间变化')
}

export function verifyExtensionRollback(plan: ExtensionPlan) {
  verifyStoredExtension(plan, 'before')
  if (plan.updates.some(item => ![item.before, item.next].includes(regular(item.path).toString()))) throw new Error('扩展装载记录已被并行替换，未覆盖')
}

export function stageSecurityOperationsExtension(plan: ExtensionPlan, stage: string) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: plan.candidate.code, encoding: 'utf8', timeout: 30_000 })
  if (result.error || result.status !== 0) throw new Error('候选安全运营扩展 JavaScript 静态校验失败')
  return plan.updates.map(({ path: target, next }, index) => {
    const source = join(stage, `extension-record-${index}`)
    writeFileSync(source, next, { mode: 0o600, flag: 'wx' })
    return { source, target }
  })
}

export function installSecurityOperationsExtension(plan: ExtensionPlan) {
  const { targetDir, candidateSha256 } = plan.identity
  directory(plan.cache)
  const candidate = readArtifact(plan.candidateDir)
  if (candidate.sha256 !== candidateSha256 || !candidate.manifest.equals(plan.candidate.manifest)) throw new Error('安全运营候选制品在准备期间变化')
  try { mkdirSync(targetDir, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = readArtifact(targetDir)
    if (existing.sha256 !== candidateSha256 || !existing.manifest.equals(candidate.manifest)) throw new Error('候选扩展缓存已有不同制品，未覆盖')
    checkDependencies(targetDir, plan.programRoot)
    return
  }
  directory(targetDir)
  writeFileSync(join(targetDir, 'plugin.js'), candidate.code, { mode: 0o600, flag: 'wx' })
  writeFileSync(join(targetDir, 'package.json'), candidate.manifest, { mode: 0o600, flag: 'wx' })
  symlinkSync(join(plan.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(targetDir, 'node_modules'), 'dir')
}
