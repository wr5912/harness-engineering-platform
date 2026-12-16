import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { mentions } from './gc-references.mts'

const owner = 'io.hep.workspace'
const instance = 'io.hep.instance'
const day = 86_400_000
type Labels = Record<string, string> | null
type Container = { id: string; name: string; created: string; finished: string; labels: Labels; state: string }
type Volume = { id: string; created: string; labels: Labels }
type Network = { id: string; name: string; created: string; labels: Labels; endpoints: Record<string, unknown> | null }
type Image = { id: string; created: string; labels: Labels; tags: string[] | null; digests: string[] | null }
type ContainerReferences = { image: string; networkMode: string; networks: Record<string, { NetworkID?: string }> | null }
export type DockerCandidate = { kind: 'container' | 'volume' | 'network' | 'image'; id: string; created: string; reason: string }
type DockerPlan = { workspace: string; dataRoot: string; registrations: Set<string>; references: string[]; now: number }

function docker(args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', env: composeProcessEnvironment({}), timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }).trim()
}

const lines = (value: string) => value.split('\n').filter(Boolean)
function inspect<T>(kind: DockerCandidate['kind'], workspace: string, format: string) {
  const ids = [...new Set(lines(docker([kind, 'ls', '--quiet', '--filter', `label=${owner}=${workspace}`,
    ...(kind === 'container' || kind === 'image' ? ['--all', '--no-trunc'] : [])]))) ]
  const results: T[] = []
  for (let i = 0; i < ids.length; i += 64) {
    results.push(...lines(docker([kind, 'inspect', '--format', format, ...ids.slice(i, i + 64)])).map(line => JSON.parse(line) as T))
  }
  return results
}

function eligible(row: { created: string; labels: Labels }, target: DockerPlan, age: number) {
  return row.labels?.[owner] === target.workspace && row.labels['io.hep.component'] !== 'postgres'
    && row.labels['io.hep.pin'] !== 'true' && Date.parse(row.created) < target.now - age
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

function containerReferences() {
  // 已停止的容器可能没有活动端点，但仍保留网络配置。
  const ids = [...new Set(lines(docker(['container', 'ls', '--all', '--quiet', '--no-trunc'])))]
  const used = { images: new Set<string>(), networkIds: new Set<string>(), networkNames: new Set<string>(), networkModes: new Set<string>() }
  const format = '{"image":{{json .Image}},"networkMode":{{json .HostConfig.NetworkMode}},"networks":{{json .NetworkSettings.Networks}}}'
  for (let i = 0; i < ids.length; i += 64) {
    for (const line of lines(docker(['container', 'inspect', '--format', format, ...ids.slice(i, i + 64)]))) {
      const row = JSON.parse(line) as ContainerReferences
      used.images.add(row.image)
      if (row.networkMode) used.networkModes.add(row.networkMode)
      for (const [name, settings] of Object.entries(row.networks ?? {})) {
        used.networkNames.add(name)
        if (settings?.NetworkID) used.networkIds.add(settings.NetworkID)
      }
    }
  }
  return used
}

export function planDocker(target: DockerPlan): DockerCandidate[] {
  const containers = inspect<Container>('container', target.workspace,
    '{"id":{{json .Id}},"name":{{json .Name}},"created":{{json .Created}},"finished":{{json .State.FinishedAt}},"labels":{{json .Config.Labels}},"state":{{json .State.Status}}}')
    .filter(row => eligible(row, target, day) && ownedTemporary(row, target) && ['exited', 'dead', 'created'].includes(row.state)
      && (row.state === 'created' || Date.parse(row.finished) < target.now - day)
      && !mentions(target.references, [row.id, row.name.replace(/^\//, ''), row.labels?.[instance] ?? '']))
  const volumes = inspect<Volume>('volume', target.workspace,
    '{"id":{{json .Name}},"created":{{json .CreatedAt}},"labels":{{json .Labels}}}')
    .filter(row => eligible(row, target, day) && ownedTemporary(row, target) && row.labels?.['io.hep.retention'] === 'ephemeral'
      && !mentions(target.references, [row.id]) && !docker(['ps', '-aq', '--filter', `volume=${row.id}`]))
  const networks = inspect<Network>('network', target.workspace,
    '{"id":{{json .Id}},"name":{{json .Name}},"created":{{json .Created}},"labels":{{json .Labels}},"endpoints":{{json .Containers}}}')
    .filter(row => eligible(row, target, day) && ownedTemporary(row, target) && row.labels?.['io.hep.retention'] === 'ephemeral'
      && !Object.keys(row.endpoints ?? {}).length && !mentions(target.references, [row.id, row.name]))
  const images = inspect<Image>('image', target.workspace,
    '{"id":{{json .Id}},"created":{{json .Created}},"labels":{{json .Config.Labels}},"tags":{{json .RepoTags}},"digests":{{json .RepoDigests}}}')
  const used = images.length || networks.length ? containerReferences() : undefined
  return [
    ...containers.map(row => record('container', row, '未运行超过一天且无活动实例登记的工作区容器')),
    ...volumes.map(row => record('volume', row, '无容器挂载且超过一天的工作区临时卷')),
    ...networks.filter(row => !used?.networkIds.has(row.id) && !used?.networkNames.has(row.name)
      && !used?.networkModes.has(row.id) && !used?.networkModes.has(row.name))
      .map(row => record('network', row, '无容器引用且超过一天的工作区临时网络')),
    ...images.filter(row => eligible(row, target, 7 * day) && !used?.images.has(row.id)
      && !row.tags?.some(tag => tag.startsWith('hep-runtime-reference:'))
      && !mentions(target.references, [row.id, row.id.replace(/^sha256:/, ''), ...row.tags ?? [], ...row.digests ?? []]))
      .map(row => record('image', row, '超过七天且没有容器、锁或 Run 引用的工作区镜像')),
  ]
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
