import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { businessIdentity } from '../plugin/src/business-identity.ts'
import { assertCandidatePath } from '../plugin/src/models/harness-runtime.ts'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'

export const REPORT_ADVICE_IMPORT = '@hep-extension/report-advice'

/** 从工作区已声明的业务包导出解析一个内容固定的模块。 */
export function businessModule(dataRoot: string, specifier: string) {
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
    if (typeof target !== 'string' || !target.startsWith('./') || !target.endsWith('.mjs')) {
      throw new Error('公开的 MJS 导出不存在')
    }
    file = assertCandidatePath(directory, target.slice(2))
  } catch (cause) {
    throw new Error(`业务模块 ${specifier} 的包、公开导出或文件不可用`, { cause })
  }
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (sha256 !== binding.sha256) throw new Error(`业务模块 ${specifier} 与登记的内容摘要不一致`)
  return { file, repository, path: relative(repository, file), sha256 }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [root, specifier] = process.argv.slice(2)
  if (!root || specifier !== REPORT_ADVICE_IMPORT) throw new Error('需要数据根和已知报告模块名')
  console.log(JSON.stringify(businessModule(root, specifier)))
}
