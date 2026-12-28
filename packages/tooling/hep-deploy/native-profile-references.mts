import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Node, Pair, YAMLMap } from './platform-support/plugin/node_modules/yaml/dist/index.js'
import { loadProfileYaml } from './profile/rendered-profile.mts'
import { writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { defaultAssetRoot } from '../../host/hep-context/contracts/paths.ts'
import { profileFileStat as stat, readProfileFile as snapshot, sameProfileFile as sameSnapshot, withProfileLock } from '../../host/hep-context/contracts/profile-files.ts'

const bundle = '@harness-engineering-platform/harness-platform'
const pluginLib = fileURLToPath(new URL('./platform-support/plugin/lib/', import.meta.url))
const settings = [
  { old: 'platform-branding', id: 'hep-branding', before: 'branding-config.js', after: 'branding.js', nativePackage: '@harness-engineering-platform/hep-branding' },
  { old: 'platform-database-browser', id: 'hep-database-browser', before: 'platform-database-browser.js', after: 'database-browser.js', nativePackage: '@harness-engineering-platform/hep-database-browser' },
]
const settingPackages = settings.map(setting => setting.nativePackage)
const providers = { 'local-qwen': 'LOCAL_LLM_API_KEY', 'xiaomi-token-plan-cn': 'XIAOMI_TOKEN_PLAN_CN_API_KEY' }
const markers = ['HEP_MANAGED_LLM_API_KEY', ...settings.flatMap(setting => [setting.old, setting.id])]
const invalidYaml = () => Error('原生 Profile Patch YAML 格式无效；保留原配置。')
type Edit = { start: number; end: number; replacement: string }
type Row = YAMLMap<unknown, unknown>

function profileDocument(source: string) {
  const yaml = loadProfileYaml()
  if (!yaml) throw Error('原生 Profile Patch 迁移缺少随程序固定的 YAML 解析器；请准备插件依赖。')
  const { parseDocument, isMap, isSeq, isScalar, isAlias, isNode, visit } = yaml
  const doc = parseDocument(source, { version: '1.1', uniqueKeys: false, keepSourceTokens: true, prettyErrors: false, logLevel: 'error' })
  if (doc.errors.length) throw invalidYaml()
  const aliases = new Map<unknown, Node>(), shared = new Set<unknown>(), names = new Set<string>()
  visit(doc, (_, node) => {
    if (isNode(node) && 'anchor' in node && node.anchor) {
      if (names.has(node.anchor)) throw invalidYaml()
      names.add(node.anchor)
    }
    if (!isAlias(node)) return
    const target = node.resolve(doc)
    if (!target) throw invalidYaml()
    shared.add(target)
    aliases.set(node, target)
  })
  const resolved = (node: unknown) => aliases.get(node) ?? node
  const text = (node: unknown) => {
    const value = resolved(node)
    if (isScalar(value) && typeof value.value === 'string' && (!value.tag || value.tag === 'tag:yaml.org,2002:str')) return value.value
  }
  const scalarKey = (key: unknown) => {
    const node = resolved(key)
    return isScalar(node) ? node.source : undefined
  }
  const rows = isSeq(doc.contents) ? doc.contents.items.map(resolved).filter((row): row is Row => isMap(row)) : []
  return { rows, resolved, shared, text, scalarKey, isMap, isScalar }
}
type ProfileDocument = ReturnType<typeof profileDocument>

function scalarEdit(source: string, pair: Pair, oldValue: string, newValue: string, doc: ProfileDocument): Edit {
  const value = doc.resolved(pair.value)
  if (!doc.isScalar(value) || !value.range || doc.shared.has(value)) throw Error('原生设置标识被共享或无法原样迁移，请核对 Profile。')
  const start = pair.srcToken?.sep?.find(token => token.type === 'tag' || token.type === 'anchor')?.offset ?? value.range[0]
  const end = value.range[1], raw = source.slice(start, end)
  if (raw.split(oldValue).length !== 2) throw Error('原生设置标识被共享或无法原样迁移，请核对 Profile。')
  return { start, end, replacement: raw.replace(oldValue, () => newValue) }
}

function settingEdits(source: string, row: Row, fields: Map<string | undefined, Pair>, doc: ProfileDocument, declared: Set<string | undefined>, availablePackages: ReadonlySet<string>) {
  const id = fields.get('id')!, entry = doc.text(id.value)
  const setting = settings.find(item => item.old === entry || item.id === entry)
  if (!setting) return []
  if (fields.size !== row.items.length || doc.shared.has(row)) throw Error('原生设置条目含重复字段或共享映射，请核对 Profile。')
  const edits: Edit[] = [], name = fields.get('name'), previousPublicName = bundle + '/' + setting.after.slice(0, -3)
  const publicName = setting.nativePackage
  if (name && doc.text(name.value) === publicName && !availablePackages.has(publicName)) throw Error(`缺少独立插件 ${publicName} 的制品，请执行完整平台更新。`)
  if (name && doc.text(name.value) !== publicName) {
    const oldName = doc.text(name.value) ?? ''
    const known = oldName === previousPublicName || oldName === setting.nativePackage || [setting.before, setting.after].some(file => oldName === './lib/' + file ||
      oldName === join(pluginLib, file) || oldName.endsWith('/' + bundle + '/lib/' + file))
    if (!known) return []
    if (!availablePackages.has(publicName)) throw Error(`缺少独立插件 ${publicName} 的制品，请执行完整平台更新。`)
    const value = doc.resolved(name.value)
    const quoted = doc.isScalar(value) && (value.type === 'QUOTE_DOUBLE' || value.type === 'QUOTE_SINGLE')
    edits.push(scalarEdit(source, name, oldName, quoted ? publicName : JSON.stringify(publicName), doc))
  }
  if (entry === setting.id) return edits
  if (declared.has(setting.id)) throw Error(`原生设置同时声明旧标识 ${setting.old} 和新标识 ${setting.id}，请核对原配置。`)
  edits.push(scalarEdit(source, id, setting.old, setting.id, doc))
  return edits
}
function singleField(parent: unknown, name: string, doc: ProfileDocument) {
  if (!doc.isMap(parent)) return
  const matches = parent.items.filter(pair => doc.scalarKey(pair.key) === name)
  if (matches.length === 1) return matches[0]
}

function modelEdit(source: string, parent: unknown, provider: string, key: string, doc: ProfileDocument): Edit | undefined {
  const entry = doc.resolved(singleField(parent, provider, doc)?.value)
  const field = singleField(entry, 'apiKeyEnv', doc), value = doc.resolved(field?.value)
  if (doc.shared.has(entry) || doc.shared.has(value) || !doc.isScalar(value) || value.tag !== 'tag:yaml.org,2002:js' || !value.range) return
  const expression = `process.env.HEP_LLM_API_KEY_PROVIDER === '${provider}' && process.env.HEP_LLM_API_KEY_FILE ? 'HEP_MANAGED_LLM_API_KEY' : '${key}'`
  const props = field?.srcToken?.sep?.filter(token => token.type === 'tag' || token.type === 'anchor')
  if (value.value !== expression || props?.length !== 1 || props[0]?.source !== '!!js') return
  const start = props[0].offset, end = value.range[1]
  if (!/^!!js \s*["']/.test(source.slice(start, end))) return
  return { start, end, replacement: key }
}

function modelEdits(source: string, row: Row, doc: ProfileDocument) {
  const fields = new Map(row.items.map(pair => [doc.scalarKey(pair.key), pair]))
  if (fields.has(undefined) || fields.has('insert')) return []
  if (doc.text(fields.get('id')?.value) !== 'llm-pi-ai' || fields.size !== row.items.length || doc.shared.has(row)) return []
  if (fields.has('name') && doc.text(fields.get('name')?.value) !== '@deepseek-ai/dsh-llm-pi-ai') return []
  const config = doc.resolved(fields.get('config')?.value)
  const configured = doc.resolved(singleField(config, 'providers', doc)?.value)
  if (doc.shared.has(config) || doc.shared.has(configured)) return []
  return Object.entries(providers).flatMap(([provider, key]) => {
    const edit = modelEdit(source, configured, provider, key, doc)
    return edit ? [edit] : []
  })
}

/** 只替换语法树中已识别标量的原始范围，其他字符及 YAML 标签逐字保留。 */
export function migrateProfileSource(source: string, availablePackages: ReadonlySet<string> = new Set(settingPackages)): string {
  const doc = profileDocument(source), edits: Edit[] = []
  const declared = new Set(doc.rows.flatMap(row => row.items.filter(pair => doc.text(pair.key) === 'id').map(pair => doc.text(pair.value))))
  for (const row of doc.rows) {
    const fields = new Map(row.items.map(pair => [doc.text(pair.key), pair]))
    if (!fields.has('insert') && fields.has('id')) edits.push(...settingEdits(source, row, fields, doc, declared, availablePackages))
    edits.push(...modelEdits(source, row, doc))
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, edit.start) + edit.replacement + source.slice(edit.end)
  }
  return source
}

export function migrateNativeProfileReferences(profile: string, dataRoot = defaultAssetRoot()) {
  if (stat(profile)?.isSymbolicLink()) return
  const patch = join(profile, 'cordis.patch.yml'), before = snapshot(patch)
  if (!before || !markers.some(marker => before.bytes.includes(marker))) return
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(before.bytes)
  const available = new Set(settingPackages.filter(packageName =>
    statSync(join(profile, 'node_modules', packageName, 'lib/index.js'), { throwIfNoEntry: false })?.isFile() === true))
  const replacement = migrateProfileSource(source, available)
  if (source === replacement) return
  const { info, bytes } = before
  withProfileLock(profile, ownsLock => writeMigrationFile(dataRoot, patch, replacement, Number(info.mode & 0o7777n), false, () => {
    const current = snapshot(patch)
    if (!sameSnapshot(current?.info, info) || !current?.bytes.equals(bytes) || !sameSnapshot(stat(patch), info)) {
      throw Error('配置在迁移期间发生修改；保留并行写入。')
    }
    if (!ownsLock()) throw Error('原生 Profile 正在写入；保留原配置，请稍后重试。')
  }, { uid: Number(info.uid), gid: Number(info.gid) }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { migrateNativeProfileReferences(resolve(process.argv[2]!)) }
  catch (error) { console.error((error as Error).message); process.exitCode = 1 }
}
