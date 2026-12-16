import { lstatSync, readlinkSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { sha256File } from './sha256-file.ts'

export type EntryType = 'file' | 'symlink'

export interface FileEntry {
  path: string
  type: EntryType
  sha256?: string
  target?: string
  mode?: number
}

function walk(root: string, current: string, entries: FileEntry[], skip: Set<string>): void {
  for (const name of readdirSync(current).sort()) {
    if (skip.has(name)) continue
    const absolute = join(current, name)
    const stat = lstatSync(absolute)
    const path = relative(root, absolute).split(sep).join('/')
    if (stat.isSymbolicLink()) {
      entries.push({ path, type: 'symlink', target: readlinkSync(absolute) })
    } else if (stat.isFile()) {
      entries.push({ path, type: 'file', sha256: sha256File(absolute), mode: stat.mode & 0o777 })
    } else if (stat.isDirectory()) {
      walk(root, absolute, entries, skip)
    }
  }
}

export function collectEntries(root: string, skipNames: string[] = []): FileEntry[] {
  const entries: FileEntry[] = []
  walk(root, root, entries, new Set(skipNames))
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}
