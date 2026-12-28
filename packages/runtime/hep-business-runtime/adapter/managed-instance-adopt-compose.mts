import { createRequire } from 'node:module'
import { fallbackOriginField, isLegacyFallbackVolume } from './instance-compose.mts'

type ObjectValue = Record<string, unknown>
type Definition = Record<string, ObjectValue>
const { load } = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml') as { load(source: string): unknown }
export const adoptionImageId = /^sha256:[a-f0-9]{64}$/

export function adoptionObject(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function definitions(compose: ObjectValue, section: string): Definition {
  const entries = compose[section] ?? {}
  if (!adoptionObject(entries)) throw new Error(`旧 Compose 的 ${section} 定义无效`)
  return Object.fromEntries(Object.entries(entries).map(([name, value]) => {
    if (value !== null && !adoptionObject(value)) throw new Error(`旧 Compose 的 ${section} 定义无效`)
    return [name, value ?? {}]
  }))
}

function volumeNames(compose: ObjectValue, volumes: Definition, old: string, project: string) {
  const origin = compose[fallbackOriginField]
  const generated = compose.name === old && adoptionObject(origin) && typeof origin.volume === 'string'
    && isLegacyFallbackVolume(old, origin.volume) && adoptionImageId.test(String(origin.image_id)) ? origin.volume : undefined
  if (generated) delete compose[fallbackOriginField]
  const names = new Map<string, string>()
  for (const [key, value] of Object.entries(volumes)) {
    if (value.external || key !== old + '-home' && !isLegacyFallbackVolume(old, key)) {
      throw new Error('旧 Compose 包含未知或外部卷，不能自动迁移')
    }
    const replacement = generated === key ? project + '-fallback' : project + key.slice(old.length)
    if ([...names.values()].includes(replacement)) throw new Error('旧 Compose 的镜像派生卷声明不唯一，不能自动迁移')
    names.set(key, replacement)
  }
  return names
}

function migrateService(service: ObjectValue, labels: Record<string, string>, names: Map<string, string>) {
  if (service.labels !== undefined && !adoptionObject(service.labels)) throw new Error('旧 Compose 的服务标签定义无效')
  service.labels = { ...service.labels, ...labels }
  const mounts = service.volumes ?? []
  if (!Array.isArray(mounts)) throw new Error('旧 Compose 的挂载定义无效')
  for (const mount of mounts) {
    if (!adoptionObject(mount)) throw new Error('旧 Compose 的挂载必须显式声明类型和路径')
    if (mount.type !== 'volume') continue
    const name = typeof mount.source === 'string' && names.get(mount.source)
    if (!name) throw new Error('旧 Compose 包含无法确认归属的挂载卷')
    mount.source = name
  }
}

export function adoptionCompose(source: Buffer, names: { old: string; project: string; name: string; workspace: string }) {
  const { old, project, name, workspace } = names
  const compose = load(source.toString('utf8'))
  if (!adoptionObject(compose) || Object.hasOwn(compose, 'name') && compose.name !== old) throw new Error('旧 Compose 定义与登记不匹配；停止迁移')
  const services = definitions(compose, 'services'), volumes = definitions(compose, 'volumes'), networks = definitions(compose, 'networks')
  if (!Object.hasOwn(services, 'dsh')) throw new Error('旧 Compose 定义与登记不匹配；停止迁移')
  const labels = { 'io.hep.workspace': workspace, 'io.hep.instance': name }
  if (networks.default?.external || networks.default?.labels !== undefined && !adoptionObject(networks.default.labels)) {
    throw new Error('旧 Compose 的默认网络定义无法确认归属')
  }
  for (const [key, network] of Object.entries(networks)) {
    if (key !== 'default' && !network.external && (!adoptionObject(network.labels)
      || Object.entries(labels).some(([field, value]) => (network.labels as ObjectValue)[field] !== value))) {
      throw new Error(`C-DATA-04 networks/${key} 缺少当前工作区和实例标签`)
    }
  }
  const newNames = volumeNames(compose, volumes, old, project)
  const homeKey = newNames.get(old + '-home')
  for (const service of Object.values(services)) migrateService(service, labels, newNames)
  services.dsh!.container_name = project + '-dsh'
  compose.name = project
  compose.services = services
  compose.networks = { ...networks, default: { ...networks.default, labels: { ...(networks.default?.labels as ObjectValue), ...labels } } }
  const rewrittenVolumes: Definition = Object.fromEntries(Object.entries(volumes).map(([key, value]) => [newNames.get(key)!, { ...value, labels }]))
  if (Object.keys(rewrittenVolumes).length) compose.volumes = rewrittenVolumes
  const copiedHome = homeKey ? `${project}_${homeKey}` : undefined
  if (homeKey) rewrittenVolumes[homeKey]!.name = copiedHome
  return { compose, labels, copiedHome, homeKey }
}
