import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { contract, ensureDirectory, isCoveredByLayout, isDeclaredDirectory, managerControlGitMasked, requireLayoutIdentity,
  requirePlatformLayout, withPhysicalDirectory, workspaceDirectoryLayout } from './directory-layout.ts'
import { createWorkspaceOperation, isHepLabRoot, sameDirectoryMount } from './paths.ts'
import { allocateCommandScratch } from './temporary-gc.ts'

type Owner = { uid: number; gid: number }
type CollectionOptions = { deferCollection?: boolean }
type ScratchOptions = CollectionOptions & { destination?: string }

function preserveOwner(fd: number, owner?: Owner) {
  if (!owner) return
  const staged = fstatSync(fd)
  if (staged.uid !== owner.uid || staged.gid !== owner.gid) fchownSync(fd, owner.uid, owner.gid)
}

function workspaceForOwner(owner: string) {
  const { program, data, business } = contract.repositories
  const root = [data, business].some(path => owner.endsWith(sep + path)) ? resolve(owner, '../..')
    : [basename(data), program].includes(basename(owner)) ? dirname(owner) : owner
  const marked = lstatSync(join(root, 'manager-workspace/.manager-workspace'), { throwIfNoEntry: false })
  const installed = lstatSync(join(root, program, '.hep/state/installation.json'), { throwIfNoEntry: false })
  const git = lstatSync(join(root, '.git'), { throwIfNoEntry: false })
  const sourceWorkspace = git && isHepLabRoot(root)
  if (sourceWorkspace || marked && (installed || git || managerControlGitMasked(root))) {
    if (owner === root || Object.values(workspaceDirectoryLayout(root).repositories).some(path => join(root, path) === owner)) return root
    if (sourceWorkspace) return requirePlatformLayout(join(root, program), owner)
  }
}

function publicationOwner(owner: string, target: string, workspace: string) {
  const { program, data, business } = workspaceDirectoryLayout(workspace).repositories
  return [program, data, business].map(path => join(workspace, path)).find(root => target.startsWith(root + sep)) ?? owner
}

/** 运行时使用标准命令租约。安装就位前和独立检出使用调用方拥有的同盘暂存。 */
export function allocatePublicationScratch(owner: string, options?: ScratchOptions) {
  const root = resolve(owner), workspace = workspaceForOwner(root)
  if (workspace) {
    const repository = options?.destination ? publicationOwner(root, resolve(options.destination), workspace) : root
    return allocateCommandScratch(workspace, repository, 'workspace', options)
  }
  const path = createWorkspaceOperation(root, 'migration-file')
  let retained = false
  return {
    path,
    setReferences(references: string[]) { retained = references.length > 0 },
    close() { if (!retained) rmSync(path, { recursive: true, force: true }) },
  }
}

export function withPublicationScratch<T>(owner: string, use: (path: string) => T, options?: ScratchOptions): T {
  const scratch = allocatePublicationScratch(owner, options)
  try { return use(scratch.path) } finally { scratch.close() }
}

/** 通过已打开的实体父目录访问已发布文件。 */
export function withPublishedFile<T>(target: string, operation: (file: string) => T): T {
  return withPhysicalDirectory(dirname(target), parent => operation(join(parent, basename(target))))
}

function createPhysicalDirectory(path: string, mode?: number) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current) {
    if (!current.isDirectory() || realpathSync(path) !== path) throw new Error('发布位置须为实体目录：' + path)
    return
  }
  const parent = dirname(path)
  createPhysicalDirectory(parent, mode)
  withPhysicalDirectory(parent, anchor => {
    try { mkdirSync(join(anchor, basename(path)), { mode }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  })
}

export function ensurePublicationParent(file: string, owner?: string, mode?: number) {
  const parent = dirname(resolve(file))
  const workspace = owner && workspaceForOwner(resolve(owner))
  if (workspace && workspace !== parent) {
    let path = relative(workspace, parent)
    if (path === '..' || path.startsWith('..' + sep) || !isCoveredByLayout(path, 'workspace', workspace)) {
      throw new Error('发布目标的目录未在工作区合同登记：' + parent)
    }
    if (lstatSync(parent, { throwIfNoEntry: false })) requireLayoutIdentity(workspace)
    else {
      // 调用方核对所属组件的相对路径。先用合同校验并建立其边界。
      while (!isDeclaredDirectory(path, 'workspace', workspace)) path = dirname(path)
      if (ensureDirectory(workspace, path) === parent) return
    }
  }
  createPhysicalDirectory(parent, mode)
}

function publishInDirectory<T>(directory: string, target: string, prepare: (file: string) => void,
  publish: (file: string, target: string) => T) {
  const parent = dirname(target)
  return withPhysicalDirectory(parent, destination => withPhysicalDirectory(directory, scratch => {
    if (!sameDirectoryMount(scratch, destination)) throw new Error('发布目录与 .tmp 必须位于同一文件系统')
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
  publish: (file: string, target: string) => T, owner?: string): T {
  const directory = resolve(staging), target = resolve(path)
  if (!directory.split(sep).includes('.tmp')) throw new Error('发布暂存须位于已分配的 .tmp 目录')
  if (owner && !withPhysicalDirectory(directory, scratch => sameDirectoryMount(scratch, dirname(target)))) {
    return withPublicationScratch(owner, stage => publishInDirectory(stage, target, prepare, publish), { destination: target })
  }
  return publishInDirectory(directory, target, prepare, publish)
}

function verifyPublishedDirectory(path: string, verify: (directory: string) => void) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return false
  if (!entry.isDirectory()) throw new Error('发布位置须为实体目录：' + path)
  verify(path)
  return true
}

function renamePreparedDirectory(staged: string, published: string, verify: (directory: string) => void) {
  if (verifyPublishedDirectory(published, verify)) return
  try { renameSync(staged, published) }
  catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')
      || !verifyPublishedDirectory(published, verify)) throw error
  }
}

/** 发布按摘要命名的目录，保留并复核同批先发布的制品。租约目录始终留在 .tmp。 */
export function publishStagedDirectory(owner: string, path: string, name: string, prepare: (directory: string) => void,
  verify: (directory: string) => void) {
  if (!/^[a-z][a-z0-9-]*$/u.test(name)) throw new Error('目录发布暂存名称无效')
  const target = resolve(path), parent = dirname(target), filename = basename(target)
  const workspace = workspaceForOwner(resolve(owner))
  if (workspace && !isCoveredByLayout(relative(workspace, target), 'workspace', workspace)) throw new Error('发布目标的目录未在工作区合同登记：' + target)
  ensurePublicationParent(target, owner)
  if (verifyPublishedDirectory(target, verify)) return
  withPublicationScratch(owner, stage => {
    const directory = join(stage, name)
    withPhysicalDirectory(parent, output => withPhysicalDirectory(stage, scratch => {
      if (!sameDirectoryMount(scratch, output)) throw new Error('发布目录与 .tmp 必须位于同一文件系统')
      const staged = join(scratch, name), published = join(output, filename)
      mkdirSync(staged, { mode: 0o700 })
      const initial = lstatSync(staged)
      prepare(directory)
      verify(directory)
      const current = lstatSync(staged)
      if (!current.isDirectory() || current.ino !== initial.ino || current.dev !== initial.dev
        || realpathSync(output) !== parent || realpathSync(scratch) !== stage) throw new Error('发布目录或暂存目录已变化：' + target)
      renamePreparedDirectory(staged, published, verify)
    }))
  }, { destination: target })
}

/** 只读绑定沿用宿主 inode，发布的目录须允许容器用户读取和遍历。 */
export function setRuntimeMountDirectoryMode(path: string) {
  withPhysicalDirectory(resolve(path), anchor => {
    if ((statSync(anchor).mode & 0o777) !== 0o755) chmodSync(anchor, 0o755)
  })
}

export function writeMigrationFile(scratchRoot: string, path: string, payload: string | Uint8Array,
  modeOrOptions: number | (CollectionOptions & { mode?: number }) = 0o600, create = false,
  beforePublish?: (target: string) => void, owner?: Owner) {
  const { mode = 0o600, deferCollection = false } = typeof modeOrOptions === 'number' ? { mode: modeOrOptions } : modeOrOptions
  const target = resolve(path)
  withPublicationScratch(scratchRoot, staging => publishStagedFile(staging, target, temporary => {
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
  }), { deferCollection, destination: target })
}
