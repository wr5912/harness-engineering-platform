import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { copyTree, run } from './fsutil.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'

export const dataStatePaths = ['config', '.hep/state', 'mcp/manager.json'] as const
export const isDataState = (path: string) => path === 'workspace.json'
  || dataStatePaths.some(root => path === root || path.startsWith(root + '/'))

const regenerated = ['.hep/state/build-cache', '.hep/state/cache', '.hep/state/tmp', '.hep/state/platform-service', '.hep/state/platform-runtime', '.hep/state/mcp/build-cache', '.hep/state/mcp/cache', '.hep/state/mcp/runtime', 'mcp/manager.json.lock']
const homeTransient = new Set(['.git', 'node_modules', 'cache', 'tmp', 'logs'])
export const deploymentInstanceStatePaths = ['.hep/state/instances', '.hep/state/deployment-firewall.json'] as const

/** 新部署采用用户配置和资产；源主机的容器、运行绑定及实例 HOME 不属于目标。 */
export function initializeDeploymentInstanceState(target: string): void {
  for (const path of deploymentInstanceStatePaths) rmSync(join(target, path), { recursive: true, force: true })
  const accessPath = join(target, 'config/business-access.json')
  if (existsSync(accessPath)) {
    const access = JSON.parse(readFileSync(accessPath, 'utf8'))
    if (Array.isArray(access.gateway?.instances) && access.gateway.instances.length) {
      access.gateway.instances = []
      writeFileSync(accessPath, JSON.stringify(access, null, 2) + '\n', { mode: 0o600 })
    }
  }
  const controlPath = workspaceLocalPath(target, 'business-control', 'state.json')
  if (existsSync(controlPath)) {
    const state = JSON.parse(readFileSync(controlPath, 'utf8'))
    let changed = false
    for (const key of ['instances', 'sessions', 'resources']) {
      if (state[key] && typeof state[key] === 'object' && !Array.isArray(state[key]) && Object.keys(state[key]).length) {
        state[key] = {}; changed = true
      }
    }
    for (const key of ['riskFacts', 'localRiskFacts', 'restrictions']) {
      if (state[key] && typeof state[key] === 'object' && !Array.isArray(state[key])) {
        const portable = Object.fromEntries(Object.entries<any>(state[key]).filter(([, value]) =>
          !value?.scope?.instanceId && !value?.scope?.runtimeGeneration && !value?.scope?.sessionId))
        if (Object.keys(portable).length !== Object.keys(state[key]).length) {
          state[key] = portable; changed = true
        }
      }
    }
    // events 是历史证据，不能随当前运行绑定一起清除。
    if (changed) writeFileSync(controlPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  }
}

export function copyDataState(source: string, target: string, includeHome = true, excluded: readonly string[] = [], excludeStandaloneDeployments = false): void {
  const isExcluded = (name: string) => excluded.some(root => name === root || name.startsWith(root + '/'))
  for (const path of dataStatePaths) {
    if (!existsSync(join(source, path))) continue
    rmSync(join(target, path), { recursive: true, force: true })
    copyTree(join(source, path), join(target, path), file => {
      const name = relative(source, file).split('\\').join('/')
      if (isExcluded(name) || name === managerTasksRelativePath || name.startsWith(managerTasksRelativePath + '/')) return false
      // 独立部署有自己的 HOME、镜像和容器内绝对链接，不作为平台数据再次打包；现场更新仍完整保留。
      if (excludeStandaloneDeployments && existsSync(join(file, 'manifest.json'))) {
        let manifest: any
        try { manifest = JSON.parse(readFileSync(join(file, 'manifest.json'), 'utf8')) } catch { /* 其他数据文件由原有复制流程处理。 */ }
        if (manifest?.kind === 'standalone-agent') return false
      }
      if (!includeHome && (name === '.hep/state/platform-home' || name.startsWith('.hep/state/platform-home/'))) return false
      if (regenerated.some(root => name === root || name.startsWith(root + '/'))) return false
      return !name.startsWith('.hep/state/platform-home/') || !homeTransient.has(basename(file))
    })
  }
  const tasks = join(source, managerTasksRelativePath)
  if (!excludeStandaloneDeployments && !isExcluded(managerTasksRelativePath) && existsSync(tasks)) {
    const destination = join(target, managerTasksRelativePath)
    mkdirSync(dirname(destination), { recursive: true })
    run('/bin/cp', ['-aT', '--preserve=ownership', '--', tasks, destination], { timeout: 0 })
  }
  if (!includeHome) return
  const home = managerHome(source)
  if (home === workspaceLocalPath(source, 'platform-home')) return
  const destination = workspaceLocalPath(target, 'platform-home')
  rmSync(destination, { recursive: true, force: true })
  copyTree(home, destination, path => !homeTransient.has(basename(path))
    && !isExcluded(`.hep/state/platform-home/${relative(home, path).split('\\').join('/')}`))
}
