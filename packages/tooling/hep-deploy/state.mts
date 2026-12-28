import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { copyTree } from './fsutil.mts'
import { localBusinessPaths, workspaceLocalPath, workspaceLocalRelativePath } from '../../host/hep-context/contracts/paths.ts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { contract } from '../../host/hep-context/contracts/directory-layout.ts'
import { dataPath } from '../../host/hep-assets/contracts/asset-files.ts'
import { legacySdkOperationsRelative, sdkOperationsRelative } from '../../host/hep-instances/contracts/sdk-operation-paths.ts'
import { sha256File } from './manifest.mts'
import { migrateSdkOperationHistory } from './layout/sdk-operation-history.mts'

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
export const deploymentInstanceStatePaths = ['.hep/state/instances', '.hep/state/deployment-firewall.json'] as const

const previousRuntimeImages = '.hep/state/runtime-images'
const runtimeImages = '.hep/state/artifacts/runtime-images'
export const platformHostStatePaths = [runtimeImages, relative(contract.repositories.data, contract.gc.receiptDirectories.workspace)] as const
const digestName = /^[a-f0-9]{64}$/
const recordName = /^[a-f0-9]{64}\.json$/
const previousMachineState = '.hep/state/agent-access/state.json'
const businessStateDirectories = ['.hep/state/agent-access', '.hep/state/external-instances']
const previousImageBuilds = '.hep/state/image-build'
const previousGatewayDirectory = '.hep/state/business-control-mock'
const previousGatewaySecret = previousGatewayDirectory + '/gateway-secret.bin'
const gatewaySecret = workspaceLocalRelativePath('credentials', 'business-gateway-mock.bin')
const stateRenames = [
  [previousRuntimeImages, runtimeImages],
  [previousMachineState, workspaceLocalRelativePath(localBusinessPaths.machineState)],
  ['.hep/state/agent-access/records', workspaceLocalRelativePath(localBusinessPaths.machineRecords)],
  ['.hep/state/external-instances/records', workspaceLocalRelativePath(localBusinessPaths.externalRecords)],
  [previousImageBuilds, runtimeImages + '/build-evidence'],
  [previousGatewaySecret, gatewaySecret],
] as const

function relocatedStatePath(path: string) {
  const relocation = stateRenames.find(([previous]) => path === previous || path.startsWith(previous + '/'))
  return relocation ? relocation[1] + path.slice(relocation[0].length) : path
}

function runtimeArchives(legacy: string) {
  return readdirSync(join(legacy, 'archives'), { withFileTypes: true }).flatMap(entry => {
    const id = entry.name
    if (!entry.isDirectory() || !digestName.test(id)) throw Error(`旧 Runtime 归档目录未登记：${id}`)
    const directory = join(legacy, 'archives', id)
    const files = readdirSync(directory, { withFileTypes: true })
    const receipt = files.find(file => file.name === 'archive.json')
    if (!receipt?.isFile()) throw Error(`旧 Runtime 归档缺少实体记录：${id}`)
    const proof = JSON.parse(readFileSync(join(directory, receipt.name), 'utf8'))
    if (proof.id !== `sha256:${id}` || !['amd64', 'arm64'].includes(proof.arch) || !digestName.test(proof.sha256 ?? '')
        || !/^sha256:[a-f0-9]{64}$/.test(proof.fingerprint ?? '')) throw Error(`旧 Runtime 归档登记身份无效：${id}`)
    const archive = proof.sha256 + '.tar'
    if (files.some(file => !file.isFile() || !['archive.json', 'archive.lock', archive].includes(file.name))
        || !files.some(file => file.name === archive) || sha256File(join(directory, archive)) !== proof.sha256) {
      throw Error(`旧 Runtime 归档文件或摘要无效：${id}`)
    }
    return files.map(file => `archives/${id}/${file.name}`)
  })
}

function listRuntimeImageRecords(legacy: string) {
  return readdirSync(legacy, { withFileTypes: true }).flatMap(area => {
    if (area.name === 'registry.json' && area.isFile()) {
      const value = JSON.parse(readFileSync(join(legacy, area.name), 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('旧 Runtime 登记内容须为对象')
      return [area.name]
    }
    if (!area.isDirectory()) throw Error(`旧 Runtime 制品包含未登记的文件：${area.name}`)
    if (area.name === 'archives') return runtimeArchives(legacy)
    if (!['proofs', 'evidence'].includes(area.name)) throw Error(`旧 Runtime 制品包含未登记的目录：${area.name}`)
    return readdirSync(join(legacy, area.name), { withFileTypes: true }).map(file => {
      if (!file.isFile() || !(recordName.test(file.name) || area.name === 'proofs' && file.name === '.registry-migrated')) {
        throw Error(`旧 Runtime 制品文件未登记：${area.name}/${file.name}`)
      }
      return `${area.name}/${file.name}`
    })
  })
}

function moveCopiedState(target: string, files: string[]) {
  const moves = files.flatMap(path => {
    const from = dataPath(target, path), to = dataPath(target, relocatedStatePath(path))
    const existing = lstatSync(to, { throwIfNoEntry: false })
    if (!existing) return [{ from, to }]
    if (!existing.isFile() || sha256File(from) !== sha256File(to)) throw Error(`本机状态迁移遇到不同的同名记录：${path}`)
    return []
  })
  for (const { from, to } of moves) {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
    renameSync(from, to)
  }
}

/** 只迁移安装副本，完整核对目录、归档摘要与已有同名记录后再发布。 */
function migrateRuntimeImageRecords(target: string): void {
  const legacy = dataPath(target, previousRuntimeImages)
  const previous = lstatSync(legacy, { throwIfNoEntry: false })
  if (!previous) return
  if (!previous.isDirectory()) throw Error('旧 Runtime 制品位置须为实体目录')
  moveCopiedState(target, listRuntimeImageRecords(legacy).map(path => `${previousRuntimeImages}/${path}`))
  rmSync(legacy, { recursive: true })
}

function migrateBusinessState(target: string) {
  const directories = businessStateDirectories.filter(path => existsSync(dataPath(target, path)))
  const files = directories.flatMap(path => {
    const legacy = dataPath(target, path)
    if (!lstatSync(legacy).isDirectory()) throw Error(`旧业务状态须为实体目录：${path}`)
    return readdirSync(legacy, { withFileTypes: true }).flatMap(entry => {
      const relativePath = `${path}/${entry.name}`
      if (relativePath === previousMachineState && entry.isFile()) return [relativePath]
      if (relativePath === previousMachineState + '.lock') throw Error('机器访问状态仍有写入锁，须核对旧进程后再迁移')
      if (entry.name !== 'records' || !entry.isDirectory()) throw Error(`旧业务状态目录项未登记：${relativePath}`)
      return readdirSync(join(legacy, 'records'), { withFileTypes: true }).map(record => {
        if (!record.isFile() || !/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(record.name)) {
          throw Error(`旧业务审计记录未登记：${relativePath}/${record.name}`)
        }
        return `${relativePath}/${record.name}`
      })
    })
  })
  moveCopiedState(target, files)
  for (const path of directories) rmSync(dataPath(target, path), { recursive: true })
}

function migrateSiteRuntimeFiles(source: string, target: string) {
  const builds = dataPath(target, previousImageBuilds)
  const oldGateway = dataPath(target, previousGatewayDirectory)
  const records = existsSync(builds) ? readdirSync(builds, { withFileTypes: true }).map(file => {
    if (!file.isFile() || !/^dsh-image-build-\d{8}T\d{6}Z-\d+\.json$/.test(file.name)) {
      throw Error(`旧镜像构建回执未登记：${file.name}`)
    }
    return previousImageBuilds + '/' + file.name
  }) : []
  if (existsSync(oldGateway)) {
    const files = readdirSync(oldGateway, { withFileTypes: true })
    if (files.some(file => !file.isFile() || file.name !== 'gateway-secret.bin')) throw Error('旧网关凭据目录含未登记的文件')
    const accessPath = dataPath(target, 'config/business-access.json')
    const access = existsSync(accessPath) ? JSON.parse(readFileSync(accessPath, 'utf8')) : undefined
    const current = access?.gateway?.sharedSecretFile
    const used = current === previousGatewaySecret || current === join(source, previousGatewaySecret)
    if (used && !files.length) throw Error('缺少业务网关仍引用的旧凭据文件')
    if (files.length) records.push(previousGatewaySecret)
    moveCopiedState(target, records)
    if (used) {
      access.gateway.sharedSecretFile = gatewaySecret
      writeFileSync(accessPath, JSON.stringify(access, null, 2) + '\n', { mode: 0o600 })
    }
    rmSync(oldGateway, { recursive: true })
  } else moveCopiedState(target, records)
  if (existsSync(builds)) rmSync(builds, { recursive: true })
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

function controlEntries(value: unknown): Record<string, any> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
}

function preservePortableControlState(path: string) {
  if (!existsSync(path)) return
  const state = JSON.parse(readFileSync(path, 'utf8'))
  let changed = false
  for (const key of ['instances', 'sessions', 'resources']) {
    const entries = controlEntries(state[key])
    if (!entries || !Object.keys(entries).length) continue
    state[key] = {}
    changed = true
  }
  for (const key of ['riskFacts', 'localRiskFacts', 'restrictions']) {
    const entries = controlEntries(state[key])
    if (!entries) continue
    const original = Object.entries(entries)
    const portable = original.filter(([, value]) => !value?.scope?.instanceId && !value?.scope?.runtimeGeneration && !value?.scope?.sessionId)
    if (portable.length === original.length) continue
    state[key] = Object.fromEntries(portable)
    changed = true
  }
  // events 保留历史证据。
  if (changed) writeFileSync(path, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
}

/** 新部署采用用户配置和资产；目标主机自行建立容器、运行绑定及实例 HOME。 */
export function initializeDeploymentInstanceState(target: string): void {
  for (const path of deploymentInstanceStatePaths) rmSync(join(target, path), { recursive: true, force: true })
  preserveExternalAgentDeclarations(join(target, 'config/external-instances.json'))
  clearInstanceAccessBindings(join(target, 'config/business-access.json'))
  preservePortableControlState(workspaceLocalPath(target, 'business-control', 'state.json'))
}

function inPaths(path: string, roots: readonly string[]) {
  return roots.some(root => path === root || path.startsWith(root + '/'))
}

export function dataStateSources(source: string, excluded: readonly string[] = [], excludeStandaloneDeployments = false): StateCopySource[] {
  const omitted = [...regenerated, managerTasksRelativePath, '.hep/state/platform-home', legacySdkOperationsRelative, ...excluded]
  function include(file: string) {
    const name = relative(source, file).split('\\').join('/')
    if (inPaths(name, omitted) || inPaths(relocatedStatePath(name), excluded)) return false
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
  migrateRuntimeImageRecords(target)
  migrateBusinessState(target)
  migrateSiteRuntimeFiles(source, target)
  if (!inPaths(legacySdkOperationsRelative, excluded) && !inPaths(sdkOperationsRelative, excluded)) {
    migrateSdkOperationHistory(target, { sourceRoot: source })
  }
}
