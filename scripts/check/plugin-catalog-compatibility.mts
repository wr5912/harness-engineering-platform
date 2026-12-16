import { posix } from 'node:path'
import { isNativeSourceContract, nativeRuntimeExportPath } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import type { Context, Finding } from './types.mts'

export const aggregateManifest = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
export const aggregatePackage = '@harness-engineering-platform/harness-platform'

type Manifest = { name?: string; exports?: Record<string, unknown>; compatibilitySources?: unknown }
type PackageEntry = { directory: string; manifest: Manifest }
type Packages = ReadonlyMap<string, PackageEntry | undefined>

const oldSupportSource = /^packages\/tooling\/hep-deploy\/platform-support\/plugin\/src\/support\/([a-z0-9-]+)\.ts$/
const publicPluginSubpath = /^@harness-engineering-platform\/hep-[a-z0-9-]+\/[a-z][a-z0-9-]*$/
const namedForward = /^([A-Za-z_$][\w$]*)(?: as ([A-Za-z_$][\w$]*))?$/

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function compatibleRetiredKeys(retired: ReadonlyMap<string, string>) {
  const expected = new Set<string>()
  for (const path of retired.keys()) {
    const name = oldSupportSource.exec(path)?.[1]
    if (name && !retired.has(`${aggregatePackage}/${name}`) && !retired.has(`packages/tooling/hep-deploy/platform-support/plugin/lib/support-${name}.js`)) expected.add(`./${name}`)
  }
  return expected
}

function forwardDeclaration(value: unknown) {
  const declaration = record(value)
  if (!declaration || Object.keys(declaration).length !== 2) return
  const { from, exports } = declaration
  if (typeof from !== 'string' || !publicPluginSubpath.test(from) || !Array.isArray(exports) || !exports.length) return
  const names = exports.map(name => {
    const parts = typeof name === 'string' ? namedForward.exec(name) : null
    return parts?.[2] ?? parts?.[1]
  })
  if (names.every(name => name !== undefined)) return { from, names }
}

function publicEntrySource(entry: PackageEntry | undefined, key: string) {
  if (!entry) return
  const target = nativeRuntimeExportPath(entry.manifest.exports?.[key])
  if (isNativeSourceContract(key, target)) return posix.join(entry.directory, target)
  const compiled = /^\.\/lib\/([a-z0-9-]+)\.js$/.exec(target ?? '')?.[1]
  if (compiled) return posix.join(entry.directory, 'src', `${compiled}.ts`)
}

function hasPublicSource(from: string, packages: Packages, read: Context['read']) {
  const split = from.lastIndexOf('/')
  const source = publicEntrySource(packages.get(from.slice(0, split)), '.' + from.slice(split))
  return source && read(source)
}

function bridgeIssue(key: string, manifest: Manifest, declaration: unknown, packages: Packages, read: Context['read']) {
  if (manifest.exports?.[key] !== `./lib/support-${key.slice(2)}.js`) return `兼容包须继续公开 ${key} 的原制品入口`
  if (!Array.isArray(declaration) || !declaration.length) return `compatibilitySources 须为 ${key} 登记非空的具名转发数组`
  const forwards = declaration.map(forwardDeclaration)
  if (!forwards.every(forward => forward !== undefined)) return `compatibilitySources 的 ${key} 须按所属包公开子出口和具名导出转发`
  if (new Set(forwards.map(forward => forward.from)).size !== forwards.length) return `compatibilitySources 的 ${key} 重复声明同一公开子出口`
  const names = forwards.flatMap(forward => forward.names)
  if (new Set(names).size !== names.length) return `compatibilitySources 的 ${key} 含重复导出目标`
  const missing = forwards.find(forward => !hasPublicSource(forward.from, packages, read))
  if (missing) return `${key} 的 ${missing.from} 缺少可用的所属包公开源码出口`
}

export function compatibilitySourceFindings(manifest: Manifest | undefined, packages: Packages,
  read: Context['read'], registered: boolean, retired: ReadonlyMap<string, string>): Finding[] {
  if (!manifest || (!registered && manifest.name !== aggregatePackage)) return []
  const declarations = record(manifest.compatibilitySources)
  if (manifest.compatibilitySources !== undefined && !declarations) {
    return [{ path: aggregateManifest, message: 'compatibilitySources 须为退役源码对应出口的对象' }]
  }
  const expected = compatibleRetiredKeys(retired)
  const findings = Object.keys(declarations ?? {}).filter(key => !expected.has(key))
    .map(key => ({ path: aggregateManifest, message: `compatibilitySources 未允许声明 ${key}` }))
  for (const key of expected) {
    const message = bridgeIssue(key, manifest, declarations?.[key], packages, read)
    if (message) findings.push({ path: aggregateManifest, message })
  }
  return findings
}
