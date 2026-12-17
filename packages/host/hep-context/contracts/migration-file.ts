import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { contract, ensureDirectory, isCoveredByLayout, isDeclaredDirectory, managerControlGitMasked, withPhysicalDirectory } from './directory-layout.ts'
import { createWorkspaceOperation, isHepLabRoot } from './paths.ts'
import { allocateCommandScratch } from './temporary-gc.ts'

type Owner = { uid: number; gid: number }

function preserveOwner(fd: number, owner?: Owner) {
  if (!owner) return
  const staged = fstatSync(fd)
  if (staged.uid !== owner.uid || staged.gid !== owner.gid) fchownSync(fd, owner.uid, owner.gid)
}

function workspaceForOwner(owner: string) {
  const { program, data } = contract.repositories
  const root = owner.endsWith(sep + data) ? resolve(owner, '../..') : owner.endsWith(sep + program) ? dirname(owner) : owner
  const marked = lstatSync(join(root, 'manager-workspace/.manager-workspace'), { throwIfNoEntry: false })
  const installed = lstatSync(join(root, program, '.hep/state/installation.json'), { throwIfNoEntry: false })
  const git = lstatSync(join(root, '.git'), { throwIfNoEntry: false })
  if ((git && isHepLabRoot(root)) || marked && (installed || git || managerControlGitMasked(root))) {
    return root
  }
}

/** 运行时使用标准命令租约。安装就位前和独立检出使用调用方拥有的同盘暂存。 */
export function allocatePublicationScratch(owner: string) {
  const root = resolve(owner), workspace = workspaceForOwner(root)
  if (workspace) return allocateCommandScratch(workspace, root)
  const path = createWorkspaceOperation(root, 'migration-file')
  return { path, close() { rmSync(path, { recursive: true, force: true }) } }
}

export function withPublicationScratch<T>(owner: string, use: (path: string) => T): T {
  const scratch = allocatePublicationScratch(owner)
  try { return use(scratch.path) } finally { scratch.close() }
}

function createPhysicalDirectory(path: string) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current) {
    if (!current.isDirectory() || realpathSync(path) !== path) throw new Error('发布位置须为实体目录：' + path)
    return
  }
  const parent = dirname(path)
  createPhysicalDirectory(parent)
  withPhysicalDirectory(parent, anchor => {
    try { mkdirSync(join(anchor, basename(path))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  })
}

export function ensurePublicationParent(file: string, owner?: string) {
  const parent = dirname(resolve(file))
  const workspace = owner && workspaceForOwner(resolve(owner))
  if (workspace && workspace !== parent) {
    let path = relative(workspace, parent)
    if (path === '..' || path.startsWith('..' + sep) || !isCoveredByLayout(path)) {
      throw new Error('发布目标的目录未在工作区合同登记：' + parent)
    }
    if (!lstatSync(parent, { throwIfNoEntry: false })) {
      // 调用方核对所属组件的相对路径。先用合同校验并建立其边界。
      while (!isDeclaredDirectory(path)) path = dirname(path)
      if (ensureDirectory(workspace, path) === parent) return
    }
  }
  createPhysicalDirectory(parent)
}

function publishInDirectory<T>(directory: string, target: string, prepare: (file: string) => void,
  publish: (file: string, target: string) => T) {
  const parent = dirname(target)
  return withPhysicalDirectory(parent, destination => withPhysicalDirectory(directory, scratch => {
    if (statSync(scratch).dev !== statSync(destination).dev) throw new Error('发布目录与 .tmp 必须位于同一文件系统')
    const temporary = join(scratch, randomUUID())
    try {
      prepare(temporary)
      if (realpathSync(destination) !== parent || realpathSync(scratch) !== directory) {
        throw new Error('发布目录或暂存目录已变化：' + target)
      }
      return publish(temporary, join(destination, basename(target)))
    } finally { rmSync(temporary, { force: true }) }
  }))
}

/** 暂存与发布都通过已打开的实体目录访问。 */
export function publishStagedFile<T>(staging: string, path: string, prepare: (file: string) => void,
  publish: (file: string, target: string) => T): T {
  const directory = resolve(staging)
  if (!directory.split(sep).includes('.tmp')) throw new Error('发布暂存须位于已分配的 .tmp 目录')
  return publishInDirectory(directory, resolve(path), prepare, publish)
}

export function writeMigrationFile(scratchRoot: string, path: string, payload: string | Buffer, mode = 0o600, create = false,
  beforePublish?: (target: string) => void, owner?: Owner) {
  withPublicationScratch(scratchRoot, staging => publishStagedFile(staging, path, temporary => {
    const fd = openSync(temporary, 'wx', owner ? 0o600 : mode)
    try {
      preserveOwner(fd, owner)
      fchmodSync(fd, mode)
      writeFileSync(fd, payload)
      fsyncSync(fd)
    } finally { closeSync(fd) }
  }, (temporary, target) => {
    beforePublish?.(target)
    if (create) linkSync(temporary, target)
    else renameSync(temporary, target)
  }))
}
