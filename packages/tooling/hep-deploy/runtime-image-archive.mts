import { randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, linkSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { openConfigLock, tryConfigLock } from '../../host/hep-context/contracts/config-lock.ts'
import { ensurePublicationParent, publishStagedFile, withPublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { agentCommand } from './agent/process.mts'
import { publishArchive } from './fsutil.mts'
import { inspectImageArchive, verifyImageInfo, type ImageInfo } from './image.mts'
import { sha256File, type Arch, type FileEntry, type ImageEntry } from './manifest.mts'

const imageIdentity = /^sha256:[a-f0-9]{64}$/
const fileDigest = /^[a-f0-9]{64}$/
const fingerprintLabel = 'org.harness-engineering-platform.dsh.image-build-fingerprint'

type ArchiveIdentity = { id: string; arch: Arch; fingerprint: string }
type ArchiveProof = ArchiveIdentity & { sha256: string }

function archiveDirectory(dataRoot: string, id: string) {
  if (!imageIdentity.test(id)) throw new Error('必须提供标准 Runtime 的完整 Image ID')
  return workspaceLocalPath(resolve(dataRoot), 'artifacts/runtime-images/archives', id.slice(7))
}

export function withStagedRuntimeArchive<T>(owner: string, archive: string, use: (staged: string) => T) {
  const source = resolve(archive)
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source) {
    throw new Error('要导入的镜像归档须为实体文件')
  }
  return withPublicationScratch(owner, directory => {
    const staged = join(directory, 'runtime.tar')
    copyFileSync(source, staged, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    return use(staged)
  })
}

function assertArchiveFile(path: string, expected: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path || sha256File(path) !== expected) {
    throw new Error('镜像归档须为平台保留的原始文件，且 SHA-256 完全一致')
  }
}

function readArchiveProof(receipt: string, expected: ArchiveIdentity): ArchiveProof | undefined {
  const stat = lstatSync(receipt, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || realpathSync(receipt) !== receipt) throw new Error('平台标准 Runtime 归档登记须为原始文件')
  const proof = JSON.parse(readFileSync(receipt, 'utf8')) as ArchiveProof
  if (proof.id !== expected.id || proof.arch !== expected.arch || proof.fingerprint !== expected.fingerprint || !fileDigest.test(proof.sha256)) {
    throw new Error('归档登记与平台默认标准 Runtime 的身份不一致')
  }
  return proof
}

function stageArchive(source: string, file: string, privateMedia?: string) {
  const input = lstatSync(source)
  // 首次安装的 ZIP 暂存由启动器回收，可与留存的只读原件共享同一份磁盘字节。
  if (privateMedia && source.startsWith(privateMedia + sep) && input.uid === process.getuid?.() && input.nlink === 1) {
    try { linkSync(source, file); return }
    catch (error) {
      if (!['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  copyFileSync(source, file, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
}

/** 平台发布或导入入口保存原归档字节，并按不可变镜像身份登记。 */
export function retainPlatformRuntimeArchive(dataRoot: string, expected: ArchiveIdentity,
  archive: string, manifestSha256?: string, privateMedia?: string) {
  const source = resolve(archive)
  if (!imageIdentity.test(expected.fingerprint) || !lstatSync(source, { throwIfNoEntry: false })?.isFile()
    || realpathSync(source) !== source) throw new Error('标准 Runtime 归档或构建指纹无效')
  const actual = inspectImageArchive(source, '', expected.arch)
  const problems = verifyImageInfo(actual, expected)
  if (problems.length) throw new Error(`平台镜像归档与标准 Runtime 不一致：${problems.join('；')}`)
  const sha256 = sha256File(source)
  if (manifestSha256 !== undefined && sha256 !== manifestSha256) throw new Error('平台镜像归档与随包清单的 SHA-256 不一致')
  const directory = archiveDirectory(dataRoot, expected.id)
  const target = join(directory, `${sha256}.tar`)
  const proof: ArchiveProof = { id: expected.id, arch: expected.arch, fingerprint: expected.fingerprint, sha256 }
  const receipt = join(directory, 'archive.json')
  ensurePublicationParent(receipt, dataRoot, 0o700)
  const lock = openConfigLock(join(directory, 'archive.lock'))
  try {
    if (!tryConfigLock(lock)) throw new Error('同一标准 Runtime 的原始归档正在登记，请重试')
    const registered = readArchiveProof(receipt, expected)
    if (registered && registered.sha256 !== sha256) {
      throw new Error(`镜像归档与已登记的原始归档 SHA-256 不一致：${registered.sha256}`)
    }
    const present = lstatSync(target, { throwIfNoEntry: false })
    if (present) assertArchiveFile(target, sha256)
    if (!present || !registered) withPublicationScratch(dataRoot, staging => {
      if (!present) publishStagedFile(staging, target, file => {
        stageArchive(source, file, privateMedia)
        const copied = join(staging, basename(file))
        assertArchiveFile(copied, sha256)
        const mismatch = verifyImageInfo(inspectImageArchive(copied, '', expected.arch), expected)
        if (mismatch.length) throw new Error('镜像归档在原件校验后发生变化：' + mismatch.join('；'))
      }, publishArchive)
      if (!registered) publishStagedFile(staging, receipt, file => {
        writeFileSync(file, JSON.stringify(proof) + '\n', { mode: 0o600, flag: 'wx' })
      }, publishArchive)
    })
  } finally { closeSync(lock) }
  return { ...proof, path: target }
}

/** 独立交付只能使用已登记归档。显式路径可以指向同一份字节的另一份副本。 */
export function platformRuntimeArchive(dataRoot: string, expected: ArchiveIdentity, archive?: string) {
  const directory = archiveDirectory(dataRoot, expected.id)
  const proof = readArchiveProof(join(directory, 'archive.json'), expected)
  if (!proof) throw new Error('平台默认标准 Runtime 尚未登记原始归档，请通过平台镜像导入入口登记已有归档')
  const path = archive ? resolve(archive) : join(directory, `${proof.sha256}.tar`)
  assertArchiveFile(path, proof.sha256)
  return { ...proof, path }
}

export function retainImportedPlatformArchive(dataRoot: string, info: ImageInfo, arch: Arch, archive: string) {
  const fingerprint = info.labels?.[fingerprintLabel]
  if (!fingerprint) throw new Error('标准 Runtime 缺少构建指纹')
  return retainPlatformRuntimeArchive(dataRoot, { id: info.id, arch, fingerprint }, archive)
}

export function bundledPlatformArchiveProof(image: ImageEntry | undefined, files: readonly FileEntry[]) {
  if (!image?.id || !image.arch || !image.fingerprint) return undefined
  const digest = files.find(file => file.path === image.archive && file.type === 'file')?.sha256
  if (digest) return { id: image.id, arch: image.arch, fingerprint: image.fingerprint, archive: image.archive, sha256: digest }
}

export function retainBundledPlatformArchive(dataRoot: string, archive: string, image: ImageEntry, files: readonly FileEntry[], privateMedia?: string) {
  const proof = bundledPlatformArchiveProof(image, files)
  if (proof) retainPlatformRuntimeArchive(dataRoot, proof, archive, proof.sha256, privateMedia)
}

/** 原样复制归档并核对目标字节，再原子替换已有资源。 */
export async function copyPlatformRuntimeArchive(source: { path: string; sha256: string }, target: string, signal?: AbortSignal) {
  const destination = resolve(target)
  if (destination === source.path) return
  if (!destination.split(sep).includes('.tmp') || realpathSync(dirname(destination)) !== dirname(destination)) {
    throw new Error('镜像归档复制目标须位于已准备的实体 .tmp 目录')
  }
  if (lstatSync(destination, { throwIfNoEntry: false })?.isFile() && realpathSync(destination) === destination
    && sha256File(destination) === source.sha256) return
  const partial = destination + `.${randomUUID()}.partial`
  try {
    await agentCommand('/bin/cp', ['--reflink=auto', '--', source.path, partial], { cwd: dirname(destination), signal })
    if (sha256File(partial) !== source.sha256) throw new Error('复制的镜像归档与平台原始归档不一致')
    renameSync(partial, destination)
  } finally { rmSync(partial, { force: true }) }
}
