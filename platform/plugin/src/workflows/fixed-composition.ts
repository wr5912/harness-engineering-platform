import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import type { ModelAttemptContext } from '../evaluation/model-attempts.ts'

export type FixedCompositionBinding = {
  group_id: string; group_target_digest: string; tool_name: string
  group_link_version?: 1 | 2
  compositionId: string; versionId: string; expectedImplementationDigest: string; input_schema: Record<string, any>
}
const executions = new AsyncLocalStorage<ModelAttemptContext>()
const GROUP_TARGET_META_KEY = 'io.deepseek.dsh/mcp-group-target'
const canonical = (value: any): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)

/** 此名称须与工作流一起加入 Candidate 的原生工具路由/可见范围。 */
export function fixedCompositionToolName(name: string, binding: FixedCompositionBinding): string {
  return `hep_fixed_${createHash('sha256').update(name).update('\0').update(canonical(binding)).digest('hex').slice(0, 32)}`
}
export function withFixedCompositionExecution<T>(execution: ModelAttemptContext, task: () => T): T { return executions.run(execution, task) }

function graphExecution(value: any): any {
  if (value.structuredContent?.graph_execution) return value.structuredContent.graph_execution
  for (const block of value.content ?? []) if (block.type === 'text') {
    try { const graph = JSON.parse(block.text)?.graph_execution; if (graph) return graph } catch { /* 普通工具文字不是图事实。 */ }
  }
}
function decodedResult(value: any): any {
  if (value.structuredContent) return value.structuredContent
  for (const block of value.content ?? []) if (block.type === 'text') {
    try { return JSON.parse(block.text) } catch { /* 普通文字结果不能证明实际版本。 */ }
  }
}

/** 注册固定版本的原生子工具；实际派发仍必须使用 ctx.tools.execute，保留 Guard 与取消。 */
export function registerFixedCompositionTools(ctx: any, bindings: Record<string, FixedCompositionBinding>): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const [name, supplied] of Object.entries(bindings)) {
    const binding: FixedCompositionBinding = structuredClone(supplied)
    const groupVersion = binding.group_link_version ?? 1
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(binding.group_id) || !/^[0-9a-f]{64}$/.test(binding.group_target_digest)
      || !/^[0-9a-f]{64}$/.test(binding.versionId) || !/^[0-9a-f]{64}$/.test(binding.expectedImplementationDigest)
      || typeof binding.compositionId !== 'string' || !/^[a-z0-9-]{1,80}$/.test(binding.compositionId)
      || ![1, 2].includes(groupVersion) || typeof binding.tool_name !== 'string'
      || !(groupVersion === 2 ? /^[A-Za-z0-9_.-]+$/.test(binding.tool_name) : binding.tool_name.startsWith('mcp__compositions__'))
      || !binding.input_schema || typeof binding.input_schema !== 'object') throw new Error('固定组合绑定无效')
    const alias = fixedCompositionToolName(name, binding)
    ctx.tools.register({ name: alias, description: `执行固定组合 ${name}`, parameters: binding.input_schema,
      isConcurrencySafe: () => false,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args: any, value: any) => value.content ?? [],
        presentationMeta: (_args: any, value: any) => ({ ...(graphExecution(value) ? { graph_execution: graphExecution(value) } : {}), fixed_composition: {
          composition_id: binding.compositionId, version_id: binding.versionId, implementation_digest: binding.expectedImplementationDigest } }) },
      async execute(args: Record<string, any>, exec: any) {
        exec.signal.throwIfAborted()
        if (!ctx.tools.get(name, exec.agent)) throw new Error('固定组合原工具不在当前实例范围')
        const manager = ctx.mcpSessionManager
        if (typeof manager?.listGroupTools !== 'function' || typeof manager?.callGroupTool !== 'function') throw new Error('原生 MCP 分组服务未就绪')
        try {
          const listed = await manager.listGroupTools(binding.group_id, groupVersion, exec.signal)
          if (!listed.tools?.some((tool: any) => tool.name === binding.tool_name && (groupVersion === 1
              || tool._meta?.['io.deepseek.dsh/mcp-group-tool']?.serverId === 'platform-compositions'
                && tool._meta['io.deepseek.dsh/mcp-group-tool'].kind === 'tool'
                && tool._meta['io.deepseek.dsh/mcp-group-tool'].sourceName === binding.tool_name))) throw new Error('固定组合工具不属于当前 MCP 分组')
          const outer = executions.getStore()
          const execution = { execution_id: `fixed-${randomUUID()}`, ...(outer?.parent_run_id ? { parent_run_id: outer.parent_run_id } : {}),
            ...(outer?.case_id ? { case_id: outer.case_id } : {}), session_id: exec.agent?.session?.id, tool_call_id: exec.callId }
          if (!execution.session_id || !execution.tool_call_id) throw new Error('固定组合缺少原生执行身份')
          let value: any
          try {
            value = await manager.callGroupTool(binding.group_id, groupVersion, binding.tool_name, args,
              { harness: { compositionId: binding.compositionId, versionId: binding.versionId,
                expectedImplementationDigest: binding.expectedImplementationDigest, execution },
              ...(listed._meta?.[GROUP_TARGET_META_KEY] ? { [GROUP_TARGET_META_KEY]: listed._meta[GROUP_TARGET_META_KEY] } : {}) }, exec)
          } catch {
            // 派发后丢失回执不能推成零调用，保留身份让资源比较明确阻断。
            return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '固定组合回执未知',
              graph_execution: { ...execution, complete: false, model_attempts: [], unknown_reasons: ['fixed-composition-receipt-missing'] } }) }] }
          }
          const actual = decodedResult(value)
          const matches = actual?.version?.versionId === binding.versionId && actual?.version?.implementationDigest === binding.expectedImplementationDigest
          // 原始MCP错误也保留图用量；调用方据isError将工作流结论置失败。
          return matches || value.isError ? value : { ...value, isError: true }
        } catch (error) {
          if (exec.signal.aborted) throw error
          throw new Error('固定组合执行失败，请核对版本、实现和原生 MCP 分组')
        }
      } })
    aliases.set(name, alias)
  }
  return aliases
}
