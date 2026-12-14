import { readFileSync, realpathSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { isEvaluationAction } from '../../packages/host/hep-context/contracts/platform-rpc.ts'

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    'asset-root': { type: 'string' }, input: { type: 'string' }, 'request-id': { type: 'string' },
    'operation-id': { type: 'string' }, help: { type: 'boolean' }, json: { type: 'boolean' },
  } })
  if (values.help) {
    process.stdout.write('用法：hep agent <action> --asset-root <数据根> [--input <JSON文件或->] [--request-id <id>] [--operation-id <id>] [--json]\n按业务资产、评测或 SDK 路由动作，覆盖 business/list/detail/read、list/detail、assets/edit/cases/eval/runs、datasets、training-servers、documents、research、tasks 和 sdk。当前资产使用 business:<id>，Git tag 管理版本；写入核对文件摘要。\n')
  } else {
    if (positionals.length !== 1) throw new Error('须指定一个 agents action；使用 --help 查看用法')
    if (!/^(?:list|description|detail|new|create|(?:business|datasets|training-servers|engineering|assets|edit|cases|eval|runs|decision|compute-variants|migrations|fusion|features|research|tasks|sdk|versions|legacy|documents)(?:\/|$).+)$/.test(positionals[0]!)) throw new Error('不支持的 agents action；使用 --help 查看可用动作')
    const input = values.input ? JSON.parse(readFileSync(values.input === '-' ? 0 : values.input, 'utf8')) : {}
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('输入须为 JSON 对象')
    const request = { ...(input as Record<string, unknown>) }
    if (values['request-id'] !== undefined) request.request_id ??= values['request-id']
    if (values['operation-id'] !== undefined) request.operation_id ??= values['operation-id']
    const { defaultAssetRoot } = await import('../../packages/host/hep-context/contracts/paths.ts')
    const root = realpathSync(resolve(values['asset-root'] ?? defaultAssetRoot()))
    const action = positionals[0]!
    const signal = new AbortController().signal
    let result
    if (action.startsWith('sdk/')) {
      const { createSdkHandler } = await import('@harness-engineering-platform/hep-sdk/operations')
      result = await createSdkHandler(root)(action.slice(4), request, signal, undefined!)
    } else if (isEvaluationAction(action)) {
      const { createEvaluationAgentsHandler } = await import('@harness-engineering-platform/hep-evaluation/evaluation')
      result = await createEvaluationAgentsHandler(root)(action, request, signal, undefined!)
    } else {
      const { createBusinessAgentsHandler } = await import('./agent-management.mts')
      result = await createBusinessAgentsHandler(root)(action, request, signal, undefined!)
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    if (!result.ok) process.exitCode = 1
  }
} catch (error) {
  process.stderr.write(error instanceof SyntaxError ? '输入 JSON 无效\n' : 'CLI 调用失败，请核对 action、数据根与输入文件\n')
  process.exitCode = 1
}
