import assert from 'node:assert/strict'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, inspectImageArchive, verifySharedRuntimeImage } from './image.mts'
import { sha256File, type Arch } from './manifest.mts'
import { assertStandardRuntimeImage, runtimePreparation } from './standard-runtime.mts'

export const runtimeArchiveName = 'dsh-runtime.tar'
export const runtimeBuildEvidenceName = 'build.json'
const digest = /^[0-9a-f]{64}$/u
const imageDigest = /^sha256:[0-9a-f]{64}$/u

export type RuntimeBundleIdentity = {
  id: string; arch: Arch; fingerprint: string; archiveSha256: string; buildEvidenceSha256: string
}

export function validRuntimeBundleIdentity(image: any): image is RuntimeBundleIdentity {
  return Boolean(image && imageDigest.test(image.id) && imageDigest.test(image.fingerprint)
    && (image.arch === 'amd64' || image.arch === 'arm64') && digest.test(image.archiveSha256)
    && digest.test(image.buildEvidenceSha256) && !('role' in image))
}

function regular(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) {
    throw Error(`缺少标准 Runtime 原件或路径不是实体文件：${path}；可用 runtime import 恢复`)
  }
}

export function verifyRuntimeBundle(program: string, arch: Arch, directory: string, locked?: RuntimeBundleIdentity, inspect = inspectImageArchive) {
  const root = resolve(directory), archive = join(root, runtimeArchiveName), report = join(root, runtimeBuildEvidenceName)
  regular(archive)
  regular(report)
  const evidence = readFileSync(report)
  assert.ok(evidence.length <= 1024 * 1024, 'Runtime 构建回执过大')
  const build = JSON.parse(evidence.toString('utf8'))
  const { fingerprint } = expectedImage(program, arch)
  const image: RuntimeBundleIdentity = { id: build.local_image_id, arch, fingerprint,
    archiveSha256: sha256File(archive), buildEvidenceSha256: sha256File(report) }
  assert.ok(validRuntimeBundleIdentity(image) && build.build_status === 'pass' && build.diagnostic_status === 'pass'
    && build.platform === 'linux/' + arch && build.image_build_fingerprint === fingerprint
    && build.image_label_fingerprint === fingerprint && build.apt_signed_snapshot_verified === true,
  'Runtime 构建回执与当前锁定架构、依赖指纹或构建诊断不符')
  if (locked) assert.deepEqual(image, locked, 'Runtime 原件与锁定的 Image ID、归档 SHA-256 或构建证据不符')
  const actual = inspect(archive, '', arch)
  const errors = verifySharedRuntimeImage(actual, image)
  assert.equal(errors.length, 0, errors.join('；'))
  return { archive, image }
}

export function probeRuntimeBundle(program: string, data: string, arch: Arch, directory: string, locked?: RuntimeBundleIdentity) {
  const preparation = runtimePreparation()
  const validated = verifyRuntimeBundle(program, arch, directory, locked, preparation.inspect)
  const probe = assertStandardRuntimeImage(program, data, arch, { archive: validated.archive, id: validated.image.id }, undefined, preparation)
  return { ...validated, probe }
}

export function copyRuntimeBundle(program: string, arch: Arch, input: string, output: string, locked?: RuntimeBundleIdentity) {
  const { image } = verifyRuntimeBundle(program, arch, input, locked)
  const target = resolve(output)
  if (lstatSync(target, { throwIfNoEntry: false })) return verifyRuntimeBundle(program, arch, target, image)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const pending = mkdtempSync(join(dirname(target), '.runtime-'))
  try {
    for (const name of [runtimeArchiveName, runtimeBuildEvidenceName]) {
      copyFileSync(join(input, name), join(pending, name), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    }
    verifyRuntimeBundle(program, arch, pending, image)
    try {
      renameSync(pending, target)
    } catch (error) {
      if (!lstatSync(target, { throwIfNoEntry: false })) throw error
    }
    return verifyRuntimeBundle(program, arch, target, image)
  } finally {
    rmSync(pending, { recursive: true, force: true })
  }
}
