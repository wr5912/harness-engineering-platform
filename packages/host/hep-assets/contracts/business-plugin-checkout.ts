import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { load } from 'js-yaml'
import semver from 'semver'
import { parseStrictJson } from '../../hep-context/contracts/strict-json.ts'

const packageManifest = /^packages\/[a-z0-9-]+\/[a-z0-9-]+\/package\.json$/u
const packageName = /^@hep-business\/[a-z0-9]+(?:-[a-z0-9]+)*$/u

function checkoutFile(root: string, relative: string) {
  const path = join(root, relative)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info?.isFile() || realpathSync(path) !== path || info.size > 10 * 1024 * 1024) {
    throw new Error(`业务插件仓缺少可核对的实体文件 ${relative}`)
  }
  return readFileSync(path, 'utf8')
}

function entryPoints(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  return Object.values(value).flatMap(entryPoints)
}

function verifyPackageEntries(manifest: Record<string, unknown>, file: string, tracked: Set<string>, read: (file: string) => string) {
  const dsh = manifest.dsh as { bundle?: { patch?: unknown } } | undefined
  const entries = [...entryPoints(manifest.exports ?? manifest.main), ...entryPoints(dsh?.bundle?.patch)]
  if (!entries.length) throw new Error(`业务插件包缺少公开入口或 Bundle ${file}`)
  for (const entry of entries) {
    const directory = dirname(file)
    const target = posix.normalize(posix.join(directory, entry))
    if (posix.isAbsolute(entry) || /[:\\]/u.test(entry) || !target.startsWith(directory + '/') || !tracked.has(target)) {
      throw new Error(`业务插件入口须为包内已提交的文件 ${file}`)
    }
    read(target)
  }
}

function verifyBusinessPluginFiles(trackedFiles: string[], read: (file: string) => string) {
  const files = new Set(trackedFiles)
  if (!files.has('pnpm-workspace.yaml') || !files.has('pnpm-lock.yaml')) throw new Error('业务插件仓须提交工作区定义和依赖锁')
  const workspace = load(read('pnpm-workspace.yaml')) as { packages?: unknown[] } | undefined
  const lock = load(read('pnpm-lock.yaml')) as { importers?: Record<string, unknown> } | undefined
  if (!Array.isArray(workspace?.packages) || !workspace.packages.includes('packages/*/*') || !lock?.importers) {
    throw new Error('业务插件仓工作区须覆盖 packages/*/* 并提供对应的依赖锁')
  }
  const names = new Set<string>()
  for (const file of trackedFiles.filter(file => packageManifest.test(file))) {
    const manifest = parseStrictJson(read(file), file)
    const { name, version } = manifest
    if (typeof name !== 'string' || !packageName.test(name) || names.has(name) || !semver.valid(version)
      || !Object.hasOwn(lock.importers, dirname(file))) {
      throw new Error(`业务插件包名称或依赖锁无效 ${file}`)
    }
    verifyPackageEntries(manifest, file, files, read)
    names.add(name)
  }
  if (!names.size) throw new Error('业务插件仓没有已登记的 @hep-business 包')
}

export function verifyBusinessPluginCheckout(root: string, trackedFiles: string[]) {
  verifyBusinessPluginFiles(trackedFiles, file => checkoutFile(root, file))
}

export function verifyBusinessPluginTree(tree: string, read: (file: string) => string) {
  const files = tree.split('\0').flatMap(entry => {
    const match = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/u.exec(entry)
    return match ? [match[1]!] : []
  })
  verifyBusinessPluginFiles(files, read)
}
