import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { withPhysicalDirectory } from '../../../host/hep-context/contracts/directory-layout.ts'
import { compatibleProfileBundles, legacyScheduleBundle, linkManagedProfileBundles, linkProfileBundle, managedProfileBundles, nativeProfileBundle } from './profile-bundles.mts'

const businessDefaults = '@hep/business-web-defaults'

/** 生成实例 Web Profile 的运行清单，保留业务来源原文件。 */
export function projectProfile(source: string, target: string, businessWeb = false): string {
  const original = readFileSync(source)
  const manifest = JSON.parse(original.toString('utf8'))
  const configured = manifest.dsh?.profile?.bundles
  if (!businessWeb && !Array.isArray(configured)) return source
  const bundles = configured ?? []
  if (!businessWeb && !bundles.includes(legacyScheduleBundle)) return source
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles = compatibleProfileBundles(bundles).filter((entry: string) => entry !== businessDefaults)
  if (businessWeb) manifest.dsh.profile.bundles.push(businessDefaults)
  const projected = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(target)) chmodSync(target, 0o644)
  writeFileSync(target, projected, { mode: 0o444 })
  chmodSync(target, 0o444)
  const digest = (value: Buffer) => `sha256:${createHash('sha256').update(value).digest('hex')}`
  const origin = join(dirname(target), 'origin.json')
  if (existsSync(origin)) chmodSync(origin, 0o644)
  writeFileSync(origin, `${JSON.stringify({
    source, source_sha256: digest(original), projected_sha256: digest(projected),
    rule: businessWeb ? 'business-web-defaults-v1' : 'experimental-schedule-to-native-v1',
    note: 'Generated runtime projection; edit the original Candidate, not this file.',
  }, null, 2)}\n`, { mode: 0o444 })
  return target
}

/** 旧前台委派的配置正文保持原字节，只替换已退役模块的运行入口。 */
export function projectManagedPatch(source: string, target: string): string {
  const original = readFileSync(source)
  const text = original.toString('utf8')
  if (!/\b(?:persona|toolFilter):/.test(text)) return source
  const projected = text.replace(/^([ \t]*name:[ \t]*)(['"]?)@deepseek-ai\/dsh-tool-subagent\2[ \t]*$/gm,
    '$1/opt/dsh-adapter/schedule-compat/delegate.ts')
  if (projected === text) return source
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(target)) chmodSync(target, 0o644)
  writeFileSync(target, projected, { mode: 0o444 })
  chmodSync(target, 0o444)
  const digest = (value: Buffer | string) => `sha256:${createHash('sha256').update(value).digest('hex')}`
  const origin = join(dirname(target), 'managed-origin.json')
  if (existsSync(origin)) chmodSync(origin, 0o644)
  writeFileSync(origin, `${JSON.stringify({ source, source_sha256: digest(original),
    projected_sha256: digest(projected), rule: 'foreground-delegate-to-native-preset-v1' }, null, 2)}\n`)
  chmodSync(origin, 0o444)
  return target
}

function prepareMountedModuleDirectory(path: string) {
  mkdirSync(path, { recursive: true })
  withPhysicalDirectory(resolve(path), anchor => {
    if ((statSync(anchor).mode & 0o777) !== 0o755) chmodSync(anchor, 0o755)
  })
}

export function projectProfileBundles(profile: string, target: string, nativeBundle?: string): { directory?: string; names?: string[] } {
  const manifest = JSON.parse(readFileSync(profile, 'utf8'))
  const managed = managedProfileBundles(manifest)
  const defaults = manifest.dsh?.profile?.bundles?.includes(businessDefaults)
  const local = nativeBundle ? { name: nativeProfileBundle(manifest), directory: nativeBundle } : undefined
  const names = [...new Set([...managed, ...(defaults ? [businessDefaults] : []), ...(local ? [local.name] : [])])]
  if (!names.length) return {}
  const identity = local ? { names, local } : names
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16)
  const directory = join(target, key)
  // 只读挂载需允许容器用户遍历链接目录，宿主暂存及 HOME 仍由各自目录合同管理。
  prepareMountedModuleDirectory(directory)
  const scopes = new Set(names.filter(name => name.startsWith('@')).map(dirname))
  for (const scope of scopes) prepareMountedModuleDirectory(join(directory, scope))
  linkManagedProfileBundles(directory, managed.filter(name => name !== businessDefaults), local && join(local.directory, 'plugins'))
  if (local) linkProfileBundle(directory, local.name, local.directory)
  if (defaults) linkProfileBundle(directory, businessDefaults, '/opt/dsh-adapter/business-web-defaults')
  return { directory, names }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--profile-bundles') console.log(JSON.stringify(projectProfileBundles(process.argv[3], process.argv[4])))
  else {
    console.log(process.argv[2] === '--managed'
      ? projectManagedPatch(process.argv[3], process.argv[4])
      : projectProfile(process.argv[2], process.argv[3], process.argv[4] === '--business-web-defaults'))
  }
}
