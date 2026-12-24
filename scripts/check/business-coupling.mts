import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse } from 'yaml'
import { businessAgentsRoot } from '../../packages/host/hep-context/contracts/workspace.ts'
import type { Check, Context, Finding } from './types.mts'

const source = /^(?:platform|runtime|plugins|tests)\/.+\.(?:[cm]?[jt]sx?|py|sh|json|ya?ml)$/
const data = /(?:^|\/)(?:fixtures|snapshots|testdata|node_modules|dist|evidence)(?:\/|$)/
const testData = /(?:^|\/)(?:test|tests)(?:\/|$)|(?:^|\/)(?:test_[^/]+|[^/]+_test|[^/]+\.test)\.[^/]+$/
// 这些入口只保存迁移兼容、来源合同或验证命令，不承载业务实现。
const contractReference = /^(?:platform\/deploy\/mcp-migrate\.mts|platform\/plugin\/src\/assistant\/tool-contracts\.ts|runtime\/research\/validate_experiment\.mts|runtime\/adapters\/dsh-container\/(?:source-contract\.mts|verify-load\.sh))$/
const js = /\.[cm]?[jt]sx?$/
const astGrep = fileURLToPath(new URL('./node_modules/.bin/ast-grep', import.meta.url))

function domainPattern(ids: string[]) {
  const terms = new Set<string>()
  for (const id of ids) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw Error('业务资产清单包含无效的 agent_id')
    const parts = id.split('-')
    terms.add(id)
    for (let n = 2; n < parts.length; n++) terms.add(parts.slice(0, n).join('-'))
  }
  if (!terms.size) throw Error('业务资产清单缺少 agent_id')
  return `(?:^|[^a-z0-9])(?:${[...terms].sort((left, right) => right.length - left.length)
    .map(term => term.replaceAll('-', '[-_]')).join('|')})(?:$|[^a-z0-9])`
}

function jsLines(path: string, text: string, pattern: RegExp): number[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const lines = new Set<number>()
  function visit(node: ts.Node) {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isIdentifier(node)) && pattern.test(node.text)) {
      lines.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...lines]
}

function pythonLines(path: string, text: string, expression: string): number[] {
  const rules = {
    id: 'business-domain', language: 'Python', message: '业务领域引用',
    rule: { all: [{ any: [{ kind: 'string' }, { kind: 'identifier' }] }, { regex: expression }] },
  }
  const result = spawnSync(astGrep, ['scan', '--stdin', '--json=compact', '--inline-rules', JSON.stringify(rules)],
    { input: text, encoding: 'utf8', timeout: 4_000 })
  if (result.error || (result.status !== 0 && result.status !== 1)) throw Error(`无法使用 ast-grep 检查业务领域引用：${path}`)
  const matches = JSON.parse(result.stdout.trim() || '[]') as { range: { start: { line: number } } }[]
  return [...new Set(matches.map(match => match.range.start.line + 1))]
}

export function businessCouplingFindings({ files, read }: Pick<Context, 'files' | 'read'>, ids: string[]): Finding[] {
  const expression = domainPattern(ids), pattern = new RegExp(expression)
  return files.flatMap(path => {
    if (!source.test(path) || data.test(path)) return []
    const content = read(path)
    if (content === undefined) return []
    const findings: Finding[] = []
    if (pattern.test(path)) findings.push({ path, metric: 'domain-path', message: '业务领域源码路径归业务仓' })
    const text = content.toString('utf8')
    if (!pattern.test(text) || testData.test(path) || contractReference.test(path)) return findings
    const lines = js.test(path) ? jsLines(path, text, pattern)
      : path.endsWith('.py') ? pythonLines(path, text, expression)
      : text.split('\n').flatMap((line, index) => !line.trimStart().startsWith('#') && pattern.test(line) ? [index + 1] : [])
    for (const line of lines) findings.push({ path, line, metric: 'domain-reference', message: '通过业务资产合同或扩展登记引用业务领域' })
    return findings
  })
}

export const businessCouplingCheck: Check = {
  id: 'C-CON-06', scope: 'files', points: ['L'], mode: 'ratchet',
  metrics: ['domain-path', 'domain-reference'],
  run(context) {
    const dataRoot = process.env.HARNESS_ASSET_ROOT, business = process.env.HARNESS_BUSINESS_AGENTS_ROOT
      || (dataRoot ? businessAgentsRoot(dataRoot) : undefined)
    if (!business) throw Error('业务耦合检查需要集成工作区或 HARNESS_BUSINESS_AGENTS_ROOT')
    const manifest = parse(readFileSync(join(business, 'manifest.yaml'), 'utf8'))
    const ids = manifest?.agents?.map((entry: { agent_id: string }) => entry.agent_id)
    return businessCouplingFindings(context, ids ?? [])
  },
}
