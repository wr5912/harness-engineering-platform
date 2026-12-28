import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { LfxBundle } from './composition-runtime.ts'
import { validateLfxFlow } from './lfx-bundle.ts'
import { lfxDeclaredSourcePath, lfxPythonModulePath } from './lfx-python-path.ts'
import { lfxPythonModuleValidator, lfxRuntimeDirectory } from './lfx-runtime-layout.ts'

function fileDeclaration(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('LFX Python 模块和资源需要以对象登记')
  return value as Record<string, unknown>
}

type LfxSourceReader = (path: string) => Buffer | undefined
type LfxSources = Pick<LfxBundle, 'flow' | 'modules' | 'resources' | 'typescript'>

function readDeclaredFiles(composition: string, declaration: unknown, pathOf: typeof lfxDeclaredSourcePath, read: LfxSourceReader) {
  return Object.fromEntries(Object.entries(fileDeclaration(declaration)).map(([name, entry]) => {
    const path = pathOf(composition, name, entry)
    const bytes = read(path)
    if (!bytes) throw new Error(`LFX Python 模块或资源缺失、经由符号链接或不是实体文件：${path}`)
    return [name, new TextDecoder('utf-8', { fatal: true }).decode(bytes)]
  }))
}

export function readLfxPythonSources(flow: LfxBundle['flow'], composition: string, read: LfxSourceReader): LfxSources {
  assertPythonFlow(flow)
  const declared = flow.metadata?.hep
  const modules = readDeclaredFiles(composition, declared?.modules, lfxPythonModulePath, read)
  const resources = declared?.resources === undefined ? undefined : readDeclaredFiles(composition, declared.resources, lfxDeclaredSourcePath, read)
  return { flow, modules, ...(resources && { resources }) }
}

export function loadLfxPythonSources(flow: LfxBundle['flow'], data: string, own: string): LfxSources {
  const root = realpathSync(dirname(data))
  if (realpathSync(data) !== join(root, 'mcp')) throw new Error('LFX Python 模块必须来自当前数据工作树')
  return readLfxPythonSources(flow, relative(root, own), path => {
    const file = join(root, path)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    return stat?.isFile() && realpathSync(file) === file ? readFileSync(file) : undefined
  })
}

function assertPythonFlow(flow: LfxBundle['flow']): void {
  if (flow.metadata?.hep?.typescript !== undefined) {
    throw new Error('LFX 业务代码必须使用 Python，流程仍包含 TypeScript 组件')
  }
}

function nodeSources(flow: LfxBundle['flow'], prefix = ''): Record<string, string> {
  const sources: [string, string][] = []
  for (const node of flow.data.nodes) {
    const template = node.data.node.template
    const id = prefix + node.id
    sources.push([id, template.code.value])
    const body = template.body?.value
    if (node.data.type === 'HepBatch' || Array.isArray(body?.data?.nodes)) {
      validateLfxFlow(body)
      assertPythonFlow(body)
      const metadata = body.metadata?.hep
      if (metadata?.modules !== undefined || metadata?.resources !== undefined || metadata?.hooks !== undefined) {
        throw new Error(`LFX 批次 ${id} 与所属流程共用 Python 模块、资源和钩子登记`)
      }
      sources.push(...Object.entries(nodeSources(body, id + '/')))
    }
  }
  return Object.fromEntries(sources)
}

export type LfxPythonHook = 'prepare' | 'artifacts'

export function lfxPythonHooks(bundle: LfxSources): Partial<Record<LfxPythonHook, string>> {
  const hooks: unknown = bundle.flow.metadata?.hep?.hooks
  if (hooks === undefined) return {}
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('LFX Python 钩子需要以对象登记')
  return Object.fromEntries(Object.entries(hooks).map(([phase, reference]) => {
    if (phase !== 'prepare' && phase !== 'artifacts') throw new Error(`LFX Python 钩子类型无效：${phase}`)
    const parsed = typeof reference === 'string' && /^([A-Za-z_][A-Za-z_0-9]*)\.[A-Za-z_][A-Za-z_0-9]*$/.exec(reference)
    if (!parsed || !Object.hasOwn(bundle.modules, parsed[1])) throw new Error(`LFX Python 钩子须引用已登记模块的函数：${phase}`)
    return [phase, reference]
  }))
}

export function validateLfxPythonBundle(bundle: LfxSources, program: string, python = process.env.HEP_LFX_PYTHON): void {
  assertPythonFlow(bundle.flow)
  if (bundle.typescript !== undefined) throw new Error('LFX 业务代码必须使用 Python，冻结包仍包含 TypeScript 组件')
  const declared = bundle.flow.metadata?.hep
  assertDeclaredFiles(declared?.modules, bundle.modules, '模块')
  assertDeclaredFiles(declared?.resources, bundle.resources ?? {}, '资源')
  if (!python) throw new Error('LFX Python 运行环境未准备')
  const entry = join(lfxRuntimeDirectory(program), lfxPythonModuleValidator)
  const result = spawnSync(python, ['-I', '-B', entry], {
    input: JSON.stringify({ modules: bundle.modules, resources: Object.keys(bundle.resources ?? {}), nodes: nodeSources(bundle.flow),
      hooks: lfxPythonHooks(bundle) }),
    encoding: 'utf8', timeout: 15_000, env: { LANG: 'C.UTF-8' },
  })
  if (result.error) throw new Error('无法执行 LFX Python 源码校验', { cause: result.error })
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'LFX Python 源码校验失败')
}

function assertDeclaredFiles(declaration: unknown, sources: Record<string, string>, label: string): void {
  const names = Object.keys(fileDeclaration(declaration))
  if (names.length !== Object.keys(sources).length || names.some(name => !Object.hasOwn(sources, name))) {
    throw new Error(`LFX Python 冻结${label}与流程登记不一致`)
  }
}
