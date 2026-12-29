import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { extensionArtifact, workspaceExtensionPaths, type WorkspaceExtension } from './extensions/entries.mts'
import { preparedHostPluginPins, profileSourcesName } from './profile/management-projection.mts'
import { legacyManagementHostBundle, legacyManagementHostPatch, managementHostBundle } from './profile/management-host-bundle.mts'
import { renderPreparedProfileProjection } from './profile/prepare.mts'
import { linkProgramAsset } from './profile/program-links.mts'
import { nativePlugins } from '../../host/hep-context/contracts/plugin-catalog.ts'
import { createWorkspaceOperation } from '../../host/hep-context/contracts/paths.ts'
import { linkNativeManagementPackagePeers } from './profile/native-package-links.mts'
import { collectEntries, verifyEntries, type FileEntry } from './manifest.mts'
import { copyTree, isSubpath } from './fsutil.mts'
import { bundlePaths } from './bundle-layout.mts'
import { verifyUpdateScratch } from './update-recovery.mts'

type ProfileInput = { path: string; version: string | null; userPatch: { path: string; text: string } }
type BuilderRoots = { programRoot: string; dataRoot: string; businessRoot?: string }
type ExtensionBuild = (entry: string, roots: BuilderRoots) => string
type ProfileStage = {
  programRoot: string; dataRoot: string; businessRoot: string; declared: WorkspaceExtension[]
  stage: string; profile: ProfileInput; programEntries: Array<{ source: string; target: string }>; build: ExtensionBuild
}
type Candidate = { id: string; output: string; source: string; target: string; files: FileEntry[] }
const sourceFile = (path: string) => !['.git', '.local', '.hep', '.tmp', 'node_modules', '__pycache__'].includes(path.split('/').at(-1)!)

function profileEntry(stage: string, target: string, text: string) {
  const source = join(stage, 'profile', target.split('/').at(-1)!)
  writeFileSync(source, text, { mode: 0o600, flag: 'wx' })
  return { source, target }
}

function readCandidate(dataRoot: string, stagedDataRoot: string, id: string, output: string): Candidate {
  const artifact = extensionArtifact(stagedDataRoot, resolve(output), { requireCacheChild: true })
  if (!artifact.available || !lstatSync(join(artifact.path, 'plugin.js'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`扩展 ${id} 没有生成本批数据根内的常规制品`)
  }
  const files = collectEntries(artifact.path, ['node_modules'])
  for (const file of files) {
    if (file.type === 'symlink' && (!file.target || isAbsolute(file.target) || !isSubpath(artifact.path, resolve(dirname(join(artifact.path, file.path)), file.target)))) {
      throw new Error(`扩展 ${id} 制品含有越界链接：${file.path}`)
    }
  }
  const path = relative(stagedDataRoot, artifact.path)
  return { id, output: path, source: artifact.path, target: join(dataRoot, path), files }
}

function stageBuilderProgram({ programRoot, dataRoot, businessRoot, programEntries }: ProfileStage, program: string) {
  const generated = new Set(['packages/tooling/hep-deploy/platform-support/plugin/lib', 'packages/tooling/hep-deploy/platform-support/plugin/business/packages', 'apps/web/dsh-adapter/lib',
    ...nativePlugins(programRoot).flatMap(plugin => plugin.artifacts.map(artifact => dirname(artifact.output)))])
  const programInput = (source: string) => sourceFile(source) && source !== dataRoot && source !== businessRoot
    && !generated.has(relative(programRoot, source))
  mkdirSync(program, { recursive: true })
  for (const name of readdirSync(programRoot)) {
    const source = join(programRoot, name)
    if (programInput(source)) copyTree(source, join(program, name), programInput)
  }
  for (const folder of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) {
    const dependencies = join(programRoot, folder, 'node_modules')
    if (existsSync(dependencies)) symlinkSync(dependencies, join(program, folder, 'node_modules'), 'dir')
  }
  for (const entry of programEntries) {
    if (isSubpath(programRoot, entry.target) && !isSubpath(dataRoot, entry.target)) {
      copyTree(entry.source, join(program, relative(programRoot, entry.target)))
    }
  }
  if (existsSync(join(program, 'package.json'))) linkNativeManagementPackagePeers(program)
}

function stageBuilderRoots(options: ProfileStage): BuilderRoots {
  const { dataRoot, businessRoot, stage, declared } = options
  const workspace = join(stage, 'extension-workspace')
  const program = join(workspace, bundlePaths.program), data = join(workspace, bundlePaths.data)
  const business = join(workspace, bundlePaths.business)
  stageBuilderProgram(options, program)
  copyTree(join(dataRoot, 'workspace.json'), join(data, 'workspace.json'))
  for (const directory of new Set(declared.map(extension => extension.path!))) {
    const source = join(dataRoot, directory), target = join(data, directory)
    if (existsSync(source)) copyTree(source, target, sourceFile)
    else mkdirSync(target, { recursive: true })
  }
  const hasBusiness = businessRoot !== dataRoot && existsSync(businessRoot)
  if (hasBusiness) copyTree(businessRoot, business, sourceFile)
  return { programRoot: program, dataRoot: data, ...(hasBusiness && { businessRoot: business }) }
}

function stageProfileProgram({ programRoot, programEntries, stage }: ProfileStage) {
  const inputs = ['packages/tooling/hep-deploy/platform-support/profile', managementHostBundle.directory, legacyManagementHostPatch,
    `${legacyManagementHostBundle.directory}/package.json`, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml', 'packages/runtime/hep-business-runtime/adapter/source.lock.json']
  const replacements = programEntries.map(({ source, target }) => ({ source, path: relative(programRoot, target) }))
    .filter(({ path }) => inputs.some(input => path === input || path.startsWith(input + '/')))
  if (!replacements.length) return programRoot
  const program = join(stage, 'extension-workspace', bundlePaths.program)
  for (const input of inputs) {
    const source = join(programRoot, input)
    if (lstatSync(source, { throwIfNoEntry: false })) copyTree(source, join(program, input), sourceFile)
  }
  for (const { source, path } of replacements) copyTree(source, join(program, path))
  return program
}

export function stageUpdateProfile(options: ProfileStage, environment = process.env) {
  const { programRoot, dataRoot, declared, stage, profile, build } = options
  const entries = workspaceExtensionPaths(programRoot, dataRoot, declared)
  const staged = entries.length ? stageBuilderRoots(options) : undefined
  const extensions = staged ? entries.map(({ id, entry }) => {
    const buildEntry = isSubpath(dataRoot, entry) ? join(staged.dataRoot, relative(dataRoot, entry))
      : join(staged.programRoot, relative(programRoot, entry))
    return readCandidate(dataRoot, staged.dataRoot, id, build(buildEntry, staged))
  }) : []
  if (new Set(extensions.map(extension => extension.target)).size !== extensions.length) throw new Error('多个扩展生成了同一制品目录')
  const outputs = extensions.map(({ id, output }) => ({ id, output }))
  const effective = extensions.map(({ id, target }) => ({ id, output: target }))
  const sources = staged?.programRoot ?? stageProfileProgram(options)
  const rendered = renderPreparedProfileProjection(sources, dataRoot, profile.version, outputs, effective, programRoot,
    preparedHostPluginPins(dirname(profile.path)), environment)
  mkdirSync(join(stage, 'profile'), { mode: 0o700 })
  return {
    extensions,
    entries: [profileEntry(stage, profile.path, rendered.overlay),
      profileEntry(stage, join(dirname(profile.path), profileSourcesName), rendered.sources),
      profileEntry(stage, profile.userPatch.path, profile.userPatch.text)],
  }
}

function ensureCacheParents(dataRoot: string, target: string, create: boolean) {
  const path = relative(dataRoot, dirname(target))
  let current = dataRoot
  for (const part of path.split('/')) {
    current = join(current, part)
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (!info) {
      if (create) mkdirSync(current, { mode: 0o700 })
    } else if (!info.isDirectory() || realpathSync(current) !== current) {
      throw new Error(`扩展缓存父目录不是数据根内的真实目录：${current}`)
    }
  }
}

function verifyPublished(programRoot: string, candidate: Candidate) {
  const directory = lstatSync(candidate.target, { throwIfNoEntry: false })
  const dependency = join(candidate.target, 'node_modules')
  if (!directory?.isDirectory() || !lstatSync(dependency, { throwIfNoEntry: false })?.isSymbolicLink()
    || realpathSync(dependency) !== realpathSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
    || verifyEntries(candidate.target, candidate.files, ['node_modules']).length) {
    throw new Error(`扩展 ${candidate.id} 的现有目标制品或依赖与本批不符，未覆盖`)
  }
}

export function verifyUpdateExtensionCandidates(programRoot: string, dataRoot: string, candidates: Candidate[], published = false) {
  for (const candidate of candidates) {
    ensureCacheParents(dataRoot, candidate.target, false)
    if (verifyEntries(candidate.source, candidate.files, ['node_modules']).length) {
      throw new Error(`扩展 ${candidate.id} 的暂存制品在更新期间变化`)
    }
    if (published || lstatSync(candidate.target, { throwIfNoEntry: false })) verifyPublished(programRoot, candidate)
    else verifyUpdateScratch(dataRoot, candidate.target)
  }
}

function publishCandidate(programRoot: string, dataRoot: string, candidate: Candidate) {
  if (lstatSync(candidate.target, { throwIfNoEntry: false })) return
  const pending = createWorkspaceOperation(dataRoot, 'extension-cache', dirname(candidate.target))
  try {
    copyTree(candidate.source, pending, sourceFile)
    linkProgramAsset(programRoot, join(pending, 'node_modules'), 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
    try { renameSync(pending, candidate.target) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  } finally { rmSync(pending, { recursive: true, force: true }) }
}

export function publishUpdateExtensions(programRoot: string, dataRoot: string, candidates: Candidate[]) {
  for (const candidate of candidates) {
    ensureCacheParents(dataRoot, candidate.target, true)
    publishCandidate(programRoot, dataRoot, candidate)
    verifyPublished(programRoot, candidate)
  }
}
