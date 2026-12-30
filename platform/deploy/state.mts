import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { copyTree } from './fsutil.mts'
import { managerHome } from '../manager-home.mts'

export const dataStatePaths = ['config', '.local', 'mcp/.local', 'mcp/manager.json'] as const
export const isDataState = (path: string) => path === 'workspace.json'
  || dataStatePaths.some(root => path === root || path.startsWith(root + '/'))

const regenerated = ['.local/build-cache', '.local/cache', '.local/tmp', '.local/platform-service', '.local/platform-runtime',
  'mcp/.local/build-cache', 'mcp/.local/cache', 'mcp/.local/runtime', 'mcp/manager.json.lock']
const tlsStateFiles = new Set(['ca.crt', 'ca.next.crt', 'internal-ca.json', 'internal-ca.next.json', 'internal-ca.previous.json', 'certificate.json'])
const homeTransient = new Set(['.git', 'node_modules', 'cache', 'tmp', 'logs'])
export const deploymentInstanceStatePaths = ['.local/instances'] as const

/** 新部署采用用户配置和资产；源主机的容器、运行绑定及实例 HOME 不属于目标。 */
export function initializeDeploymentInstanceState(target: string): void {
  for (const path of deploymentInstanceStatePaths) rmSync(join(target, path), { recursive: true, force: true })
  rmSync(join(target, '.local/gateway-tls'), { recursive: true, force: true })
  const accessPath = join(target, 'config/business-access.json')
  if (existsSync(accessPath)) {
    const access = JSON.parse(readFileSync(accessPath, 'utf8'))
    if (Array.isArray(access.gateway?.instances) && access.gateway.instances.length) {
      access.gateway.instances = []
      writeFileSync(accessPath, JSON.stringify(access, null, 2) + '\n', { mode: 0o600 })
    }
  }
  const controlPath = join(target, '.local/business-control/state.json')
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
      if (isExcluded(name)) return false
      if (name.startsWith('.local/gateway-tls/') && !tlsStateFiles.has(name.slice('.local/gateway-tls/'.length))) return false
      // 独立部署有自己的 HOME、镜像和容器内绝对链接，不作为平台数据再次打包；现场更新仍完整保留。
      if (excludeStandaloneDeployments && existsSync(join(file, 'manifest.json'))) {
        let manifest: any
        try { manifest = JSON.parse(readFileSync(join(file, 'manifest.json'), 'utf8')) } catch { /* 其他数据文件由原有复制流程处理。 */ }
        if (manifest?.kind === 'standalone-agent') return false
      }
      if (!includeHome && (name === '.local/platform-home' || name.startsWith('.local/platform-home/'))) return false
      if (regenerated.some(root => name === root || name.startsWith(root + '/'))) return false
      return !name.startsWith('.local/platform-home/') || !homeTransient.has(basename(file))
    })
  }
  if (!includeHome) return
  const home = managerHome(source)
  if (home === join(source, '.local/platform-home')) return
  const destination = join(target, '.local/platform-home')
  rmSync(destination, { recursive: true, force: true })
  copyTree(home, destination, path => !homeTransient.has(basename(path))
    && !isExcluded(`.local/platform-home/${relative(home, path).split('\\').join('/')}`))
}
