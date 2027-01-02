export const name = 'evaluation-judge-guard'
export const inject = ['tools']

export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: [] })
    agent.ctx.tools.guard(() => '评审 Session 禁止调用工具')
    agent.ctx.on('agent/pre-step', async (_step, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      // 当前 DSH 即使限制了工具也会投递业务 Skill 目录。
      return { ...decision, messages: decision.messages.filter(message => message.source.kind === 'user') }
    }, { prepend: true })
    agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => ({
      ...await next(),
      tools: [],
    }))
  })
}
