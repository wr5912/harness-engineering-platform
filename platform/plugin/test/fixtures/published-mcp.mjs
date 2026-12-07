import { McpConfigStore } from '../../src/mcp/store.ts'
import { contractConnection, probeMcpContract } from '../../src/mcp/contract-probe.ts'
import { contractDigest } from '../../../mcp/contracts.mts'

/** 测试真实来源发现和已发布目录；这组内存记录仅隔离 H14 存储。 */
export function publishedMcpServices(dataRoot) {
  const registry = new McpConfigStore(dataRoot, () => {})
  const snapshots = new Map(), observations = new Map()
  async function read(id) {
    const server = registry.view().value.servers.find(item => item.id === id)
    if (!server) return
    const connection = contractConnection(server)
    if (observations.get(id)?.connection !== connection) {
      const result = probeMcpContract(server, AbortSignal.timeout(2000)).then(value => {
        if ('error' in value) return { state:value.error, stage:value.stage, at:value.at, drift:[] }
        const digest = contractDigest(value.catalog)
        snapshots.set(digest,value.catalog)
        return { state:'ready', stage:'publication', at:value.at, drift:[], lkgDigest:digest }
      })
      observations.set(id,{connection,result})
    }
    return observations.get(id).result
  }
  const contracts = {
    async status(ids) { return new Map(await Promise.all(ids.map(async id => [id, await read(id)]))) },
    async retainedCatalog(_id, digest) { return snapshots.get(digest) },
    async recordToolCall() {},
    async observe(service) { return read(service.id) },
  }
  return { platformPersistence: {mcpContracts:() => contracts}, platformContext:{dataRoot},
    get(name) { return this[name] }, logger:() => ({debug(){}, info(){}, warn(){}}) }
}
