import { existsSync, globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contract } from '../../packages/host/hep-context/contracts/directory-layout-contract.ts'

function declaredPatterns(pattern: string): string[] {
  // 有限的文件名枚举逐项核对。含通配符的集合沿既有发现规则执行。
  if (['*', '?', '[', '\\'].some(symbol => pattern.includes(symbol))) return [pattern]
  const group = /\{([^{}]*,[^{}]*)\}/u.exec(pattern)
  if (!group) return [pattern]
  const before = pattern.slice(0, group.index)
  const after = pattern.slice(group.index + group[0].length)
  return group[1].split(',').flatMap(name => declaredPatterns(before + name + after)).sort()
}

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
const dataPrefix = '../' + contract.splitWorkspace.data + '/'
const dataPresent = existsSync(join(root, dataPrefix))
const files = new Set<string>()
for (const pattern of patterns.flatMap(declaredPatterns)) {
  const matches = globSync(pattern, { cwd: root, exclude }).sort()
  if (!matches.length) {
    if (pattern.startsWith(dataPrefix) && !dataPresent) continue
    if (exclude.length && globSync(pattern, { cwd: root }).length) continue
    throw Error(`平台测试套件 ${suite} 缺少已登记的用例：${pattern}`)
  }
  for (const file of matches) files.add(file)
}
if (!files.size) throw Error(`未发现平台测试文件：${suite}`)
process.stdout.write([...files].map(path => join(root, path)).join('\0') + '\0')
