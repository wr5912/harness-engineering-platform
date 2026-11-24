import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const registry = new URL('./entries.json', import.meta.url)
export type WorkspaceExtension = { id: string; path?: string; entry?: string }

export function extensionEntry(id: string, targetRoot?: string) {
  const root = targetRoot ?? (process.env.HARNESS_PROGRAM_ROOT || join(dirname(fileURLToPath(import.meta.url)), '../..'))
  const entries = JSON.parse(readFileSync(targetRoot ? join(root, 'platform/extensions/entries.json') : registry, 'utf8')) as Record<string, string>
  return join(root, entries[id] ?? `platform/extensions/${id}/build.mjs`)
}

function relativeEntry(dataRoot: string, entry: unknown) {
  if (typeof entry !== 'string' || !entry || isAbsolute(entry)) throw new Error('工作区扩展 entry 必须是数据根内的相对路径')
  const parts = entry.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) throw new Error('工作区扩展 entry 路径无效')
  const root = resolve(dataRoot)
  const target = resolve(root, entry)
  if (target !== root && !target.startsWith(root + '/')) throw new Error('工作区扩展 entry 超出数据根')
  return target
}

export function resolveWorkspaceExtensionEntry(programRoot: string | undefined, dataRoot: string | undefined, extension: WorkspaceExtension) {
  if (extension.entry !== undefined) {
    if (!dataRoot) throw new Error(`工作区扩展 ${extension.id} 声明了数据入口但缺少数据根`)
    return relativeEntry(dataRoot, extension.entry)
  }
  return extensionEntry(extension.id, programRoot)
}
