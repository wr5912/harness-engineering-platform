import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { copyTree } from './fsutil.mts'
import { workspaceLocalPath, workspaceLocalRelativePath } from '../../host/hep-context/contracts/paths.ts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { contract } from '../../host/hep-context/contracts/directory-layout.ts'

export const dataStatePaths = ['config', '.hep/state', 'mcp/manager.json'] as const
export const isDataState = (path: string) => path === 'workspace.json'
  || dataStatePaths.some(root => path === root || path.startsWith(root + '/'))

export type StateCopySource = { path: string; source: string; filter?: (file: string) => boolean }

export function programStateSource(prefix: string): StateCopySource | undefined {
  const source = workspaceLocalPath(prefix)
  if (!existsSync(source)) return
  const regenerated = new Set(['installation.json', 'applied-platform.json', 'applied-components.json', 'component-updates', 'sdk-control']
    .map(name => join(source, name)))
  return { path: workspaceLocalRelativePath(), source, filter: file => !regenerated.has(file) }
}

const regenerated = ['.hep/state/build-cache', '.hep/state/business-sources', '.hep/state/cache', '.hep/state/tmp', '.hep/state/platform-service', '.hep/state/platform-runtime', '.hep/state/mcp/build-cache', '.hep/state/mcp/cache', '.hep/state/mcp/runtime', 'mcp/manager.json.lock']
export const deploymentInstanceStatePaths = [
  '.hep/state/instances', '.hep/state/instance-operations', '.hep/state/business-control',
  '.hep/state/external-instances', '.hep/state/deployment-firewall.json',
] as const

const runtimeImages = '.hep/state/artifacts/runtime-images'
export const platformHostStatePaths = [runtimeImages, relative(contract.repositories.data, contract.gc.receiptDirectories.workspace)] as const

const retiredGatewayDirectory = '.hep/state/business-control-mock'
export const retiredDataStatePaths = [
  '.hep/state/runtime-images', '.hep/state/agent-access', '.hep/state/external-instances/records',
  '.hep/state/image-build', retiredGatewayDirectory, '.hep/state/sdk-operations', '.hep/state/platform-home',
] as const

function requireCurrentStateReferences(source: string) {
  const accessPath = join(source, 'config/business-access.json')
  if (!existsSync(accessPath)) return
  const secret = JSON.parse(readFileSync(accessPath, 'utf8'))?.gateway?.sharedSecretFile
  if (typeof secret === 'string' && resolve(source, secret) === resolve(source, retiredGatewayDirectory, 'gateway-secret.bin')) {
    throw new Error('业务网关配置引用退役目录。请为当前站点配置有效的凭据路径。')
  }
}

function clearInstanceAccessBindings(path: string) {
  if (!existsSync(path)) return
  const access = JSON.parse(readFileSync(path, 'utf8'))
  const gatewayBindings = Array.isArray(access.gateway?.instances) && access.gateway.instances.length > 0
  const externalBindings = Array.isArray(access.externalInstances) && access.externalInstances.length > 0
  if (!gatewayBindings && !externalBindings) return
  if (gatewayBindings) access.gateway.instances = []
  if (externalBindings) access.externalInstances = []
  writeFileSync(path, JSON.stringify(access, null, 2) + '\n', { mode: 0o600 })
}

function preserveExternalAgentDeclarations(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile()) throw Error('外接登记配置须为普通文件')
  const raw = readFileSync(path, 'utf8')
  const registry = raw ? JSON.parse(raw) : { schemaVersion: 1, agents: [], instances: [] }
  if (registry?.schemaVersion !== 1 || !Array.isArray(registry.agents)
      || !Array.isArray(registry.instances) || (registry.requests !== undefined && !Array.isArray(registry.requests))) {
    throw Error('外接登记配置格式无效')
  }
  if (!registry.instances.length && registry.requests?.length === 0) return
  // 新工作区只保留逻辑智能体声明，空登记使用数据库初始化所需的完整结构。
  writeFileSync(path, JSON.stringify({ ...registry, instances: [], requests: [] }, null, 2) + '\n', { mode: 0o600 })
}

/** 新部署采用用户配置和资产；目标主机自行建立容器、运行绑定及实例 HOME。 */
export function initializeDeploymentInstanceState(target: string): void {
  for (const path of deploymentInstanceStatePaths) rmSync(join(target, path), { recursive: true, force: true })
  preserveExternalAgentDeclarations(join(target, 'config/external-instances.json'))
  clearInstanceAccessBindings(join(target, 'config/business-access.json'))
}

function inPaths(path: string, roots: readonly string[]) {
  return roots.some(root => path === root || path.startsWith(root + '/'))
}

export function dataStateSources(source: string, excluded: readonly string[] = [], excludeStandaloneDeployments = false): StateCopySource[] {
  requireCurrentStateReferences(source)
  const omitted = [...regenerated, managerTasksRelativePath, ...retiredDataStatePaths, ...excluded]
  function include(file: string) {
    const name = relative(source, file).split('\\').join('/')
    if (inPaths(name, omitted)) return false
    // 独立部署仅在现场更新时保留。
    if (excludeStandaloneDeployments && existsSync(join(file, 'manifest.json'))) {
      let manifest: any
      try { manifest = JSON.parse(readFileSync(join(file, 'manifest.json'), 'utf8')) } catch { /* 其他数据按原路径处理。 */ }
      return manifest?.kind !== 'standalone-agent'
    }
    return true
  }
  return dataStatePaths.map(path => ({ path, source: join(source, path), filter: include }))
    .filter(entry => existsSync(entry.source))
}

export function copyDataState(source: string, target: string, excluded: readonly string[] = [], excludeStandaloneDeployments = false): void {
  for (const entry of dataStateSources(source, excluded, excludeStandaloneDeployments)) {
    const destination = join(target, entry.path)
    rmSync(destination, { recursive: true, force: true })
    copyTree(entry.source, destination, entry.filter)
  }
}
