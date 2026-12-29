import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'

try {
  const [root, id, commit] = process.argv.slice(2)
  if (!root) throw new Error('缺少数据工作区')
  if (!id) throw new Error('请指定业务来源 business:<agent-id> 或其固定 Git 版本')
  const source = runtimeSource(root, id, commit)
  process.stdout.write(JSON.stringify(source))
} catch (error) {
  const failed = error as Error & { code?: string; details?: Record<string, unknown> }
  process.stderr.write((failed.code ? JSON.stringify({ code: failed.code, message: failed.message, ...failed.details }) : failed.message) + '\n')
  process.exitCode = 1
}
