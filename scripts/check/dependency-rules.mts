import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pnpmInstalledLockMatches } from '../../packages/tooling/hep-deploy/build/pnpm-lock.mts'
import type { Check } from './types.mts'

export const mcpDependencyCheck: Check = {
  id: 'C-DEP-01', mode: 'block', scope: 'files', points: ['B'],
  async run() {
    const { checkBusinessMcpDependencies } = await import('../../packages/tooling/hep-deploy/build/runtime-bundles.mts')
    try {
      await checkBusinessMcpDependencies()
      return []
    } catch (error) {
      return [{ path: 'packages/tooling/hep-deploy/build/business-boundary.mts', message: (error as Error).message }]
    }
  },
}

export const peerDependencyCheck: Check = {
  id: 'C-DEP-03', mode: 'block', scope: 'files', points: ['B'],
  async run(context) {
    const [{ checkRuntimePeerDependencies }, { defaultAssetRoot }] = await Promise.all([
      import('../../packages/tooling/hep-deploy/agent/dependencies.mts'), import('../../packages/host/hep-context/contracts/paths.ts'),
    ])
    return checkRuntimePeerDependencies(context.root, defaultAssetRoot())
  },
}

export const runtimeDependencyScopeCheck: Check = {
  id: 'C-DEP-06', mode: 'block', scope: 'files', points: ['B'],
  async run({ root }) {
    const [{ runtimeBuildDependencySelection }, { defaultAssetRoot }] = await Promise.all([
      import('../../packages/tooling/hep-deploy/agent/dependencies.mts'), import('../../packages/host/hep-context/contracts/paths.ts'),
    ])
    try {
      runtimeBuildDependencySelection(root, defaultAssetRoot())
      return []
    } catch (error) {
      return [{ path: 'packages/tooling/hep-deploy/agent/dependencies.mts', message: (error as Error).message }]
    }
  },
}

const pnpmProjects = ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']

function frozenPnpmFindings(root: string, path: string, parse: (value: string) => { packages?: Record<string, unknown> }) {
  const source = join(root, path, 'pnpm-lock.yaml')
  const store = join(root, path, 'node_modules/.pnpm')
  const effective = join(store, 'lock.yaml')
  if (!existsSync(effective)) return [{ path, message: '缺少 pnpm 安装锁，请先按仓库锁离线安装' }]
  const lock = readFileSync(source, 'utf8')
  if (!pnpmInstalledLockMatches(lock, readFileSync(effective, 'utf8'), parse)) return [{ path, message: 'pnpm 已安装依赖与仓库锁不一致' }]
  const packages = new Set(Object.keys(parse(lock).packages ?? {}))
  return readdirSync(store, { withFileTypes: true }).flatMap(entry => {
    const name = /^(@?[^@]+)@/.exec(entry.name)?.[1].replace('+', '/')
    if (!entry.isDirectory() || !name) return []
    const pkg = join(store, entry.name, 'node_modules', name, 'package.json')
    if (!existsSync(pkg)) return [{ path, message: `pnpm 安装目录缺少包声明 ${entry.name}` }]
    const { name: actual, version } = JSON.parse(readFileSync(pkg, 'utf8'))
    const identity = `${actual}@${version}`
    return packages.has(identity) ? [] : [{ path, message: `pnpm 安装包含当前锁之外的包 ${identity}` }]
  })
}

function inspectPnpmProjects(root: string) {
  const { parse } = createRequire(join(root, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('yaml')
  return pnpmProjects.flatMap(path => frozenPnpmFindings(root, path, parse))
}

export const pnpmLockCheck: Check = {
  id: 'C-DEP-04', mode: 'block', scope: 'files', points: ['B'],
  run: ({ root }) => inspectPnpmProjects(root),
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const issues = inspectPnpmProjects(resolve(process.argv[2] ?? process.cwd()))
    if (issues.length) throw new Error(issues.map(({ path, message }) => `${path} ${message}`).join('\n'))
    const { checkBusinessMcpDependencies } = await import('../../packages/tooling/hep-deploy/build/runtime-bundles.mts')
    await checkBusinessMcpDependencies()
    console.error('C-DEP-01 和 C-DEP-04 通过')
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 2
  }
}
