import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const specifier = '@hep-extension/report-advice'
let locate
if (process.env.HEP_REPORT_ADVICE_SHA256) {
  const mounted = new URL('file:///report-advice.mjs')
  const sha256 = createHash('sha256').update(readFileSync(mounted)).digest('hex')
  if (sha256 !== process.env.HEP_REPORT_ADVICE_SHA256) throw new Error('离线浏览器报告模块与固定摘要不一致')
  locate = () => mounted.href
} else {
  const { businessModule } = await import('../../../../extensions/business-module.mts')
  locate = () => pathToFileURL(businessModule(process.env.HARNESS_ASSET_ROOT, specifier).file).href
}
registerHooks({ resolve(name, context, next) {
  return next(name === specifier ? locate() : name, context)
} })
