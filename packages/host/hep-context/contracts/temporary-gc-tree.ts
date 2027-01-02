import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, realpathSync, rmdirSync, unlinkSync,
  type Stats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { contract } from './directory-layout.ts'
import { mountId } from './paths.ts'

export type DirectoryIdentity = { device: number; inode: number; createdAt: number }
type PackageLink = { inode: string; key: string; count: number }
type StorageTree = { name: string; key: string; children?: StorageTree[]; packageLink?: PackageLink }
type TreeContents = 'maintenance' | 'platform-package'
export type Observation = DirectoryIdentity & { modifiedAt: number; bytes: number; digest: string }
export type ObservedTarget = { tree: StorageTree; observation: Observation }

export const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
export const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
export const sameDirectory = (left: Stats | undefined, right: Stats | undefined) => left?.isDirectory() && right?.isDirectory()
  && left.dev === right.dev && left.ino === right.ino
export const identity = (entry: Stats): DirectoryIdentity => ({ device: entry.dev, inode: entry.ino, createdAt: entry.birthtimeMs })
export const fdPath = (fd: number) => '/proc/self/fd/' + fd
export const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
export const commandName = new RegExp('^operation-command-' + uuid + '$', 'u')

export const platformPackageDirectory = 'bundle'
const packageGitDirectories = new Set(['', contract.repositories.program, contract.repositories.data,
  contract.repositories.managerHome, contract.repositories.business].map(path => join(platformPackageDirectory, path, '.git')))

export function fingerprint(entry: Stats) {
  return [entry.dev, entry.ino, entry.mode, entry.size, entry.mtimeMs, entry.ctimeMs, entry.birthtimeMs].join(',')
}

function packageLinkFingerprint(entry: Stats) {
  return [entry.dev, entry.ino, entry.mode, entry.uid, entry.gid, entry.size, entry.mtimeMs, entry.birthtimeMs].join(',')
}

function managedSdkSocket(root: string, child: string, entry: Stats) {
  return commandName.test(basename(root)) && child === 'sdk-control/control.sock' && entry.isSocket() && (entry.mode & 0o077) === 0
}

function managedRuntimeBundleLink(root: string, child: string, path: string, entry: Stats) {
  const { directory, name, target } = contract.gc.runtimeBundleLink
  return entry.isSymbolicLink() && child === join(directory, name) && commandName.test(basename(root))
    && dirname(root).endsWith('/' + basename(contract.repositories.data) + '/.tmp/work') && readlinkSync(path) === target
}

function inspectTreeEntry(root: string, child: string, current: string, entry: Stats, contents?: TreeContents) {
  const name = basename(child || root)
  const packaging = contents === 'platform-package' && child.startsWith(platformPackageDirectory + '/')
  if (name === '.git' && !(packaging && packageGitDirectories.has(child) && entry.isDirectory())) return
  const terminal = entry.isFile() || (packaging || contents === 'maintenance') && entry.isSymbolicLink()
    || managedSdkSocket(root, child, entry) || managedRuntimeBundleLink(root, child, current, entry)
  if (!terminal) return entry.isDirectory() ? { name, terminal } : undefined
  if (entry.nlink === 1) return { name, terminal }
  if (packaging && (entry.isFile() || entry.isSymbolicLink())) {
    const packageLink = { inode: `${entry.dev}:${entry.ino}`, key: packageLinkFingerprint(entry), count: entry.nlink }
    return { name, terminal, packageLink }
  }
}

/** 逐层以目录句柄检查，不跟随用户工作区内的链接。 */
export function snapshot(path: string, contents?: TreeContents): ObservedTarget | undefined {
  const top = stat(path)
  if (!top?.isDirectory()) return undefined
  const device = top.dev
  let bytes = 0
  let modifiedAt = top.mtimeMs
  const digest = createHash('sha256')
  function visit(child: string, current: string, entry?: Stats): StorageTree | undefined {
    if (!entry || entry.dev !== device) return undefined
    const entryType = inspectTreeEntry(path, child, current, entry, contents)
    if (!entryType) return undefined
    const { name, terminal, packageLink } = entryType
    modifiedAt = Math.max(modifiedAt, entry.mtimeMs)
    const key = fingerprint(entry)
    digest.update(JSON.stringify(packageLink ? [name, key, packageLink.count] : [name, key]))
    if (terminal) {
      // 打包借用的条目可能仍由安装资源持有，按零可回收字节估计。
      if (packageLink) return { name, key, packageLink }
      bytes += entry.size
      return { name, key }
    }
    const fd = openSync(current, directoryFlags)
    try {
      if (fingerprint(fstatSync(fd)) !== key) return undefined
      const anchor = fdPath(fd)
      const children = []
      for (const childName of readdirSync(anchor).sort()) {
        const childPath = join(anchor, childName)
        const observed = visit(join(child, childName), childPath, stat(childPath))
        if (!observed) return undefined
        children.push(observed)
      }
      if (fingerprint(fstatSync(fd)) !== key) return undefined
      return { name, key, children }
    } finally {
      closeSync(fd)
    }
  }
  const tree = visit('', path, top)
  if (!tree) return undefined
  return { tree, observation: { ...identity(top), modifiedAt, bytes, digest: digest.digest('hex') } }
}

function removeObserved(parent: string, tree: StorageTree, mount: string, removedLinks: Map<string, number>) {
  const path = join(parent, tree.name)
  const current = stat(path)
  const link = tree.packageLink
  const removed = link ? removedLinks.get(link.inode) ?? 0 : 0
  // 删除同一 inode 的前一个目录条目会改变 ctime 和链接数。
  const key = current && (removed ? packageLinkFingerprint(current) : fingerprint(current))
  if (key !== (removed && link ? link.key : tree.key) || (link && current?.nlink !== link.count - removed)) {
    throw new Error('暂存路径已变化，停止清理')
  }
  if (!tree.children) {
    unlinkSync(path)
    if (link) removedLinks.set(link.inode, removed + 1)
    return
  }
  const fd = openSync(path, directoryFlags)
  try {
    if (fingerprint(fstatSync(fd)) !== tree.key || mountId(fd) !== mount) throw new Error('暂存目录或挂载已变化，停止清理')
    for (const child of tree.children) removeObserved(fdPath(fd), child, mount, removedLinks)
    if (!sameDirectory(stat(path), fstatSync(fd))) throw new Error('暂存目录已移动，停止清理')
    rmdirSync(path)
  } finally {
    closeSync(fd)
  }
}

export function removeTemporaryDirectory(path: string, tree: StorageTree) {
  const parent = dirname(path)
  const fd = openSync(parent, directoryFlags)
  try {
    if (realpathSync(fdPath(fd)) !== parent) throw new Error('暂存父目录已变化')
    removeObserved(fdPath(fd), tree, mountId(fd), new Map())
  } finally { closeSync(fd) }
}
