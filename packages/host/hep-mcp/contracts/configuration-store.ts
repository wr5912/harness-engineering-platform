import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePublicationParent, publishStagedFile, withPublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { isRecord, type McpConfiguration, type McpConfigurationView, type McpCredentialProjection } from './configuration-shape.ts'
import { decode, encode, sourceTokenDigests } from './configuration-codec.ts'
import { readJson } from './configuration-json.ts'
import { migrateServiceOrigins } from './resource-address.ts'
import { mcpRuntimeCatalogPath, readMcpRuntimeCatalog, type McpConfigurationReader } from './runtime-catalog.ts'

type McpAuthorityProjection = {
  read(): McpCredentialProjection
  write(value: McpCredentialProjection): void
  invalidate(): void
}

export type McpConfigStoreScope = Omit<McpConfigurationReader, 'authority'> & {
  authority?: McpAuthorityProjection
  prepareFile(file: string): void
}

export function mcpConfigurationSchemaVersion(configFile: string): unknown {
  return readJson(configFile).value?.schemaVersion
}

function atomicReplace(root: string, path: string, content: string, prepareFile: (file: string) => void, beforePublish?: () => void): void {
  const mode = 0o600
  ensurePublicationParent(path, root, 0o700)
  withPublicationScratch(root, staging => publishStagedFile(staging, path, temporary => {
    const file = openSync(temporary, 'wx', mode)
    try { writeFileSync(file, content); fchmodSync(file, mode); fsyncSync(file) }
    finally { closeSync(file) }
    prepareFile(temporary)
  }, (temporary, target) => {
    beforePublish?.()
    renameSync(temporary, target)
  }), { deferCollection: true })
}

function mutationPath(path: unknown, editable: string[]): any[] {
  if (!Array.isArray(path) || !path.length || !editable.includes(path[0])
    || path.some((part: unknown) => !/^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]+$/.test(String(part)))) {
    throw new Error('MCP 修改路径或操作无效')
  }
  return path
}

function removeSavedGroup(groups: McpConfiguration['groups'], path: any[], operationCount: number) {
  const id = path[1]
  if (operationCount !== 1 || path[0] !== 'groups' || path.length !== 2 || typeof id !== 'string' || !groups.some(group => group.id === id)) {
    throw new Error('删除分组须单独指定已保存的分组 ID')
  }
  return { id, groups: groups.filter(group => group.id !== id) }
}

function updateField(next: Record<string, any>, groups: McpConfiguration['groups'], op: any, path: any[]) {
  if (!['set', 'unset'].includes(op.op)) throw new Error('MCP 修改路径或操作无效')
  if (path[0] === 'groups' && path.length === 3 && path[2] === 'id') {
    const saved = groups[Number(path[1])]
    if (saved && (op.op !== 'set' || op.value !== saved.id)) throw new Error('已保存的分组 ID 不能修改；请单独删除原分组后新建')
  }
  let parent: any = next
  for (const part of path.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, part)) throw new Error('MCP 修改路径不存在')
    parent = parent[part]
  }
  const key = path.at(-1)
  if (parent === null || typeof parent !== 'object' || Array.isArray(parent) && !/^\d+$/.test(String(key))) throw new Error('MCP 修改路径无效')
  if (op.op === 'set') parent[key] = structuredClone(op.value)
  else if (Array.isArray(parent)) parent.splice(Number(key), 1)
  else delete parent[key]
}

function retainedSourceDigests(next: Record<string, any>, current: McpConfiguration, value: McpConfiguration) {
  const knownIds = new Set(value.servers.map(server => server.id))
  const proposed = next.sourceTokenDigests
  if (isRecord(proposed)) {
    for (const [id, previous] of Object.entries(current.sourceTokenDigests ?? {})) {
      if (!knownIds.has(id) && proposed[id] === previous) delete proposed[id]
    }
  }
  return sourceTokenDigests(proposed, value.sharedToken, value.servers)
}

export class McpConfigStore {
  private readonly scope: McpConfigStoreScope
  private readonly validate: (value: McpConfiguration) => void
  constructor(scope: McpConfigStoreScope, validate: (value: McpConfiguration) => void) {
    this.scope = scope
    this.validate = validate
  }
  private get configFile(): string { return this.scope.configFile() }
  private get lockFile(): string { return this.configFile + '.lock' }
  private readFileView(validate: (value: McpConfiguration) => void): McpConfigurationView {
    const { raw, value: document } = readJson(this.configFile)
    if (document?.schemaVersion !== 2) throw new Error('MCP 配置须为 v2；请先运行 hep mcp migrate')
    const value = decode(document)
    validate(value)
    return { revision: createHash('sha256').update(raw).digest('hex'), value }
  }
  private readStoredView(validate: (value: McpConfiguration) => void): McpConfigurationView {
    if (this.scope.authority) {
      const { value: document } = readJson(this.configFile)
      if (document?.schemaVersion !== 2) throw new Error('MCP 配置须为 v2；请先运行 hep mcp migrate')
      const projected = this.scope.authority.read()
      const { groups } = document
      if (!Array.isArray(groups)) throw new Error('MCP 分组定义必须是数组')
      const value = { servers: projected.servers, sharedToken: projected.sharedToken, groups,
        ...(projected.sourceTokenDigests ? { sourceTokenDigests: projected.sourceTokenDigests } : {}) }
      validate(value)
      return { value, revision: createHash('sha256').update(projected.revision).update(JSON.stringify(groups)).digest('hex') }
    }
    return this.readFileView(validate)
  }
  view(): McpConfigurationView {
    return this.readStoredView(value => this.validate(value))
  }
  probeServers(): McpConfiguration['servers'] {
    return this.readStoredView(() => {}).value.servers
  }
  readBusinessCatalog(): McpConfiguration {
    return existsSync(this.configFile) ? this.view().value : readMcpRuntimeCatalog(this.scope.assetRoot) ?? this.view().value
  }
  prepareRuntimeCatalog(): void
  prepareRuntimeCatalog(prepare: (publish: () => void) => Promise<void>): Promise<void>
  prepareRuntimeCatalog(prepare?: (publish: () => void) => Promise<void>): void | Promise<void> {
    const publish = () => this.writeRuntimeCatalog(this.view().value)
    if (!prepare) return this.withLock(publish)
    const release = this.acquireLock(join(this.scope.assetRoot, 'mcp', 'manager.json.lock'))
    return Promise.resolve().then(() => prepare(publish)).finally(release)
  }
  private writeRuntimeCatalog(value: McpConfiguration, commit?: () => void): void {
    const path = mcpRuntimeCatalogPath(this.scope.assetRoot)
    const servers = value.servers.map(({ id, enabled, tools, specUrl, url }) => ({ id, enabled, tools, specUrl, url }))
    const projected = { schemaVersion: 'runtime', servers, groups: value.groups,
      ...(this.scope.authority ? { authority: 'postgres' } : {}),
      publicationAuth: { bearerToken: value.sharedToken } }
    const revision = createHash('sha256').update(JSON.stringify(projected)).digest('hex')
    const content = JSON.stringify({ ...projected, revision }) + '\n'
    if (!existsSync(path) || readFileSync(path, 'utf8') !== content) atomicReplace(this.scope.assetRoot, path, content, this.scope.prepareFile, commit)
    else commit?.()
  }
  ensureGroupToken(): McpConfigurationView {
    const current = this.view()
    if (current.value.sharedToken) return current
    return this.mutate([{ op: 'set', path: ['sharedToken'], value: randomBytes(32).toString('hex') }], current.revision)
  }
  mutate(ops: any[], revision: string): McpConfigurationView {
    if (!Array.isArray(ops) || typeof revision !== 'string') throw new Error('MCP 保存需要原始版本和修改操作')
    if (this.scope.authority) throw new Error('PostgreSQL MCP 配置须通过管理服务提交')
    return this.withLock(() => this.mutateLocked(ops, revision))
  }
  async save(ops: any[], revision: string, saveRegistry?: (revision: string, value: McpConfiguration) => Promise<McpCredentialProjection>) {
    const authority = this.scope.authority
    if (!authority) return this.mutate(ops, revision)
    if (!Array.isArray(ops) || typeof revision !== 'string') throw new Error('MCP 保存需要原始版本和修改操作')
    if (!saveRegistry) throw new Error('PostgreSQL MCP 配置须通过管理服务提交')
    const release = this.acquireLock()
    try {
      if (!lstatSync(this.configFile).isFile()) throw new Error('MCP 分组定义必须是实体文件')
      const document = readJson(this.configFile)
      const projection = authority.read()
      const current = this.view()
      const next = this.nextConfiguration(current, ops, revision)
      let result: McpCredentialProjection
      try { result = await saveRegistry(projection.revision, next) }
      catch (error) {
        if ((error as { code?: string }).code === 'mcp_commit_unknown') authority.invalidate()
        throw error
      }
      try {
        this.writeChangedGroups(document, current.value.groups, next.groups)
        authority.write(result)
        this.writeRuntimeCatalog(this.view().value)
      } catch {
        authority.invalidate()
        throw new Error('PostgreSQL MCP 登记已保存，投影需要刷新，请核对分组定义后重试')
      }
      return this.view()
    } finally { release() }
  }
  private writeChangedGroups(document: ReturnType<typeof readJson>, saved: McpConfiguration['groups'], next: McpConfiguration['groups']) {
    if (JSON.stringify(saved) === JSON.stringify(next)) return
    if (readFileSync(this.configFile, 'utf8') !== document.raw) throw new Error('MCP 分组定义已从 Git 变更')
    atomicReplace(this.scope.assetRoot, this.configFile, JSON.stringify({ ...document.value, groups: next }, null, 2) + '\n', this.scope.prepareFile)
  }
  private acquireLock(lockFile = this.lockFile) {
    let lock: number
    try { lock = openSync(lockFile, 'wx', 0o600) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('MCP 配置正在保存或保存锁未释放，请稍后重试')
      throw error
    }
    return () => { closeSync(lock); unlinkSync(lockFile) }
  }
  private withLock<T>(run: () => T): T {
    const release = this.acquireLock()
    try { return run() } finally { release() }
  }
  private mutateLocked(ops: any[], revision: string): McpConfigurationView {
    if (!lstatSync(this.configFile).isFile()) throw new Error('MCP 配置必须是实体文件')
    const current = this.view()
    const value = this.nextConfiguration(current, ops, revision)
    const content = JSON.stringify(encode(value), null, 2) + '\n'
    const raw = readFileSync(this.configFile, 'utf8')
    let committed = false
    try {
      this.writeRuntimeCatalog(value, () => {
        atomicReplace(this.scope.assetRoot, this.configFile, content, this.scope.prepareFile)
        committed = true
      })
    } catch (error) {
      if (committed) atomicReplace(this.scope.assetRoot, this.configFile, raw, this.scope.prepareFile)
      throw error
    }
    return this.view()
  }
  private nextConfiguration(current: McpConfigurationView, ops: any[], revision: string) {
    if (current.revision !== revision) throw new Error('MCP 配置已变化；请刷新后重试')
    const next = structuredClone(current.value) as Record<string, any>
    const editable = ['servers', 'groups', 'sharedToken']
    if (this.scope.authority) {
      editable.push('sourceTokenDigests')
      next.sourceTokenDigests ??= {}
    }
    let deletedGroup: string | undefined
    for (const op of ops) {
      const path = mutationPath(op?.path, editable)
      if (op.op === 'deleteGroup') {
        const removal = removeSavedGroup(current.value.groups, path, ops.length)
        deletedGroup = removal.id
        next.groups = removal.groups
        continue
      }
      updateField(next, current.value.groups, op, path)
    }
    if (!Array.isArray(next.servers) || !Array.isArray(next.groups) || typeof next.sharedToken !== 'string') {
      throw new Error('MCP 配置字段无效')
    }
    const nextIds = new Set(next.groups.map(group => group?.id))
    if (current.value.groups.some(group => group.id !== deletedGroup && !nextIds.has(group.id))) {
      throw new Error('已保存的分组 ID 固定。删除分组须使用独立的删除操作')
    }
    if (next.groups.length && !next.sharedToken) next.sharedToken = randomBytes(32).toString('hex')
    this.validate(next as McpConfiguration)
    migrateServiceOrigins(current.value, next as McpConfiguration)
    const value = decode(encode(next as McpConfiguration))
    const digests = retainedSourceDigests(next, current.value, value)
    return { ...value, ...(digests ? { sourceTokenDigests: digests } : {}) }
  }
}
