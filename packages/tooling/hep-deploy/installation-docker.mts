import { closeSync, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { instanceStateRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { containedBy, verifiedArchive, type ArchiveFile, type InstallationLocation } from './installation-files.mts'
import { installationEnvironment } from './installation-host.mts'
import { readManifest, sha256File, sha256Text } from './manifest.mts'
import { run } from './fsutil.mts'
import { listInstanceRegistrations } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { dockerProbeComponent } from '../../host/hep-context/contracts/docker-probe.ts'

const owner = 'io.hep.workspace'
const component = 'io.hep.component'
const instanceLabel = 'io.hep.instance'
const projectLabel = 'com.docker.compose.project'
const docker = (args: string[]) => run('docker', args).trim()
const lines = (text: string) => text.split('\n').filter(Boolean)
type Labels = Record<string, string>
interface Container {
  id: string
  image: string
  name: string
  labels?: Labels | null
  running: boolean
  binds?: { Type: string; Source: string; Destination: string; Name?: string }[] | null
  ports?: Record<string, { HostIp: string; HostPort: string }[] | null> | null
}
interface Volume { name: string; driver: string; created?: string; labels?: Labels | null; options?: Record<string, string> | null; archive?: ArchiveFile }
interface Network { id: string; name: string; driver: string; labels?: Labels | null; endpoints?: Record<string, unknown> | null }
interface Registration { name: string; profile: string; path: string }
export interface DockerState {
  image?: string
  containers: Container[]
  volumes: Volume[]
  networks: Network[]
  instances: { name: string; profile: string; running: boolean }[]
}

function inspect<T>(kind: string, names: string[], format: string): T[] {
  return names.length ? lines(docker([kind, 'inspect', '--format', format, ...names])).map(line => JSON.parse(line) as T) : []
}

async function registrations(location: InstallationLocation) {
  const stateRoot = instanceStateRoot(location.dataRoot)
  const roots = [location.dataRoot, ...workspaceIdentity(location.dataRoot).legacyRoots]
  const installations = new Map<string, Registration>()
  for (const manifest of await listInstanceRegistrations(location.prefix, location.dataRoot)) {
    const name = manifest.name
    if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('安装资源的实例登记名称无效')
    const path = join(stateRoot, name)
    if (!roots.includes(manifest.asset_root) || (manifest.workspace_id && manifest.workspace_id !== location.workspaceId)) continue
    installations.set(manifest.project ?? `dsh-dev-${name}`, { name, profile: manifest.profile ?? 'web', path })
  }
  return installations
}

function scopedIds(kind: string, workspaceId: string, legacyProjects: string[]) {
  const identifiers = (kind: string, label: string) => lines(docker(kind === 'container'
    ? ['ps', '-aq', '--no-trunc', '--filter', `label=${label}`] : [kind, 'ls', '-q', '--filter', `label=${label}`]))
  return [...new Set([...
    identifiers(kind, `${owner}=${workspaceId}`), ...legacyProjects.flatMap(project => identifiers(kind, `${projectLabel}=${project}`)),
  ])]
}

function ownsContainer(location: InstallationLocation, installations: Map<string, Registration>, container: Container) {
  const labels = container.labels ?? {}
  if (labels[component] === 'postgres' || labels[component] === dockerProbeComponent) return false
  if (labels[owner]) return labels[owner] === location.workspaceId
  const installation = installations.get(labels[projectLabel])
  if (!installation || labels[projectLabel] !== `dsh-dev-${installation.name}`) return false
  const configMatches = labels['com.docker.compose.project.config_files'] === join(installation.path, 'compose.yaml')
  return container.binds?.some(mount => mount.Type === 'bind' && (containedBy(installation.path, mount.Source)
    || configMatches && location.roots.some(root => containedBy(root.path, mount.Source)))) ?? false
}

function assertExclusiveDockerResources(owned: Container[], volumes: Volume[], networks: Network[]) {
  const ids = new Set(owned.map(item => item.id))
  for (const volume of volumes) {
    if (lines(docker(['ps', '-aq', '--no-trunc', '--filter', `volume=${volume.name}`])).some(id => !ids.has(id))) {
      throw new Error(`卷 ${volume.name} 同时挂载到其它工作区；保持原状`)
    }
  }
  for (const network of networks) if (Object.keys(network.endpoints ?? {}).some(id => !ids.has(id))) throw new Error(`网络 ${network.name} 包含其它工作区容器`)
}

function runningInstances(owned: Container[], installations: Map<string, Registration>): DockerState['instances'] {
  const instances = []
  for (const [project, installation] of installations) {
    const members = owned.filter(item => item.labels?.[projectLabel] === project)
    if (!members.length) continue
    const running = members.some(item => item.running)
    if (running && installation.profile === 'sdk') throw new Error(`SDK 实例 ${installation.name} 仍有执行在途`)
    instances.push({ name: installation.name, profile: installation.profile, running })
  }
  for (const container of owned) {
    const instance = container.labels?.[instanceLabel] ?? installations.get(container.labels?.[projectLabel] ?? '')?.name
    if (!instances.some(item => item.name === instance)) throw new Error(`资源 ${container.name} 缺少该数据根的实例登记，无法安全还原`)
  }
  return instances
}

export async function discoverDocker(location: InstallationLocation): Promise<DockerState> {
  const installations = await registrations(location)
  const legacy = [...installations.keys()].filter(project => project.startsWith('dsh-dev-'))
  const containers = inspect<Container>('container', scopedIds('container', location.workspaceId, legacy),
    '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},"labels":{{json .Config.Labels}},"running":{{json .State.Running}},"binds":{{json .Mounts}},"ports":{{json .NetworkSettings.Ports}}}')
  const owned = containers.filter(container => ownsContainer(location, installations, container))
  // Docker 不保证两次检查返回相同的挂载顺序，维护快照按容器挂载点比较。
  for (const container of owned) container.binds?.sort((left, right) => left.Destination.localeCompare(right.Destination))
  const legacyProjects = new Set(owned.flatMap(container => !container.labels?.[owner] && container.labels?.[projectLabel] ? [container.labels[projectLabel]] : []))
  const belongs = (labels: Labels | null | undefined) => labels?.[component] !== 'postgres'
    && (labels?.[owner] ? labels[owner] === location.workspaceId : legacyProjects.has(labels?.[projectLabel] ?? ''))
  const volumes = inspect<Volume>('volume', scopedIds('volume', location.workspaceId, [...legacyProjects]),
    '{"name":{{json .Name}},"driver":{{json .Driver}},"created":{{json .CreatedAt}},"labels":{{json .Labels}},"options":{{json .Options}}}').filter(resource => belongs(resource.labels))
  const networks = inspect<Network>('network', scopedIds('network', location.workspaceId, [...legacyProjects]),
    '{"id":{{json .Id}},"name":{{json .Name}},"driver":{{json .Driver}},"labels":{{json .Labels}},"endpoints":{{json .Containers}}}').filter(resource => belongs(resource.labels))
  assertExclusiveDockerResources(owned, volumes, networks)
  const manifest = workspaceLocalPath(location.prefix, 'installation.json')
  const image = owned[0]?.image ?? (lstatSync(manifest, { throwIfNoEntry: false }) ? readManifest(manifest).image?.id : undefined)
  return { image, containers: owned, volumes, networks, instances: runningInstances(owned, installations) }
}

export function stopDocker(state: DockerState) {
  for (const { id } of state.containers.filter(item => item.running)) docker(['stop', id])
}

export function instanceDockerResources(state: DockerState, workspace: string, projects: ReadonlyMap<string, string>): DockerState {
  const owned = (labels?: Labels | null) => {
    const project = labels?.[projectLabel]
    if (!project || !projects.has(project)) return false
    if (labels?.[owner] !== workspace || labels?.[instanceLabel] !== projects.get(project)) {
      throw Error(`实例 ${projects.get(project)} 的 Docker 资源缺少独占归属`)
    }
    return true
  }
  const containers = state.containers.filter(item => owned(item.labels))
  const networks = state.networks.filter(item => owned(item.labels))
  const volumes = state.volumes.filter(item => owned(item.labels))
  assertExclusiveDockerResources(containers, volumes, networks)
  if (volumes.some(volume => volume.driver !== 'local' || volume.options && Object.keys(volume.options).length)) {
    throw Error('待清除实例包含外部或非本地 Docker 卷')
  }
  return { containers, networks, volumes, instances: state.instances.filter(row => [...projects.values()].includes(row.name)) }
}

export function restartDocker(state: DockerState) {
  for (const { id } of state.containers.filter(item => item.running)) docker(['start', id])
}

export function backupVolumes(state: DockerState, directory: string) {
  if (!state.volumes.length) return
  if (!state.image) throw new Error('没有可用于备份命名卷的本地标准 Runtime 镜像')
  docker(['image', 'inspect', '--format', '{{.Id}}', state.image])
  for (const volume of state.volumes) {
    if (volume.driver !== 'local' || Object.keys(volume.options ?? {}).length) throw new Error(`命名卷 ${volume.name} 使用外部存储，需要由对应存储提供者备份`)
    const id = `volume-${sha256Text(volume.name).slice(0, 24)}`, file = `${id}.tar.gz`, path = join(directory, file)
    const fd = openSync(path, 'wx', 0o600)
    try {
      const archived = spawnSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '0:0',
        '--mount', `type=volume,source=${volume.name},target=/backup,readonly,volume-nocopy`, '--entrypoint', 'tar', state.image,
        '--directory', '/backup', '--create', '--gzip', '--numeric-owner', '--acls', '--xattrs', '--file', '-', '--', '.'],
      { encoding: 'utf8', stdio: ['ignore', fd, 'pipe'] })
      if (archived.status !== 0) throw new Error(`备份卷 ${volume.name} 失败：${archived.error?.message ?? archived.stderr.trim()}`)
    } finally { closeSync(fd) }
    volume.archive = { id, file, bytes: lstatSync(path).size, sha256: sha256File(path) }
    verifiedArchive(directory, volume.archive)
  }
}

function purgeOriginalVolume(volume: Volume) {
  const [labels] = inspect<Labels>('volume', [volume.name], '{{json .Labels}}')
  if (labels?.[owner] !== volume.labels?.[owner] || labels?.[projectLabel] !== volume.labels?.[projectLabel]) throw new Error(`卷 ${volume.name} 的所有者已经变化`)
  if (volume.created && inspect<string>('volume', [volume.name], '{{json .CreatedAt}}')[0] !== volume.created) {
    throw Error(`卷 ${volume.name} 在执行前已被替换`)
  }
  docker(['volume', 'rm', volume.name])
}

export function purgeDocker(state: DockerState) {
  for (const container of state.containers) {
    const present = lines(docker(['ps', '-aq', '--no-trunc', '--filter', `id=${container.id}`])).includes(container.id)
    if (present) docker(['rm', container.id])
  }
  for (const network of state.networks) {
    if (lines(docker(['network', 'ls', '-q', '--no-trunc', '--filter', `id=${network.id}`])).includes(network.id)) docker(['network', 'rm', network.id])
  }
  const volumes = new Set(state.volumes.length ? lines(docker(['volume', 'ls', '-q'])) : [])
  for (const volume of state.volumes) if (volumes.has(volume.name)) purgeOriginalVolume(volume)
}

/** 清除后用 Docker 标签核对，不要求已停止或清除的登记数据库在线。 */
export function verifyDockerEmpty(location: InstallationLocation) {
  for (const [kind, format] of [['container', '{{json .Config.Labels}}'], ['volume', '{{json .Labels}}'], ['network', '{{json .Labels}}']]) {
    const labels = inspect<Labels>(kind, scopedIds(kind, location.workspaceId, []), format)
    if (labels.some(row => row?.[owner] === location.workspaceId && row?.[component] !== 'postgres'
      && !(kind === 'container' && row?.[component] === dockerProbeComponent))) {
      throw new Error('清除后仍有本工作区 Docker 资源，安装文件已保留')
    }
  }
}

export function verifyDockerArchives(state: DockerState, directory: string) {
  const existing = state.volumes.length ? new Set(lines(docker(['volume', 'ls', '-q']))) : new Set<string>()
  if (state.volumes.length && state.image) docker(['image', 'inspect', '--format', '{{.Id}}', state.image])
  return state.volumes.map(volume => {
    if (!volume.archive || !state.image) throw new Error(`缺少卷 ${volume.name} 的有效归档或标准 Runtime`)
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume.name) || volume.driver !== 'local' || Object.keys(volume.options ?? {}).length) {
      throw new Error('命名卷归档的名称或存储类型无效')
    }
    const archive = verifiedArchive(directory, volume.archive)
    if (existing.has(volume.name)) throw new Error(`卷 ${volume.name} 已被占用，恢复未覆盖`)
    return { volume, archive }
  })
}

export function restoreDocker(location: InstallationLocation, state: DockerState, directory: string, verified = verifyDockerArchives(state, directory)) {
  for (const { volume, archive } of verified) {
    if (lines(docker(['volume', 'ls', '-q'])).includes(volume.name)) throw new Error(`卷 ${volume.name} 在恢复期间被占用`)
    docker(['volume', 'create', ...Object.entries(volume.labels ?? {}).flatMap(([key, value]) => ['--label', `${key}=${value}`]), volume.name])
    const fd = openSync(archive, 'r')
    try {
      const extracted = spawnSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '0:0', '-i',
        '--mount', `type=volume,source=${volume.name},target=/backup,volume-nocopy`, '--entrypoint', 'tar', state.image!,
        '--directory', '/backup', '--extract', '--gzip', '--numeric-owner', '--acls', '--xattrs', '--file', '-'],
      { encoding: 'utf8', stdio: [fd, 'ignore', 'pipe'] })
      if (extracted.status !== 0) throw new Error(`恢复卷 ${volume.name} 失败：${extracted.error?.message ?? extracted.stderr.trim()}`)
    } finally { closeSync(fd) }
  }
  recreateRegisteredDocker(location, state)
}

/** Compose 根据新绑定重建容器，现有项目、网络和命名卷仍属同一工作区。 */
export function recreateRegisteredDocker(location: InstallationLocation, state: DockerState, replace = false) {
  // 安装事务持有工作区锁，直接调用普通实例命令所用的同一受管适配器。
  const adapter = join(location.prefix, 'packages/runtime/hep-business-runtime/adapter/managed-instance-compose.mts')
  for (const instance of state.instances) {
    if (instance.profile === 'sdk') continue
    const compose = instance.running ? ['up', '-d', '--wait', '--wait-timeout', '90'] : ['create']
    compose.push('--no-build', '--pull', 'never')
    if (replace) compose.push('--force-recreate')
    run(process.execPath, [adapter, '--repo', location.dataRoot, 'compose', instance.name, '--', ...compose],
      { cwd: location.prefix, env: installationEnvironment(location), timeout: 180_000 })
  }
}

export function verifyReattachedDockerAssets(location: InstallationLocation, state: DockerState) {
  const observer = join(location.prefix, 'packages/runtime/hep-business-runtime/adapter/managed-instance-load-receipt.mts')
  for (const instance of state.instances.filter(item => item.running && item.profile === 'web')) {
    run(process.execPath, [observer], { cwd: location.prefix, env: installationEnvironment(location), timeout: 45_000,
      input: JSON.stringify({ action: 'reattach', name: instance.name, dataRoot: location.dataRoot }) })
  }
}

/** 数据根回退时退役目标位置的容器，保留原登记使用的网络和卷。 */
export async function removeReplacementContainers(location: InstallationLocation, replacementDataRoot: string, before: DockerState) {
  const replacementState = instanceStateRoot(replacementDataRoot)
  if (replacementState === instanceStateRoot(location.dataRoot)) return
  const previousIds = new Set(before.containers.map(container => container.id))
  const previousNames = new Set(before.instances.map(instance => instance.name))
  const installed = await registrations(location)
  const current = await discoverDocker(location)
  for (const container of current.containers) {
    const labels = container.labels ?? {}
    const registration = installed.get(labels[projectLabel])
    if (previousIds.has(container.id) || !registration || !previousNames.has(registration.name)) continue
    const directory = join(replacementState, registration.name)
    if (labels['com.docker.compose.project.config_files'] !== join(directory, 'compose.yaml')
      || labels['com.docker.compose.project.working_dir'] !== directory) continue
    if (container.running) docker(['stop', container.id])
    docker(['rm', container.id])
  }
}

function mountsInstallation(container: Container, root: string) {
  return container.binds?.filter(mount => mount.Type === 'bind'
    && (containedBy(root, mount.Source) || containedBy(mount.Source, root))) ?? []
}

function assertReplaceableMounts(location: InstallationLocation, state: DockerState, container: Container, registered: boolean,
  stopped: boolean, root: string) {
  const mounts = mountsInstallation(container, root)
  if (!mounts.length) return
  const parent = mounts.find(mount => !containedBy(root, mount.Source))
  if (parent) throw new Error(`容器 ${container.name} 挂载了安装根的上级目录 ${parent.Source}；先解除该挂载再更新`)
  const postgres = container.labels?.[owner] === location.workspaceId && container.labels?.[component] === 'postgres'
    && mounts.every(mount => mount.Source === workspaceLocalPath(location.dataRoot, 'postgres/admin.secret'))
  if (!registered && !postgres) throw new Error(`容器 ${container.name} 使用安装目录，但未登记为本安装资源`)
  if (stopped && container.running) throw new Error(`容器 ${container.name} 仍在使用安装目录，未切换目录`)
  const instance = state.instances.find(item => item.name === container.labels?.[instanceLabel]
    || `dsh-dev-${item.name}` === container.labels?.[projectLabel])
  if (instance?.profile === 'sdk') throw new Error(`SDK 实例 ${instance.name} 仍绑定旧安装目录；请先移除该实例的临时运行资源`)
}

function inspectCurrentMounts() {
  const format = '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"running":{{json .State.Running}},"binds":{{json .Mounts}}}'
  for (let attempt = 1; ; attempt++) {
    const ids = lines(docker(['ps', '-aq', '--no-trunc']))
    try { return inspect<Container>('container', ids, format) }
    catch (error) {
      // --rm 容器可以在列出 ID 后退出。重新枚举完整清单再校验挂载。
      if (attempt === 3 || !(error instanceof Error && /No such (?:container|object):/u.test(error.message))) throw error
    }
  }
}

export function assertRelocationMountOwnership(location: InstallationLocation, state: DockerState, stopped = false, root = location.roots[0].path) {
  const ids = new Set(state.containers.map(item => item.id))
  const projects = new Set(state.containers.map(item => item.labels?.[projectLabel]).filter(Boolean))
  for (const container of inspectCurrentMounts()) {
    const registered = ids.has(container.id)
    if (!registered && projects.has(container.labels?.[projectLabel] ?? '')) {
      throw new Error(`Compose 项目包含未登记为本安装资源的容器 ${container.name}`)
    }
    assertReplaceableMounts(location, state, container, registered, stopped, root)
  }
}

function publishedPorts(container: Container) {
  return Object.entries(container.ports ?? {}).flatMap(([port, bindings]) =>
    (bindings ?? []).map(({ HostIp, HostPort }) => `${port}=${HostIp}:${HostPort}`)).sort()
}

function verifyReplacementContainer(before: Container, after: Container[], sourceRoot: string) {
  if (mountsInstallation(before, sourceRoot).length && after.some(item => item.id === before.id)) {
    throw new Error(`容器 ${before.name} 仍使用切换前的文件挂载`)
  }
  const ports = publishedPorts(before)
  if (!ports.length) return
  const current = after.find(item => item.name === before.name)
  if (!current || JSON.stringify(publishedPorts(current)) !== JSON.stringify(ports)) {
    throw new Error(`容器 ${before.name} 的发布端口未恢复`)
  }
}

function retiredInstallationPath(source: InstallationLocation, target: InstallationLocation) {
  const sourceRoot = source.roots[0].path
  if (sourceRoot !== target.roots[0].path) return sourceRoot
  if (source.dataRoot !== target.dataRoot) return source.dataRoot
}

export async function verifyRelocatedDocker(source: InstallationLocation, target: InstallationLocation, before: DockerState,
  backup?: string, replacedRoot = source.roots[0].path) {
  const after = await discoverDocker(target)
  for (const instance of before.instances) {
    if (!after.instances.some(item => item.name === instance.name && item.profile === instance.profile && item.running === instance.running)) {
      throw new Error(`实例 ${instance.name} 的运行状态未恢复`)
    }
  }
  if (before.volumes.some(item => !after.volumes.some(volume => volume.name === item.name))) throw new Error('切换后缺少安装所属的命名卷')
  for (const path of [backup, retiredInstallationPath(source, target)]) {
    if (path && after.containers.some(container => mountsInstallation(container, path).length)) {
      throw new Error(`切换后仍有业务容器绑定旧安装目录：${path}`)
    }
  }
  for (const container of before.containers) verifyReplacementContainer(container, after.containers, replacedRoot)
}
