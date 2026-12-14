export const name = 'legacy-child-filter'
export const inject = ['tools', 'agents']

export function apply(ctx: any, config: { allow: string[] }) {
  const allowed = new Set(config.allow)
  ctx.on('agent/created', ({ agent }: { agent: any }) => {
    agent.ctx.tools.restrict({ allow: config.allow.filter(name => ctx.tools.get(name, agent) !== undefined) })
  })
  ctx.tools.guard((exec: any) => allowed.has(exec.name) ? undefined : 'Legacy child tool filter denied this tool')
}
