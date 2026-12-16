import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { copyTree, run } from './fsutil.mts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { dataPath } from '../../host/hep-assets/contracts/asset-files.ts'

export const dataStatePaths = ['config', '.hep/state', 'mcp/manager.json'] as const
export const isDataState = (path: string) => path === 'workspace.json'
  || dataStatePaths.some(root => path === root || path.startsWith(root + '/'))

const regenerated = ['.hep/state/build-cache', '.hep/state/cache', '.hep/state/tmp', '.hep/state/platform-service', '.hep/state/platform-runtime', '.hep/state/mcp/build-cache', '.hep/state/mcp/cache', '.hep/state/mcp/runtime', 'mcp/manager.json.lock']
export const deploymentInstanceStatePaths = ['.hep/state/instances', '.hep/state/deployment-firewall.json'] as const

/** 只迁移安装副本中的旧制品记录。校验失败时保留来源和目标现场。 */
function migrateRuntimeImageRecords(target: string): void {
  const legacy = dataPath(target, '.hep/state/runtime-images')
  const previous = lstatSync(legacy, { throwIfNoEntry: false })
  if (!previous) return
  if (!previous.isDirectory()) throw Error('旧 Runtime 制品位置须为实体目录')
  for (const area of readdirSync(legacy, { withFileTypes: true })) {
    if (!area.isDirectory() || !['proofs', 'evidence'].includes(area.name)) {
      throw Error(`旧 Runtime 制品包含未登记的目录项：${area.name}`)
    }
    const destination = dataPath(target, `.hep/state/artifacts/runtime-images/${area.name}`)
    mkdirSync(destination, { recursive: true, mode: 0o700 })
    const source = join(legacy, area.name)
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isFile() || !(/^[a-f0-9]{64}\.json$/.test(entry.name) || area.name === 'proofs' && entry.name === '.registry-migrated')) {
        throw Error(`旧 Runtime 制品文件未登记：${area.name}/${entry.name}`)
      }
      const from = join(source, entry.name), to = join(destination, entry.name)
      const existing = lstatSync(to, { throwIfNoEntry: false })
      if (!existing) copyFileSync(from, to, constants.COPYFILE_EXCL)
      else if (!existing.isFile() || !readFileSync(from).equals(readFileSync(to))) throw Error(`Runtime 制品迁移遇到不同的同名记录：${entry.name}`)
    }
  }
  rmSync(legacy, { recursive: true })
}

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

export function copyDataState(source: string, target: string, excluded: readonly string[] = [], excludeStandaloneDeployments = false): void {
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
      if (name === '.hep/state/platform-home' || name.startsWith('.hep/state/platform-home/')) return false
      if (regenerated.some(root => name === root || name.startsWith(root + '/'))) return false
      return true
    })
  }
  migrateRuntimeImageRecords(target)
  if (!excludeStandaloneDeployments && [source, target].every(root => basename(dirname(root)) === 'manager-workspace')) {
    const tasks = join(dirname(source), managerTasksRelativePath)
    if (existsSync(tasks)) {
      const destination = join(dirname(target), managerTasksRelativePath)
      run('/bin/cp', ['-aT', '--preserve=ownership', '--', tasks, destination], { timeout: 0 })
    }
  }
}
