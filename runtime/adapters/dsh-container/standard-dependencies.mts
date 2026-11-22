import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { runtimeDependenciesForRole } from './runtime-role.mts'
import type { RuntimeRole } from './runtime-role.mts'

/** 实例准备和独立导出共用标准镜像的依赖锁。 */
export function standardDependencies(programRoot: string, role: RuntimeRole = 'standalone') {
  const directory = join(programRoot, 'runtime/adapters/dsh-container/standalone-deps')
  const manifest = existsSync(join(directory, 'package.json')) ? JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) : {}
  const catalog = runtimeDependenciesForRole(manifest.dependencies ?? {}, role)
  const { satisfies } = createRequire(join(programRoot, 'platform/plugin/package.json'))('semver')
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
