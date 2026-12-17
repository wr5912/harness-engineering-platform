import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { managementHostBundleInputs, managementHostLink } from './management-host-bundle.mts'

export const overlayName = 'harness-platform.patch.yml'
export const profileSourcesName = 'harness-platform.sources.json'

type ProfileExtension = { id: string; output: string }
type ManagementProjection = { schemaVersion: 1; overlaySha256: string; extensions: ProfileExtension[]; inputs?: Record<string, string> }

export function validateManagementProjection(overlay: Uint8Array | string, sourceText: string): ManagementProjection {
  let source: Partial<ManagementProjection> | null
  try { source = JSON.parse(sourceText) }
  catch (error) { throw new Error(`生成的管理 Profile 装载记录格式无效。${profileSourcesName}`, { cause: error }) }
  if (source?.schemaVersion !== 1 || !Array.isArray(source.extensions)) {
    throw new Error(`生成的管理 Profile 装载记录格式无效。${profileSourcesName}`)
  }
  if (source.overlaySha256 !== createHash('sha256').update(overlay).digest('hex')) {
    throw new Error(`生成的管理 Profile SHA-256 与装载记录不一致。请重新准备平台。${overlayName}`)
  }
  return source as ManagementProjection
}

export function readManagementProjection(profile: string, program: string): ManagementProjection {
  const overlay = join(profile, overlayName), sources = join(profile, profileSourcesName)
  for (const path of [overlay, sources]) {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`缺少管理 Profile 生成文件。请先准备平台。${path}`)
    }
  }
  const projection = validateManagementProjection(readFileSync(overlay), readFileSync(sources, 'utf8'))
  const bundleInputs = Object.entries(managementHostBundleInputs(program))
  if (bundleInputs.length) {
    managementHostLink(program, readFileSync(join(profile, 'package.json'), 'utf8'), false)
    for (const [path, sha256] of bundleInputs) {
      if (projection.inputs?.[path] !== sha256) throw new Error(`管理 Host Bundle SHA-256 与装载记录不一致。请重新准备平台。${path}`)
    }
  }
  return projection
}
