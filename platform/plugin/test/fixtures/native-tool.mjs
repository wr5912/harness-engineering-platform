import { runtimeModule } from '../../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const { ToolStep } = await runtimeModule('@deepseek-ai/dsh-tools/pipeline')

export async function executeNative(ctx, { name, arguments: args = {}, callId = 'test-call', ...identity }) {
  const toolStep = ToolStep.capture(ctx.tools, identity.agent)
  const batch = await ctx.tools.execute({ ...identity, toolStep, calls: [{ id: callId, name, arguments: JSON.stringify(args) }] })
  return batch.results[0].result
}
