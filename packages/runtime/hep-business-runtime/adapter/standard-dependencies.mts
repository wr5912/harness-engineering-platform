import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const adapterDirectory = (programRoot: string) => join(programRoot, 'packages/runtime/hep-business-runtime/adapter')
const lockDirectory = (programRoot: string) => join(adapterDirectory(programRoot), 'standalone-deps')

export function runtimePackageProbeSource(programRoot: string, script: string) {
  const source = readFileSync(join(adapterDirectory(programRoot), 'runtime-packages.mjs'))
  const moduleUrl = 'data:text/javascript;base64,' + source.toString('base64')
  return 'const runtimePackages = await import(' + JSON.stringify(moduleUrl) + ');\n' + script
}

export function readStandardRuntimeNodeLock(programRoot: string): Record<string, string> {
  const directory = lockDirectory(programRoot)
  const declared = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).dependencies
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'))
  for (const [name, version] of Object.entries(declared)) {
    const item = lock.packages?.['node_modules/' + name]
    if (lock.packages?.['']?.dependencies?.[name] !== version || item?.version !== version || !item.integrity) {
      throw new Error(`标准 Runtime 依赖锁不一致或缺少完整性摘要：${name}@${version}`)
    }
  }
  return declared
}

type Satisfies = (version: string, range: string, options: { includePrerelease: boolean }) => boolean

function runtimeSatisfies(programRoot: string): Satisfies {
  return createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('semver').satisfies
}

/** 实例准备、独立导出和仓库检查共用标准镜像的依赖锁。 */
export function standardDependencies(programRoot: string, satisfies = runtimeSatisfies(programRoot)) {
  const directory = lockDirectory(programRoot)
  const manifest = existsSync(join(directory, 'package.json')) ? JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) : {}
  const catalog = manifest.dependencies ?? {}
  const normalize = (line: string) => line.split(' --hash=')[0].trim().toLowerCase().replace(/[-_.]+/g, '_')
  const python = new Set((existsSync(join(directory, 'requirements.txt')) ? readFileSync(join(directory, 'requirements.txt'), 'utf8') : '').split(/\r?\n/)
    .filter(line => line.trim() && !line.trim().startsWith('#')).map(normalize))
  return {
    node(manifest: Record<string, any>, names = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      const required = (name: string) => manifest.dependencies?.[name] ?? manifest.optionalDependencies?.[name] ?? manifest.peerDependencies?.[name] ?? ''
      return names.filter(name => !catalog[name] || !satisfies(catalog[name], required(name), { includePrerelease: true }))
        .map(name => `${name}（声明 ${required(name) || '缺失'}，标准镜像 ${catalog[name] ?? '未包含'}）`)
    },
    python(requirements: string[]) { return requirements.filter(line => !python.has(normalize(line))) },
  }
}
