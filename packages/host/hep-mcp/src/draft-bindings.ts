import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { compositionVersionId, readCompositions, type Catalog, type CompositionConfig } from '../contracts/composition-catalog.ts'

type DraftInstance = { instanceId: string; sourceDigest: string }
type DraftReference = {
  id: string
  definitionId: string
  versionId: string
  implementationDigest: string
}
type DraftBinding = DraftInstance & { compositions: DraftReference[] }
type DraftSelection = DraftReference & { config: CompositionConfig }
const digestPattern = /^[a-f0-9]{64}$/
const current = new AsyncLocalStorage<DraftInstance>()
export const withDraftInstance = <T>(binding: DraftInstance, run: () => T): T => current.run(binding, run)
function location(root: string, instanceId: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(instanceId)) throw new Error('草稿联调实例名称无效')
  return join(root, 'mcp', 'tests', 'bindings', `${instanceId}.json`)
}
export function saveDraftBinding(root: string, binding: DraftBinding) {
  const file = location(root, binding.instanceId)
  if (!binding.compositions.length) return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(binding, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
  } finally { rmSync(temporary, { force: true }) }
}

function validReference(item: DraftReference) {
  return item && typeof item.id === 'string' && Object.keys(item).length === 4
    && [item.definitionId, item.versionId, item.implementationDigest].every(digest => typeof digest === 'string' && digestPattern.test(digest))
}

export function inspectDraftBinding(root: string, catalog?: Catalog): { compositions: DraftSelection[]; error?: string } {
  const instance = current.getStore()
  if (!instance) return { compositions: [] }
  const file = location(root, instance.instanceId)
  if (!existsSync(file)) return { compositions: [] }
  let binding: DraftBinding
  try { binding = JSON.parse(readFileSync(file, 'utf8')) }
  catch { return { compositions: [], error: '草稿联调绑定无法读取，请重新绑定' } }
  if (!Array.isArray(binding?.compositions) || !binding.compositions.every(validReference)) return { compositions: [], error: '草稿联调绑定格式无效，请重新绑定' }
  if (!binding.compositions.length) return { compositions: [] }
  if (binding.instanceId !== instance.instanceId || binding.sourceDigest !== instance.sourceDigest) return { compositions: [], error: '草稿联调绑定与实例实际来源不一致，请重新绑定' }
  const entries = (catalog ?? readCompositions(join(root, 'mcp', 'compositions.json')).catalog).compositions
  const drafts = new Map(entries.map(entry => [entry.id, entry.draft]))
  const publishedNames = new Set(entries.flatMap(entry => entry.published ? [entry.published.toolName] : []))
  const compositions = binding.compositions.flatMap(item => {
    const config = drafts.get(item.id)
    return config?.engine === 'lfx' && compositionVersionId(config) === item.definitionId && !publishedNames.has(config.toolName)
      ? [{ ...item, config }] : []
  })
  return { compositions, ...(compositions.length !== binding.compositions.length && { error: '联调草稿已更新、删除或发布，请重新绑定' }) }
}
