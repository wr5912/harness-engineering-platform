import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const standaloneSdkAdapterPath = 'runtime/sdk-adapter'
export const standaloneSdkAdapterMount = '/opt/dsh-adapter'
export const standaloneSdkBootstrapFile = 'standalone-bootstrap.js'
const legacyAdapterFiles = [
  'prepare-verification-home.mjs', 'profile-bundles.mjs', 'runtime-environment.mts',
  'runtime-packages.mjs', 'sdk-module-links.mts', 'sdk-runner.mts', 'sdk-task.mts',
] as const

export const standaloneSdkProfileFiles = ['sdk-preset.mts', 'sdk-profile.patch.yml'] as const
const legacyAdapterWithProfileFiles = [...legacyAdapterFiles, ...standaloneSdkProfileFiles].sort()
const adapterFilesV3 = legacyAdapterWithProfileFiles.map(name =>
  name === 'profile-bundles.mjs' ? 'profile-bundles.mts' : name).sort()
const adapterFilesV4 = [...adapterFilesV3, 'sdk-control-client.mts'].sort()
const adapterFilesV5 = [...adapterFilesV4, standaloneSdkBootstrapFile].sort()
export const standaloneSdkControlPackageDirectory = 'r02'
export const standaloneSdkControlPackageFiles = [
  'contracts/binding.ts', 'lib/contracts.js', 'lib/core.js', 'lib/dsh-adapter.js', 'lib/index.js', 'package.json',
] as const
const adapterSourceFilesV6 = [...adapterFilesV4,
  'sdk-control-plugin.mts', 'sdk-control-profile.mts', 'sdk-native-model-guard.mts',
  'sdk-native-tools.mts', 'sdk-text-model-guard.mts', 'sdk-workspace-instructions-guard.mts',
].sort()
export const standaloneSdkAdapterSourceFiles = [...adapterSourceFilesV6, 'sdk-ptc-runtime.mts'].sort()
const controlPackageDirectories = [standaloneSdkControlPackageDirectory,
  `${standaloneSdkControlPackageDirectory}/contracts`, `${standaloneSdkControlPackageDirectory}/lib`]
const adapterFilesV6 = [...adapterSourceFilesV6, standaloneSdkBootstrapFile,
  ...standaloneSdkControlPackageFiles.map(file => `${standaloneSdkControlPackageDirectory}/${file}`)].sort()
const currentAdapterVersion = 7
const adapterFilesByVersion = {
  1: legacyAdapterFiles,
  2: legacyAdapterWithProfileFiles,
  3: adapterFilesV3,
  4: adapterFilesV4,
  5: adapterFilesV5,
  6: adapterFilesV6,
  7: [...adapterFilesV6, 'sdk-ptc-runtime.mts'].sort(),
} as const
export const standaloneSdkAdapterFiles = adapterFilesByVersion[currentAdapterVersion]

export interface StandaloneSdkAdapterRecord {
  schemaVersion: keyof typeof adapterFilesByVersion
  sha256: string
}

function isAdapterVersion(value: unknown): value is StandaloneSdkAdapterRecord['schemaVersion'] {
  return typeof value === 'number' && Object.hasOwn(adapterFilesByVersion, value)
}

export function describeStandaloneSdkAdapter(directory: string, schemaVersion: StandaloneSdkAdapterRecord['schemaVersion'] = currentAdapterVersion): StandaloneSdkAdapterRecord {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || realpathSync(directory) !== resolve(directory)) {
    throw new Error('SDK 适配器目录缺失或不在实体安装路径内')
  }
  const expectedFiles = adapterFilesByVersion[schemaVersion]
  const hasControlPackage = schemaVersion >= 6
  const expectedEntries = hasControlPackage ? [...expectedFiles, ...controlPackageDirectories].sort() : expectedFiles
  const entries = readdirSync(directory)
  if (hasControlPackage) {
    for (const name of controlPackageDirectories) {
      const child = join(directory, name)
      if (!lstatSync(child, { throwIfNoEntry: false })?.isDirectory()) throw new Error('SDK 适配器子目录必须是实体目录：' + name)
      entries.push(...readdirSync(child).map(entry => `${name}/${entry}`))
    }
  }
  entries.sort()
  if (entries.length !== expectedEntries.length || entries.some((name, index) => name !== expectedEntries[index])) {
    throw new Error('SDK 适配器文件集合不符')
  }
  const files = expectedFiles.map(name => {
    const file = join(directory, name)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('SDK 适配器文件必须是普通文件且不超过 2 MiB：' + name)
    if (hasControlPackage && stat.nlink !== 1) throw new Error('SDK 适配器文件不能使用硬链接：' + name)
    return [name, createHash('sha256').update(readFileSync(file)).digest('hex')]
  })
  return { schemaVersion, sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex') }
}

export function verifyStandaloneSdkAdapter(root: string, expected: unknown): string | undefined {
  const directory = join(root, standaloneSdkAdapterPath)
  if (expected === undefined) {
    if (lstatSync(directory, { throwIfNoEntry: false })) throw new Error('SDK 适配器缺少清单记录')
    return undefined
  }
  if (!expected || typeof expected !== 'object' || !('schemaVersion' in expected) || !isAdapterVersion(expected.schemaVersion)) {
    throw new Error('SDK 适配器清单版本无效')
  }
  if (!('sha256' in expected) || typeof expected.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expected.sha256)) {
    throw new Error('SDK 适配器清单摘要无效')
  }
  if (describeStandaloneSdkAdapter(directory, expected.schemaVersion).sha256 !== expected.sha256) throw new Error('SDK 适配器摘要不符')
  return directory
}

export function standaloneSdkControlPackage(root: string, expected: unknown): string {
  const directory = verifyStandaloneSdkAdapter(root, expected)
  if (!directory || (expected as StandaloneSdkAdapterRecord).schemaVersion < 6) {
    throw new Error('受控独立 SDK 需要第 6 版 SDK 适配器')
  }
  return join(directory, standaloneSdkControlPackageDirectory)
}
