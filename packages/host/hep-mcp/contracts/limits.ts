export { limitedText } from '@harness-engineering-platform/hep-context/http-response'

export const MAX_CATALOG_BYTES = 8 * 1024 * 1024
export const MAX_CATALOG_ITEMS = 2000
const MAX_NODES = 100_000
const MAX_DEPTH = 64

export class DiscoveryBudget {
  private nodes = 0
  private bytes = 0
  private readonly source: string
  constructor(source: string) { this.source = source }

  fail(kind: string, limit: number, location: string): never {
    throw new Error(`${this.source}：发现目录超出${kind}上限 ${limit}（${location}）；请缩小接口规范或分组后重新发现`)
  }

  node(depth: number, location: string) {
    if (depth > MAX_DEPTH) this.fail('嵌套深度', MAX_DEPTH, location)
    if (++this.nodes > MAX_NODES) this.fail('累计展开节点', MAX_NODES, location)
  }

  value(value: unknown, location: string, depth = 0): void {
    this.node(depth, location)
    if (value === undefined) return
    if (value && typeof value === 'object') {
      this.bytes += 2
      for (const [key, item] of Object.entries(value)) {
        this.bytes += Buffer.byteLength(JSON.stringify(key)) + 2
        this.value(item, location, depth + 1)
      }
    } else this.bytes += Buffer.byteLength(JSON.stringify(value))
    if (this.bytes > MAX_CATALOG_BYTES) this.fail('累计目录字节', MAX_CATALOG_BYTES, location)
  }
}
