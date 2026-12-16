import { pathToFileURL } from 'node:url'

export const name = 'schedule-root-scope'
export const inject = ['tools', 'agents', 'agentPresets']

export async function apply(ctx: any) {
  const tools = await import(pathToFileURL('/opt/dsh/packages/schedule/tool-schedule/lib/index.js').href)
  await ctx.plugin(tools, {})
  ctx.on('agent/created', ({ agent }: { agent: any }) => clockForAgent(ctx, agent))
}

export async function clockForAgent(ctx: any, agent: any) {
  const header = agent.session.header
  const preset = ctx.agentPresets?.composedPreset(agent.ctx) ?? header.agentPreset
  if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
    || preset !== process.env.DSH_EVAL_TARGET_PRESET) return
  const clock = await import(pathToFileURL('/opt/dsh/packages/context/time-context/lib/index.js').href)
  await agent.ctx.plugin(clock, {})
}
