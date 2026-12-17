import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
const config = JSON.parse(readFileSync(join(root, '.hep/checks.json'), 'utf8'))
const suite = process.argv[3]
const patterns = config.test_suites?.[suite]
if (!Array.isArray(patterns)) throw Error(`未登记的平台测试套件：${suite}`)
// 挂载证明读取容器内的 /proc，由控制仓的 Harness 套件在目标容器中执行。
const excludedBySuite: Record<string, string[]> = {
  'test-runtime': ['packages/runtime/hep-business-runtime/adapter/test_home_submounts.mjs'],
  'test-plugin': ['packages/host/hep-mcp/tests/mcp-lfx-worker{,-lifecycle}.test.mts', ...(config.test_suites['test-lfx-native'] ?? [])],
}
const exclude = excludedBySuite[suite] ?? []
const files = [...new Set(patterns.flatMap(pattern => globSync(pattern, { cwd: root, exclude }).sort()))]
if (!files.length) throw Error(`未发现平台测试文件：${suite}`)
process.stdout.write(files.map(path => join(root, path)).join('\0') + '\0')
