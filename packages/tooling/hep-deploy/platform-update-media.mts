import { constants, copyFileSync, createWriteStream, lstatSync, mkdirSync, realpathSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { allocateCommandScratch } from './layout/temporary-gc.mts'
import {
  componentArchives, manifestByteLimit, manifestName, platformUpdateTarget, signatureBytes,
  signatureName, verifyPlatformUpdate,
} from './platform-update-manifest.mts'

export type PlatformUpdateSource = { root: string } | { archive: string } | { url: string }

function scratchCapacity(path: string) {
  const fs = statfsSync(path)
  return fs.bavail * fs.bsize - manifestByteLimit - signatureBytes
}

function httpsAddress(address: URL) {
  if (address.protocol !== 'https:' || address.username || address.password || address.hash) {
    throw new Error('在线平台升级须使用无内嵌身份信息的 HTTPS 制品地址')
  }
  return address
}

async function fetchUpdate(url: string, signal: AbortSignal) {
  let address = httpsAddress(new URL(url))
  for (let hop = 0; hop <= 5; hop++) {
    const response = await fetch(address, { signal, redirect: 'manual', headers: { 'Accept-Encoding': 'identity' } })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw new Error('在线平台升级制品缺少跳转目标')
    address = httpsAddress(new URL(location, address))
  }
  throw new Error('在线平台升级制品跳转次数过多')
}

async function downloadUpdate(url: string, target: string, budget: number) {
  if (budget <= 0) throw new Error('平台升级暂存空间不足')
  const signal = AbortSignal.timeout(30 * 60 * 1000)
  const response = await fetchUpdate(url, signal)
  const encoding = response.headers.get('content-encoding'), length = response.headers.get('content-length')
  if (response.status !== 200 || !response.body || encoding && encoding !== 'identity') {
    await response.body?.cancel()
    throw new Error(`在线平台升级制品响应无效（HTTP ${response.status}）`)
  }
  if (length !== null && Number(length) > budget) {
    await response.body.cancel()
    throw new Error('平台升级暂存空间不足')
  }
  let bytes = 0
  await pipeline(response.body, new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      if (bytes > budget) done(new Error('在线平台升级制品超出暂存空间'))
      else done(null, chunk)
    },
  }), createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
}

async function expandArchive(path: string, staging: string, budget: number) {
  const archive = realpathSync(path), info = lstatSync(archive)
  if (!info.isFile()) throw new Error('平台独立升级 ZIP 须为普通文件')
  if (info.size > budget) throw new Error('平台升级暂存空间不足')
  const files = new Map<string, { bytes: number; stored?: boolean }>([
    [manifestName, { bytes: manifestByteLimit }],
    [signatureName, { bytes: signatureBytes }],
    ...Object.values(componentArchives).map(name => [name, { bytes: info.size, stored: true }] as const),
  ])
  const { extractZip } = await import('./zip.mts')
  await extractZip(archive, staging, { files, totalBytes: info.size + manifestByteLimit + signatureBytes })
}

export async function withVerifiedPlatformUpdate<T>(source: PlatformUpdateSource, trustedKey: string,
  programRoot: string, dataRoot: string, use: (media: string, verified: ReturnType<typeof verifyPlatformUpdate>,
    scratch: ReturnType<typeof allocateCommandScratch>) => T | Promise<T>) {
  const { workspace, target } = platformUpdateTarget(programRoot, dataRoot)
  const scratch = allocateCommandScratch(workspace, programRoot)
  try {
    const directory = join(scratch.path, 'media')
    if ('root' in source) {
      const original = verifyPlatformUpdate(source.root, trustedKey, target)
      const bytes = Object.values(original.components).reduce((sum, item) => sum + item.bytes, 0)
      if (bytes > scratchCapacity(scratch.path)) throw new Error('平台升级暂存空间不足')
      mkdirSync(directory, { mode: 0o700 })
      for (const name of [manifestName, signatureName, ...Object.values(componentArchives)]) {
        copyFileSync(join(source.root, name), join(directory, name), constants.COPYFILE_EXCL)
      }
      const staged = verifyPlatformUpdate(directory, trustedKey, target)
      if (staged.manifestSha256 !== original.manifestSha256) throw new Error('平台升级制品在复制期间发生变化')
      return await use(directory, staged, scratch)
    }
    const archive = 'archive' in source ? source.archive : join(scratch.path, 'download.zip')
    if ('url' in source) await downloadUpdate(source.url, archive, Math.floor(scratchCapacity(scratch.path) / 2))
    await expandArchive(archive, directory, scratchCapacity(scratch.path))
    return await use(directory, verifyPlatformUpdate(directory, trustedKey, target), scratch)
  } finally { scratch.close() }
}

export async function verifyPlatformUpdateMedia(source: PlatformUpdateSource, trustedKey: string, programRoot: string, dataRoot: string, preview = false) {
  const inspect = async (directory: string, verified: ReturnType<typeof verifyPlatformUpdate>) => {
    if (!preview) return verified
    const { previewPlatformUpdate } = await import('./platform-update-preview.mts')
    return previewPlatformUpdate(directory, verified, programRoot, dataRoot)
  }
  if ('root' in source) {
    const { target } = platformUpdateTarget(programRoot, dataRoot)
    const report = await inspect(source.root, verifyPlatformUpdate(source.root, trustedKey, target))
    if (preview && verifyPlatformUpdate(source.root, trustedKey, target).manifestSha256 !== report.manifestSha256) {
      throw new Error('平台升级制品在预览期间发生变化')
    }
    return report
  }
  return withVerifiedPlatformUpdate(source, trustedKey, programRoot, dataRoot, inspect)
}
