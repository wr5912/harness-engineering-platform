import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join, sep } from 'node:path'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { declarationsRoot } from '../dsh/declarations.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { candidateFiles } from '../../../host/hep-assets/contracts/candidate-files.ts'
import { installationClosure } from '../../../runtime/hep-business-runtime/adapter/runtime-packages.mjs'

type Candidate = { id: string; candidate: string; roots: string[]; rootExclusions: string[] }
type Package = { version?: string; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> }
const json = <T,>(path: string): T => JSON.parse(readFileSync(path, 'utf8'))

/** 对等包版本取自标准依赖锁和锁定版 DSH 公开安装闭包。 */
export function runtimePeerDependencyFindings(programRoot: string, candidates: Candidate[], lockedNode: Record<string, string>, mediaRoot?: string) {
  const { satisfies } = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('semver')
  const packagedDsh = mediaRoot && join(mediaRoot, bundlePaths.offline, 'dsh')
  let dsh: string | undefined
  let closure: Map<string, string> | undefined
  const versions = new Map<string, string | undefined>()
  const resolveVersion = (name: string) => {
    if (Object.hasOwn(lockedNode, name)) return lockedNode[name]
    if (versions.has(name)) return versions.get(name)
    if (!name.startsWith('@deepseek-ai/') && name !== 'react' && name !== 'react-dom') return undefined
    dsh ??= realpathSync(declarationsRoot(programRoot, readDshSourceLock(programRoot, { requireIdentity: true }), packagedDsh))
    if (name === 'react' || name === 'react-dom') {
      // 浏览器插件使用原生 Web 的 React，安装树还可能有其他依赖使用较旧的 React。
      const manifest = join(dsh, 'apps/web/node_modules', name, 'package.json')
      if (existsSync(manifest)) {
        const file = realpathSync(manifest)
        if (!file.startsWith(dsh + sep)) throw new Error(`DSH Web 依赖超出锁定安装树：${name}`)
        const version = json<Package>(file).version
        versions.set(name, version)
        return version
      }
    }
    closure ??= installationClosure(join(dsh, 'apps/cli/package.json'), [dsh])
    const installed = closure.get(name)
    const version = installed ? json<Package>(join(installed, 'package.json')).version : undefined
    versions.set(name, version)
    return version
  }

  return candidates.flatMap(({ id, candidate, roots, rootExclusions }) => {
    const manifests = candidateFiles(candidate, ['.venv', 'venv'], rootExclusions).filter(file => basename(file) === 'package.json'
      && roots.some(root => file.startsWith(root + '/')))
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
