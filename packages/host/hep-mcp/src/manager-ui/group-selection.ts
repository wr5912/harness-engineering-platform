import { inspectOpenApiTemplate, matchResourceAddress, resourceAddressIdentity } from '../../contracts/resource-address.ts'
import { selectionFields } from './manager-types.ts'
import type { Capability, CapabilityKey, Discovery, Draft, ManagerServer, Resource, ResourceTemplate, SelectionField } from './manager-types.ts'
import type { McpGroup } from '../client-configuration.ts'

type Selection = Record<SelectionField, string[]>
type ResourceLists = { resourceUris?: Resource[]; resourceTemplates?: ResourceTemplate[] }
type Visibility = (id?: string) => boolean

const fields = [
  { field: 'names', title: '工具', label: '工具', key: 'name', choice: '工具调用' },
  { field: 'resourceUris', title: '资源 URI', label: '资源', key: 'uri', choice: '资源读取' },
  { field: 'resourceTemplates', title: '资源模板', label: '资源模板', key: 'uriTemplate', choice: '资源模板读取' },
] as const satisfies readonly { field: SelectionField; title: string; label: string; key: CapabilityKey; choice: string }[]
type Field = (typeof fields)[number]

type ReconciliationField = {
  field: SelectionField
  label: string
  choices?: Set<string>
  removed: Set<string>
  migrated: Set<string>
}

function reconcileField(values: string[], scope: ReconciliationField, openApi: boolean) {
  const { choices, field, removed, migrated } = scope
  if (!choices) return values
  return [...new Set(values.flatMap(value => {
    const match = choices.has(value) ? value : openApi && field !== 'names' ? matchResourceAddress(value, choices) : undefined
    if (match) {
      if (match !== value) migrated.add(match)
      return [match]
    }
    if (openApi && field === 'resourceTemplates' && /^\/(?!\/)/.test(resourceAddressIdentity(value))) return [value]
    removed.add(value)
    return []
  }))]
}

export function reconcileGroupSelections(draft: Draft, serverId: string, data: Discovery, openApi: boolean, isVisible: Visibility) {
  const lists: Record<SelectionField, Capability[] | undefined> = {
    names: data.toolsUnavailable ? undefined : data.tools,
    resourceUris: data.resources?.unavailable ? undefined : data.resources?.resources,
    resourceTemplates: data.resourceTemplates?.unavailable ? undefined : data.resourceTemplates?.resourceTemplates,
  }
  const scopes = fields.map(({ field, label, key }): ReconciliationField => {
    const discovered = lists[field]
    const choices = Array.isArray(discovered) ? new Set(discovered.map(item => item[key]).filter((value): value is string => Boolean(value))) : undefined
    return { field, label, choices, removed: new Set(), migrated: new Set() }
  })
  const next = structuredClone(draft)
  for (const group of next.groups.filter(group => isVisible(group.id))) {
    for (const member of (group.members ?? []).filter(member => member.serverId === serverId)) {
      for (const scope of scopes.filter(scope => scope.choices)) {
        member[scope.field] = reconcileField(member[scope.field] ?? [], scope, openApi)
      }
    }
    group.members = (group.members ?? []).filter(member => selectionFields.some(field => member[field]?.length))
  }
  const removed = scopes.filter(scope => scope.removed.size).map(({ label, removed }) => ({ label, values: [...removed] }))
  const migrated = scopes.filter(scope => scope.migrated.size).map(({ label, migrated }) => ({ label, values: [...migrated] }))
  return { draft: next, removed, migrated, unavailable: scopes.filter(scope => !scope.choices) }
}

export function discoverySummary(serverId: string, data: Discovery, { removed, migrated, unavailable }: ReturnType<typeof reconcileGroupSelections>) {
  const counts = [
    Array.isArray(data.tools) ? `${data.tools.length} 个工具` : '工具列表未返回',
    Array.isArray(data.resources?.resources) ? `${data.resources.resources.length} 个资源` : '资源列表未返回',
    Array.isArray(data.resourceTemplates?.resourceTemplates) ? `${data.resourceTemplates.resourceTemplates.length} 个模板` : '模板列表未返回',
  ].join('、')
  const removedItems = removed.map(category => `${category.label} ${category.values.length} 项（${category.values.join('、')}）`).join('、')
  const unavailableItems = unavailable.map(category => `${category.label}列表无法核对，原选择已保留`).join('；')
  const migratedItems = migrated.map(category => `${category.label} ${category.values.length} 项`).join('、')
  const messages = [`${serverId} 当前服务已发现 ${counts}。`]
  if (migratedItems) messages.push(`已将${migratedItems}迁移到当前服务地址。`)
  if (removedItems) messages.push(`已移除当前地址未发现的${removedItems}。`)
  if (unavailableItems) messages.push(`${unavailableItems}。`)
  if (removedItems || migratedItems) messages.push('当前分组修改尚未保存，请点击“保存更改”。')
  else if (!unavailableItems) messages.push('当前分组选择与发现结果一致。')
  return messages.join('')
}

type SelectionChoice = { field: SelectionField; value: string; title: string }
type SelectionRow = {
  value: string
  item?: Capability
  compatible: boolean
  label: string
  operation?: Capability['httpOperation']
  choices: SelectionChoice[]
  searchNames: (string | undefined)[]
  details: string[]
}

type SelectionProjection = {
  group: McpGroup
  server: ManagerServer
  tools?: Capability[]
  resources?: ResourceLists
  isVisible: Visibility
}
type Section = Field & { discovered?: Capability[]; items: SelectionRow[]; merged: SelectionRow[] }

function nativeSelection(row: Capability, operation: NonNullable<Capability['httpOperation']>, tools: Capability[] | undefined,
  selected: Selection, server: ManagerServer) {
  return selected.names.includes(row.name) && (server.tools?.mode !== 'selected' || server.tools.names.includes(row.name))
    && tools?.some(tool => tool.name === row.name && tool.httpOperation?.method === operation.method && tool.httpOperation?.path === operation.path)
}

function publishedNames(groupId: string, publishedName: string | undefined, publicName: string | undefined) {
  if (!publishedName) return undefined
  const fullName = `mcp__${groupId}__${publishedName}`
  const shortened = fullName.length > 64 || /[^A-Za-z0-9_-]/.test(fullName)
  return shortened && !publicName ? `DSH 展开名：${fullName}（${fullName.length} 字符，保存并重新发现后显示最终名称）`
    : `DSH：${publicName || fullName}（展开前 ${fullName.length} 字符${shortened ? '，由 DSH 缩短' : ''}）`
}

function sectionRows(section: Field & { discovered?: Capability[] }, selected: Selection, source: SelectionProjection) {
  const { group, server, tools, isVisible } = source
  const catalog = new Map<string, Capability>()
  for (const item of section.discovered ?? []) {
    const key = item[section.key]
    if (key !== undefined) catalog.set(key, item)
  }
  const choices = [...new Set([...selected[section.field], ...catalog.keys()])]
  const visible = server.platformComposition && section.field === 'names' ? choices.filter(value => isVisible(value)) : choices
  return visible.map((value): SelectionRow => {
    const item = catalog.get(value)
    const operation = server.specUrl ? item?.httpOperation : undefined
    const nativeName = item?.name && operation && section.field !== 'names' && nativeSelection(item, operation, tools, selected, server) ? item.name : undefined
    const publishedName = nativeName ? tools?.find(tool => tool.name === nativeName)?.groupToolName : item?.groupToolName
    const compatible = Boolean(!item && server.specUrl && !server.platformSource && section.field === 'resourceTemplates'
      && selected.resourceTemplates.includes(value) && inspectOpenApiTemplate(value, section.discovered ?? []).state === 'compatible')
    const details = [item?.originLabel, item?.name, value, publishedName, publishedNames(group.id, publishedName, item?.groupPublicNames?.[group.id])]
    return {
      value, item, compatible, label: item?.title || item?.name || value, operation,
      choices: [{ field: section.field, value, title: section.choice }], searchNames: [item?.groupToolName],
      details: [...new Set(details.filter((detail): detail is string => Boolean(detail)))],
    }
  })
}

function mergeOperations(sections: Section[]) {
  const operations = new Map<string, SelectionRow>()
  for (const section of sections) section.items = section.items.filter(row => {
    if (!row.operation || !row.item) return true
    const key = JSON.stringify([row.item.name, row.operation.method, row.operation.path])
    const existing = operations.get(key)
    if (!existing) { operations.set(key, row); return true }
    existing.choices.push(...row.choices)
    existing.details = [...new Set([...existing.details, ...row.details])]
    existing.searchNames.push(...row.searchNames)
    section.merged.push(existing)
    return false
  })
}

export function projectGroupSelection(source: SelectionProjection, query: string) {
  const { group, server, tools, resources } = source
  const members = group.members.filter(item => item.serverId === server.id)
  const selected = Object.fromEntries(selectionFields.map(field =>
    [field, [...new Set(members.flatMap(member => member[field] ?? []))]])) as Selection
  const lists = { names: tools, resourceUris: resources?.resourceUris, resourceTemplates: resources?.resourceTemplates }
  const sections: Section[] = fields.map(field => {
    const section = { ...field, discovered: lists[field.field] }
    return { ...section, items: sectionRows(section, selected, source), merged: [] }
  })
  mergeOperations(sections)
  const keyword = query.trim().toLowerCase()
  const matches = (row: SelectionRow) => [row.label, ...row.details, ...row.searchNames, row.operation?.method, row.operation?.path].join(' ').toLowerCase().includes(keyword)
  return {
    selected, needsMerge: members.length > 1, selectedCount: selectionFields.reduce((count, field) => count + selected[field].length, 0),
    sections: sections.filter(section => section.items.length || !section.merged.length).map(section => ({
      ...section, visibleItems: section.items.filter(matches), mergedMatches: section.merged.some(matches),
    })),
  }
}

type ConflictCatalog = { server: ManagerServer; tools?: Capability[]; resources?: ResourceLists }

function memberPublicNames(member: McpGroup['members'][number], { server, tools, resources }: ConflictCatalog) {
  const catalogs = { names: tools, resourceUris: resources?.resourceUris, resourceTemplates: resources?.resourceTemplates }
  return fields.flatMap(({ field, key }) => (member[field] ?? []).flatMap(value => {
    if (field === 'names' && server.tools?.mode === 'selected' && !server.tools.names.includes(value)) return []
    const item = catalogs[field]?.find(item => item[key] === value)
    const name = item?.name || (field === 'names' ? value : undefined)
    if (!name) return []
    const operation = server.specUrl ? item?.httpOperation : undefined
    const identity = JSON.stringify(operation ? [server.id, name, operation.method, operation.path] : [server.id, field, value])
    return [{ name, identity, label: `${server.id}/${field}/${value}` }]
  }))
}

export function projectGroupNameConflicts(group: McpGroup | undefined, catalogOf: (serverId: string) => ConflictCatalog | undefined) {
  const names = new Map<string, Map<string, string>>()
  for (const member of group?.members ?? []) {
    const catalog = catalogOf(member.serverId)
    if (!catalog) continue
    for (const entry of memberPublicNames(member, catalog)) {
      const choices = names.get(entry.name) ?? new Map<string, string>()
      choices.set(entry.identity, entry.label)
      names.set(entry.name, choices)
    }
  }
  return [...names].filter(([, choices]) => choices.size > 1)
}
