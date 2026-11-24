import { chooseDiagnosticCheck } from '@hep-extension/diagnostic-proposal-selection'
import { canonical } from '@harness-platform/mcp/json-canonical'

/** 使用真实只读目录、参数 Schema 和原生模型调用评估业务提议。 */
export async function controlledDiagnosticProposal(services: any, mappings: Parameters<typeof chooseDiagnosticCheck>[0], input: any, config: any, context: any) {
  if (!services.describe || !services.propose || !services.validateSchema) throw new Error('提议服务或真实Schema校验器未装载')
  return chooseDiagnosticCheck(mappings, input, config, context, {
    async readonlyCapability(connection: string, operation: string, args: unknown) {
      const capability = await services.describe(connection, operation, context.signal)
      if (capability.readonly === true && services.validateSchema(capability.inputSchema, args)) return capability
    },
    async propose(payload: unknown, budgetMs: number) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const budget = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`提议超出独立预算 ${budgetMs}ms`), { name: 'TimeoutError' })), budgetMs)
      })
      try {
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(budgetMs)])
        return await Promise.race([services.propose(payload, signal), budget])
      } finally { clearTimeout(timer) }
    },
    matches(choice: { args: unknown; inputSchema: unknown }, args: unknown) {
      return canonical(args) === canonical(choice.args) && services.validateSchema(choice.inputSchema, args)
    },
  })
}
