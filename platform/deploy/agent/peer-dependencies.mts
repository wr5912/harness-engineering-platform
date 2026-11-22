import { globSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { declarationsRoot, readDshLock } from '../../dsh/source.mts'
import { candidateFiles } from '../../plugin/src/tasks/files.ts'
import { installationClosure } from '../../../runtime/adapters/dsh-container/runtime-packages.mjs'

type Candidate = { id: string; candidate: string; extra?: string }
type Package = { version?: string; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> }
const json = <T,>(path: string): T => JSON.parse(readFileSync(path, 'utf8'))

/** 对等包版本取自标准依赖锁和锁定版 DSH 公开安装闭包。 */
export function runtimePeerDependencyFindings(programRoot: string, candidates: Candidate[], lockedNode: Record<string, string>) {
  const { satisfies } = createRequire(join(programRoot, 'platform/plugin/package.json'))('semver')
  let dsh: string | undefined
  let closure: Map<string, string> | undefined
  const versions = new Map<string, string | undefined>()
  const resolveVersion = (name: string) => {
    if (Object.hasOwn(lockedNode, name)) return lockedNode[name]
    if (versions.has(name)) return versions.get(name)
    if (!name.startsWith('@deepseek-ai/') && name !== 'react' && name !== 'react-dom') return undefined
    dsh ??= realpathSync(declarationsRoot(programRoot, readDshLock(programRoot)))
    closure ??= installationClosure(join(dsh, 'apps/cli/package.json'), [dsh])
    const installed = closure.get(name)
    let version = installed ? json<Package>(join(installed, 'package.json')).version : undefined
    if (!version && (name === 'react' || name === 'react-dom')) {
      const browser = new Set(globSync(`node_modules/.pnpm/${name}@*/node_modules/${name}/package.json`, { cwd: dsh })
        .map(file => json<Package>(join(dsh!, file)).version).filter(Boolean))
      if (browser.size === 1) version = [...browser][0]
    }
    versions.set(name, version)
    return version
  }

  return candidates.flatMap(({ id, candidate, extra }) => {
    const roots = ['dsh/managed/', 'dsh/workspace/', ...(extra ? [extra + '/'] : [])]
    const manifests = candidateFiles(candidate, ['.venv', 'venv']).filter(file => basename(file) === 'package.json'
      && roots.some(root => file.startsWith(root)))
    return manifests.flatMap(file => {
      const pkg = json<Package>(join(candidate, file))
      return Object.entries(pkg.peerDependencies ?? {}).flatMap(([name, range]) => {
        const version = resolveVersion(name)
        if (!version && pkg.peerDependenciesMeta?.[name]?.optional) return []
        if (version && satisfies(version, range, { includePrerelease: true })) return []
        return [{ path: `${id}/${file}`, message: `C-DEP-03 ${name} 要求 ${range}，锁定 Runtime ${version ?? '未提供'}` }]
      })
    })
  })
}
