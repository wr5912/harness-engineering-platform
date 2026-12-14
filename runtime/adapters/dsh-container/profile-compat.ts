import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { linkManagedProfileBundles, managedProfileBundles } from './profile-bundles.mjs'

const legacyBundle = '@deepseek-ai/dsh-experimental-schedule-bundle'
const businessDefaults = '@hep/business-web-defaults'

/** 生成实例 Web Profile 的运行清单，保留业务来源原文件。 */
export function projectProfile(source: string, target: string, businessWeb = false): string {
  const original = readFileSync(source)
  const manifest = JSON.parse(original.toString('utf8'))
  const configured = manifest.dsh?.profile?.bundles
  if (!businessWeb && !Array.isArray(configured)) return source
  const bundles = configured ?? []
  const legacyCount = bundles.filter((entry: unknown) => entry === legacyBundle).length
  if (!businessWeb && !legacyCount) return source
  if (legacyCount > 1) {
    throw new Error('Legacy Schedule bundle occurs more than once')
  }
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles = bundles.filter((entry: string) => entry !== legacyBundle && entry !== businessDefaults)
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--profile-bundles') {
    const manifest = JSON.parse(readFileSync(process.argv[3], 'utf8'))
    const names = managedProfileBundles(manifest)
    const defaults = manifest.dsh?.profile?.bundles?.includes(businessDefaults)
    if (defaults && !names.includes(businessDefaults)) names.push(businessDefaults)
    const nativeRoot = process.argv[5]
    const links = nativeRoot ? Object.entries(manifest.dependencies ?? {}).filter(([name, reference]) =>
      /^[a-z0-9][a-z0-9._-]*$|^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name)
      && manifest.dsh?.profile?.bundles?.includes(name) && reference === 'link:./harness-bundle')
      .map(([name]) => [name, nativeRoot]) : []
    const targets = [
      ...(nativeRoot ? names.filter(name => name !== businessDefaults).map(name => [name, join(nativeRoot, 'plugins', name)]) : []),
      ...(defaults ? [[businessDefaults, '/opt/dsh-adapter/business-web-defaults']] : []),
      ...links,
    ]
    if (names.length || targets.length) {
      const key = createHash('sha256').update(JSON.stringify(nativeRoot ? targets : names)).digest('hex').slice(0, 16)
      const directory = join(process.argv[4], key)
      if (!nativeRoot) linkManagedProfileBundles(directory, names.filter(name => name !== businessDefaults))
      for (const [name, source] of targets) {
        const link = join(directory, name)
        mkdirSync(dirname(link), { recursive: true })
        try {
          symlinkSync(source, link, 'dir')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || readlinkSync(link) !== source) throw error
        }
      }
      console.log(JSON.stringify({ directory: existsSync(directory) ? directory : undefined, names }))
    } else console.log('{}')
  } else {
    console.log(process.argv[2] === '--managed'
      ? projectManagedPatch(process.argv[3], process.argv[4])
      : projectProfile(process.argv[2], process.argv[3], process.argv[4] === '--business-web-defaults'))
  }
}
