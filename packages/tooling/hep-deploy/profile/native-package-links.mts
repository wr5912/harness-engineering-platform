import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, symlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deployToolDirectory, legacyDeployToolDirectory } from '../bundle-layout.mts'
import { publishStagedFile, withPublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'

import {
  nativeManagementPackages, programToolPackages, readProgramPackageManifest as manifest,
  readProgramPluginCatalog as catalog, selectedNativePlugins,
} from '../../../host/hep-context/contracts/plugin-catalog.ts'

function linkPeer(program: string, root: string, location: string, dependency: string, version: string, formerDependency?: string) {
  const link = lstatSync(location, { throwIfNoEntry: false })
  const moved = formerDependency && link?.isSymbolicLink()
    && readlinkSync(location) === relative(dirname(location), formerDependency) ? link : undefined
  const installed = !moved && existsSync(location)
  const source = installed ? location : dependency
  if (!existsSync(join(source, 'package.json')) || manifest(source).version !== version) {
    throw new Error(`${root} 需要锁定依赖 ${location.slice(root.length + '/node_modules/'.length)}@${version}；请先准备程序依赖。`)
  }
  if (installed) {
    if (formerDependency && realpathSync(location) !== realpathSync(dependency)) throw new Error(`部署工具依赖来源不明，保留原路径：${location}`)
    return
  }
  const expected = relative(dirname(location), dependency)
  if (moved) {
    withPublicationScratch(program, scratch => publishStagedFile(scratch, location, temporary => {
      symlinkSync(expected, temporary, 'dir')
    }, (temporary, destination) => {
      const current = lstatSync(destination)
      if (current.ino !== moved.ino || current.dev !== moved.dev) throw new Error(`部署工具依赖链接已变化：${location}`)
      renameSync(temporary, destination)
    }), { deferCollection: true })
    return
  }
  if (link?.isSymbolicLink()) {
    if (readlinkSync(location) !== expected) throw new Error(`插件依赖链接来源不明，保留原路径：${location}`)
    return
  }
  mkdirSync(dirname(location), { recursive: true })
  symlinkSync(expected, location, 'dir')
}

export function nativePackageLinkDeclarations(programRoot: string, development = false) {
  const roots = [...nativeManagementPackages(programRoot), ...programToolPackages(programRoot)].map(item => join(programRoot, item.directory))
  if (existsSync(join(programRoot, 'package.json'))) roots.push(programRoot)
  const runtimeRoots = new Set(selectedNativePlugins(programRoot, node => node.id.startsWith('R'))
    .map(item => join(programRoot, item.directory)))
  roots.push(...runtimeRoots)
  return roots.flatMap(root => {
    const config = manifest(root)
    // 运行包的宿主入口使用直接依赖，DSH peer 由标准 Runtime 提供。
    const peers = runtimeRoots.has(root) ? {} : config.peerDependencies
    return Object.entries({ ...(development ? config.devDependencies : {}), ...config.dependencies, ...peers })
      .map(([peer, requirement]) => ({ root, peer, requirement }))
  })
}

export function linkNativeManagementPackagePeers(programRoot: string, development = false) {
  const plan = catalog(programRoot)
  for (const { root, peer, requirement } of nativePackageLinkDeclarations(programRoot, development)) {
    if (!/^(?:@[a-z0-9-]+\/)?[a-z0-9.-]+$/.test(peer)) throw new Error(`${root} 的依赖名称无效：${peer}`)
    const internal = plan.packages[peer]
    const dependency = internal ? join(programRoot, internal) : join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules', peer)
    const version = internal && requirement === 'workspace:*' ? manifest(dependency).version : requirement
    const former = internal === deployToolDirectory ? join(programRoot, legacyDeployToolDirectory) : undefined
    linkPeer(programRoot, root, join(root, 'node_modules', peer), dependency, version, former)
  }
}

if (import.meta.main) linkNativeManagementPackagePeers(fileURLToPath(new URL('../../../../', import.meta.url)), process.argv.includes('--development'))
