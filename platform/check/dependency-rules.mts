import type { Check } from './types.mts'

export const mcpDependencyCheck: Check = {
  id: 'C-DEP-01', mode: 'block', scope: 'files', points: ['B'],
  async run() {
    const { checkBusinessMcpDependencies } = await import('../plugin/build.mjs')
    try {
      await checkBusinessMcpDependencies()
      return []
    } catch (error) {
      return [{ path: 'platform/plugin/business-boundary.mts', message: (error as Error).message }]
    }
  },
}
