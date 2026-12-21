import { createRequire } from 'node:module'
import { existsSync, globSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { businessExport } from '../../host/hep-assets/contracts/business-module.ts'
import { resolveWorkspaceExtensionEntry, type WorkspaceExtension } from './extensions/entries.mts'
import { businessSources } from '@harness-engineering-platform/hep-assets/source'
import { verifyBusinessAssetCatalog } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { decode as decodeMcpConfiguration } from '../../host/hep-mcp/contracts/configuration-codec.ts'
import { bundlePaths } from './bundle-layout.mts'
import { copyTree, readJson, run } from './fsutil.mts'
import { sha256File, type Manifest } from './manifest.mts'

const yaml = createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))('js-yaml')
export const extensionDirectory = bundlePaths.offline + '/component-extensions'
export type ExtensionOutput = { id: string; output: string }

export function componentEnvironment(data: string, environment: string): Manifest['package']['arch'] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(environment)) throw new Error('更新包须明确声明部署环境')
  const document = yaml.load(readFileSync(join(data, 'config/deployment.yaml'), 'utf8'))
  const selected = document?.environments?.[environment]
  if (selected?.arch !== 'amd64' && selected?.arch !== 'arm64') throw new Error(`部署环境或架构无效：${environment}`)
  return selected.arch
}

export function workspaceExtensionDeclarations(data: string): WorkspaceExtension[] {
  const descriptor = readJson(join(data, 'workspace.json'))
  const extensions = descriptor?.extensions ?? []
  if (descriptor?.schemaVersion !== 1 || !Array.isArray(extensions)) throw new Error('数据仓工作区描述或扩展声明无效')
  const seen = new Set<string>()
  for (const item of extensions) {
    if (!item || typeof item.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(item.id) || seen.has(item.id)
      || typeof item.path !== 'string' || !/^(mcp|extensions\/[a-zA-Z0-9/_-]+)$/.test(item.path)
      || item.entry !== undefined && typeof item.entry !== 'string') throw new Error('数据仓扩展声明无效')
    seen.add(item.id)
  }
  return extensions
}

export function verifyBusinessCatalog(data: string, business: string) {
  verifyBusinessAssetCatalog(business)
  const { errors } = businessSources(data, business)
  if (Object.keys(errors).length) throw new Error(`业务 Harness 校验失败：${Object.keys(errors).join('、')}`)
}

export function verifyBusinessImports(data: string, business: string) {
  const descriptor = readJson(join(data, 'workspace.json'))
  for (const item of descriptor.extensions ?? []) {
    for (const specifier of Object.keys(item.imports ?? {})) {
      let exported: ReturnType<typeof businessExport>
      try { exported = businessExport(data, specifier, '.mjs', business) }
      catch { exported = businessExport(data, specifier, '.json', business) }
      if (sha256File(exported.file) !== exported.sha256) throw new Error(`业务导出与数据仓登记摘要不符：${specifier}`)
    }
  }
}

export function makeComponentExtensions(staging: string, program: string, data: string, business: string): ExtensionOutput[] {
  const env = { ...process.env, HARNESS_PROGRAM_ROOT: program, HEP_PROGRAM_ROOT: program,
    HARNESS_ASSET_ROOT: data, HEP_ASSET_ROOT: data, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HARNESS_MANAGER_DSH_HOME: join(staging, bundlePaths.managerHome) }
  return workspaceExtensionDeclarations(data).map(extension => {
    const entry = resolveWorkspaceExtensionEntry(program, data, extension)
    const boundary = extension.entry ? data : program
    if (realpathSync(entry) !== entry || !entry.startsWith(boundary + '/')) throw new Error(`扩展入口不属于声明的源码目录：${extension.id}`)
    const compiled = run(process.execPath, [entry], { cwd: program, env }).trim()
    const output = relative(data, compiled)
    if (!['.hep/state/build-cache/', '.hep/state/mcp/build-cache/'].some(root => output.startsWith(root))
        || realpathSync(compiled) !== compiled || !lstatSync(join(compiled, 'plugin.js'), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`数据仓扩展未生成有效的离线制品：${extension.id}`)
    }
    rmSync(join(compiled, 'node_modules'), { recursive: true, force: true })
    const destination = join(extensionDirectory, extension.id)
    copyTree(compiled, join(staging, destination))
    return { id: extension.id, output: destination }
  })
}

export function verifyComponentExtensions(root: string, data: string, entries: Manifest['files'], outputs: ExtensionOutput[]) {
  const expected = workspaceExtensionDeclarations(data).map(item => item.id).sort()
  const actual = outputs.map(item => item.id).sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('数据仓扩展清单与 Git 工作区声明不符')
  const declared = new Map(entries.map(entry => [entry.path, entry]))
  for (const { id, output } of outputs) {
    if (output !== join(extensionDirectory, id) || declared.get(output + '/plugin.js')?.type !== 'file') {
      throw new Error(`离线扩展入口缺失：${id}`)
    }
    for (const path of globSync('**/*', { cwd: join(root, output) })) {
      const type = lstatSync(join(root, output, path))
      if (!type.isDirectory() && !type.isFile()) throw new Error(`离线扩展包含非普通文件：${id}/${path}`)
    }
  }
  if (entries.some(entry => entry.path.startsWith(extensionDirectory + '/') && !outputs.some(({ output }) => entry.path.startsWith(output + '/')))) {
    throw new Error('更新包包含未登记的扩展制品')
  }
}

function validBusinessRepositoryRef(value: unknown): boolean {
  if (typeof value !== 'string' || value === 'HEAD' || value.startsWith('-')) return false
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) return true
  const ref = value.startsWith('refs/') ? value : `refs/heads/${value}`
  if (!/^refs\/(?:heads|tags)\/.+/u.test(ref)) return false
  try { run('git', ['check-ref-format', ref]); return true }
  catch { return false }
}

export function immediatelyAvailableData(data: string, businessPath: string): void {
  workspaceExtensionDeclarations(data)
  const managers = join(data, 'mcp/manager.json')
  if (existsSync(managers)) decodeMcpConfiguration(readJson(managers))
  const repositories = readJson(join(data, 'config/repositories.json'))
  const business = Array.isArray(repositories?.repositories)
    ? repositories.repositories.filter((record: { id?: string } | null) => record?.id === 'business-agents') : []
  if (business.length !== 1 || business[0].path !== businessPath || !validBusinessRepositoryRef(business[0].ref)) {
    throw new Error(`数据仓必须登记当前布局中的独立业务 Git 仓 ${businessPath} 及有效 Git 引用`)
  }
}
