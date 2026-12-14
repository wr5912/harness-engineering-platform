export const name = 'legacy-prompt-variables'
export const inject = ['systemPrompt', 'workingDirectory']

export function apply(ctx: any) {
  ctx.systemPrompt.variable('cwd', ({ agent }: { agent?: any }) => agent
    ? ctx.workingDirectory.get(agent.session) : undefined)
}
