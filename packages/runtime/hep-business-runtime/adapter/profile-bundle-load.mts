import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export function verifyStartedProfileBundles(names: readonly string[], started: readonly string[] | undefined) {
  for (const name of names) {
    const count = started?.filter(item => item === name).length ?? 0
    if (count !== 1) throw new Error(`必要 Profile Bundle ${name} 的实际装配次数应为 1，当前为 ${count}`)
  }
}

export function verifyManagedProfileBundles(manifestPath: string, names: readonly string[], {
  managedDirectory = '/opt/dsh-managed', resolveEntry = createRequire(manifestPath).resolve, resolveBundle,
}: { managedDirectory?: string; resolveEntry?: (name: string) => string; resolveBundle?: (name: string) => string } = {}) {
  return names.map(name => {
    const error = (reason: string) => new Error(`必要 Profile Bundle ${name} ${reason}`)
    if (!packageName.test(name)) throw error('包名无效')
    const target = join(managedDirectory, name), link = join(dirname(manifestPath), 'node_modules', name)
    if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(link) !== target
      || !lstatSync(target, { throwIfNoEntry: false })?.isDirectory() || realpathSync(target) !== target
      || realpathSync(link) !== target) throw error('投影未指向受管包目录')
    let manifest: { name?: string; dsh?: { bundle?: unknown } } | undefined
    try {
      const file = join(target, 'package.json')
      if (lstatSync(file).isFile()) manifest = JSON.parse(readFileSync(file, 'utf8'))
    } catch { /* 用包身份判断给出统一错误。 */ }
    if (manifest?.name !== name || !manifest.dsh?.bundle) throw error('包名或 Bundle 声明与 Profile 不一致')
    if (resolveBundle && realpathSync(resolveBundle(name)) !== target) throw error('实际 Patch 装配未使用声明的受管包目录')
    let entry
    try { entry = realpathSync(resolveEntry(name)) }
    catch { throw error('入口无法从 Profile 解析') }
    if (!entry.startsWith(target + sep) || !lstatSync(entry).isFile()) throw error('入口不在声明的受管包目录内')
    return { name, directory: target, entry }
  })
}
