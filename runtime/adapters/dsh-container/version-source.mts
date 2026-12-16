import { versionSource } from '../../../packages/host/hep-assets/contracts/version-source.ts'
import { businessSource } from '@harness-engineering-platform/hep-assets/source'

try {
  const [root, id, commit] = process.argv.slice(2)
  if (!root) throw new Error('缺少数据工作区')
  if (!id) throw new Error('请指定业务来源或旧版本 ID')
  const source = id.startsWith('business:') ? businessSource(root, id)
    : versionSource(root, id, commit)
  process.stdout.write(JSON.stringify(source))
} catch (error) {
  const failed = error as Error & { code?: string; details?: Record<string, unknown> }
  process.stderr.write((failed.code ? JSON.stringify({ code: failed.code, message: failed.message, ...failed.details }) : failed.message) + '\n')
  process.exitCode = 1
}
