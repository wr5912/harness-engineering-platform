import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { availableBrowserTools, browserToolsLabel, browserToolsReference } from '../../runtime/hep-business-runtime/adapter/browser-tools.mts'
import { bundlePaths } from './bundle-layout.mts'
import { run, safeRelative } from './fsutil.mts'
import { findAvailableImage, inspectImageArchive, loadImageArchive, saveImage, type ImageInfo } from './image.mts'
import type { Arch, ImageEntry } from './manifest.mts'

function assertBrowserImage(info: ImageInfo, arch: Arch, fingerprint: string, id: string) {
  if (info.id !== id || info.os !== 'linux' || info.arch !== arch || info.labels?.[browserToolsLabel] !== fingerprint) {
    throw new Error('浏览器工具归档的镜像身份、架构或输入摘要不一致')
  }
}

export function browserToolsForProgram(root: string, arch: Arch) {
  if (!existsSync(join(root, 'packages/runtime/hep-business-runtime/adapter/Dockerfile.tools'))) return undefined
  return availableBrowserTools(arch, root)
}

export function copyBrowserTools(staging: string, arch: Arch): ImageEntry | undefined {
  const reference = browserToolsForProgram(join(staging, bundlePaths.program), arch)
  if (!reference) return undefined
  if (!reference.id) throw new Error(`缺少冻结程序所需的浏览器工具镜像 ${reference.tag}。请先运行 release-prepare 或导入同指纹镜像`)
  const archive = `${bundlePaths.images}/hep-tools-browser-${arch}.tar`
  const target = join(staging, archive)
  mkdirSync(dirname(target), { recursive: true })
  console.error(`pack: 正在归档浏览器工具镜像 ${reference.tag}`)
  saveImage(reference.tag, target)
  const info = inspectImageArchive(target, reference.tag, arch)
  assertBrowserImage(info, arch, reference.fingerprint, reference.id)
  return { archive, arch, tag: reference.tag, fingerprint: reference.fingerprint, id: info.id }
}

export function installBrowserTools(bundle: string, root: string, arch: Arch, entry: ImageEntry) {
  const expected = browserToolsReference(arch, root)
  if (!entry.id || entry.arch !== arch || entry.fingerprint !== expected.fingerprint || entry.tag !== expected.tag) {
    throw new Error('浏览器工具清单与随包程序的锁定构建输入不一致')
  }
  const named = availableBrowserTools(arch, root)
  if (named.id && named.id !== entry.id) throw new Error('目标主机的同名浏览器工具已指向另一镜像')
  const existing = findAvailableImage({ id: entry.id, arch })
  const archive = join(bundle, safeRelative(entry.archive))
  if (!existing) assertBrowserImage(inspectImageArchive(archive, entry.tag, arch), arch, expected.fingerprint, entry.id)
  const image = existing ?? loadImageArchive(archive, { id: entry.id, tag: entry.tag, arch })
  assertBrowserImage(image, arch, expected.fingerprint, entry.id)
  if (!image.repoTags?.includes(expected.tag)) run('docker', ['image', 'tag', image.id, expected.tag])
  return { id: image.id, tag: expected.tag, loaded: !existing }
}
