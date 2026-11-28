import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

/** 保证选中的 Bundle 通过 Profile 原生查找命中受管包的实际入口。 */
export function verifyManagedProfileBundles(manifestPath, names, {
  managedDirectory = '/opt/dsh-managed', resolveEntry = createRequire(manifestPath).resolve,
} = {}) {
  return names.map(name => {
    const error = reason => new Error(`必要 Profile Bundle ${name} ${reason}`)
    if (!packageName.test(name)) throw error('包名无效')
    const target = join(managedDirectory, name), link = join(dirname(manifestPath), 'node_modules', name)
    if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(link) !== target
      || !lstatSync(target, { throwIfNoEntry: false })?.isDirectory() || realpathSync(target) !== target
      || realpathSync(link) !== target) throw error('投影未指向受管包目录')
    let manifest
    try {
      const file = join(target, 'package.json')
      if (lstatSync(file).isFile()) manifest = JSON.parse(readFileSync(file, 'utf8'))
    } catch { /* 用包身份判断给出统一错误。 */ }
    if (manifest?.name !== name || !manifest.dsh?.bundle) throw error('包名或 Bundle 声明与 Profile 不一致')
    let entry
    try { entry = realpathSync(resolveEntry(name)) }
    catch { throw error('入口无法从 Profile 解析') }
    if (!entry.startsWith(target + sep) || !lstatSync(entry).isFile()) throw error('入口不在声明的受管包目录内')
    return { name, directory: target, entry }
  })
}
