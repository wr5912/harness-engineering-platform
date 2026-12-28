import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { hasCurrentProgramLayout, programPackageEntry } from '@harness-engineering-platform/hep-context/program-io'

const workflowPrefix = '@harness-platform/mcp'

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
    specifier === '@mcp/workflows' || specifier === workflowPrefix || Object.hasOwn(aliases, specifier)) {
    throw new Error(`工作流导入别名无效或重复：${specifier}`)
  }
  const file = sourcePath(root, target, true)
  const stat = statSync(file)
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('工作流导入别名需要目录或文件')
  return file
}

export function historicalExtensionRegistry(root: string) {
  const path = 'platform/extensions/entries.json'
  if (!lstatSync(join(root, path), { throwIfNoEntry: false })) return
  const file = sourcePath(root, path)
  const entries: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!object(entries)) throw new Error('扩展入口登记无效')
  return { file, entries }
}

const legacyContractDirectory = 'packages/tooling/hep-deploy/platform-support/plugin/src/mcp'
const workflowAction = { owner: 'packages/host/hep-mcp', specifier: './workflow-action',
  target: './contracts/workflow-action.ts', historical: `${legacyContractDirectory}/action-api.ts`, label: '工作流调用' }

function platformWorkflowAliases(root: string): Record<string, string> {
  const canonical = join(root, 'packages/host/hep-mcp/contracts/json-canonical.ts')
  const contracts = join(root, legacyContractDirectory)
  if (!hasCurrentProgramLayout(root)) return { [workflowPrefix]: contracts, [`${workflowPrefix}/json-canonical`]: canonical }
  return {
    [`${workflowPrefix}/action-api`]: programPackageEntry(root, workflowAction, true).file,
    [`${workflowPrefix}/json-canonical`]: canonical,
  }
}

function dataWorkflowDeclaration(root: string, extension: unknown) {
  if (!object(extension)) throw new Error('工作区扩展登记无效')
  if (extension.entry == null) return
  const { path, entry } = extension
  relativeSourcePath(entry)
  relativeSourcePath(path)
  if ((path !== 'mcp' && !path.startsWith('extensions/')) || !withinWorkflowSource(join(root, path), join(root, entry))) {
    throw new Error('工作流扩展必须登记源码所属目录')
  }
  const declaration = workflowDeclaration(root, entry)
  if (!declaration) return
  const owner = sourcePath(root, path)
  const executable = sourcePath(root, entry)
  if (owner !== join(root, path) || executable !== join(root, entry) || !lstatSync(executable).isFile()
    || declaration.manifest !== join(dirname(executable), 'workflow-imports.json')
    || !withinWorkflowSource(owner, declaration.source)) {
    throw new Error('工作流扩展入口或导入声明超出登记目录')
  }
  return declaration
}

function dataWorkflowDeclarations(assetRoot: string) {
  const workspace = join(assetRoot, 'workspace.json')
  const stat = lstatSync(workspace, { throwIfNoEntry: false })
  if (!stat) return []
  if (!stat.isFile()) throw new Error('工作区扩展登记必须是普通文件')
  const root = realpathSync(assetRoot)
  const descriptor: unknown = JSON.parse(readFileSync(workspace, 'utf8'))
  if (!object(descriptor)) throw new Error('工作区扩展登记无效')
  const extensions = descriptor.extensions ?? []
  if (!Array.isArray(extensions)) throw new Error('工作区扩展登记必须是列表')
  return extensions.map(extension => dataWorkflowDeclaration(root, extension)).filter(item => item !== undefined)
}

function registeredDataFiles(assetRoot: string, aliases: Record<string, string>, declarations: string[]) {
  const files = new Set<string>()
  for (const definition of dataWorkflowDeclarations(assetRoot)) {
    declarations.push(definition.manifest)
    for (const [name, target] of definition.aliases) {
      if (!/^@harness-platform\/mcp\/[a-z0-9-]+(?:\/[a-z0-9-]+\.ts)?$/.test(name) || Object.hasOwn(aliases, name)) {
        throw new Error(`工作流扩展别名无效或重复：${name}`)
      }
      relativeSourcePath(target)
      const file = sourcePath(definition.source, target)
      if (file !== join(definition.source, target) || !file.endsWith('.ts') || !lstatSync(file).isFile()) {
        throw new Error('工作流扩展别名必须定位所属目录中的 TypeScript 文件')
      }
      aliases[name] = file
      files.add(file)
    }
  }
  return files
}

export function workflowImports(programRoot: string, assetRoot?: string) {
  const root = realpathSync(programRoot)
  const aliases = platformWorkflowAliases(root)
  const legacyContracts = aliases[workflowPrefix]
  const platformFiles = new Set(Object.entries(aliases).filter(([specifier]) => specifier !== workflowPrefix).map(([, file]) => file))
  const sourceRoots: string[] = []
  const registry = historicalExtensionRegistry(root)
  const declarations = registry ? [registry.file] : []
  for (const entry of Object.values(registry?.entries ?? {})) {
    const definition = workflowDeclaration(root, entry)
    if (!definition) continue
    sourceRoots.push(definition.source)
    declarations.push(definition.manifest)
    for (const [specifier, target] of definition.aliases) {
      aliases[specifier] = workflowAlias(definition.source, specifier, target, aliases)
    }
  }
  const dataFiles = assetRoot && !legacyContracts ? registeredDataFiles(assetRoot, aliases, declarations) : undefined
  return {
    aliases,
    declarations,
    permits(file: string, own: string, includeContracts = false) {
      return withinWorkflowSource(own, file)
        || sourceRoots.some(source => withinWorkflowSource(source, file))
        || (includeContracts && (platformFiles.has(file) || dataFiles?.has(file) === true
          || Boolean(legacyContracts && withinWorkflowSource(legacyContracts, file))))
    },
  }
}
