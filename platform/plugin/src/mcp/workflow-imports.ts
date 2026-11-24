import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export function withinWorkflowSource(directory: string, file: string) {
  const path = relative(directory, file)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

export function workflowSourceDirectory(data: string, id: string) {
  const directory = join(realpathSync(data), 'compositions', id)
  if (realpathSync(directory) !== directory) throw new Error('工作流源码目录不能由符号链接替换')
  return directory
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function relativeSourcePath(value: unknown, allowRoot = false): asserts value is string {
  if (typeof value !== 'string' || (!(allowRoot && value === '.') &&
    !value.split('/').every(segment => segment && segment !== '.' && segment !== '..' && !/[\\:\0]/.test(segment)))) {
    throw new Error('工作流导入声明需要规范的相对路径')
  }
}

function sourcePath(root: string, value: unknown, allowRoot = false) {
  relativeSourcePath(value, allowRoot)
  const file = realpathSync(join(root, value))
  if (!withinWorkflowSource(root, file)) throw new Error('工作流导入声明超出登记的源码目录')
  return file
}

function workflowDeclaration(root: string, entry: unknown) {
  relativeSourcePath(entry)
  const directory = dirname(join(root, entry))
  if (!lstatSync(join(directory, 'workflow-imports.json'), { throwIfNoEntry: false })) return
  const extensionDir = sourcePath(root, dirname(entry), true)
  if (dirname(sourcePath(root, entry)) !== extensionDir) throw new Error('工作流扩展的构建入口超出登记目录')
  const manifest = sourcePath(extensionDir, 'workflow-imports.json')
  const definition: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
  if (!object(definition) || definition.schemaVersion !== 1 || typeof definition.source !== 'string' || !object(definition.aliases)) {
    throw new Error('工作流导入声明版本或别名无效')
  }
  const source = sourcePath(extensionDir, definition.source)
  if (source !== join(extensionDir, definition.source) || !statSync(source).isDirectory()) {
    throw new Error('工作流导入声明需要独立的源码目录')
  }
  return { manifest, source, aliases: Object.entries(definition.aliases) }
}

function workflowAlias(root: string, specifier: string, target: unknown, aliases: Record<string, string>) {
  if (!/^@[a-z0-9-]+\/[a-z0-9-]+$/.test(specifier) || specifier.startsWith('@hep-extension/') ||
    specifier === '@mcp/workflows' || Object.hasOwn(aliases, specifier)) {
    throw new Error(`工作流导入别名无效或重复：${specifier}`)
  }
  const file = sourcePath(root, target, true)
  const stat = statSync(file)
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('工作流导入别名需要目录或文件')
  return { file, directory: stat.isDirectory() }
}

/** 仅从程序仓登记的扩展读取静态源码导入，数据工作区业务导出独立按内容锁校验。 */
export function workflowImports(programRoot: string) {
  const root = realpathSync(programRoot)
  const contracts = join(root, 'platform/plugin/src/mcp')
  const aliases: Record<string, string> = { '@harness-platform/mcp': contracts }
  const sourceRoots: string[] = []
  const moduleAliases = new Map<string, { file: string; directory: boolean }>()
  const registryPath = 'platform/extensions/entries.json'
  const registry = lstatSync(join(root, registryPath), { throwIfNoEntry: false }) ? sourcePath(root, registryPath) : undefined
  const entries: unknown = registry ? JSON.parse(readFileSync(registry, 'utf8')) : {}
  if (!object(entries)) throw new Error('扩展入口登记无效')
  const declarations = registry ? [registry] : []
  for (const entry of Object.values(entries)) {
    const definition = workflowDeclaration(root, entry)
    if (!definition) continue
    sourceRoots.push(definition.source)
    declarations.push(definition.manifest)
    for (const [specifier, target] of definition.aliases) {
      const alias = workflowAlias(definition.source, specifier, target, aliases)
      aliases[specifier] = alias.file
      moduleAliases.set(specifier, alias)
    }
  }
  return {
    aliases,
    declarations,
    permits(file: string, own: string, includeContracts = false) {
      return withinWorkflowSource(own, file)
        || sourceRoots.some(source => withinWorkflowSource(source, file))
        || (includeContracts && withinWorkflowSource(contracts, file))
    },
    resolveModule(data: string, specifier: string) {
      const [scope, name, ...segments] = specifier.split('/')
      const alias = moduleAliases.get(`${scope}/${name}`)
      if (!alias) return realpathSync(resolve(data, specifier))
      if (!segments.length) return alias.file
      if (!alias.directory) throw new Error('LFX 模块只能来自本编排或平台 MCP 框架')
      return sourcePath(alias.file, segments.join('/'))
    },
  }
}
