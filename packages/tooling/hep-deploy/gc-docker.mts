import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { mentions, mentionsImage } from './gc-references.mts'
import { referenceTagPrefix } from './runtime-image-references.mts'

const owner = 'io.hep.workspace'
const instance = 'io.hep.instance'
const day = 86_400_000
type Labels = Record<string, string> | null
type Container = { id: string; name: string; created: string; finished: string; labels: Labels; state: string;
  image: string; networkMode: string; networks: Record<string, { NetworkID?: string }> | null }
type Volume = { id: string; created: string; labels: Labels }
type Network = { id: string; name: string; created: string; labels: Labels; endpoints: Record<string, unknown> | null }
type Image = { id: string; created: string; labels: Labels; tags: string[] | null; digests: string[] | null }
export type DockerCandidate = { kind: 'container' | 'volume' | 'network' | 'image'; id: string; created: string; reason: string }
type RetainedDocker = Pick<DockerCandidate, 'kind' | 'id' | 'reason'> & { workspace: string | null; name?: string; tags?: string[] }
type DockerPlan = { workspace: string; dataRoot: string; registrations: Set<string>; references: string[]; now: number }

function docker(args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', env: composeProcessEnvironment({}), timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }).trim()
}

const lines = (value: string) => value.split('\n').filter(Boolean)
function inspect<T>(kind: DockerCandidate['kind'], format: string, workspace?: string) {
  const ids = [...new Set(lines(docker([kind, 'ls', '--quiet', ...(workspace ? ['--filter', `label=${owner}=${workspace}`] : []),
    ...(kind === 'container' || kind === 'image' ? ['--all', '--no-trunc'] : [])])))]
  const results: T[] = []
  for (let i = 0; i < ids.length; i += 64) {
    const batch = ids.slice(i, i + 64)
    const rows = lines(docker([kind, 'inspect', '--format', format, ...batch])).map(line => JSON.parse(line) as T)
    if (rows.length !== batch.length) throw Error(`Docker ${kind} 清单读取不完整`)
    results.push(...rows)
  }
  return results
}

function ownedTemporary(row: { labels: Labels }, target: DockerPlan) {
  const name = row.labels?.[instance]
  if (name && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || target.registrations.has(name)
      || existsSync(join(instanceStateRoot(target.dataRoot), name)))) return false
  return row.labels?.['io.hep.retention'] === 'ephemeral' || Boolean(name)
}

function record(kind: DockerCandidate['kind'], row: { id: string; created: string }, reason: string): DockerCandidate {
  return { kind, id: row.id, created: row.created, reason }
}

function containerReferences(containers: Container[]) {
  // 已停止的容器可能没有活动端点，但仍保留网络配置。
  const used = { images: new Set<string>(), networkIds: new Set<string>(), networkNames: new Set<string>(), networkModes: new Set<string>() }
  for (const { image, networkMode, networks } of containers) {
    used.images.add(image)
    if (networkMode) used.networkModes.add(networkMode)
    for (const [name, settings] of Object.entries(networks ?? {})) {
      used.networkNames.add(name)
      if (settings?.NetworkID) used.networkIds.add(settings.NetworkID)
    }
  }
  return used
}

function retentionReason(row: { created: string; labels: Labels }, target: DockerPlan, age: number) {
  if (!row.labels?.[owner]) return '未登记工作区归属'
  if (row.labels[owner] !== target.workspace) return '属于其他工作区'
  if (row.labels['io.hep.component'] === 'postgres') return 'PostgreSQL 数据资源'
  if (row.labels['io.hep.pin'] === 'true') return '已标记保留'
  if (!(Date.parse(row.created) < target.now - age)) return '创建时间无法核实或尚在保留期内'
}

function containerRetention(row: Container, target: DockerPlan) {
  const reason = retentionReason(row, target, day)
  if (reason) return reason
  if (!['exited', 'dead', 'created'].includes(row.state)) return '容器仍在运行或状态未终止'
  if (row.state !== 'created' && !(Date.parse(row.finished) < target.now - day)) return '退出时间无法核实或尚在保留期内'
  if (!ownedTemporary(row, target)) return '实例仍有登记或工作目录，或资源未标记为临时'
  if (mentions(target.references, [row.id, row.name.replace(/^\//, ''), row.labels?.[instance] ?? ''])) return '仍被登记、回退或 Run 引用'
}

function imageRetention(row: Image, target: DockerPlan, used: Set<string>) {
  if (used.has(row.id)) return '仍被运行或已停止的容器引用'
  if (row.tags?.some(tag => tag.startsWith(referenceTagPrefix))) return '仍有 Runtime 工作区引用标签'
  if (mentionsImage(target.references, row.id, row.tags ?? [], row.digests ?? [])) {
    return '仍被登记、版本锁、回退或 Run 引用'
  }
  return retentionReason(row, target, 7 * day)
}

export function planDocker(target: DockerPlan) {
  const containers = inspect<Container>('container',
    '{"id":{{json .Id}},"name":{{json .Name}},"created":{{json .Created}},"finished":{{json .State.FinishedAt}},"labels":{{json (index .Config "Labels")}},'
      + '"state":{{json .State.Status}},"image":{{json .Image}},"networkMode":{{json .HostConfig.NetworkMode}},"networks":{{json .NetworkSettings.Networks}}}')
  if (containers.some(row => !row.id || !row.image || !row.name)) throw Error('Docker 容器及镜像引用读取不完整')
  const volumes = inspect<Volume>('volume',
    '{"id":{{json .Name}},"created":{{json .CreatedAt}},"labels":{{json .Labels}}}', target.workspace)
    .filter(row => !retentionReason(row, target, day) && ownedTemporary(row, target) && row.labels?.['io.hep.retention'] === 'ephemeral'
      && !mentions(target.references, [row.id]) && !docker(['ps', '-aq', '--filter', `volume=${row.id}`]))
  const networks = inspect<Network>('network',
    '{"id":{{json .Id}},"name":{{json .Name}},"created":{{json .Created}},"labels":{{json .Labels}},"endpoints":{{json .Containers}}}', target.workspace)
    .filter(row => !retentionReason(row, target, day) && ownedTemporary(row, target) && row.labels?.['io.hep.retention'] === 'ephemeral'
      && !Object.keys(row.endpoints ?? {}).length && !mentions(target.references, [row.id, row.name]))
  const images = inspect<Image>('image',
    '{"id":{{json .Id}},"created":{{json (index . "Created")}},"labels":{{with index . "Config"}}{{json (index . "Labels")}}{{else}}null{{end}},'
      + '"tags":{{json (index . "RepoTags")}},"digests":{{json (index . "RepoDigests")}}}')
  const used = containerReferences(containers)
  const retained: RetainedDocker[] = []
  const eligibleContainers = containers.filter(row => {
    const reason = containerRetention(row, target)
    if (!reason) return true
    retained.push({ kind: 'container', id: row.id, name: row.name, workspace: row.labels?.[owner] ?? null, reason })
    return false
  })
  const eligibleImages = images.filter(row => {
    const reason = imageRetention(row, target, used.images)
    if (!reason) return true
    retained.push({ kind: 'image', id: row.id, tags: row.tags ?? [], workspace: row.labels?.[owner] ?? null, reason })
    return false
  })
  const candidates = [
    ...eligibleContainers.map(row => record('container', row, '未运行超过一天且无活动实例登记的工作区容器')),
    ...volumes.map(row => record('volume', row, '无容器挂载且超过一天的工作区临时卷')),
    ...networks.filter(row => !used.networkIds.has(row.id) && !used.networkNames.has(row.name)
      && !used.networkModes.has(row.id) && !used.networkModes.has(row.name))
      .map(row => record('network', row, '无容器引用且超过一天的工作区临时网络')),
    ...eligibleImages.map(row => record('image', row, '超过七天且没有容器、锁或 Run 引用的工作区镜像')),
  ]
  return { candidates, retained }
}

export function removeDocker(candidate: DockerCandidate, workspace: string) {
  if (candidate.kind === 'volume') {
    const volume = JSON.parse(docker(['volume', 'inspect', '--format', '{"created":{{json .CreatedAt}},"labels":{{json .Labels}}}', candidate.id])) as Volume
    if (volume.created !== candidate.created || volume.labels?.[owner] !== workspace || volume.labels['io.hep.pin'] === 'true') {
      throw Error('待清理卷的物理身份已变化')
    }
  }
  docker([candidate.kind, 'rm', candidate.id])
}
