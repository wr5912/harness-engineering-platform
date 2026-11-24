import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Metafile } from '../plugin/node_modules/esbuild/lib/main.js'
import { businessIdentity } from '../plugin/src/business-identity.ts'
import { assertCandidatePath } from '../plugin/src/models/harness-runtime.ts'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'

export const REPORT_ADVICE_IMPORT = '@hep-extension/report-advice'
export const REPORT_DOCUMENT_IMPORT = '@hep-extension/report-document'
export const FAULT_REPORT_IMPORT = '@hep-extension/fault-report'
export const INSPECTION_RECEIPT_IMPORT = '@hep-extension/inspection-receipt'
export const INSPECTION_REPORT_IMPORT = '@hep-extension/inspection-report'
export const INSPECTION_OPERATIONS_IMPORT = '@hep-extension/inspection-operations'
export const DIAGNOSTIC_EVIDENCE_IMPORT = '@hep-extension/diagnostic-evidence'
export const DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT = '@hep-extension/diagnostic-proposal-prompt'
export const DIAGNOSTIC_PROPOSAL_SELECTION_IMPORT = '@hep-extension/diagnostic-proposal-selection'
export const ASSET_ALERTS_IMPORT = '@hep-extension/asset-alerts'
export const COMPOSITION_TEMPLATES_IMPORT = '@hep-extension/composition-templates'
export const THREAT_SOURCE_IMPORT = '@hep-extension/threat-source'
export const THREAT_REPLAY_IMPORT = '@hep-extension/threat-replay'
export const THREAT_STAGE_PROGRAM_IMPORT = '@hep-extension/threat-stage-program'
export const THREAT_TOOL_RECEIPT_IMPORT = '@hep-extension/threat-tool-receipt'
export const SOC_RECEIPT_IMPORT = '@hep-extension/soc-receipt'
export const EMERGENCY_ACTION_PARAMETERS_IMPORT = '@hep-extension/emergency-action-parameters'
export const reportModuleImports = [
  REPORT_ADVICE_IMPORT, REPORT_DOCUMENT_IMPORT, FAULT_REPORT_IMPORT, INSPECTION_REPORT_IMPORT, INSPECTION_OPERATIONS_IMPORT, INSPECTION_RECEIPT_IMPORT, DIAGNOSTIC_EVIDENCE_IMPORT,
  DIAGNOSTIC_PROPOSAL_SELECTION_IMPORT, THREAT_REPLAY_IMPORT, THREAT_STAGE_PROGRAM_IMPORT, SOC_RECEIPT_IMPORT, THREAT_TOOL_RECEIPT_IMPORT,
  EMERGENCY_ACTION_PARAMETERS_IMPORT,
] as const

/** 解析公开导出的地址和锁，读取方按资产类型核验内容。 */
export function businessExport(dataRoot: string, specifier: string, extension: '.mjs' | '.json') {
  let workspace
  try {
    workspace = JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8'))
  } catch (cause) {
    throw new Error(`业务模块 ${specifier} 无法读取工作区登记`, { cause })
  }
  const extensions = workspace?.extensions
  const imports = Array.isArray(extensions) ? extensions.flatMap(item =>
    item?.imports && Object.hasOwn(item.imports, specifier) ? [item.imports[specifier]] : []) : []
  if (imports.length !== 1) throw new Error(`业务模块 ${specifier} 需要唯一的工作区导入登记`)
  const binding = imports[0]
  if (typeof binding?.source !== 'string' || !binding.source.startsWith('business:')
    || typeof binding.package !== 'string' || !binding.package.startsWith('dsh/managed/')
    || typeof binding.export !== 'string' || !binding.export.startsWith('./')
    || typeof binding.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(binding.sha256)) {
    throw new Error(`业务模块 ${specifier} 的来源、包路径、导出或摘要无效`)
  }
  const { id, tag } = businessIdentity(binding.source)
  if (tag !== undefined) throw new Error(`业务模块 ${specifier} 应绑定当前工作区业务快照及内容摘要`)
  const repository = businessAgentsRoot(dataRoot)
  if (repository === resolve(dataRoot)) throw new Error(`业务模块 ${specifier} 缺少已配置的业务仓`)
  let file: string
  try {
    const agent = assertCandidatePath(repository, `agents/${id}`, true)
    const directory = assertCandidatePath(agent, binding.package, true)
    const pkg = JSON.parse(readFileSync(assertCandidatePath(directory, 'package.json'), 'utf8'))
    const target = pkg.exports && Object.hasOwn(pkg.exports, binding.export) ? pkg.exports[binding.export] : undefined
    if (typeof target !== 'string' || !target.startsWith('./') || !target.endsWith(extension)) {
      throw new Error(extension === '.mjs' ? '公开的 MJS 导出不存在' : '公开的 JSON 导出不存在')
    }
    file = assertCandidatePath(directory, target.slice(2))
  } catch (cause) {
    throw new Error(`业务模块 ${specifier} 的包、公开导出或文件不可用`, { cause })
  }
  return { file, repository, path: relative(repository, file), sha256: binding.sha256 as string, bytes: binding.bytes as number }
}

/** 从工作区已声明的业务包导出解析一个内容固定的模块。 */
export function businessModule(dataRoot: string, specifier: string) {
  const { file, repository, path, sha256 } = businessExport(dataRoot, specifier, '.mjs')
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (actual !== sha256) throw new Error(`业务模块 ${specifier} 与登记的内容摘要不一致`)
  return { file, repository, path, sha256 }
}

/** 编译只接入完成摘要核验的叶；未使用的报告能力可缺省。 */
export function reportModuleBindings(root: string) {
  const modules = new Map<string, ReturnType<typeof businessModule>>()
  const unresolved = new Map<string, unknown>()
  for (const name of reportModuleImports) {
    try { modules.set(name, businessModule(root, name)) }
    catch (error) { unresolved.set(name, error) }
  }
  return { modules, unresolved, aliases: Object.fromEntries([...modules].map(([name, entry]) => [name, entry.file])) }
}

export function assertReportModuleImports(metafile: Metafile, unresolved: ReadonlyMap<string, unknown>) {
  for (const output of Object.values(metafile.outputs)) {
    for (const reference of output.imports) {
      if (unresolved.has(reference.path)) throw unresolved.get(reference.path)
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [root, specifier] = process.argv.slice(2)
  if (!root || ![ASSET_ALERTS_IMPORT, COMPOSITION_TEMPLATES_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, ...reportModuleImports].includes(specifier)) {
    throw new Error('需要数据根和已知业务模块名')
  }
  console.log(JSON.stringify(businessModule(root, specifier)))
}
