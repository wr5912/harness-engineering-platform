import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const registry = new URL('./entries.json', import.meta.url)
export function extensionEntry(id: string, targetRoot?: string) {
  const root = targetRoot ?? (process.env.HARNESS_PROGRAM_ROOT || join(dirname(fileURLToPath(import.meta.url)), '../..'))
  const entries = JSON.parse(readFileSync(targetRoot ? join(root, 'platform/extensions/entries.json') : registry, 'utf8')) as Record<string, string>
  return join(root, entries[id] ?? `platform/extensions/${id}/build.mjs`)
}
