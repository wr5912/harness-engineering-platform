import type { Context } from '@deepseek-ai/cordis'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'

const managementModules = new Set([
  '@deepseek-ai/dsh-cordis-client-runner',
  '@deepseek-ai/dsh-client-ui-cordis',
])

type ClientGraph = {
  rev: string
  entries: { id: string }[]
  batches: { entries: string[] }[]
}
type ClientModules = { graphFor(principal: Principal | undefined): ClientGraph }

function memberGraph(graph: ClientGraph): ClientGraph {
  const entries = graph.entries.filter(({ id }) => !managementModules.has(id))
  if (entries.length === graph.entries.length) return graph
  const batches = graph.batches.map(batch => ({ ...batch,
    entries: batch.entries.filter(id => !managementModules.has(id)),
  })).filter(batch => batch.entries.length > 0)
  return { ...graph, rev: `${graph.rev}-member`, entries, batches }
}

/** 用同一份成员装配清单渲染首页并发送客户端更新。 */
export function bindMemberClientGraph(ctx: Context) {
  ctx.inject(['clientModules'], child => child.effect(() => {
    const modules = child.get('clientModules') as ClientModules
    const original = modules.graphFor
    const descriptor = Object.getOwnPropertyDescriptor(modules, 'graphFor')
    Object.defineProperty(modules, 'graphFor', { configurable: true, value(this: ClientModules, principal: Principal | undefined) {
      const graph = original.call(this, principal)
      // 原生清单覆盖整个宿主，检查目录也由宿主共享。成员客户端仅装配自己的会话能力。
      return principal?.kind === 'hep-platform-member' ? memberGraph(graph) : graph
    } })
    return () => {
      if (descriptor) Object.defineProperty(modules, 'graphFor', descriptor)
      else Reflect.deleteProperty(modules, 'graphFor')
    }
  }))
}
