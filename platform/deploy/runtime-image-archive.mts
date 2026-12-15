import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { workspaceLocalPath } from '../paths.mts'
import { agentCommand } from './agent/process.mts'
import { inspectImageArchive, verifyImageInfo, type ImageInfo } from './image.mts'
import { sha256File, type Arch, type FileEntry, type ImageEntry } from './manifest.mts'

const imageIdentity = /^sha256:[a-f0-9]{64}$/
const fileDigest = /^[a-f0-9]{64}$/
const fingerprintLabel = 'org.harness-engineering-platform.dsh.image-build-fingerprint'

type ArchiveProof = { id: string; arch: Arch; fingerprint: string; sha256: string }

function archiveDirectory(dataRoot: string, id: string) {
  if (!imageIdentity.test(id)) throw new Error('必须提供标准 Runtime 的完整 Image ID')
  return workspaceLocalPath(resolve(dataRoot), 'runtime-images/archives', id.slice(7))
}

function assertArchiveFile(path: string, expected: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path || sha256File(path) !== expected) {
    throw new Error('镜像归档须为平台保留的原始文件，且 SHA-256 完全一致')
  }
}

/** 平台发布或导入入口保存原归档字节，并按不可变镜像身份登记。 */
export function retainPlatformRuntimeArchive(dataRoot: string, expected: { id: string; arch: Arch; fingerprint: string },
  archive: string, manifestSha256?: string) {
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
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const proof: ArchiveProof = { id: expected.id, arch: expected.arch, fingerprint: expected.fingerprint, sha256 }
  const suffix = `.${randomUUID()}.partial`
  const temporaryArchive = target + suffix
  const receipt = join(directory, 'archive.json')
  const temporaryReceipt = receipt + suffix
  try {
    if (!existsSync(target)) {
      copyFileSync(source, temporaryArchive, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      assertArchiveFile(temporaryArchive, sha256)
      renameSync(temporaryArchive, target)
    } else assertArchiveFile(target, sha256)
    writeFileSync(temporaryReceipt, JSON.stringify(proof) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporaryReceipt, receipt)
  } finally {
    rmSync(temporaryArchive, { force: true })
    rmSync(temporaryReceipt, { force: true })
  }
  return { ...proof, path: target }
}

/** 独立交付只能使用已登记归档。显式路径可以指向同一份字节的另一份副本。 */
export function platformRuntimeArchive(dataRoot: string, expected: { id: string; arch: Arch; fingerprint: string }, archive?: string) {
  const directory = archiveDirectory(dataRoot, expected.id)
  const receipt = join(directory, 'archive.json')
  if (!existsSync(receipt)) throw new Error('平台默认标准 Runtime 尚未登记原始归档，请通过平台镜像导入入口登记已有归档')
  const proof = JSON.parse(readFileSync(receipt, 'utf8')) as ArchiveProof
  if (proof.id !== expected.id || proof.arch !== expected.arch || proof.fingerprint !== expected.fingerprint || !fileDigest.test(proof.sha256)) {
    throw new Error('归档登记与平台默认标准 Runtime 的身份不一致')
  }
  const path = archive ? resolve(archive) : join(directory, `${proof.sha256}.tar`)
  assertArchiveFile(path, proof.sha256)
  return { ...proof, path }
}

export function retainImportedPlatformArchive(dataRoot: string, info: ImageInfo, arch: Arch, archive: string) {
  const fingerprint = info.labels?.[fingerprintLabel]
  if (!fingerprint) throw new Error('标准 Runtime 缺少构建指纹')
  return retainPlatformRuntimeArchive(dataRoot, { id: info.id, arch, fingerprint }, archive)
}

export function retainBundledPlatformArchive(dataRoot: string, archive: string, image: ImageEntry, files: readonly FileEntry[]) {
  const digest = files.find(file => file.path === image.archive && file.type === 'file')?.sha256
  if (image.id && image.arch && image.fingerprint && digest) {
    retainPlatformRuntimeArchive(dataRoot, { id: image.id, arch: image.arch, fingerprint: image.fingerprint }, archive, digest)
  }
}

/** 原样复制归档并核对目标字节，再原子替换已有资源。 */
export async function copyPlatformRuntimeArchive(source: { path: string; sha256: string }, target: string, signal?: AbortSignal) {
  const destination = resolve(target)
  if (destination === source.path) return
  if (lstatSync(destination, { throwIfNoEntry: false })?.isFile() && realpathSync(destination) === destination
    && sha256File(destination) === source.sha256) return
  mkdirSync(dirname(destination), { recursive: true })
  const partial = destination + `.${randomUUID()}.partial`
  try {
    await agentCommand('/bin/cp', ['--reflink=auto', '--', source.path, partial], { signal })
    if (sha256File(partial) !== source.sha256) throw new Error('复制的镜像归档与平台原始归档不一致')
    renameSync(partial, destination)
  } finally { rmSync(partial, { force: true }) }
}
