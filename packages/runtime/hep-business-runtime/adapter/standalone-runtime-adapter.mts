import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileSnapshot } from './tree-digest.mjs'

export function requireNativeStandaloneManifest(value: unknown) {
  const manifest = value as { kind?: unknown; schemaVersion?: unknown; source?: { paths?: { home?: unknown } } } | null
  if (manifest?.kind !== 'standalone-agent' || manifest.schemaVersion !== 3 || manifest.source?.paths?.home !== 'harness/dsh-home') {
    throw new Error('此目录使用旧版独立运行包，请重新导出安装原生 dsh-home Harness')
  }
}

export const standaloneRuntimeAdapterPath = 'runtime/adapter'

export function standaloneRuntimeAdapterDigest(directory: string): string {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || realpathSync(directory) !== resolve(directory)) {
    throw new Error('独立运行适配制品必须位于实体安装目录')
  }
  return fileSnapshot(directory).tree_sha256
}

export function verifyStandaloneRuntimeAdapter(root: string, expected: unknown) {
  const directory = join(root, standaloneRuntimeAdapterPath)
  if (expected === undefined && !lstatSync(directory, { throwIfNoEntry: false })) return undefined
  if (typeof expected !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expected) || standaloneRuntimeAdapterDigest(directory) !== expected) {
    throw new Error('独立运行适配制品摘要与安装清单不符')
  }
  return directory
}
