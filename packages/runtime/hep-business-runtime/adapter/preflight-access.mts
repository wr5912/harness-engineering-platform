import { lstatSync, readdirSync, type Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const runtimeUser = 1000
const runtimeGroup = 1000

function allows(path: string, info: Stats, mask: number) {
  if (info.isSymbolicLink()) throw new Error(`symlinked mount path: ${path}`)
  const shift = info.uid === runtimeUser ? 6 : info.gid === runtimeGroup ? 3 : 0
  return ((info.mode >> shift) & mask) === mask
}

export function checkMountSource(path: string, { writable = false } = {}) {
  const root = resolve(path), ancestors: string[] = []
  for (let ancestor = dirname(root); ; ancestor = dirname(ancestor)) {
    ancestors.push(ancestor)
    if (dirname(ancestor) === ancestor) break
  }
  for (const ancestor of ancestors.reverse()) {
    if (!allows(ancestor, lstatSync(ancestor), 1)) throw new Error(`UID/GID 1000:1000 cannot traverse host directory: ${ancestor}`)
  }
  const mask = writable ? 7 : 5, info = lstatSync(root)
  if (!allows(root, info, mask) || !info.isDirectory()) {
    throw new Error(`UID/GID 1000:1000 lacks ${writable ? 'read/write/traverse' : 'read/traverse'} on mount source: ${root}`)
  }
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const name of readdirSync(directory)) {
      const child = join(directory, name), entry = lstatSync(child)
      if (entry.isDirectory()) {
        if (!allows(child, entry, mask)) throw new Error(`UID/GID 1000:1000 cannot access mounted directory: ${child}`)
        pending.push(child)
      } else if (!allows(child, entry, 4) || !entry.isFile()) throw new Error(`UID/GID 1000:1000 cannot read mounted file: ${child}`)
    }
  }
}

if (import.meta.main) {
  try {
    const roots = process.argv.slice(2)
    if (roots.length !== 3) throw new Error('用法：preflight-access.mts WORKSPACE PRESETS MANAGED')
    for (const root of roots) checkMountSource(root)
  } catch (error) {
    console.error(`DSH mount access preflight failed: ${(error as Error).message}`)
    process.exitCode = 1
  }
}
