import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'

const { ToolStep } = await runtimeModule('@deepseek-ai/dsh-tools/pipeline')

export async function executeNative(ctx, { name, arguments: args = {}, callId = 'test-call', ...identity }) {
  const batch = await ctx.tools.execute({ ...identity, calls: [{ id: callId, name, arguments: JSON.stringify(args) }] })
  return batch.results[0].result
}
