import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import type { Check, Context, Finding } from './types.mts'

const source = /^(?:platform|runtime|plugins|mcp)\/.+(?:\.(?:[cm]?[jt]sx?|py|sh)|\/dsh-(?:dev|eval))$/
const fixture = /(?:^|\/)(?:test|tests|fixtures|dist|lib|node_modules|evidence|\.upstream)(?:\/|$)|^mcp\/.+\/(?:versions|src\/generated)\/|(?:^|\/)test[_-][^/]+\.(?:[cm]?[jt]sx?|py)$|\.test\.[cm]?[jt]sx?$/
const workspaceLiteral = /^(?:\.\.?\/)*(?:mcp\/)?\.(?:local|hep-lab)(?:\/|$)/
const workspaceMatcher = /^\/\^\\\.(?:local|hep-lab)(?:\\\/|\(\?:\\\/|[$/])/
const homeLiteral = /(?:^|\s)~\/(?:harness-engineering-platform-data|hep-lab)(?:\/|\b)/
const rootPathCalls = new Set(['join', 'resolve', 'dataPath', 'repoPath'])
const astGrep = fileURLToPath(new URL('./node_modules/.bin/ast-grep', import.meta.url))

function finding(path: string, line: number, metric: string): Finding {
  return { path, line, metric, message: '由平台路径模块解析当前工作区与用户目录' }
}

function typescriptPaths(path: string, text: string): Finding[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true)
  const findings: Finding[] = []
  const add = (node: ts.Node, metric: string) => findings.push(finding(path, file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, metric))
  const literal = (node: ts.Node) => ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text : ''
  const checkLocalPath = (node: ts.Node) => {
    if (workspaceLiteral.test(literal(node))) add(node, 'local-path')
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
      if (rootPathCalls.has(name)) node.arguments.slice(1).forEach(checkLocalPath)
      if (name === 'homedir' && node.arguments.length === 0) add(node, 'home-root')
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      node.arguments?.slice(0, 1).forEach(checkLocalPath)
    }
    if (ts.isRegularExpressionLiteral(node) && workspaceMatcher.test(node.text)) add(node, 'local-path')
    if (homeLiteral.test(literal(node))) add(node, 'home-root')
    ts.forEachChild(node, visit)
  }
  visit(file)
  return findings
}

const pythonRules = String.raw`id: local-path
language: Python
message: 使用统一的本地数据路径
severity: warning
rule:
  all:
    - kind: string
    - regex: ^["']\.local(?:/[^"']*)?["']$
    - inside:
        kind: binary_operator
        stopBy: end
---
id: home-root
language: Python
message: 使用统一的用户目录解析
severity: warning
rule:
  pattern: Path.home()
`

function pythonPaths(path: string, text: string): Finding[] {
  if (!text.includes('.local') && !text.includes('Path.home')) return []
  const result = spawnSync(astGrep, ['scan', '--stdin', '--json=compact', '--inline-rules', pythonRules],
    { input: text, encoding: 'utf8', timeout: 4000, maxBuffer: 4 * 1024 * 1024 })
  if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error('无法解析 Python 路径引用：' + path)
  const items = JSON.parse(result.stdout.trim() || '[]') as { ruleId: string; range: { start: { line: number } } }[]
  return items.sort((a, b) => a.range.start.line - b.range.start.line || a.ruleId.localeCompare(b.ruleId))
    .map(item => finding(path, item.range.start.line + 1, item.ruleId))
}

function shellPaths(path: string, text: string): Finding[] {
  return text.split('\n').flatMap((line, index) => {
    if (line.trimStart().startsWith('#')) return []
    const result = []
    if (/(?:\$\{[A-Za-z_][A-Za-z_0-9]*\}|\$[A-Za-z_][A-Za-z_0-9]*)\/\.local(?:[/\s"'\x60]|$)/.test(line)) result.push(finding(path, index + 1, 'local-path'))
    if (homeLiteral.test(line) || /\$(?:\{HOME\}|HOME)\/(?:harness-engineering-platform-data|hep-lab)(?:[/\s"']|$)/.test(line)) result.push(finding(path, index + 1, 'home-root'))
    return result
  })
}

export function pathReferences({ files, read, point, git }: Context): Finding[] {
  let stagedPaths: Set<string> | undefined
  if (point === 'H') {
    try {
      stagedPaths = new Set(git(['grep', '--cached', '-Ilz', '-E', '\\.(local|hep-lab)|homedir|Path\\.home|~/|\\$HOME|\\$\\{HOME\\}',
        '--', 'platform', 'runtime', 'plugins', 'mcp']).split('\0').filter(Boolean))
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error
      return []
    }
  }
  return files.flatMap(path => {
    if ((stagedPaths && !stagedPaths.has(path)) || path === 'platform/paths.mts' || !source.test(path) || fixture.test(path)) return []
    const content = read(path)?.toString('utf8')
    if (!content) return []
    if (/(?:\.py|\/dsh-(?:dev|eval))$/.test(path)) return pythonPaths(path, content)
    if (path.endsWith('.sh')) return shellPaths(path, content)
    if (!content.includes('.local') && !content.includes('.hep-lab') && !content.includes('homedir') && !content.includes('~/')) return []
    return typescriptPaths(path, content)
  })
}

export const pathsCheck: Check = {
  id: 'C-SSOT-02', mode: 'ratchet', scope: 'files', points: ['H', 'L'],
  metrics: ['local-path', 'home-root'], run: pathReferences,
}
