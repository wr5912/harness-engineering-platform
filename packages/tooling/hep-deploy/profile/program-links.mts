import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { nativeManagementPackages } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { linkNativeManagementPackagePeers } from './native-package-links.mts'
import { managementHostLink } from './management-host-bundle.mts'

const unknownSource = (target: string) => new Error(`生成链接来源不明，保留原路径：${target}`)

function errorCode(error: unknown) { return (error as NodeJS.ErrnoException).code }

function isFile(path: string) {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true } catch (error) {
    if (errorCode(error) === 'ENOTDIR') return false
    throw error
  }
}

export function canonicalIfMissing(path: string, hops = 0): string {
  if (hops >= 40) throw new Error('符号链接形成循环')
  try { return realpathSync(path) } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  const parent = dirname(path)
  if (parent === path) return path
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return canonicalIfMissing(resolve(parent, readlinkSync(path)), hops + 1)
  }
  return join(canonicalIfMissing(parent, hops), basename(path))
}

function oldProgramRoot(target: string, directory: string) {
  let previous: string
  try { previous = canonicalIfMissing(target) } catch (error) {
    if (errorCode(error) === 'ELOOP' || errorCode(error) === 'ENOTDIR') throw unknownSource(target)
    throw error
  }
  const suffix = `/${directory}`
  return { previous, oldRoot: previous.endsWith(suffix) ? previous.slice(0, -suffix.length) || '/' : undefined }
}

export function linkProgramAsset(program: string, target: string, directory: string) {
  if (isAbsolute(directory) || directory.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`程序链接目录无效：${directory}`)
  }
  const source = join(program, directory)
  const original = lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (original?.isSymbolicLink()) {
    const { previous, oldRoot } = oldProgramRoot(target, directory)
    if (previous === canonicalIfMissing(source)) return
    const movedManagementHost = directory === 'apps/cli/management-host'
      && previous === join(program, 'packages/bundle/hep-management-host')
      && !lstatSync(previous, { throwIfNoEntry: false })
      && isFile(join(source, 'package.json'))
    if (!movedManagementHost && (!oldRoot
      || statSync(oldRoot, { throwIfNoEntry: false }) && !isFile(join(oldRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform')))) {
      throw unknownSource(target)
    }
    const current = lstatSync(target, { bigint: true, throwIfNoEntry: false })
    if (!current?.isSymbolicLink() || current.ino !== original.ino || current.dev !== original.dev) throw unknownSource(target)
    unlinkSync(target)
  } else if (original) throw new Error(`生成链接位置已被文件或目录占用，保留原路径：${target}`)
  symlinkSync(source, target, 'dir')
}

export function managementArtifacts(program: string) {
  return nativeManagementPackages(program).map(({ id, package: name, directory, output, nodeOutput, artifacts }) => ({
    id, package: name, directory, artifacts: [...new Set([output, nodeOutput, ...artifacts.map(entry => entry.output)])],
  }))
}

function requiredLinks(program: string, entries: ReturnType<typeof managementArtifacts>, requireArtifacts: boolean) {
  return entries.filter(entry => {
    const missing = entry.artifacts.find(artifact => !isFile(join(program, artifact)))
    if (missing && requireArtifacts) throw new Error(`缺少独立管理插件制品：${missing}；请先构建程序或使用完整安装包。`)
    return !missing
  })
}

function preserveProfileLinks(modules: string, previousModules: string, links: readonly { package: string }[]) {
  for (const { package: name } of links) {
    const previous = join(previousModules, name), entry = lstatSync(previous, { throwIfNoEntry: false })
    if (!entry) continue
    if (!entry.isSymbolicLink()) throw new Error(`原平台插件路径已被文件或目录占用；平台 Profile 未更新：${name}`)
    const target = join(modules, name)
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(readlinkSync(previous), target, 'dir')
  }
}

export function linkProfile(program: string, profile: string, { requireArtifacts = true, includeAggregate = true, previousModules, manifestSource }: {
  requireArtifacts?: boolean; includeAggregate?: boolean; previousModules?: string; manifestSource?: string
} = {}) {
  const entries = managementArtifacts(program), modules = join(profile, 'node_modules')
  const manifest = join(profile, 'package.json')
  const bundle = managementHostLink(program, manifestSource ?? (isFile(manifest) ? readFileSync(manifest, 'utf8') : undefined), includeAggregate)
  const bundleLinks = bundle ? [bundle] : []
  if (previousModules) preserveProfileLinks(modules, previousModules, [...bundleLinks, ...entries])
  const available = requiredLinks(program, entries, requireArtifacts)
  if (available.length) linkNativeManagementPackagePeers(program)
  const links = [...bundleLinks, ...available]
  for (const { package: name, directory } of links) {
    const target = join(modules, name)
    mkdirSync(dirname(target), { recursive: true })
    linkProgramAsset(program, target, directory)
  }
}

function main(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    'program-root': { type: 'string' }, 'allow-missing': { type: 'boolean' }, 'without-aggregate': { type: 'boolean' },
    'preserve-from': { type: 'string' },
  } })
  const [action, target, directory] = positionals
  if (!values['program-root']) throw new Error('须提供程序根目录 --program-root。')
  const program = realpathSync(values['program-root'])
  if (action === 'inventory' && positionals.length === 1) return managementArtifacts(program)
  if (action === 'asset' && positionals.length === 3) linkProgramAsset(program, resolve(target), directory)
  else if (action === 'profile' && positionals.length === 2) linkProfile(program, resolve(target), {
    requireArtifacts: !values['allow-missing'], includeAggregate: !values['without-aggregate'], previousModules: values['preserve-from'],
  })
  else throw new Error('用法：program-links.mts --program-root PATH [inventory | asset TARGET DIRECTORY | profile PROFILE]')
  return { ok: true }
}

if (import.meta.main) {
  try { process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n') }
  catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  }
}
