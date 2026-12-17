import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const mounts = new Map([
  ['@hep-extension/report-advice', ['advice.mjs', 'HEP_REPORT_ADVICE_SHA256']],
  ['@hep-extension/inspection-report', ['inspection-report.mjs', 'HEP_INSPECTION_REPORT_SHA256']],
  ['@hep-extension/inspection-operations', ['inspection-operations.mjs', 'HEP_INSPECTION_OPERATIONS_SHA256']],
  ['@hep-extension/report-document', ['report-document.mjs', 'HEP_REPORT_DOCUMENT_SHA256']],
])
let locate
if ([...mounts.values()].some(([, key]) => process.env[key])) {
  const pinned = new Map()
  for (const [name, [file, key]] of mounts) {
    const expected = process.env[key]
    if (!expected) throw new Error(`离线浏览器缺少固定报告模块 ${name}`)
    const mounted = new URL(file, 'file:///business-report/')
    const sha256 = createHash('sha256').update(readFileSync(mounted)).digest('hex')
    if (sha256 !== expected) throw new Error(`离线浏览器报告模块 ${name} 与固定摘要不一致`)
    pinned.set(name, mounted.href)
  }
  locate = name => pinned.get(name)
} else {
  const { businessModule } = await import('../../packages/host/hep-assets/contracts/business-module.ts')
  locate = name => pathToFileURL(businessModule(process.env.HARNESS_ASSET_ROOT, name).file).href
}
registerHooks({ resolve(name, context, next) {
  return next(mounts.has(name) ? locate(name) : name, context)
} })
